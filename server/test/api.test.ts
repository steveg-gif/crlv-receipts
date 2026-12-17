import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, completeForm, fixtureImage, makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
beforeEach(async () => {
  env = await makeEnv();
});
afterEach(async () => {
  await env.close();
});

async function capture(c: Client, fixture = "spur-slip", label = String(Math.random())) {
  const r = await c.upload("/api/drafts", await fixtureImage(label), { demoFixture: fixture });
  expect(r.statusCode, r.body).toBe(201);
  return r.json();
}

describe("authentication", () => {
  it("rejects unauthenticated access and bad passwords", async () => {
    const c = new Client(env.app);
    expect((await c.get("/api/me")).statusCode).toBe(401);
    expect((await c.get("/api/drafts")).statusCode).toBe(401);
    expect((await c.login("alice@example.test", "wrong")).statusCode).toBe(401);
    expect((await c.login("nobody@example.test", "wrong")).statusCode).toBe(401);
  });

  it("requires the CSRF header on state-changing requests", async () => {
    const c = new Client(env.app);
    await c.login("alice@example.test");
    const r = await env.app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: c.cookie } });
    expect(r.statusCode).toBe(403);
  });

  it("auto-selects the only company, and requires a choice when there are several", async () => {
    const alice = new Client(env.app);
    await alice.login("alice@example.test");
    expect((await alice.get("/api/me")).json().activeCompany.slug).toBe("crlv");
    const carol = new Client(env.app);
    await carol.login("carol@example.test");
    expect((await carol.get("/api/me")).json().activeCompany).toBeNull();
    expect((await carol.get("/api/drafts")).statusCode).toBe(409);
  });
});

describe("company access isolation", () => {
  it("never lets a non-member switch to, read, extract, see images of, or submit another company's drafts", async () => {
    const alice = new Client(env.app);
    await alice.login("alice@example.test");
    const draft = await capture(alice);

    const bob = new Client(env.app); // Nationwide only
    await bob.login("bob@example.test");
    expect((await bob.switchTo(env.companies.crlv!.id)).statusCode).toBe(403);
    for (const [method, url] of [
      ["GET", `/api/drafts/${draft.id}`],
      ["POST", `/api/drafts/${draft.id}/extract`],
      ["POST", `/api/drafts/${draft.id}/submit`],
      ["POST", `/api/drafts/${draft.id}/discard`],
      ["GET", `/api/images/${draft.image.id}`],
      ["GET", `/api/images/${draft.image.id}?variant=original`],
    ] as const) {
      const r = await bob.req(method, url, method === "POST" ? {} : undefined);
      expect(r.statusCode, `${method} ${url}`).toBe(404);
    }
    expect((await bob.put(`/api/drafts/${draft.id}`, { version: draft.version, form: draft.form })).statusCode).toBe(404);
    expect((await bob.get("/api/drafts?scope=all")).json()).toEqual([]);
    expect((await bob.get("/api/history")).json()).toEqual([]);
  });

  it("ignores company ids supplied by the browser", async () => {
    const bob = new Client(env.app);
    await bob.login("bob@example.test");
    const r = await bob.upload("/api/drafts", await fixtureImage("x"), { demoFixture: "spur-slip", companyId: env.companies.crlv!.id });
    expect(r.statusCode).toBe(201);
    expect(r.json().companyId).toBe(env.companies.nationwide!.id);
  });

  it("only admins can change Zoho setup", async () => {
    const carol = new Client(env.app);
    await carol.login("carol@example.test");
    await carol.switchTo(env.companies.crlv!.id);
    expect((await carol.get("/api/admin/setup")).statusCode).toBe(403);
    expect((await carol.post("/api/admin/posting-mode", { mode: "live" })).statusCode).toBe(403);
    const alice = new Client(env.app);
    await alice.login("alice@example.test");
    expect((await alice.get("/api/admin/setup")).statusCode).toBe(200);
  });

  it("switching company hides the other company's drafts and mappings and blocks cross-company submission", async () => {
    const carol = new Client(env.app);
    await carol.login("carol@example.test");
    await carol.switchTo(env.companies.crlv!.id);
    const crlvDraft = await completeForm(carol, await capture(carol));
    const crlvOptions = (await carol.get("/api/options")).json();

    await carol.switchTo(env.companies.nationwide!.id);
    const open = await carol.get(`/api/drafts/${crlvDraft.id}`);
    expect(open.statusCode).toBe(409);
    expect(open.json()).toMatchObject({ error: "other_company", companyName: "CRLV" });
    expect((await carol.post(`/api/drafts/${crlvDraft.id}/submit`)).statusCode).toBe(409);
    expect((await carol.get("/api/drafts")).json()).toEqual([]);
    const nwOptions = (await carol.get("/api/options")).json();
    const ids = (o: any) => o.paymentSources.map((p: any) => p.id);
    expect(ids(nwOptions).some((id: string) => ids(crlvOptions).includes(id))).toBe(false);

    // A CRLV payment source id smuggled into a Nationwide draft is rejected.
    const nwDraft = await capture(carol, "spur-slip");
    const done = await completeForm(carol, nwDraft, { paymentSourceId: crlvDraft.form.paymentSourceId });
    expect(done.review.ready).toBe(false);
    expect(done.review.blockers.join(" ")).toMatch(/payment source is not configured for Nationwide/);
    expect((await carol.post(`/api/drafts/${nwDraft.id}/submit`)).statusCode).toBe(422);
  });
});

