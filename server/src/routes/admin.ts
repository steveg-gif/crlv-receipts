import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Services } from "../app.js";
import { requireAdmin, requireAuth } from "../auth/session.js";
import { now } from "../db/db.js";
import { audit } from "../lib/audit.js";
import { newId, randomToken, sha256 } from "../lib/crypto.js";
import { HttpError, badRequest, conflict } from "../lib/errors.js";
import { getOptions, membership, syncReferenceData } from "../repo.js";
import { authorizeUrl, exchangeCode, isTrustedAccountsServer } from "../zoho/oauth.js";
import { isZohoError } from "../zoho/types.js";

const CategoryList = z.array(z.object({ accountId: z.string().max(64), name: z.string().min(1).max(100), active: z.boolean() })).max(200);
const PaymentSourceList = z
  .array(
    z.object({
      id: z.string().max(64).optional(),
      nickname: z.string().min(1).max(60),
      kind: z.enum(["card", "bank", "cash", "personal"]),
      accountId: z.string().max(64),
      active: z.boolean(),
    }),
  )
  .max(50);
const TaxTreatmentList = z
  .array(
    z.object({
      id: z.string().max(64).optional(),
      label: z.string().min(1).max(80),
      zohoTaxId: z.string().max(64).nullable(),
      inclusive: z.boolean(),
      active: z.boolean(),
    }),
  )
  .max(50);

const CARD_NUMBER = /\d[\d\s-]{11,}\d/; // refuse anything that looks like a full card/account number

