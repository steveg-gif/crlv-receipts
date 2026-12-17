/**
 * Company setup + demo mappings. Shared by the seed script and the tests.
 * Demo mappings point at DEMO accounts; replace them after a real Zoho sync.
 */
import type { DB } from "./db/db.js";
import { now } from "./db/db.js";
import { hashPassword, newId } from "./lib/crypto.js";
import { syncReferenceData } from "./repo.js";
import { DemoBooksClient } from "./zoho/demo.js";

export const COMPANIES = [
  {
    slug: "crlv",
    name: "CRLV",
    legalNames: ["Cape Ridgeline Ventures", "CRLV"],
    colour: "#0b6e4f",
  },
  {
    slug: "nationwide",
    name: "Nationwide Airconditioning",
    legalNames: ["Nationwide Airconditioning", "Nationwide Air Conditioning", "Nationwide Aircon"],
    colour: "#1d4ed8",
  },
];

export function ensureCompanies(db: DB): Record<string, string> {
  const ids: Record<string, string> = {};
  for (const c of COMPANIES) {
    const row = db.prepare("SELECT id FROM companies WHERE slug = ?").get(c.slug) as { id: string } | undefined;
    if (row) {
      ids[c.slug] = row.id;
      continue;
    }
    const id = newId();
    db.prepare("INSERT INTO companies (id, slug, name, legal_names, colour, posting_mode, created_at) VALUES (?, ?, ?, ?, ?, 'demo', ?)").run(
      id,
      c.slug,
      c.name,
      JSON.stringify(c.legalNames),
      c.colour,
      now(),
    );
    ids[c.slug] = id;
  }
  return ids;
}

/** Populate demo Zoho data and demo mappings for a company that has no mappings yet. */
export async function seedDemoMappings(db: DB, companyId: string) {
  const has = db.prepare("SELECT 1 FROM expense_categories WHERE company_id = ?").get(companyId);
  if (has) return false;
  await syncReferenceData(db, companyId, new DemoBooksClient(db, companyId, false));
  const cat = db.prepare("INSERT INTO expense_categories (id, company_id, account_id, name, active) VALUES (?, ?, ?, ?, 1)");
  for (const [acc, name] of [
    ["demo-acc-meals", "Meals & entertainment"],
    ["demo-acc-travel", "Travel"],
    ["demo-acc-fuel", "Fuel"],
    ["demo-acc-repairs", "Repairs & maintenance"],
    ["demo-acc-subcontract", "Subcontractors"],
    ["demo-acc-office", "Office supplies"],
  ]) cat.run(newId(), companyId, acc, `${name} (demo)`);
  const ps = db.prepare("INSERT INTO payment_sources (id, company_id, nickname, kind, account_id, active) VALUES (?, ?, ?, ?, ?, 1)");
  ps.run(newId(), companyId, "Business card (demo)", "card", "demo-acc-bizcard");
  ps.run(newId(), companyId, "Business bank EFT (demo)", "bank", "demo-acc-bank");
  ps.run(newId(), companyId, "Petty cash (demo)", "cash", "demo-acc-petty");
  // Demo only: the real personally-paid mapping must come from the accountant.
  ps.run(newId(), companyId, "Paid personally (demo mapping)", "personal", "demo-acc-reimb");
  const tt = db.prepare("INSERT INTO tax_treatments (id, company_id, label, zoho_tax_id, inclusive, active) VALUES (?, ?, ?, ?, 1, 1)");
  tt.run(newId(), companyId, "Standard VAT, amount includes VAT (demo)", "demo-tax-std");
  tt.run(newId(), companyId, "Zero-rated (demo)", "demo-tax-zero");
  tt.run(newId(), companyId, "No VAT / not claimable (demo)", null);
  return true;
}

export async function addUser(
  db: DB,
  u: { email: string; name: string; password: string; memberships: Array<{ companyId: string; role: "member" | "admin" }> },
) {
  const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(u.email) as { id: string } | undefined;
  const id = existing?.id ?? newId();
  if (existing) {
    db.prepare("UPDATE users SET name = ?, password_hash = ? WHERE id = ?").run(u.name, await hashPassword(u.password), id);
  } else {
    db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)").run(id, u.email, u.name, await hashPassword(u.password), now());
  }
  for (const m of u.memberships) {
    db.prepare("INSERT INTO memberships (user_id, company_id, role) VALUES (?, ?, ?) ON CONFLICT(user_id, company_id) DO UPDATE SET role = excluded.role").run(id, m.companyId, m.role);
  }
  return id;
}
