/** Data access helpers. Every query that touches company data takes the companyId explicitly. */
import type { DB } from "./db/db.js";
import { now } from "./db/db.js";
import { newId } from "./lib/crypto.js";
import { normaliseName, type ReviewContext, type ReviewOptions, type SupplierPreference } from "../../shared/review.js";
import type { CompanyRef, DraftForm, DraftStatus, Extraction } from "../../shared/types.js";
import type { BooksClient } from "./zoho/types.js";

export interface CompanyRow {
  id: string;
  slug: string;
  name: string;
  legal_names: string;
  colour: string;
  posting_mode: "demo" | "live";
}

export interface DraftRow {
  id: string;
  company_id: string;
  created_by: string;
  image_id: string;
  status: DraftStatus;
  extraction_json: string | null;
  extraction_error: string | null;
  form_json: string;
  version: number;
  supplier_key: string | null;
  reference_key: string | null;
  document_date: string | null;
  total_cents: number | null;
  created_at: string;
  updated_at: string;
}

export function companyRef(c: CompanyRow): CompanyRef {
  return {
    id: c.id,
    slug: c.slug,
    name: c.name,
    legalNames: JSON.parse(c.legal_names) as string[],
    colour: c.colour,
    postingMode: c.posting_mode,
  };
}

export function getCompany(db: DB, id: string) {
  return db.prepare("SELECT * FROM companies WHERE id = ?").get(id) as CompanyRow | undefined;
}

export function userCompanies(db: DB, userId: string) {
  return db
    .prepare(
      "SELECT c.*, m.role FROM companies c JOIN memberships m ON m.company_id = c.id WHERE m.user_id = ? ORDER BY c.name",
    )
    .all(userId) as Array<CompanyRow & { role: "member" | "admin" }>;
}

export function membership(db: DB, userId: string, companyId: string) {
  return db.prepare("SELECT role FROM memberships WHERE user_id = ? AND company_id = ?").get(userId, companyId) as
    | { role: "member" | "admin" }
    | undefined;
}

// ---------------------------------------------------------------------------
// Options (company-specific Zoho mappings)

export interface CompanyOptions extends ReviewOptions {
  vendors: Array<{ id: string; name: string }>;
  issues: string[];
  syncedAt: string | null;
}

export function getOptions(db: DB, companyId: string): CompanyOptions {
  const issues: string[] = [];
  const cats = db
    .prepare(
      `SELECT ec.id, ec.name, ec.account_id, za.account_id AS present, za.is_active
       FROM expense_categories ec LEFT JOIN zoho_accounts za ON za.company_id = ec.company_id AND za.account_id = ec.account_id
       WHERE ec.company_id = ? AND ec.active = 1 ORDER BY ec.name`,
    )
    .all(companyId) as Array<{ id: string; name: string; account_id: string; present: string | null; is_active: number | null }>;
  const categories = cats
    .filter((c) => {
      if (!c.present || !c.is_active) issues.push(`Category “${c.name}” is not mapped to an active Zoho account.`);
      return c.present && c.is_active;
    })
    .map((c) => ({ id: c.account_id, name: c.name }));

  const ps = db
    .prepare(
      `SELECT p.id, p.nickname, p.kind, za.account_id AS present FROM payment_sources p
       LEFT JOIN zoho_accounts za ON za.company_id = p.company_id AND za.account_id = p.account_id
       WHERE p.company_id = ? AND p.active = 1 ORDER BY p.kind = 'personal', p.nickname`,
    )
    .all(companyId) as Array<{ id: string; nickname: string; kind: string; present: string | null }>;
  const paymentSources = ps
    .filter((p) => {
      if (!p.present) issues.push(`Payment source “${p.nickname}” is not mapped to a Zoho account.`);
      return !!p.present;
    })
    .map(({ id, nickname, kind }) => ({ id, nickname, kind }));
  if (!paymentSources.some((p) => p.kind === "personal")) {
    issues.push("No “personally paid” option is configured. An admin must map it to the account your accountant specifies.");
  }

  const tt = db
    .prepare(
      `SELECT t.id, t.label, t.zoho_tax_id, zt.tax_id AS present FROM tax_treatments t
       LEFT JOIN zoho_taxes zt ON zt.company_id = t.company_id AND zt.tax_id = t.zoho_tax_id
       WHERE t.company_id = ? AND t.active = 1 ORDER BY t.label`,
    )
    .all(companyId) as Array<{ id: string; label: string; zoho_tax_id: string | null; present: string | null }>;
  const taxTreatments = tt
    .filter((t) => {
      if (t.zoho_tax_id && !t.present) issues.push(`Tax treatment “${t.label}” refers to a Zoho tax that no longer exists.`);
      return !t.zoho_tax_id || !!t.present;
    })
    .map(({ id, label }) => ({ id, label }));
  if (!taxTreatments.length) issues.push("No tax treatments are configured. Ask your accountant which to set up.");

  const vendors = db
    .prepare("SELECT contact_id AS id, name FROM zoho_vendors WHERE company_id = ? ORDER BY name")
    .all(companyId) as Array<{ id: string; name: string }>;
  const synced = db.prepare("SELECT MAX(synced_at) AS s FROM zoho_accounts WHERE company_id = ?").get(companyId) as { s: string | null };
  return { categories, paymentSources, taxTreatments, vendors, issues, syncedAt: synced.s };
}

