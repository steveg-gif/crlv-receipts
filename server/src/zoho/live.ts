/**
 * Live Zoho Books API v3 client.
 *
 * UNVERIFIED: endpoint paths, field names and multipart field names follow
 * Zoho Books API v3 as known at build time, but could not be re-checked
 * against zoho.com from the build sandbox. Live posting stays disabled until
 * an admin completes the README verification checklist against a test org.
 */
import {
  type AttachmentFile,
  type BillInput,
  type BooksClient,
  type CreatedRecord,
  type ExpenseInput,
  type RecordKind,
  type ZohoAccount,
  type ZohoOrganization,
  type ZohoTax,
  type ZohoVendor,
  ZohoAuthError,
  ZohoRejectedError,
  ZohoUncertainError,
} from "./types.js";
import { booksWebHost } from "./oauth.js";

export interface TokenProvider {
  /** Returns a valid access token, refreshing if needed. `force` refreshes even if not expired. */
  accessToken(force?: boolean): Promise<string>;
  apiDomain: string;
  organizationId: string | null;
}

type Json = Record<string, unknown>;

export class LiveBooksClient implements BooksClient {
  readonly mode = "live" as const;
  constructor(
    private tokens: TokenProvider,
    private timeoutMs: number,
  ) {}

  private base() {
    return `${this.tokens.apiDomain.replace(/\/+$/, "")}/books/v3`;
  }

  private async request(
    method: "GET" | "POST",
    pathname: string,
    opts: { query?: Record<string, string>; json?: unknown; form?: FormData; org?: boolean } = {},
  ): Promise<Json> {
    const url = new URL(this.base() + pathname);
    if (opts.org !== false) {
      if (!this.tokens.organizationId) throw new ZohoRejectedError("No Zoho organisation selected for this company");
      url.searchParams.set("organization_id", this.tokens.organizationId);
    }
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);

    const send = async (token: string) => {
      const headers: Record<string, string> = { authorization: `Zoho-oauthtoken ${token}` };
      let body: BodyInit | undefined;
      if (opts.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(opts.json);
      } else if (opts.form) {
        body = opts.form;
      }
      try {
        return await fetch(url, { method, headers, body, signal: AbortSignal.timeout(this.timeoutMs) });
      } catch {
        // Timeout or network failure: for writes the outcome is unknown.
        throw new ZohoUncertainError(`No response from Zoho (${method} ${pathname})`);
      }
    };

