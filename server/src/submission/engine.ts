/**
 * Idempotent submission to Zoho Books.
 *
 * Guarantees:
 *  - One submission row per draft (UNIQUE draft_id) with persistent state.
 *  - A server-side lock (lock_token + expiry) so double taps / parallel retries
 *    cannot run two creates.
 *  - Every created record carries a unique marker. If the create outcome is
 *    uncertain (timeout, 5xx, crash mid-request) we reconcile by searching for
 *    the marker before ever creating again.
 *  - Creation and attachment are tracked separately. If the record exists but
 *    the attachment failed, retries only re-attach to that record.
 *  - Success = record created AND attachment confirmed.
 */
import type { DB } from "../db/db.js";
import { now } from "../db/db.js";
import { audit } from "../lib/audit.js";
import { newId, randomToken } from "../lib/crypto.js";
import { HttpError, conflict } from "../lib/errors.js";
import { centsToDecimalString } from "../../../shared/money.js";
import { evaluateSubmission, normaliseName } from "../../../shared/review.js";
import type { DraftForm, DraftStatus, PostingPlan, SubmissionState } from "../../../shared/types.js";
import { type CompanyRow, type DraftRow, getDraft, getOptions, reviewContext, saveSupplierPref } from "../repo.js";
import type { ImageStore } from "../storage/images.js";
import {
  type BooksClient,
  type CreatedRecord,
  type ExpenseLine,
  ZohoAuthError,
  ZohoNotConfiguredError,
  ZohoRejectedError,
  ZohoUncertainError,
  isZohoError,
} from "../zoho/types.js";

const LOCK_MS = 2 * 60 * 1000;

export interface SubmissionRow {
  id: string;
  draft_id: string;
  company_id: string;
  marker: string;
  posting_mode: "demo" | "live";
  workflow: "expense" | "bill";
  plan_json: string;
  state: SubmissionState;
  zoho_record_id: string | null;
  zoho_record_number: string | null;
  zoho_url: string | null;
  attachment_status: "none" | "pending" | "attached" | "failed";
  attempts: number;
  create_started_at: string | null;
  last_error: string | null;
  lock_token: string | null;
  lock_expires_at: string | null;
  submitted_by: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

/** Plan frozen at first submit, with resolved Zoho ids, so retries never depend on later edits. */
export interface FrozenPlan extends PostingPlan {
  date: string;
  dueDate: string | null;
  reference: string | null;
  supplierName: string;
  businessPurpose: string;
  paidThroughAccountId: string | null;
  vendorId: string | null;
  isInclusiveTax: boolean;
  zohoLines: ExpenseLine[];
}

export interface SubmissionDeps {
  db: DB;
  images: ImageStore;
  clientFor: (company: CompanyRow) => BooksClient;
  /**
   * Minimum age of an uncertain create before "not found" is trusted enough to
   * create again (search results can lag behind writes). Default 60s.
   */
  reconcileGraceMs?: number;
}

const STATE_TO_DRAFT: Record<SubmissionState, DraftStatus> = {
  pending: "submitting",
  creating: "submitting",
  create_uncertain: "submit_uncertain",
  create_failed: "submit_failed",
  created: "partial",
  attach_failed: "partial",
  complete: "submitted",
};

/** States in which nothing exists in Zoho yet, so the plan may be rebuilt from the (edited) form. */
export const NOTHING_CREATED: SubmissionState[] = ["pending", "create_failed"];

export function getSubmission(db: DB, companyId: string, draftId: string) {
  return db.prepare("SELECT * FROM submissions WHERE draft_id = ? AND company_id = ?").get(draftId, companyId) as SubmissionRow | undefined;
}

function update(db: DB, id: string, fields: Partial<SubmissionRow>) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const set = keys.map((k) => `${k} = @${k}`).join(", ");
  db.prepare(`UPDATE submissions SET ${set}, updated_at = @updated_at WHERE id = @id`).run({ ...fields, updated_at: now(), id });
}

function safeMessage(e: unknown): string {
  if (isZohoError(e)) return e.message.slice(0, 300);
  return "Unexpected error while talking to Zoho.";
}

