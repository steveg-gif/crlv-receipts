import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Services } from "../app.js";
import { requireCompany } from "../auth/session.js";
import { now } from "../db/db.js";
import { audit } from "../lib/audit.js";
import { sha256 } from "../lib/crypto.js";
import { badRequest, conflict, notFound } from "../lib/errors.js";
import { computeChecks, emptyForm, evaluateSubmission, seedForm } from "../../../shared/review.js";
import type { DraftForm, Extraction } from "../../../shared/types.js";
import { ExtractionError } from "../extraction/extractor.js";
import {
  type CompanyRow,
  type DraftRow,
  draftIndexFields,
  getCompany,
  getDraft,
  getOptions,
  getSupplierPref,
  insertDraft,
  membership,
  reviewContext,
} from "../repo.js";
import { NOTHING_CREATED, type SubmissionRow, getSubmission, submitDraft } from "../submission/engine.js";
import { UpdateDraftBody } from "../validation.js";

const EDITABLE = new Set(["needs_review", "extraction_failed", "submit_failed"]);

export function submissionView(sub: SubmissionRow | undefined) {
  if (!sub) return null;
  return {
    state: sub.state,
    workflow: sub.workflow,
    postingMode: sub.posting_mode,
    marker: sub.marker,
    recordId: sub.zoho_record_id,
    recordNumber: sub.zoho_record_number,
    url: sub.zoho_url,
    attachmentStatus: sub.attachment_status,
    attempts: sub.attempts,
    lastError: sub.last_error,
    inProgress: !!(sub.lock_token && sub.lock_expires_at && sub.lock_expires_at > now()),
    updatedAt: sub.updated_at,
    completedAt: sub.completed_at,
  };
}

function draftView(s: Services, company: CompanyRow, d: DraftRow) {
  const form = JSON.parse(d.form_json) as DraftForm;
  const options = getOptions(s.db, company.id);
  const ctx = reviewContext(s.db, company, d, form, options);
  const ev = evaluateSubmission(form, ctx);
  const { checks, calculated } = computeChecks(form);
  const sub = getSubmission(s.db, company.id, d.id);
  const img = s.db.prepare("SELECT id, width, height, mime FROM images WHERE id = ?").get(d.image_id);
  return {
    id: d.id,
    companyId: company.id,
    status: d.status,
    version: d.version,
    createdAt: d.created_at,
    updatedAt: d.updated_at,
    image: img,
    extraction: ctx.extraction,
    extractionError: d.extraction_error,
    form,
    review: { checks, calculated, flags: ev.flags, blockers: ev.blockers, ready: ev.ready, plan: ev.plan },
    duplicates: ctx.duplicates,
    submission: submissionView(sub),
    editable: EDITABLE.has(d.status) && (!sub || NOTHING_CREATED.includes(sub.state)),
  };
}

/** Load a draft in the active company. If it belongs to another of the user's companies, say so (no data). */
function loadDraft(s: Services, req: FastifyRequest<{ Params: { id: string } }>) {
  const ctx = requireCompany(s.db, req);
  const d = getDraft(s.db, ctx.company.id, req.params.id);
  if (d) return { ...ctx, draft: d };
  const other = s.db.prepare("SELECT company_id FROM drafts WHERE id = ?").get(req.params.id) as { company_id: string } | undefined;
  if (other && membership(s.db, ctx.auth.userId, other.company_id)) {
    const c = getCompany(s.db, other.company_id)!;
    throw conflict("other_company", `This draft belongs to ${c.name}. Switch company to open it.`, { companyId: c.id, companyName: c.name });
  }
  throw notFound("Draft not found");
}