    let res = await send(await this.tokens.accessToken());
    if (res.status === 401) {
      // Zoho rejected the token before processing; safe to refresh and resend once.
      res = await send(await this.tokens.accessToken(true));
      if (res.status === 401) throw new ZohoAuthError("Zoho rejected the credentials. An admin must reconnect Zoho.");
    }
    if (res.status === 429) throw new ZohoRejectedError("Zoho rate limit reached. Try again in a minute.", 429, 429);
    if (res.status >= 500) throw new ZohoUncertainError(`Zoho server error ${res.status} (${method} ${pathname})`);
    const json = (await res.json().catch(() => null)) as Json | null;
    if (!json) {
      if (method === "POST" && res.ok) throw new ZohoUncertainError("Zoho returned an unreadable response");
      throw new ZohoRejectedError(`Zoho returned HTTP ${res.status}`, undefined, res.status);
    }
    const code = json.code;
    if (!res.ok || (code !== undefined && code !== 0)) {
      const message = typeof json.message === "string" ? json.message : `HTTP ${res.status}`;
      if (res.status === 403) throw new ZohoAuthError(`Zoho denied access: ${message}`);
      throw new ZohoRejectedError(`Zoho: ${message}`, code as number | undefined, res.status);
    }
    return json;
  }

  private async listAll<T>(pathname: string, key: string, query: Record<string, string> = {}, max = 2000): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; out.length < max; page++) {
      const j = await this.request("GET", pathname, { query: { ...query, page: String(page), per_page: "200" } });
      const items = (j[key] as T[] | undefined) ?? [];
      out.push(...items);
      const ctx = j.page_context as { has_more_page?: boolean } | undefined;
      if (!ctx?.has_more_page || items.length === 0) break;
    }
    return out;
  }

  async listOrganizations(): Promise<ZohoOrganization[]> {
    const j = await this.request("GET", "/organizations", { org: false });
    return ((j.organizations as Json[] | undefined) ?? []).map((o) => ({
      organization_id: String(o.organization_id),
      name: String(o.name ?? ""),
    }));
  }

  async listAccounts(): Promise<ZohoAccount[]> {
    const rows = await this.listAll<Json>("/chartofaccounts", "chartofaccounts");
    return rows.map((a) => ({
      account_id: String(a.account_id),
      account_name: String(a.account_name ?? ""),
      account_type: String(a.account_type ?? ""),
      is_active: a.is_active !== false,
    }));
  }

  async listTaxes(): Promise<ZohoTax[]> {
    const j = await this.request("GET", "/settings/taxes");
    return ((j.taxes as Json[] | undefined) ?? []).map((t) => ({
      tax_id: String(t.tax_id),
      tax_name: String(t.tax_name ?? ""),
      tax_percentage: t.tax_percentage === undefined ? null : String(t.tax_percentage),
    }));
  }

  async listVendors(): Promise<ZohoVendor[]> {
    const rows = await this.listAll<Json>("/contacts", "contacts", { contact_type: "vendor" });
    return rows.map((c) => ({ contact_id: String(c.contact_id), contact_name: String(c.contact_name ?? "") }));
  }

  async createVendor(name: string): Promise<ZohoVendor> {
    const j = await this.request("POST", "/contacts", { json: { contact_name: name, contact_type: "vendor" } });
    const c = j.contact as Json;
    return { contact_id: String(c.contact_id), contact_name: String(c.contact_name ?? name) };
  }

  private lines(input: { lines: ExpenseInput["lines"] }, kind: RecordKind) {
    return input.lines.map((l) =>
      kind === "expense"
        ? { account_id: l.accountId, amount: Number(l.amount), description: l.description, ...(l.taxId ? { tax_id: l.taxId } : {}) }
        : { account_id: l.accountId, rate: Number(l.amount), quantity: 1, description: l.description, ...(l.taxId ? { tax_id: l.taxId } : {}) },
    );
  }

  private link(kind: RecordKind, id: string) {
    const host = booksWebHost(this.tokens.apiDomain);
    return host && this.tokens.organizationId ? `${host}/app/${this.tokens.organizationId}#/${kind === "expense" ? "expenses" : "bills"}/${id}` : null;
  }

  async createExpense(input: ExpenseInput): Promise<CreatedRecord> {
    const body = {
      date: input.date,
      paid_through_account_id: input.paidThroughAccountId,
      reference_number: input.referenceNumber ?? undefined,
      description: input.description,
      vendor_id: input.vendorId ?? undefined,
      is_inclusive_tax: input.isInclusiveTax,
      line_items: this.lines(input, "expense"),
    };
    const j = await this.request("POST", "/expenses", { json: body });
    const e = j.expense as Json | undefined;
    if (!e?.expense_id) throw new ZohoUncertainError("Zoho response did not include an expense id");
    const id = String(e.expense_id);
    return { id, number: (e.reference_number as string) ?? null, url: this.link("expense", id) };
  }

  async createBill(input: BillInput): Promise<CreatedRecord> {
    const body = {
      vendor_id: input.vendorId,
      bill_number: input.billNumber,
      date: input.date,
      due_date: input.dueDate,
      reference_number: input.referenceNumber ?? undefined,
      notes: input.notes,
      is_inclusive_tax: input.isInclusiveTax,
      line_items: this.lines(input, "bill"),
    };
    const j = await this.request("POST", "/bills", { json: body });
    const b = j.bill as Json | undefined;
    if (!b?.bill_id) throw new ZohoUncertainError("Zoho response did not include a bill id");
    const id = String(b.bill_id);
    return { id, number: (b.bill_number as string) ?? null, url: this.link("bill", id) };
  }

  async findByMarker(kind: RecordKind, q: { date: string; marker: string; reference: string | null }): Promise<CreatedRecord | null> {
    if (kind === "expense") {
      const rows = await this.listAll<Json>("/expenses", "expenses", { date: q.date }, 1000);
      const hit = rows.find((r) => String(r.description ?? "").includes(q.marker));
      return hit ? { id: String(hit.expense_id), number: (hit.reference_number as string) ?? null, url: this.link("expense", String(hit.expense_id)) } : null;
    }
    // Bills: search by bill number, then confirm the marker in the full record's notes.
    if (!q.reference) return null;
    const rows = await this.listAll<Json>("/bills", "bills", { bill_number: q.reference }, 200);
    for (const r of rows) {
      const full = await this.request("GET", `/bills/${encodeURIComponent(String(r.bill_id))}`);
      const bill = full.bill as Json | undefined;
      if (bill && String(bill.notes ?? "").includes(q.marker)) {
        return { id: String(bill.bill_id), number: (bill.bill_number as string) ?? null, url: this.link("bill", String(bill.bill_id)) };
      }
    }
    return null;
  }

  async attach(kind: RecordKind, recordId: string, file: AttachmentFile): Promise<void> {
    const form = new FormData();
    const field = kind === "expense" ? "receipt" : "attachment";
    form.append(field, new Blob([new Uint8Array(file.buf)], { type: file.mime }), file.filename);
    const p = kind === "expense" ? `/expenses/${encodeURIComponent(recordId)}/receipt` : `/bills/${encodeURIComponent(recordId)}/attachment`;
    await this.request("POST", p, { form });
  }
}