function buildFrozenPlan(db: DB, company: CompanyRow, form: DraftForm, plan: PostingPlan): FrozenPlan {
  const tax = (id: string) =>
    db.prepare("SELECT zoho_tax_id, inclusive FROM tax_treatments WHERE id = ? AND company_id = ? AND active = 1").get(id, company.id) as
      | { zoho_tax_id: string | null; inclusive: number }
      | undefined;
  const zohoLines: ExpenseLine[] = plan.lines.map((l) => {
    const t = tax(l.taxTreatmentId);
    if (!t) throw new HttpError(422, "mapping_missing", "A tax treatment mapping is missing. Ask an admin to review the setup.");
    return { accountId: l.accountId, amount: centsToDecimalString(l.amountCents), taxId: t.zoho_tax_id, description: l.description.slice(0, 200) };
  });
  const mainTax = tax(plan.lines[0]!.taxTreatmentId)!;
  let paidThrough: string | null = null;
  if (plan.workflow === "expense") {
    const ps = db.prepare("SELECT account_id FROM payment_sources WHERE id = ? AND company_id = ? AND active = 1").get(form.paymentSourceId, company.id) as
      | { account_id: string }
      | undefined;
    if (!ps) throw new HttpError(422, "mapping_missing", "The payment source mapping is missing for this company.");
    paidThrough = ps.account_id;
  }
  return {
    ...plan,
    date: form.documentDate,
    dueDate: plan.workflow === "bill" ? form.dueDate : null,
    reference: form.reference.trim() || null,
    supplierName: form.supplierName.trim(),
    businessPurpose: form.businessPurpose.trim(),
    paidThroughAccountId: paidThrough,
    vendorId: form.vendorContactId,
    isInclusiveTax: mainTax.inclusive === 1,
    zohoLines,
  };
}

async function resolveVendor(db: DB, companyId: string, client: BooksClient, plan: FrozenPlan): Promise<string> {
  if (plan.vendorId) return plan.vendorId;
  const key = normaliseName(plan.supplierName);
  const cached = db.prepare("SELECT contact_id, name FROM zoho_vendors WHERE company_id = ?").all(companyId) as Array<{ contact_id: string; name: string }>;
  const hit = cached.find((v) => normaliseName(v.name) === key);
  if (hit) return hit.contact_id;
  const created = await client.createVendor(plan.supplierName);
  db.prepare("INSERT OR REPLACE INTO zoho_vendors (company_id, contact_id, name, synced_at) VALUES (?, ?, ?, ?)").run(companyId, created.contact_id, created.contact_name, now());
  return created.contact_id;
}

function markerText(marker: string, plan: FrozenPlan) {
  // Marker first so any length truncation on Zoho's side cannot cut it off.
  return `[${marker}] ${[plan.businessPurpose, plan.supplierName].filter(Boolean).join(" · ")}`.slice(0, 100);
}

async function createRecord(client: BooksClient, sub: SubmissionRow, plan: FrozenPlan): Promise<CreatedRecord> {
  const text = markerText(sub.marker, plan);
  if (plan.workflow === "expense") {
    return client.createExpense({
      date: plan.date,
      paidThroughAccountId: plan.paidThroughAccountId!,
      referenceNumber: plan.reference,
      description: text,
      vendorId: plan.vendorId,
      isInclusiveTax: plan.isInclusiveTax,
      lines: plan.zohoLines,
    });
  }
  return client.createBill({
    vendorId: plan.vendorId!,
    billNumber: plan.reference!,
    date: plan.date,
    dueDate: plan.dueDate!,
    referenceNumber: null,
    notes: text,
    isInclusiveTax: plan.isInclusiveTax,
    lines: plan.zohoLines,
  });
}

export interface SubmitResult {
  submission: SubmissionRow;
  draftStatus: DraftStatus;
  message: string;
}