export async function syncReferenceData(db: DB, companyId: string, client: BooksClient) {
  const [accounts, taxes, vendors] = await Promise.all([client.listAccounts(), client.listTaxes(), client.listVendors()]);
  const ts = now();
  db.transaction(() => {
    db.prepare("DELETE FROM zoho_accounts WHERE company_id = ?").run(companyId);
    db.prepare("DELETE FROM zoho_taxes WHERE company_id = ?").run(companyId);
    db.prepare("DELETE FROM zoho_vendors WHERE company_id = ?").run(companyId);
    const ia = db.prepare("INSERT INTO zoho_accounts (company_id, account_id, name, account_type, is_active, synced_at) VALUES (?, ?, ?, ?, ?, ?)");
    for (const a of accounts) ia.run(companyId, a.account_id, a.account_name, a.account_type, a.is_active ? 1 : 0, ts);
    const it = db.prepare("INSERT INTO zoho_taxes (company_id, tax_id, name, percentage, synced_at) VALUES (?, ?, ?, ?, ?)");
    for (const t of taxes) it.run(companyId, t.tax_id, t.tax_name, t.tax_percentage, ts);
    const iv = db.prepare("INSERT INTO zoho_vendors (company_id, contact_id, name, synced_at) VALUES (?, ?, ?, ?)");
    for (const v of vendors) iv.run(companyId, v.contact_id, v.contact_name, ts);
  })();
  return { accounts: accounts.length, taxes: taxes.length, vendors: vendors.length, mode: client.mode };
}

// ---------------------------------------------------------------------------
// Supplier preferences (per company)

export const supplierKey = (name: string | null | undefined) => {
  const k = normaliseName(name ?? "");
  return k || null;
};

export function getSupplierPref(db: DB, companyId: string, supplierName: string | null): SupplierPreference | null {
  const key = supplierKey(supplierName);
  if (!key) return null;
  const r = db
    .prepare("SELECT category_account_id, tax_treatment_id, vendor_contact_id FROM supplier_preferences WHERE company_id = ? AND supplier_key = ?")
    .get(companyId, key) as { category_account_id: string | null; tax_treatment_id: string | null; vendor_contact_id: string | null } | undefined;
  return r ? { categoryAccountId: r.category_account_id, taxTreatmentId: r.tax_treatment_id, vendorContactId: r.vendor_contact_id } : null;
}

