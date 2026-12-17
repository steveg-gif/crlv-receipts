import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import type { FastifyInstance } from "fastify";
import { buildApp, type Services } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { migrate, openDb } from "../src/db/db.js";
import { DemoExtractor, type Extractor } from "../src/extraction/extractor.js";
import { addUser, ensureCompanies, seedDemoMappings } from "../src/seed.js";
import { createServices } from "../src/services.js";
import type { CompanyRow } from "../src/repo.js";
import {
  type AttachmentFile,
  type BillInput,
  type BooksClient,
  type CreatedRecord,
  type ExpenseInput,
  type RecordKind,
  ZohoUncertainError,
} from "../src/zoho/types.js";
import { DEMO_ACCOUNTS, DEMO_TAXES } from "../src/zoho/demo.js";

export const PASSWORD = "correct horse battery staple";

/** In-memory fake of Zoho Books with scriptable failures. */
export class FakeBooks implements BooksClient {
  readonly mode = "live" as const;
  records = new Map<string, { kind: RecordKind; input: ExpenseInput | BillInput; attachments: string[] }>();
  vendors: Array<{ contact_id: string; contact_name: string }> = [];
  createCalls = 0;
  attachCalls = 0;
  findCalls = 0;
  /** Queue of behaviours for the next create calls. */
  createPlan: Array<"ok" | "timeout_before" | "timeout_after" | "reject" | "auth"> = [];
  attachPlan: Array<"ok" | "fail"> = [];
  findPlan: Array<"ok" | "fail"> = [];
  delayMs = 0;
  private seq = 0;

  async listOrganizations() {
    return [{ organization_id: "org-1", name: "Test org" }];
  }
  async listAccounts() {
    return DEMO_ACCOUNTS;
  }
  async listTaxes() {
    return DEMO_TAXES;
  }
  async listVendors() {
    return this.vendors;
  }
  async createVendor(name: string) {
    const v = { contact_id: `V-${++this.seq}`, contact_name: name };
    this.vendors.push(v);
    return v;
  }
  private async create(kind: RecordKind, input: ExpenseInput | BillInput): Promise<CreatedRecord> {
    this.createCalls++;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const behaviour = this.createPlan.shift() ?? "ok";
    if (behaviour === "timeout_before") throw new ZohoUncertainError("timeout");
    if (behaviour === "reject") {
      const { ZohoRejectedError } = await import("../src/zoho/types.js");
      throw new ZohoRejectedError("Invalid account", 4001, 400);
    }
    if (behaviour === "auth") {
      const { ZohoAuthError } = await import("../src/zoho/types.js");
      throw new ZohoAuthError("Zoho token refresh failed (invalid_grant). Reconnect Zoho.");
    }
    const id = `${kind.toUpperCase()}-${++this.seq}`;
    this.records.set(id, { kind, input, attachments: [] });
    if (behaviour === "timeout_after") throw new ZohoUncertainError("timeout after create");
    return { id, number: id, url: `https://books.example/${id}` };
  }
  createExpense(input: ExpenseInput) {
    return this.create("expense", input);
  }
  createBill(input: BillInput) {
    return this.create("bill", input);
  }
  async findByMarker(kind: RecordKind, q: { marker: string }) {
    this.findCalls++;
    if ((this.findPlan.shift() ?? "ok") === "fail") throw new ZohoUncertainError("search timeout");
    for (const [id, r] of this.records) {
      const text = "description" in r.input ? r.input.description : r.input.notes;
      if (r.kind === kind && text.includes(q.marker)) return { id, number: id, url: `https://books.example/${id}` };
    }
    return null;
  }
  async attach(_kind: RecordKind, id: string, file: AttachmentFile) {
    this.attachCalls++;
    if ((this.attachPlan.shift() ?? "ok") === "fail") throw new ZohoUncertainError("upload failed");
    this.records.get(id)!.attachments.push(file.filename);
  }
}

export interface TestEnv {
  app: FastifyInstance;
  s: Services;
  companies: Record<string, CompanyRow>;
  fake: FakeBooks;
  dataDir: string;
  close: () => Promise<void>;
}