export async function submitDraft(deps: SubmissionDeps, args: { company: CompanyRow; draftId: string; userId: string }): Promise<SubmitResult> {
  const { db } = deps;
  const { company, userId } = args;
  const draft = getDraft(db, company.id, args.draftId);
  if (!draft) throw new HttpError(404, "not_found", "Draft not found");
  if (draft.status === "discarded") throw conflict("discarded", "This draft was discarded.");
  if (draft.status === "extracting") throw conflict("extracting", "Extraction is still running.");

  let sub = getSubmission(db, company.id, draft.id);
  if (sub?.state === "complete") {
    return { submission: sub, draftStatus: "submitted", message: "Already submitted." };
  }

  const lockToken = randomToken(12);
  const lockUntil = () => new Date(Date.now() + LOCK_MS).toISOString();

  // --- Phase 1: validate & (re)build the plan, and take the lock, atomically.
  const prep = db.transaction(() => {
    const current = getSubmission(db, company.id, draft.id);
    const fresh = getDraft(db, company.id, draft.id)!;
    if (current?.lock_token && current.lock_expires_at && current.lock_expires_at > now()) {
      throw conflict("submission_in_progress", "This receipt is already being submitted. Wait a moment, then refresh.");
    }
    if (!current || NOTHING_CREATED.includes(current.state)) {
      const form = JSON.parse(fresh.form_json) as DraftForm;
      const options = getOptions(db, company.id);
      const ev = evaluateSubmission(form, reviewContext(db, company, fresh, form, options));
      if (!ev.ready || !ev.plan) {
        throw new HttpError(422, "not_ready", "This receipt is not ready to submit.", { blockers: ev.blockers });
      }
      const plan = buildFrozenPlan(db, company, form, ev.plan);
      if (!current) {
        const id = newId();
        db.prepare(
          `INSERT INTO submissions (id, draft_id, company_id, marker, posting_mode, workflow, plan_json, state, attachment_status, attempts, lock_token, lock_expires_at, submitted_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'none', 0, ?, ?, ?, ?, ?)`,
        ).run(id, draft.id, company.id, `RC-${randomToken(6).toUpperCase().replace(/[^A-Z0-9]/g, "X")}`, company.posting_mode, plan.workflow, JSON.stringify(plan), lockToken, lockUntil(), userId, now(), now());
      } else {
        update(db, current.id, {
          plan_json: JSON.stringify(plan),
          workflow: plan.workflow,
          posting_mode: company.posting_mode,
          state: "pending",
          lock_token: lockToken,
          lock_expires_at: lockUntil(),
          last_error: null,
        });
      }
    } else {
      // Something may exist in Zoho: recover with the frozen plan, never rebuild it.
      if (current.posting_mode !== company.posting_mode) {
        throw conflict("mode_changed", `This receipt was started in ${current.posting_mode} mode; finish recovery in that mode first.`);
      }
      update(db, current.id, { lock_token: lockToken, lock_expires_at: lockUntil() });
    }
    db.prepare("UPDATE drafts SET status = 'submitting', updated_at = ? WHERE id = ?").run(now(), draft.id);
  });
  try {
    prep.immediate();
  } catch (e) {
    if (e instanceof Error && /UNIQUE constraint failed: submissions\.draft_id/.test(e.message)) {
      throw conflict("submission_in_progress", "This receipt is already being submitted.");
    }
    throw e;
  }

  sub = getSubmission(db, company.id, draft.id)!;
  const plan = JSON.parse(sub.plan_json) as FrozenPlan;
  let message = "";
  audit(db, { companyId: company.id, userId, draftId: draft.id, type: "submission_attempt", detail: { state: sub.state, workflow: sub.workflow, mode: sub.posting_mode } });

  try {
    const client = deps.clientFor(company);
    // --- Phase 2: state machine. Each transition is persisted before the next network call.
    for (let guard = 0; guard < 6; guard++) {
      sub = getSubmission(db, company.id, draft.id)!;
      if (sub.state === "complete") break;

      if (sub.state === "creating" || sub.state === "create_uncertain") {
        // A previous attempt may have created the record. Reconcile before creating again.
        let found: CreatedRecord | null;
        try {
          found = await client.findByMarker(sub.workflow, { date: plan.date, marker: sub.marker, reference: plan.reference });
        } catch (e) {
          update(db, sub.id, { state: "create_uncertain", last_error: `Could not confirm with Zoho: ${safeMessage(e)}` });
          message = "We could not confirm whether Zoho created the record. Nothing will be created again until it is confirmed. Try again shortly.";
          break;
        }
        const age = Date.now() - new Date(sub.create_started_at ?? 0).getTime();
        if (!found && age < (deps.reconcileGraceMs ?? 60_000)) {
          message = "Zoho did not confirm the record yet. To avoid a duplicate, wait a minute and tap “Check again”.";
          if (sub.state === "creating") update(db, sub.id, { state: "create_uncertain" });
          break;
        }
        if (found) {
          update(db, sub.id, { state: "created", zoho_record_id: found.id, zoho_record_number: found.number, zoho_url: found.url, attachment_status: "pending", last_error: null });
          audit(db, { companyId: company.id, userId, draftId: draft.id, type: "submission_reconciled", detail: { recordId: found.id } });
        } else {
          update(db, sub.id, { state: "pending", last_error: null });
          audit(db, { companyId: company.id, userId, draftId: draft.id, type: "submission_reconciled_absent" });
        }
        continue;
      }

      if (sub.state === "pending" || sub.state === "create_failed") {
        if (plan.workflow === "bill" && !plan.vendorId) {
          plan.vendorId = await resolveVendor(db, company.id, client, plan);
          update(db, sub.id, { plan_json: JSON.stringify(plan) });
        }
        update(db, sub.id, { state: "creating", attempts: sub.attempts + 1, create_started_at: now() });
        try {
          const rec = await createRecord(client, sub, plan);
          update(db, sub.id, { state: "created", zoho_record_id: rec.id, zoho_record_number: rec.number, zoho_url: rec.url, attachment_status: "pending", last_error: null });
          audit(db, { companyId: company.id, userId, draftId: draft.id, type: "record_created", detail: { recordId: rec.id, workflow: plan.workflow, mode: sub.posting_mode } });
        } catch (e) {
          if (e instanceof ZohoUncertainError) {
            update(db, sub.id, { state: "create_uncertain", last_error: safeMessage(e) });
            audit(db, { companyId: company.id, userId, draftId: draft.id, type: "create_uncertain", detail: { error: safeMessage(e) } });
            // Do not reconcile-and-recreate in the same request: Zoho search may lag behind the write.
            message = "Zoho did not answer in time, so we cannot tell yet whether the record was created. Nothing will be created twice. Wait a minute, then tap “Check again”.";
            break;
          }
          update(db, sub.id, { state: "create_failed", last_error: safeMessage(e) });
          audit(db, { companyId: company.id, userId, draftId: draft.id, type: "create_failed", detail: { error: safeMessage(e) } });
          message =
            e instanceof ZohoAuthError
              ? "Zoho credentials have expired. Your draft is saved; ask an admin to reconnect Zoho, then submit again."
              : e instanceof ZohoNotConfiguredError
                ? `Zoho is not set up for live posting: ${e.message} Your draft is saved.`
                : e instanceof ZohoRejectedError
                  ? `Zoho rejected the record: ${e.message}. Nothing was created. Correct the draft and submit again.`
                  : "Submission failed. Nothing was created. Your draft is saved.";
          break;
        }
        continue;
      }

      if (sub.state === "created" || sub.state === "attach_failed") {
        const img = db.prepare("SELECT storage_key, mime FROM images WHERE id = ? AND company_id = ?").get(draft.image_id, company.id) as { storage_key: string; mime: string };
        const buf = await deps.images.read(img.storage_key);
        const ext = img.mime === "image/png" ? "png" : "jpg";
        const slug = plan.supplierName.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 30) || "receipt";
        try {
          update(db, sub.id, { attachment_status: "pending" });
          await client.attach(sub.workflow, sub.zoho_record_id!, { buf, filename: `${plan.date}_${slug}_${sub.marker}.${ext}`, mime: img.mime });
          update(db, sub.id, { state: "complete", attachment_status: "attached", last_error: null, completed_at: now() });
          audit(db, { companyId: company.id, userId, draftId: draft.id, type: "attachment_confirmed", detail: { recordId: sub.zoho_record_id } });
        } catch (e) {
          update(db, sub.id, { state: "attach_failed", attachment_status: "failed", last_error: safeMessage(e) });
          audit(db, { companyId: company.id, userId, draftId: draft.id, type: "attachment_failed", detail: { recordId: sub.zoho_record_id, error: safeMessage(e) } });
          const where = sub.posting_mode === "demo" ? "as a DEMO record (not in Zoho)" : "in Zoho";
          message = `The ${sub.workflow} was created ${where} (${sub.zoho_record_number ?? sub.zoho_record_id}) but the image did not attach. Use “Retry attachment”. The ${sub.workflow} will not be created again.`;
          break;
        }
        continue;
      }
    }
  } catch (e) {
    // Unexpected error (e.g. vendor lookup failure, setup error). Leave state as persisted.
    const cur = getSubmission(db, company.id, draft.id)!;
    if (cur.state === "creating") update(db, cur.id, { state: "create_uncertain", last_error: safeMessage(e) });
    else if (NOTHING_CREATED.includes(cur.state)) update(db, cur.id, { state: "create_failed", last_error: safeMessage(e) });
    message = isZohoError(e) ? `Submission did not finish: ${e.message} Your draft is saved.` : "Submission did not finish. Your draft is saved; try again.";
  } finally {
    const cur = getSubmission(db, company.id, draft.id)!;
    db.prepare("UPDATE submissions SET lock_token = NULL, lock_expires_at = NULL WHERE id = ? AND lock_token = ?").run(cur.id, lockToken);
    db.prepare("UPDATE drafts SET status = ?, updated_at = ? WHERE id = ?").run(STATE_TO_DRAFT[cur.state], now(), draft.id);
  }

  sub = getSubmission(db, company.id, draft.id)!;
  if (sub.state === "complete") {
    const form = JSON.parse((getDraft(db, company.id, draft.id) as DraftRow).form_json) as DraftForm;
    saveSupplierPref(db, company.id, userId, form);
    message =
      sub.posting_mode === "demo"
        ? `DEMO ONLY: recorded as ${sub.zoho_record_id}. Nothing was sent to Zoho Books.`
        : `Submitted to Zoho Books as ${sub.workflow} ${sub.zoho_record_number ?? sub.zoho_record_id}, with the image attached.`;
  }
  return { submission: sub, draftStatus: STATE_TO_DRAFT[sub.state], message };
}