describe("capture, review and drafts", () => {
  it("rejects non-image uploads by content, not filename", async () => {
    const c = new Client(env.app);
    await c.login("alice@example.test");
    const r = await c.upload("/api/drafts", Buffer.from("%PDF-1.4 not an image"), {}, "receipt.png", "image/png");
    expect(r.statusCode).toBe(400);
    const gif = Buffer.from("R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==", "base64");
    expect((await c.upload("/api/drafts", gif, {}, "x.jpg", "image/jpeg")).json().message).toMatch(/Unsupported/);
  });

  it("accepts JPEG, keeps the original bytes and serves an upright preview", async () => {
    const c = new Client(env.app);
    await c.login("alice@example.test");
    const jpg = await fixtureImage("jpeg", "jpeg");
    const r = await c.upload("/api/drafts", jpg, { demoFixture: "blank" }, "a.jpg", "image/jpeg");
    expect(r.statusCode).toBe(201);
    const orig = await c.get(`/api/images/${r.json().image.id}?variant=original`);
    expect(Buffer.compare(orig.rawPayload, jpg)).toBe(0);
    expect(orig.headers["content-type"]).toBe("image/jpeg");
  });

  it("saves a draft with the photo when extraction fails, and can retry without re-photographing", async () => {
    const c = new Client(env.app);
    await c.login("alice@example.test");
    const d = await capture(c, "fail");
    expect(d.status).toBe("extraction_failed");
    expect(d.extractionError).toMatch(/photo is saved/);
    expect(d.editable).toBe(true);
    const retried = (await c.post(`/api/drafts/${d.id}/extract`, { demoFixture: "pmh-invoice" })).json();
    expect(retried.status).toBe("needs_review");
    expect(retried.form.reference).toBe("INV-007299");
    expect(retried.image.id).toBe(d.image.id);
  });

  it("preserves corrections, uses optimistic versioning, and audits edited field names only", async () => {
    const c = new Client(env.app);
    await c.login("alice@example.test");
    const d = await capture(c);
    const r1 = await c.put(`/api/drafts/${d.id}`, { version: d.version, form: { ...d.form, reference: "02086485", businessPurpose: "Team lunch" } });
    expect(r1.statusCode).toBe(200);
    const stale = await c.put(`/api/drafts/${d.id}`, { version: d.version, form: { ...d.form, reference: "zzz" } });
    expect(stale.statusCode).toBe(409);
    const fresh = (await c.get(`/api/drafts/${d.id}`)).json();
    expect(fresh.form.reference).toBe("02086485");
    expect(fresh.form.businessPurpose).toBe("Team lunch");
    const ev = env.s.db.prepare("SELECT detail FROM audit_events WHERE type = 'draft_edited'").get() as { detail: string };
    expect(JSON.parse(ev.detail)).toEqual({ fields: ["reference", "businessPurpose"] });
  });

  it("warns on a repeated upload of the same photo in the same company", async () => {
    const c = new Client(env.app);
    await c.login("alice@example.test");
    const img = await fixtureImage("same");
    expect((await c.upload("/api/drafts", img, { demoFixture: "spur-slip" })).statusCode).toBe(201);
    const again = await c.upload("/api/drafts", img, { demoFixture: "spur-slip" });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe("duplicate_image");
    const forced = await c.upload("/api/drafts", img, { demoFixture: "spur-slip", force: "1" });
    expect(forced.statusCode).toBe(201);
    expect(forced.json().review.flags.map((f: any) => f.code)).toContain("possible_duplicate");
  });

  it("flags a likely duplicate by supplier/reference even with a different photo", async () => {
    const c = new Client(env.app);
    await c.login("alice@example.test");
    await capture(c, "pmh-invoice", "photo-1");
    const second = await capture(c, "pmh-invoice", "photo-2");
    const dup = second.review.flags.find((f: any) => f.code === "possible_duplicate");
    expect(dup.message).toMatch(/same supplier and reference INV-007299/);
  });

  it("remembers confirmed supplier category per company only", async () => {
    const carol = new Client(env.app);
    await carol.login("carol@example.test");
    await carol.switchTo(env.companies.crlv!.id);
    const opts = (await carol.get("/api/options")).json();
    const travel = opts.categories.find((x: any) => /Travel/.test(x.name));
    const d = await completeForm(carol, await capture(carol, "spur-slip", "a"), { categoryAccountId: travel.id });
    expect((await carol.post(`/api/drafts/${d.id}/submit`)).json().draft.status).toBe("submitted");
    const next = await capture(carol, "spur-slip", "b");
    expect(next.form.categoryAccountId).toBe(travel.id);
    await carol.switchTo(env.companies.nationwide!.id);
    const nw = await capture(carol, "spur-slip", "c");
    expect(nw.form.categoryAccountId).toBeNull();
  });
});