async function runExtraction(s: Services, company: CompanyRow, userId: string, draftId: string, demoFixture: string | null, keepChoices: boolean) {
  const d = getDraft(s.db, company.id, draftId)!;
  const img = s.db.prepare("SELECT preview_key FROM images WHERE id = ? AND company_id = ?").get(d.image_id, company.id) as { preview_key: string };
  s.db.prepare("UPDATE drafts SET status = 'extracting', extraction_error = NULL, updated_at = ? WHERE id = ?").run(now(), d.id);
  try {
    const preview = await s.images.read(img.preview_key);
    const ex: Extraction = await s.extractor.extract({ preview, demoFixture });
    const prev = JSON.parse(d.form_json) as DraftForm;
    const form = seedForm(ex, getSupplierPref(s.db, company.id, ex.supplierName), keepChoices ? prev : null);
    const idx = draftIndexFields(form);
    s.db
      .prepare(
        `UPDATE drafts SET status = 'needs_review', extraction_json = ?, form_json = ?, version = version + 1,
         supplier_key = ?, reference_key = ?, document_date = ?, total_cents = ?, updated_at = ? WHERE id = ?`,
      )
      .run(JSON.stringify(ex), JSON.stringify(form), idx.supplier_key, idx.reference_key, idx.document_date, idx.total_cents, now(), d.id);
    audit(s.db, { companyId: company.id, userId, draftId: d.id, type: "extraction_succeeded", detail: { source: ex.source } });
  } catch (e) {
    const msg = e instanceof ExtractionError ? e.message : "Extraction failed unexpectedly.";
    s.db.prepare("UPDATE drafts SET status = 'extraction_failed', extraction_error = ?, updated_at = ? WHERE id = ?").run(msg, now(), d.id);
    audit(s.db, { companyId: company.id, userId, draftId: d.id, type: "extraction_failed", detail: { error: msg } });
  }
}

async function readUpload(req: FastifyRequest) {
  const parts = req.parts();
  let file: Buffer | null = null;
  const fields: Record<string, string> = {};
  for await (const part of parts) {
    if (part.type === "file") {
      if (part.fieldname !== "file") {
        part.file.resume();
        continue;
      }
      file = await part.toBuffer();
    } else {
      fields[part.fieldname] = String(part.value).slice(0, 100);
    }
  }
  if (!file) throw badRequest("No image received.");
  return { file, fields };
}