export async function makeEnv(opts: { useFake?: boolean; extractor?: Extractor } = {}): Promise<TestEnv> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "crlv-test-"));
  const cfg = loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir, EXTRACTION_MODE: "demo" } as NodeJS.ProcessEnv);
  const db = openDb(":memory:");
  migrate(db);
  const fake = new FakeBooks();
  const s = createServices(cfg, {
    db,
    extractor: opts.extractor ?? new DemoExtractor(),
    clientFor: opts.useFake === false ? undefined : () => fake,
    reconcileGraceMs: 0,
  });
  const ids = ensureCompanies(db);
  for (const id of Object.values(ids)) await seedDemoMappings(db, id);
  await addUser(db, { email: "alice@example.test", name: "Alice", password: PASSWORD, memberships: [{ companyId: ids.crlv!, role: "admin" }] });
  await addUser(db, { email: "bob@example.test", name: "Bob", password: PASSWORD, memberships: [{ companyId: ids.nationwide!, role: "member" }] });
  await addUser(db, {
    email: "carol@example.test",
    name: "Carol",
    password: PASSWORD,
    memberships: [
      { companyId: ids.crlv!, role: "member" },
      { companyId: ids.nationwide!, role: "member" },
    ],
  });
  const companies = Object.fromEntries(
    Object.entries(ids).map(([slug, id]) => [slug, db.prepare("SELECT * FROM companies WHERE id = ?").get(id) as CompanyRow]),
  );
  const app = await buildApp(s);
  return {
    app,
    s,
    companies,
    fake,
    dataDir,
    close: async () => {
      await app.close();
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Synthetic, clearly-labelled test image (never a real financial document). */
export async function fixtureImage(label = "TEST FIXTURE", format: "png" | "jpeg" = "png") {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800"><rect width="100%" height="100%" fill="white"/>
    <text x="30" y="80" font-size="36" font-family="sans-serif">SYNTHETIC TEST IMAGE</text>
    <text x="30" y="140" font-size="24" font-family="sans-serif">${label}</text></svg>`;
  const img = sharp(Buffer.from(svg));
  return format === "png" ? img.png().toBuffer() : img.jpeg().toBuffer();
}

export class Client {
  cookie = "";
  constructor(private app: FastifyInstance) {}
  async login(email: string, password = PASSWORD) {
    const r = await this.app.inject({ method: "POST", url: "/api/auth/login", headers: { "x-crlv": "1" }, payload: { email, password } });
    const set = r.headers["set-cookie"];
    const c = Array.isArray(set) ? set[0] : set;
    if (c) this.cookie = c.split(";")[0]!;
    return r;
  }
  req(method: "GET" | "POST" | "PUT", url: string, payload?: unknown, headers: Record<string, string> = {}) {
    return this.app.inject({ method, url, payload: payload as never, headers: { cookie: this.cookie, "x-crlv": "1", ...headers } });
  }
  get(url: string) {
    return this.req("GET", url);
  }
  post(url: string, payload?: unknown) {
    return this.req("POST", url, payload ?? {});
  }
  put(url: string, payload: unknown) {
    return this.req("PUT", url, payload);
  }
  async switchTo(companyId: string) {
    return this.post("/api/session/company", { companyId });
  }
  upload(url: string, file: Buffer, fields: Record<string, string> = {}, filename = "photo.png", mime = "image/png") {
    const boundary = "----crlvtest" + Math.random().toString(16).slice(2);
    const chunks: Buffer[] = [];
    for (const [k, v] of Object.entries(fields)) {
      chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    }
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`));
    chunks.push(file, Buffer.from(`\r\n--${boundary}--\r\n`));
    return this.app.inject({
      method: "POST",
      url,
      payload: Buffer.concat(chunks),
      headers: { cookie: this.cookie, "x-crlv": "1", "content-type": `multipart/form-data; boundary=${boundary}` },
    });
  }
}

/** Fill in the posting choices a user would make, using the company's real options. */
export async function completeForm(c: Client, draft: any, overrides: Record<string, unknown> = {}) {
  const opts = (await c.get("/api/options")).json();
  const card = opts.paymentSources.find((p: any) => p.kind === "card");
  const meals = opts.categories[0];
  const tax = opts.taxTreatments.find((t: any) => /Standard/.test(t.label));
  const noVat = opts.taxTreatments.find((t: any) => /No VAT/.test(t.label));
  const ackAll = Object.fromEntries((draft.review.flags as any[]).filter((f) => f.requiresAck).map((f) => [f.code, true]));
  const form = {
    ...draft.form,
    paymentStatus: "paid",
    paymentSourceId: card.id,
    categoryAccountId: meals.id,
    taxTreatmentId: tax.id,
    tipTaxTreatmentId: noVat.id,
    businessPurpose: "Client lunch",
    acknowledgements: ackAll,
    ...overrides,
  };
  const r = await c.put(`/api/drafts/${draft.id}`, { version: draft.version, form });
  let d = r.json();
  // Acknowledge any flags that appeared because of the choices (e.g. payment_unconfirmed).
  const pending = (d.review.flags as any[]).filter((f) => f.requiresAck && !d.form.acknowledgements[f.code]);
  if (pending.length && !("acknowledgements" in overrides)) {
    const acks = { ...d.form.acknowledgements, ...Object.fromEntries(pending.map((f) => [f.code, true])) };
    d = (await c.put(`/api/drafts/${draft.id}`, { version: d.version, form: { ...d.form, acknowledgements: acks } })).json();
  }
  return d;
}