export async function adminRoutes(app: FastifyInstance, s: Services) {
  const setup = (companyId: string) => {
    const company = s.db.prepare("SELECT posting_mode FROM companies WHERE id = ?").get(companyId) as { posting_mode: string };
    const accounts = s.db.prepare("SELECT account_id, name, account_type, is_active FROM zoho_accounts WHERE company_id = ? ORDER BY account_type, name").all(companyId);
    const taxes = s.db.prepare("SELECT tax_id, name, percentage FROM zoho_taxes WHERE company_id = ? ORDER BY name").all(companyId);
    const categories = s.db.prepare("SELECT account_id AS accountId, name, active FROM expense_categories WHERE company_id = ? ORDER BY name").all(companyId);
    const paymentSources = s.db.prepare("SELECT id, nickname, kind, account_id AS accountId, active FROM payment_sources WHERE company_id = ? ORDER BY nickname").all(companyId);
    const taxTreatments = s.db.prepare("SELECT id, label, zoho_tax_id AS zohoTaxId, inclusive, active FROM tax_treatments WHERE company_id = ? ORDER BY label").all(companyId);
    const options = getOptions(s.db, companyId);
    const conn = s.zoho.status(companyId);
    const liveBlockers: string[] = [];
    if (!s.cfg.zohoConfigured) liveBlockers.push("Server Zoho OAuth settings are missing (ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REDIRECT_URI, TOKEN_ENCRYPTION_KEY).");
    if (conn.status !== "connected") liveBlockers.push("Connect this company to Zoho.");
    if (!conn.organizationId) liveBlockers.push("Select the Zoho organisation.");
    const demoIds = s.db
      .prepare(
        `SELECT 1 FROM zoho_accounts WHERE company_id = ? AND account_id LIKE 'demo-%'
         UNION SELECT 1 FROM expense_categories WHERE company_id = ? AND active = 1 AND account_id LIKE 'demo-%'
         UNION SELECT 1 FROM payment_sources WHERE company_id = ? AND active = 1 AND account_id LIKE 'demo-%'`,
      )
      .get(companyId, companyId, companyId);
    if (demoIds) liveBlockers.push("Sync from Zoho and replace all demo mappings with real accounts.");
    if (options.issues.length) liveBlockers.push(...options.issues);
    if (!options.categories.length) liveBlockers.push("Add at least one expense category.");
    if (!options.paymentSources.some((p) => p.kind !== "personal")) liveBlockers.push("Add at least one business payment source.");
    return {
      postingMode: company.posting_mode,
      zohoConfigured: s.cfg.zohoConfigured,
      connection: conn,
      accounts,
      taxes,
      categories,
      paymentSources,
      taxTreatments,
      issues: options.issues,
      syncedAt: options.syncedAt,
      liveBlockers,
    };
  };

  app.get("/api/admin/setup", async (req) => {
    const { company } = requireAdmin(s.db, req);
    return setup(company.id);
  });

  app.post("/api/admin/zoho/connect", async (req) => {
    const { auth, company } = requireAdmin(s.db, req);
    if (!s.cfg.zohoConfigured) throw badRequest("Zoho OAuth is not configured on the server. See README → Zoho setup.");
    const state = randomToken(24);
    s.db.prepare("DELETE FROM oauth_states WHERE expires_at < ?").run(now());
    s.db.prepare("INSERT INTO oauth_states (state_hash, company_id, user_id, expires_at) VALUES (?, ?, ?, ?)").run(sha256(state), company.id, auth.userId, new Date(Date.now() + 10 * 60_000).toISOString());
    audit(s.db, { companyId: company.id, userId: auth.userId, type: "zoho_connect_started" });
    return { url: authorizeUrl(s.cfg, state) };
  });

  // OAuth redirect target. Query string is never logged (see app.ts serializer).
  app.get<{ Querystring: Record<string, string | undefined> }>("/api/zoho/callback", async (req, reply) => {
    const back = (q: string) => reply.redirect(`/#/admin?zoho=${encodeURIComponent(q)}`);
    const auth = requireAuth(req);
    const q = req.query;
    if (q.error) return back("denied");
    const row = q.state
      ? (s.db.prepare("SELECT company_id, user_id, expires_at FROM oauth_states WHERE state_hash = ?").get(sha256(q.state)) as
          | { company_id: string; user_id: string; expires_at: string }
          | undefined)
      : undefined;
    if (q.state) s.db.prepare("DELETE FROM oauth_states WHERE state_hash = ?").run(sha256(q.state));
    if (!row || row.expires_at < now() || row.user_id !== auth.userId) return back("invalid_state");
    if (membership(s.db, auth.userId, row.company_id)?.role !== "admin") return back("forbidden");
    // Multi-DC: Zoho tells us which accounts server holds this user's data.
    const accountsServer = q["accounts-server"] ?? s.cfg.ZOHO_ACCOUNTS_URL;
    if (!isTrustedAccountsServer(accountsServer) || !q.code) return back("invalid_response");
    try {
      const tokens = await exchangeCode(s.cfg, accountsServer, q.code);
      s.zoho.saveTokens(row.company_id, auth.userId, accountsServer, tokens);
      const orgs = await s.zoho.liveClient(row.company_id).listOrganizations();
      if (orgs.length === 1) s.zoho.setOrganization(row.company_id, orgs[0]!.organization_id, orgs[0]!.name);
      audit(s.db, { companyId: row.company_id, userId: auth.userId, type: "zoho_connected", detail: { location: q.location ?? null, organisations: orgs.length } });
      return back(orgs.length === 1 ? "connected" : "choose_org");
    } catch (e) {
      audit(s.db, { companyId: row.company_id, userId: auth.userId, type: "zoho_connect_failed", detail: { error: isZohoError(e) ? e.message : "unexpected" } });
      return back("failed");
    }
  });

  app.get("/api/admin/zoho/organizations", async (req) => {
    const { company } = requireAdmin(s.db, req);
    return s.zoho.liveClient(company.id).listOrganizations();
  });

  app.post("/api/admin/zoho/organization", async (req) => {
    const { auth, company } = requireAdmin(s.db, req);
    const { organizationId } = z.object({ organizationId: z.string().max(64) }).parse(req.body);
    const orgs = await s.zoho.liveClient(company.id).listOrganizations();
    const org = orgs.find((o) => o.organization_id === organizationId);
    if (!org) throw badRequest("That organisation is not available to the connected Zoho user.");
    try {
      s.zoho.setOrganization(company.id, org.organization_id, org.name);
    } catch (e) {
      throw conflict("org_in_use", isZohoError(e) ? e.message : "Could not select organisation.");
    }
    // Mappings from a previous org are not valid any more.
    s.db.prepare("UPDATE companies SET posting_mode = 'demo' WHERE id = ?").run(company.id);
    audit(s.db, { companyId: company.id, userId: auth.userId, type: "zoho_org_selected", detail: { organizationId } });
    return setup(company.id);
  });

  app.post("/api/admin/zoho/disconnect", async (req) => {
    const { auth, company } = requireAdmin(s.db, req);
    s.zoho.disconnect(company.id);
    s.db.prepare("UPDATE companies SET posting_mode = 'demo' WHERE id = ?").run(company.id);
    audit(s.db, { companyId: company.id, userId: auth.userId, type: "zoho_disconnected" });
    return setup(company.id);
  });

  app.post("/api/admin/sync", async (req) => {
    const { auth, company } = requireAdmin(s.db, req);
    try {
      const r = await syncReferenceData(s.db, company.id, s.zoho.syncClient(company.id));
      audit(s.db, { companyId: company.id, userId: auth.userId, type: "zoho_synced", detail: r });
      return { result: r, setup: setup(company.id) };
    } catch (e) {
      if (isZohoError(e)) throw new HttpError(502, "zoho_error", e.message);
      throw e;
    }
  });

  app.put("/api/admin/categories", async (req) => {
    const { auth, company } = requireAdmin(s.db, req);
    const list = CategoryList.parse(req.body);
    const valid = new Set((s.db.prepare("SELECT account_id FROM zoho_accounts WHERE company_id = ?").all(company.id) as Array<{ account_id: string }>).map((r) => r.account_id));
    for (const c of list) if (!valid.has(c.accountId)) throw badRequest(`Account ${c.accountId} is not in ${company.name}'s synced Zoho chart of accounts.`);
    s.db.transaction(() => {
      s.db.prepare("UPDATE expense_categories SET active = 0 WHERE company_id = ?").run(company.id);
      const up = s.db.prepare(
        `INSERT INTO expense_categories (id, company_id, account_id, name, active) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(company_id, account_id) DO UPDATE SET name = excluded.name, active = excluded.active`,
      );
      for (const c of list) up.run(newId(), company.id, c.accountId, c.name, c.active ? 1 : 0);
    })();
    audit(s.db, { companyId: company.id, userId: auth.userId, type: "mapping_categories_saved", detail: { count: list.length } });
    return setup(company.id);
  });

  app.put("/api/admin/payment-sources", async (req) => {
    const { auth, company } = requireAdmin(s.db, req);
    const list = PaymentSourceList.parse(req.body);
    const valid = new Set((s.db.prepare("SELECT account_id FROM zoho_accounts WHERE company_id = ?").all(company.id) as Array<{ account_id: string }>).map((r) => r.account_id));
    for (const p of list) {
      if (CARD_NUMBER.test(p.nickname)) throw badRequest("Use a nickname such as “Business debit card”. Never enter card or account numbers.");
      if (!valid.has(p.accountId)) throw badRequest(`Account ${p.accountId} is not in ${company.name}'s synced Zoho chart of accounts.`);
    }
    s.db.transaction(() => {
      s.db.prepare("UPDATE payment_sources SET active = 0 WHERE company_id = ?").run(company.id);
      for (const p of list) {
        const exists = p.id && s.db.prepare("SELECT 1 FROM payment_sources WHERE id = ? AND company_id = ?").get(p.id, company.id);
        if (exists) s.db.prepare("UPDATE payment_sources SET nickname = ?, kind = ?, account_id = ?, active = ? WHERE id = ?").run(p.nickname, p.kind, p.accountId, p.active ? 1 : 0, p.id);
        else s.db.prepare("INSERT INTO payment_sources (id, company_id, nickname, kind, account_id, active) VALUES (?, ?, ?, ?, ?, ?)").run(newId(), company.id, p.nickname, p.kind, p.accountId, p.active ? 1 : 0);
      }
    })();
    audit(s.db, { companyId: company.id, userId: auth.userId, type: "mapping_payment_sources_saved", detail: { count: list.length } });
    return setup(company.id);
  });

  app.put("/api/admin/tax-treatments", async (req) => {
    const { auth, company } = requireAdmin(s.db, req);
    const list = TaxTreatmentList.parse(req.body);
    const valid = new Set((s.db.prepare("SELECT tax_id FROM zoho_taxes WHERE company_id = ?").all(company.id) as Array<{ tax_id: string }>).map((r) => r.tax_id));
    for (const t of list) if (t.zohoTaxId && !valid.has(t.zohoTaxId)) throw badRequest(`Tax ${t.zohoTaxId} is not in ${company.name}'s synced Zoho taxes.`);
    s.db.transaction(() => {
      s.db.prepare("UPDATE tax_treatments SET active = 0 WHERE company_id = ?").run(company.id);
      for (const t of list) {
        const exists = t.id && s.db.prepare("SELECT 1 FROM tax_treatments WHERE id = ? AND company_id = ?").get(t.id, company.id);
        if (exists) s.db.prepare("UPDATE tax_treatments SET label = ?, zoho_tax_id = ?, inclusive = ?, active = ? WHERE id = ?").run(t.label, t.zohoTaxId, t.inclusive ? 1 : 0, t.active ? 1 : 0, t.id);
        else s.db.prepare("INSERT INTO tax_treatments (id, company_id, label, zoho_tax_id, inclusive, active) VALUES (?, ?, ?, ?, ?, ?)").run(newId(), company.id, t.label, t.zohoTaxId, t.inclusive ? 1 : 0, t.active ? 1 : 0);
      }
    })();
    audit(s.db, { companyId: company.id, userId: auth.userId, type: "mapping_tax_treatments_saved", detail: { count: list.length } });
    return setup(company.id);
  });

  app.post("/api/admin/posting-mode", async (req) => {
    const { auth, company } = requireAdmin(s.db, req);
    const { mode, confirm } = z.object({ mode: z.enum(["demo", "live"]), confirm: z.string().optional() }).parse(req.body);
    if (mode === "live") {
      const st = setup(company.id);
      if (st.liveBlockers.length) throw new HttpError(422, "not_ready", "Live posting is not ready.", { blockers: st.liveBlockers });
      if (confirm !== company.name) throw badRequest(`Type the company name (${company.name}) to confirm live posting.`);
    }
    s.db.prepare("UPDATE companies SET posting_mode = ? WHERE id = ?").run(mode, company.id);
    audit(s.db, { companyId: company.id, userId: auth.userId, type: "posting_mode_changed", detail: { mode } });
    return setup(company.id);
  });

}