describe("submission & recovery (fake Zoho)", () => {
  async function ready(fixture = "spur-slip") {
    const c = new Client(env.app);
    await c.login("alice@example.test");
    const d = await completeForm(c, await capture(c, fixture));
    expect(d.review.blockers).toEqual([]);
    return { c, d };
  }

  it("submits an expense with the image attached and records history", async () => {
    const { c, d } = await ready();
    const r = (await c.post(`/api/drafts/${d.id}/submit`)).json();
    expect(r.draft.status).toBe("submitted");
    expect(r.draft.submission).toMatchObject({ state: "complete", attachmentStatus: "attached", workflow: "expense" });
    const rec = env.fake.records.get(r.draft.submission.recordId)!;
    expect(rec.attachments).toHaveLength(1);
    expect((rec.input as any).description).toContain(r.draft.submission.marker);
    expect((rec.input as any).lines[0].amount).toBe("228.40");
    const hist = (await c.get("/api/history")).json();
    expect(hist[0]).toMatchObject({ recordId: r.draft.submission.recordId, url: expect.stringContaining("books.example") });
  });

  it("double tap / parallel submits create exactly one record", async () => {
    const { c, d } = await ready();
    env.fake.delayMs = 50;
    const [a, b] = await Promise.all([c.post(`/api/drafts/${d.id}/submit`), c.post(`/api/drafts/${d.id}/submit`)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect(env.fake.createCalls).toBe(1);
    const again = (await c.post(`/api/drafts/${d.id}/submit`)).json();
    expect(again.message).toBe("Already submitted.");
    expect(env.fake.createCalls).toBe(1);
  });

  it("timeout after Zoho created the record: reconciles by marker and never creates twice", async () => {
    const { c, d } = await ready();
    env.fake.createPlan = ["timeout_after"];
    const first = (await c.post(`/api/drafts/${d.id}/submit`)).json();
    expect(first.draft.status).toBe("submit_uncertain");
    expect(first.message).toMatch(/cannot tell yet/);
    expect(first.draft.editable).toBe(false); // edits locked while a record may exist
    const second = (await c.post(`/api/drafts/${d.id}/submit`)).json();
    expect(second.draft.status).toBe("submitted");
    expect(env.fake.createCalls).toBe(1);
    expect(env.fake.records.size).toBe(1);
  });

  it("timeout before creation: reconcile finds nothing, then creates once", async () => {
    const { c, d } = await ready();
    env.fake.createPlan = ["timeout_before"];
    expect((await c.post(`/api/drafts/${d.id}/submit`)).json().draft.status).toBe("submit_uncertain");
    expect((await c.post(`/api/drafts/${d.id}/submit`)).json().draft.status).toBe("submitted");
    expect(env.fake.createCalls).toBe(2);
    expect(env.fake.records.size).toBe(1);
  });

  it("will not re-create inside the reconcile grace period", async () => {
    env.s.reconcileGraceMs = 60_000;
    const { c, d } = await ready();
    env.fake.createPlan = ["timeout_before"];
    await c.post(`/api/drafts/${d.id}/submit`);
    const r = (await c.post(`/api/drafts/${d.id}/submit`)).json();
    expect(r.draft.status).toBe("submit_uncertain");
    expect(r.message).toMatch(/wait a minute/);
    expect(env.fake.createCalls).toBe(1);
  });

  it("if reconciliation itself fails, stays uncertain and does not create", async () => {
    const { c, d } = await ready();
    env.fake.createPlan = ["timeout_before"];
    await c.post(`/api/drafts/${d.id}/submit`);
    env.fake.findPlan = ["fail"];
    const r = (await c.post(`/api/drafts/${d.id}/submit`)).json();
    expect(r.draft.status).toBe("submit_uncertain");
    expect(env.fake.createCalls).toBe(1);
  });

  it("attachment failure is a partial result; retry only re-attaches to the same record", async () => {
    const { c, d } = await ready();
    env.fake.attachPlan = ["fail"];
    const first = (await c.post(`/api/drafts/${d.id}/submit`)).json();
    expect(first.draft.status).toBe("partial");
    expect(first.draft.submission).toMatchObject({ state: "attach_failed", attachmentStatus: "failed" });
    expect(first.message).toMatch(/will not be created again/);
    const recordId = first.draft.submission.recordId;
    const second = (await c.post(`/api/drafts/${d.id}/submit`)).json();
    expect(second.draft.status).toBe("submitted");
    expect(second.draft.submission.recordId).toBe(recordId);
    expect(env.fake.createCalls).toBe(1);
    expect(env.fake.records.get(recordId)!.attachments).toHaveLength(1);
  });

  it("expired credentials: nothing created, draft kept editable, clear message", async () => {
    const { c, d } = await ready();
    env.fake.createPlan = ["auth"];
    const r = (await c.post(`/api/drafts/${d.id}/submit`)).json();
    expect(r.draft.status).toBe("submit_failed");
    expect(r.draft.editable).toBe(true);
    expect(r.message).toMatch(/reconnect Zoho/);
    expect(env.fake.records.size).toBe(0);
    // After fixing credentials, the same draft submits without re-capture.
    expect((await c.post(`/api/drafts/${d.id}/submit`)).json().draft.status).toBe("submitted");
  });

  it("Zoho validation rejection keeps the corrected draft and allows resubmission", async () => {
    const { c, d } = await ready();
    env.fake.createPlan = ["reject"];
    const r = (await c.post(`/api/drafts/${d.id}/submit`)).json();
    expect(r.draft.status).toBe("submit_failed");
    expect(r.message).toMatch(/Nothing was created/);
    const edited = (await c.put(`/api/drafts/${d.id}`, { version: r.draft.version, form: { ...r.draft.form, businessPurpose: "Fixed" } })).json();
    const ok = (await c.post(`/api/drafts/${d.id}/submit`)).json();
    expect(ok.draft.status).toBe("submitted");
    expect((env.fake.records.values().next().value!.input as any).description).toContain("Fixed");
    void edited;
  });

  it("unpaid supplier invoice becomes a bill with vendor and due date", async () => {
    const c = new Client(env.app);
    await c.login("alice@example.test");
    const captured = await capture(c, "pmh-invoice");
    const d = await completeForm(c, captured, {
      paymentStatus: "unpaid",
      paymentSourceId: null,
      acknowledgements: { handwriting: true, recipient_mismatch: true },
    });
    expect(d.review.blockers).toEqual([]);
    const r = (await c.post(`/api/drafts/${d.id}/submit`)).json();
    expect(r.draft.submission.workflow).toBe("bill");
    const rec = env.fake.records.get(r.draft.submission.recordId)!.input as any;
    expect(rec).toMatchObject({ billNumber: "INV-007299", date: "2026-09-07", dueDate: "2026-09-07" });
    expect(env.fake.vendors.map((v) => v.contact_name)).toEqual(["PMH Group of Companies (Pty) Ltd"]);
  });

  it("refuses to submit with unacknowledged flags (server-side, not just UI)", async () => {
    const c = new Client(env.app);
    await c.login("alice@example.test");
    const d = await completeForm(c, await capture(c), { acknowledgements: {} });
    const r = await c.post(`/api/drafts/${d.id}/submit`);
    expect(r.statusCode).toBe(422);
    expect(r.json().blockers.join(" ")).toMatch(/PRO-FORMA/);
    expect(env.fake.createCalls).toBe(0);
  });
});

describe("demo posting mode (default)", () => {
  it("labels demo results clearly and never claims a Zoho posting", async () => {
    const demoEnv = await makeEnv({ useFake: false });
    try {
      const c = new Client(demoEnv.app);
      await c.login("alice@example.test");
      const up = await c.upload("/api/drafts", await fixtureImage("demo"), { demoFixture: "spur-slip" });
      const d = await completeForm(c, up.json());
      expect(d.review.flags.map((f: any) => f.code)).toEqual(expect.arrayContaining(["demo_mode", "demo_extraction"]));
      const r = (await c.post(`/api/drafts/${d.id}/submit`)).json();
      expect(r.message).toMatch(/^DEMO ONLY/);
      expect(r.draft.submission.recordId).toMatch(/^DEMO-EXP-/);
      expect(r.draft.submission.postingMode).toBe("demo");
    } finally {
      await demoEnv.close();
    }
  });

  it("live mode cannot be enabled until setup is complete", async () => {
    const c = new Client(env.app);
    await c.login("alice@example.test");
    const r = await c.post("/api/admin/posting-mode", { mode: "live", confirm: "CRLV" });
    expect(r.statusCode).toBe(422);
    expect(r.json().blockers.join(" ")).toMatch(/Connect this company to Zoho/);
  });
});