export async function draftRoutes(app: FastifyInstance, s: Services) {
  app.get("/api/options", async (req) => {
    const { company } = requireCompany(s.db, req);
    return getOptions(s.db, company.id);
  });

  // Capture: upload image -> private storage -> draft -> extraction.
  app.post("/api/drafts", async (req, reply) => {
    const { auth, company } = requireCompany(s.db, req);
    const { file, fields } = await readUpload(req);
    const hash = sha256(file);
    if (fields.force !== "1") {
      const dupes = s.db
        .prepare(
          `SELECT d.id, d.status FROM drafts d JOIN images i ON i.id = d.image_id
           WHERE d.company_id = ? AND i.sha256 = ? AND d.status <> 'discarded' ORDER BY d.created_at DESC`,
        )
        .all(company.id, hash) as Array<{ id: string; status: string }>;
      if (dupes.length) {
        throw conflict("duplicate_image", `This exact photo was already captured for ${company.name}.`, { drafts: dupes });
      }
    }
    const stored = await s.images.store(company.id, file);
    s.db
      .prepare(
        `INSERT INTO images (id, company_id, uploaded_by, sha256, mime, bytes, width, height, storage_key, preview_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(stored.id, company.id, auth.userId, stored.sha256, stored.mime, stored.bytes, stored.width, stored.height, stored.storageKey, stored.previewKey, now());
    const draftId = insertDraft(s.db, { companyId: company.id, userId: auth.userId, imageId: stored.id, status: "extracting", form: emptyForm() });
    audit(s.db, { companyId: company.id, userId: auth.userId, draftId, type: "draft_created", detail: { bytes: stored.bytes, mime: stored.mime } });
    await runExtraction(s, company, auth.userId, draftId, s.extractor.mode === "demo" ? (fields.demoFixture ?? null) : null, false);
    reply.status(201);
    return draftView(s, company, getDraft(s.db, company.id, draftId)!);
  });

  app.get<{ Querystring: { scope?: string } }>("/api/drafts", async (req) => {
    const { company } = requireCompany(s.db, req);
    const scope = req.query.scope === "all" ? "all" : "open";
    const rows = s.db
      .prepare(
        `SELECT d.id, d.status, d.form_json, d.created_at, d.updated_at, d.image_id, sub.state AS sub_state
         FROM drafts d LEFT JOIN submissions sub ON sub.draft_id = d.id
         WHERE d.company_id = ? ${scope === "open" ? "AND d.status NOT IN ('submitted','discarded')" : ""}
         ORDER BY d.updated_at DESC LIMIT 200`,
      )
      .all(company.id) as Array<{ id: string; status: string; form_json: string; created_at: string; updated_at: string; image_id: string; sub_state: string | null }>;
    return rows.map((r) => {
      const f = JSON.parse(r.form_json) as DraftForm;
      return {
        id: r.id,
        status: r.status,
        supplierName: f.supplierName,
        documentDate: f.documentDate,
        totalCents: f.amountBasis === "handwritten_total" ? f.handwrittenTotalCents : f.printedTotalCents,
        imageId: r.image_id,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    });
  });

  app.get<{ Params: { id: string } }>("/api/drafts/:id", async (req) => {
    const { company, draft } = loadDraft(s, req);
    return draftView(s, company, draft);
  });

  app.put<{ Params: { id: string } }>("/api/drafts/:id", async (req) => {
    const { auth, company, draft } = loadDraft(s, req);
    const body = UpdateDraftBody.parse(req.body);
    const sub = getSubmission(s.db, company.id, draft.id);
    if (!EDITABLE.has(draft.status) || (sub && !NOTHING_CREATED.includes(sub.state))) {
      throw conflict("not_editable", "This draft can no longer be edited because a Zoho record may exist. Finish or recover the submission instead.");
    }
    const prev = JSON.parse(draft.form_json) as Record<string, unknown>;
    const next = body.form as unknown as Record<string, unknown>;
    const changed = Object.keys(next).filter((k) => JSON.stringify(prev[k]) !== JSON.stringify(next[k]));
    const idx = draftIndexFields(body.form);
    const res = s.db
      .prepare(
        `UPDATE drafts SET form_json = ?, version = version + 1, status = CASE WHEN status = 'submit_failed' THEN 'submit_failed' ELSE 'needs_review' END,
         supplier_key = ?, reference_key = ?, document_date = ?, total_cents = ?, updated_at = ?
         WHERE id = ? AND company_id = ? AND version = ?`,
      )
      .run(JSON.stringify(body.form), idx.supplier_key, idx.reference_key, idx.document_date, idx.total_cents, now(), draft.id, company.id, body.version);
    if (res.changes === 0) {
      throw conflict("version_conflict", "This draft was changed elsewhere. Reloaded the latest version.", {
        draft: draftView(s, company, getDraft(s.db, company.id, draft.id)!),
      });
    }
    if (changed.length) audit(s.db, { companyId: company.id, userId: auth.userId, draftId: draft.id, type: "draft_edited", detail: { fields: changed } });
    return draftView(s, company, getDraft(s.db, company.id, draft.id)!);
  });

  app.post<{ Params: { id: string }; Body: { demoFixture?: string } | undefined }>("/api/drafts/:id/extract", async (req) => {
    const { auth, company, draft } = loadDraft(s, req);
    if (!EDITABLE.has(draft.status)) throw conflict("not_editable", "Extraction cannot be re-run on this draft.");
    const fixture = s.extractor.mode === "demo" ? (req.body?.demoFixture ?? null) : null;
    await runExtraction(s, company, auth.userId, draft.id, fixture, true);
    return draftView(s, company, getDraft(s.db, company.id, draft.id)!);
  });

  // Replace the image (e.g. blurry photo) without losing typed corrections. Old image is kept for audit.
  app.post<{ Params: { id: string } }>("/api/drafts/:id/image", async (req) => {
    const { auth, company, draft } = loadDraft(s, req);
    if (!EDITABLE.has(draft.status)) throw conflict("not_editable", "The image cannot be replaced on this draft.");
    const { file } = await readUpload(req);
    const stored = await s.images.store(company.id, file);
    s.db
      .prepare(
        `INSERT INTO images (id, company_id, uploaded_by, sha256, mime, bytes, width, height, storage_key, preview_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(stored.id, company.id, auth.userId, stored.sha256, stored.mime, stored.bytes, stored.width, stored.height, stored.storageKey, stored.previewKey, now());
    s.db.prepare("UPDATE drafts SET image_id = ?, version = version + 1, updated_at = ? WHERE id = ?").run(stored.id, now(), draft.id);
    audit(s.db, { companyId: company.id, userId: auth.userId, draftId: draft.id, type: "image_replaced", detail: { previousImageId: draft.image_id, imageId: stored.id } });
    return draftView(s, company, getDraft(s.db, company.id, draft.id)!);
  });

  app.post<{ Params: { id: string } }>("/api/drafts/:id/discard", async (req) => {
    const { auth, company, draft } = loadDraft(s, req);
    const sub = getSubmission(s.db, company.id, draft.id);
    if (sub && !NOTHING_CREATED.includes(sub.state)) {
      throw conflict("not_discardable", "A Zoho record may exist for this receipt, so it cannot be discarded here.");
    }
    s.db.prepare("UPDATE drafts SET status = 'discarded', updated_at = ? WHERE id = ?").run(now(), draft.id);
    audit(s.db, { companyId: company.id, userId: auth.userId, draftId: draft.id, type: "draft_discarded" });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/drafts/:id/submit", async (req) => {
    const { auth, company, draft } = loadDraft(s, req);
    const result = await submitDraft(
      { db: s.db, images: s.images, clientFor: s.clientFor ?? ((c) => s.zoho.postingClient(c)), reconcileGraceMs: s.reconcileGraceMs },
      { company, draftId: draft.id, userId: auth.userId },
    );
    return { message: result.message, draft: draftView(s, company, getDraft(s.db, company.id, draft.id)!) };
  });

  app.get("/api/history", async (req) => {
    const { company } = requireCompany(s.db, req);
    const rows = s.db
      .prepare(
        `SELECT sub.*, d.form_json, u.name AS submitted_by_name FROM submissions sub
         JOIN drafts d ON d.id = sub.draft_id JOIN users u ON u.id = sub.submitted_by
         WHERE sub.company_id = ? ORDER BY sub.created_at DESC LIMIT 300`,
      )
      .all(company.id) as Array<SubmissionRow & { form_json: string; submitted_by_name: string }>;
    return rows.map((r) => {
      const f = JSON.parse(r.form_json) as DraftForm;
      const plan = JSON.parse(r.plan_json) as { totalCents: number };
      return {
        draftId: r.draft_id,
        supplierName: f.supplierName,
        documentDate: f.documentDate,
        totalCents: plan.totalCents,
        submittedBy: r.submitted_by_name,
        createdAt: r.created_at,
        ...submissionView(r),
      };
    });
  });

  // Private image access: company membership is checked on every request.
  app.get<{ Params: { id: string }; Querystring: { variant?: string } }>("/api/images/:id", async (req, reply) => {
    const { company } = requireCompany(s.db, req);
    const img = s.db.prepare("SELECT * FROM images WHERE id = ? AND company_id = ?").get(req.params.id, company.id) as
      | { storage_key: string; preview_key: string; mime: string }
      | undefined;
    if (!img) throw notFound("Image not found");
    const original = req.query.variant === "original";
    const buf = await s.images.read(original ? img.storage_key : img.preview_key);
    reply.header("cache-control", "private, max-age=3600");
    reply.header("content-disposition", "inline");
    reply.type(original ? img.mime : "image/jpeg");
    return reply.send(buf);
  });
}