export function saveSupplierPref(db: DB, companyId: string, userId: string, f: DraftForm) {
  const key = supplierKey(f.supplierName);
  if (!key) return;
  db.prepare(
    `INSERT INTO supplier_preferences (company_id, supplier_key, category_account_id, tax_treatment_id, vendor_contact_id, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(company_id, supplier_key) DO UPDATE SET category_account_id = excluded.category_account_id,
       tax_treatment_id = excluded.tax_treatment_id, vendor_contact_id = COALESCE(excluded.vendor_contact_id, vendor_contact_id),
       updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  ).run(companyId, key, f.categoryAccountId, f.taxTreatmentId, f.vendorContactId, userId, now());
}

// ---------------------------------------------------------------------------
// Drafts

export function getDraft(db: DB, companyId: string, draftId: string) {
  return db.prepare("SELECT * FROM drafts WHERE id = ? AND company_id = ?").get(draftId, companyId) as DraftRow | undefined;
}

export function draftIndexFields(f: DraftForm) {
  return {
    supplier_key: supplierKey(f.supplierName),
    reference_key: f.reference.trim().toUpperCase().replace(/\s+/g, "") || null,
    document_date: f.documentDate || null,
    total_cents: f.printedTotalCents,
  };
}

/** Likely duplicates within the same company only. */
export function findDuplicates(db: DB, companyId: string, draft: DraftRow, form: DraftForm) {
  const out: Array<{ draftId: string; reason: string }> = [];
  const seen = new Set<string>();
  const add = (id: string, reason: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      out.push({ draftId: id, reason });
    }
  };
  const img = db.prepare("SELECT sha256 FROM images WHERE id = ?").get(draft.image_id) as { sha256: string } | undefined;
  if (img) {
    const rows = db
      .prepare(
        `SELECT d.id, d.status FROM drafts d JOIN images i ON i.id = d.image_id
         WHERE d.company_id = ? AND i.sha256 = ? AND d.id <> ? AND d.status <> 'discarded'`,
      )
      .all(companyId, img.sha256, draft.id) as Array<{ id: string; status: string }>;
    for (const r of rows) add(r.id, `same photo already captured (${r.status.replace(/_/g, " ")})`);
  }
  const idx = draftIndexFields(form);
  if (idx.supplier_key && idx.reference_key) {
    const rows = db
      .prepare("SELECT id FROM drafts WHERE company_id = ? AND supplier_key = ? AND reference_key = ? AND id <> ? AND status <> 'discarded'")
      .all(companyId, idx.supplier_key, idx.reference_key, draft.id) as Array<{ id: string }>;
    for (const r of rows) add(r.id, `same supplier and reference ${form.reference}`);
  }
  if (idx.supplier_key && idx.document_date && idx.total_cents !== null) {
    const rows = db
      .prepare(
        "SELECT id FROM drafts WHERE company_id = ? AND supplier_key = ? AND document_date = ? AND total_cents = ? AND id <> ? AND status <> 'discarded'",
      )
      .all(companyId, idx.supplier_key, idx.document_date, idx.total_cents, draft.id) as Array<{ id: string }>;
    for (const r of rows) add(r.id, "same supplier, date and amount");
  }
  return out;
}

export function reviewContext(db: DB, company: CompanyRow, draft: DraftRow, form: DraftForm, options?: CompanyOptions): ReviewContext {
  const ref = companyRef(company);
  return {
    company: { name: ref.name, legalNames: ref.legalNames, postingMode: ref.postingMode },
    options: options ?? getOptions(db, company.id),
    extraction: draft.extraction_json ? (JSON.parse(draft.extraction_json) as Extraction) : null,
    duplicates: findDuplicates(db, company.id, draft, form),
  };
}

export function insertDraft(db: DB, d: { companyId: string; userId: string; imageId: string; status: DraftStatus; form: DraftForm }) {
  const id = newId();
  const ts = now();
  const idx = draftIndexFields(d.form);
  db.prepare(
    `INSERT INTO drafts (id, company_id, created_by, image_id, status, form_json, version, supplier_key, reference_key, document_date, total_cents, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
  ).run(id, d.companyId, d.userId, d.imageId, d.status, JSON.stringify(d.form), idx.supplier_key, idx.reference_key, idx.document_date, idx.total_cents, ts, ts);
  return id;
}
