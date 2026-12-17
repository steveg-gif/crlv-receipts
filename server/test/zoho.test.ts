import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveBooksClient, type TokenProvider } from "../src/zoho/live.js";
import { booksWebHost, isTrustedAccountsServer, isTrustedApiDomain } from "../src/zoho/oauth.js";
import { ZohoAuthError, ZohoRejectedError, ZohoUncertainError } from "../src/zoho/types.js";

// These tests pin OUR assumptions about Zoho Books API v3. They do not prove
// Zoho behaves this way; see README "Zoho verification checklist".

function tokens(): TokenProvider & { refreshes: number } {
  const t = {
    refreshes: 0,
    apiDomain: "https://www.zohoapis.com",
    organizationId: "123456",
    accessToken: async (force?: boolean) => {
      if (force) t.refreshes++;
      return force ? "fresh-token" : "old-token";
    },
  };
  return t;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => vi.unstubAllGlobals());

describe("LiveBooksClient (fetch stubbed)", () => {
  it("creates an expense with org id, Zoho-oauthtoken header and line items", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return json(201, { code: 0, message: "created", expense: { expense_id: "E1", reference_number: "02086484" } });
    });
    const rec = await new LiveBooksClient(tokens(), 1000).createExpense({
      date: "2026-10-16",
      paidThroughAccountId: "PT1",
      referenceNumber: "02086484",
      description: "[RC-ABC] Client lunch",
      vendorId: null,
      isInclusiveTax: true,
      lines: [
        { accountId: "A1", amount: "228.40", taxId: "T15", description: "Bill" },
        { accountId: "A1", amount: "51.60", taxId: null, description: "Tip" },
      ],
    });
    expect(rec).toEqual({ id: "E1", number: "02086484", url: "https://books.zoho.com/app/123456#/expenses/E1" });
    const c = calls[0]!;
    expect(c.url).toBe("https://www.zohoapis.com/books/v3/expenses?organization_id=123456");
    expect((c.init.headers as Record<string, string>).authorization).toBe("Zoho-oauthtoken old-token");
    const body = JSON.parse(String(c.init.body));
    expect(body).toMatchObject({ date: "2026-10-16", paid_through_account_id: "PT1", is_inclusive_tax: true });
    expect(body.line_items).toEqual([
      { account_id: "A1", amount: 228.4, description: "Bill", tax_id: "T15" },
      { account_id: "A1", amount: 51.6, description: "Tip" },
    ]);
  });

  it("refreshes the token once on 401 and retries", async () => {
    const t = tokens();
    let n = 0;
    vi.stubGlobal("fetch", async (_u: URL, init: RequestInit) => {
      n++;
      const auth = (init.headers as Record<string, string>).authorization;
      return auth?.endsWith("old-token") ? json(401, { code: 57, message: "unauthorised" }) : json(200, { code: 0, taxes: [] });
    });
    await new LiveBooksClient(t, 1000).listTaxes();
    expect(n).toBe(2);
    expect(t.refreshes).toBe(1);
  });

  it("classifies failures: 401 twice → auth, 4xx/code≠0 → rejected, 5xx/timeout → uncertain", async () => {
    const c = new LiveBooksClient(tokens(), 1000);
    const input = { date: "2026-01-01", paidThroughAccountId: "p", referenceNumber: null, description: "d", vendorId: null, isInclusiveTax: true, lines: [] };
    vi.stubGlobal("fetch", async () => json(401, { code: 57 }));
    await expect(c.createExpense(input)).rejects.toBeInstanceOf(ZohoAuthError);
    vi.stubGlobal("fetch", async () => json(400, { code: 4001, message: "Invalid account" }));
    await expect(c.createExpense(input)).rejects.toBeInstanceOf(ZohoRejectedError);
    vi.stubGlobal("fetch", async () => json(200, { code: 1002, message: "Something" }));
    await expect(c.createExpense(input)).rejects.toBeInstanceOf(ZohoRejectedError);
    vi.stubGlobal("fetch", async () => json(503, {}));
    await expect(c.createExpense(input)).rejects.toBeInstanceOf(ZohoUncertainError);
    vi.stubGlobal("fetch", async () => {
      throw new DOMException("timeout", "TimeoutError");
    });
    await expect(c.createExpense(input)).rejects.toBeInstanceOf(ZohoUncertainError);
    vi.stubGlobal("fetch", async () => json(201, { code: 0, message: "ok" })); // no id returned
    await expect(c.createExpense(input)).rejects.toBeInstanceOf(ZohoUncertainError);
  });

  it("attaches receipts with the expected multipart field names", async () => {
    const seen: Array<{ url: string; field: string[] }> = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), field: [...(init.body as FormData).keys()] });
      return json(200, { code: 0 });
    });
    const c = new LiveBooksClient(tokens(), 1000);
    const file = { buf: Buffer.from("x"), filename: "r.jpg", mime: "image/jpeg" };
    await c.attach("expense", "E1", file);
    await c.attach("bill", "B1", file);
    expect(seen[0]).toEqual({ url: "https://www.zohoapis.com/books/v3/expenses/E1/receipt?organization_id=123456", field: ["receipt"] });
    expect(seen[1]).toEqual({ url: "https://www.zohoapis.com/books/v3/bills/B1/attachment?organization_id=123456", field: ["attachment"] });
  });

  it("finds an expense by its marker across pages", async () => {
    vi.stubGlobal("fetch", async (url: URL) => {
      const page = new URL(url).searchParams.get("page");
      return page === "1"
        ? json(200, { code: 0, expenses: [{ expense_id: "X", description: "other" }], page_context: { has_more_page: true } })
        : json(200, { code: 0, expenses: [{ expense_id: "E9", description: "[RC-ABC] lunch" }], page_context: { has_more_page: false } });
    });
    const r = await new LiveBooksClient(tokens(), 1000).findByMarker("expense", { date: "2026-10-16", marker: "RC-ABC", reference: null });
    expect(r?.id).toBe("E9");
  });
});

describe("OAuth host validation", () => {
  it("only trusts Zoho-owned data-centre hosts from redirects and token responses", () => {
    for (const ok of ["https://accounts.zoho.com", "https://accounts.zoho.eu", "https://accounts.zoho.in", "https://accounts.zoho.com.au", "https://accounts.zohocloud.ca"]) {
      expect(isTrustedAccountsServer(ok), ok).toBe(true);
    }
    for (const bad of ["http://accounts.zoho.com", "https://accounts.zoho.com.evil.io", "https://evil.com", "https://accounts-zoho.com"]) {
      expect(isTrustedAccountsServer(bad), bad).toBe(false);
    }
    expect(isTrustedApiDomain("https://www.zohoapis.eu")).toBe(true);
    expect(isTrustedApiDomain("https://www.zohoapis.eu.attacker.net")).toBe(false);
    expect(booksWebHost("https://www.zohoapis.com.au")).toBe("https://books.zoho.com.au");
  });
});
