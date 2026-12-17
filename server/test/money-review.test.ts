import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { centsToDecimalString, formatZAR, parseAmountToCents } from "../../shared/money.js";
import { computeChecks, evaluateSubmission, lineAmountCents, recipientMatchesCompany, seedForm, type ReviewContext } from "../../shared/review.js";
import { ModelExtraction, normaliseModelOutput } from "../src/extraction/schema.js";

const fixture = (name: string) => {
  const raw = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, `../../fixtures/extractions/${name}.json`), "utf8"));
  delete raw._comment;
  return normaliseModelOutput(ModelExtraction.parse(raw), "fixture");
};

const options = {
  categories: [{ id: "acc-meals", name: "Meals" }],
  paymentSources: [
    { id: "ps-card", nickname: "Business card", kind: "card" },
    { id: "ps-personal", nickname: "Paid personally", kind: "personal" },
  ],
  taxTreatments: [
    { id: "tt-std", label: "Standard VAT inclusive" },
    { id: "tt-none", label: "No VAT" },
  ],
};
const ctxFor = (companyName: string, legal: string[], ex: ReturnType<typeof fixture>): ReviewContext => ({
  company: { name: companyName, legalNames: legal, postingMode: "live" },
  options,
  extraction: ex,
  duplicates: [],
});
const CRLV = ["Cape Ridgeline Ventures", "CRLV"];
const NATIONWIDE = ["Nationwide Airconditioning", "Nationwide Air Conditioning"];

describe("money", () => {
  it("parses printed amounts exactly into cents", () => {
    expect(parseAmountToCents("228.40")).toBe(22840);
    expect(parseAmountToCents("R228,40")).toBe(22840);
    expect(parseAmountToCents("R 1 234.56")).toBe(123456);
    expect(parseAmountToCents("1,234.56")).toBe(123456);
    expect(parseAmountToCents("1.234,56")).toBe(123456);
    expect(parseAmountToCents("1,234")).toBe(123400);
    expect(parseAmountToCents("0.1")).toBe(10);
    expect(parseAmountToCents("-12.50")).toBe(-1250);
    expect(parseAmountToCents("(12.50)")).toBe(-1250);
  });
  it("refuses unreadable or ambiguous input instead of guessing", () => {
    for (const bad of ["", "abc", "12.345.6", "1,23,4", "12.3.4", "R", "12.999"]) expect(parseAmountToCents(bad)).toBeNull();
  });
  it("avoids floating point drift", () => {
    // 0.1 + 0.2 in floats is 0.30000000000000004
    expect(parseAmountToCents("0.10")! + parseAmountToCents("0.20")!).toBe(30);
    expect(centsToDecimalString(10063)).toBe("100.63");
    expect(centsToDecimalString(-5)).toBe("-0.05");
  });
  it("formats South African rand", () => {
    expect(formatZAR(22840).replace(/\s/g, " ")).toMatch(/^R\s?228,40$/);
    expect(formatZAR(null)).toBe("—");
  });
  it("calculates qty × unit price exactly", () => {
    expect(lineAmountCents("0.25", 35000)).toBe(8750);
    expect(lineAmountCents("3", 333)).toBe(999);
    expect(lineAmountCents("0.333", 100)).toBe(33);
    expect(lineAmountCents("x", 100)).toBeNull();
  });
});

describe("sample 1000186994.jpg: restaurant slip (demo fixture)", () => {
  const ex = fixture("spur-slip");
  const form = seedForm(ex, null);

  it("keeps printed bill, handwritten tip and handwritten total separate", () => {
    expect(form.printedTotalCents).toBe(22840);
    expect(form.printedVatCents).toBe(2979);
    expect(form.tipCents).toBe(5160);
    expect(form.handwrittenTotalCents).toBe(28000);
    expect(form.amountBasis).toBe("printed_total"); // handwritten total needs confirmation
    expect(form.paymentStatus).toBeNull(); // never prefilled from wording
    expect(form.paymentSourceId).toBeNull();
  });

  it("shows R228.40 + R51.60 = R280.00 and the calculated amount excluding printed VAT", () => {
    const { checks, calculated } = computeChecks(form);
    const tip = checks.find((c) => c.id === "tip_total")!;
    expect(tip.status).toBe("ok");
    expect(tip.expression.replace(/\s/g, " ")).toMatch(/228,40.*51,60.*280,00/);
    const excl = calculated.find((c) => c.id === "excl_vat")!;
    expect(excl.cents).toBe(19861);
    expect(excl.label).toMatch(/calculated/i);
  });

  it("flags pro-forma and handwriting, and requires payment confirmation when marked paid", () => {
    const ev = evaluateSubmission({ ...form, paymentStatus: "paid" }, ctxFor("CRLV", CRLV, ex));
    const codes = ev.flags.map((f) => f.code);
    expect(codes).toContain("pro_forma");
    expect(codes).toContain("handwriting");
    expect(codes).toContain("payment_unconfirmed");
    expect(codes).not.toContain("recipient_mismatch");
    expect(ev.ready).toBe(false);
  });

  it("posts the tip as a separate line with its own tax treatment (no VAT inferred on the tip)", () => {
    const f = {
      ...form,
      amountBasis: "handwritten_total" as const,
      paymentStatus: "paid" as const,
      paymentSourceId: "ps-card",
      categoryAccountId: "acc-meals",
      taxTreatmentId: "tt-std",
      businessPurpose: "Client lunch",
      acknowledgements: { pro_forma: true, handwriting: true, payment_unconfirmed: true },
    };
    const missingTipTax = evaluateSubmission(f, ctxFor("CRLV", CRLV, ex));
    expect(missingTipTax.ready).toBe(false);
    expect(missingTipTax.blockers.join(" ")).toMatch(/tax treatment for the tip/);

    const ev = evaluateSubmission({ ...f, tipTaxTreatmentId: "tt-none" }, ctxFor("CRLV", CRLV, ex));
    expect(ev.blockers).toEqual([]);
    expect(ev.plan!.workflow).toBe("expense");
    expect(ev.plan!.totalCents).toBe(28000);
    expect(ev.plan!.lines.map((l) => [l.label, l.amountCents, l.taxTreatmentId])).toEqual([
      ["Printed bill", 22840, "tt-std"],
      ["Tip", 5160, "tt-none"],
    ]);
  });

  it("refuses to post the handwritten total if bill + tip do not add up", () => {
    const ev = evaluateSubmission(
      { ...form, handwrittenTotalCents: 29000, amountBasis: "handwritten_total", paymentStatus: "paid", paymentSourceId: "ps-card", categoryAccountId: "acc-meals", taxTreatmentId: "tt-std", tipTaxTreatmentId: "tt-none", businessPurpose: "x", acknowledgements: { pro_forma: true, handwriting: true, payment_unconfirmed: true, total_conflict: true } },
      ctxFor("CRLV", CRLV, ex),
    );
    expect(ev.ready).toBe(false);
    expect(ev.blockers.join(" ")).toMatch(/must equal the handwritten total/);
  });

  it("cannot be posted as an unpaid bill (not a supplier invoice)", () => {
    const ev = evaluateSubmission(
      { ...form, paymentStatus: "unpaid", categoryAccountId: "acc-meals", taxTreatmentId: "tt-std", businessPurpose: "x", acknowledgements: { pro_forma: true, handwriting: true } },
      ctxFor("CRLV", CRLV, ex),
    );
    expect(ev.ready).toBe(false);
    expect(ev.blockers.join(" ")).toMatch(/pro-forma invoice is not suitable/);
  });
});

describe("sample 1000181978.jpg: supplier tax invoice (demo fixture)", () => {
  const ex = fixture("pmh-invoice");
  const form = seedForm(ex, null);

  it("distinguishes supplier from customer and reconciles totals", () => {
    expect(form.supplierName).toBe("PMH Group of Companies (Pty) Ltd");
    expect(form.customerName).toBe("Marble Hall Citrus (Pty) Ltd");
    expect(form.reference).toBe("INV-007299");
    expect(form.dueDate).toBe("2026-09-07");
    const { checks } = computeChecks(form);
    expect(checks.find((c) => c.id === "printed_vat_sum")!.status).toBe("ok"); // 87.50 + 13.13 = 100.63
    expect(checks.find((c) => c.id === "line_0")!.status).toBe("ok"); // 0.25 × 350.00 = 87.50
    expect(checks.find((c) => c.id === "line_items_sum")!.status).toBe("ok");
  });

  it.each([
    ["CRLV", CRLV],
    ["Nationwide Airconditioning", NATIONWIDE],
  ])("flags the recipient mismatch for %s and requires paid/unpaid", (name, legal) => {
    const ev = evaluateSubmission(form, ctxFor(name, legal, ex));
    const mismatch = ev.flags.find((f) => f.code === "recipient_mismatch")!;
    expect(mismatch.requiresAck).toBe(true);
    expect(mismatch.message).toMatch(/Marble Hall Citrus/);
    expect(ev.blockers).toContain("Choose whether this was paid or is unpaid.");
    expect(ev.flags.map((f) => f.code)).toContain("handwriting"); // signature does not prove payment
  });

  it("builds a bill plan for unpaid, only after the mismatch is explicitly acknowledged", () => {
    const base = { ...form, paymentStatus: "unpaid" as const, categoryAccountId: "acc-meals", taxTreatmentId: "tt-std", businessPurpose: "Labour", acknowledgements: { handwriting: true } };
    expect(evaluateSubmission(base, ctxFor("CRLV", CRLV, ex)).blockers.join(" ")).toMatch(/Confirm: Addressed to/);
    const ev = evaluateSubmission({ ...base, acknowledgements: { handwriting: true, recipient_mismatch: true } }, ctxFor("CRLV", CRLV, ex));
    expect(ev.ready).toBe(true);
    expect(ev.plan!.workflow).toBe("bill");
    expect(ev.plan!.totalCents).toBe(10063);
  });

  it("does not require a card for unpaid items", () => {
    const ev = evaluateSubmission(
      { ...form, paymentStatus: "unpaid", paymentSourceId: null, categoryAccountId: "acc-meals", taxTreatmentId: "tt-std", businessPurpose: "Labour", acknowledgements: { handwriting: true, recipient_mismatch: true } },
      ctxFor("CRLV", CRLV, ex),
    );
    expect(ev.blockers.some((b) => /payment source/i.test(b))).toBe(false);
  });
});

describe("recipient matching", () => {
  it("matches company legal names loosely but not other companies", () => {
    expect(recipientMatchesCompany("Cape Ridgeline Ventures (Pty) Ltd", CRLV)).toBe(true);
    expect(recipientMatchesCompany("CRLV", CRLV)).toBe(true);
    expect(recipientMatchesCompany("NATIONWIDE AIR-CONDITIONING CC", NATIONWIDE)).toBe(true);
    expect(recipientMatchesCompany("Marble Hall Citrus (Pty) Ltd", CRLV)).toBe(false);
    expect(recipientMatchesCompany("Nationwide Airconditioning", CRLV)).toBe(false);
  });
});

describe("model output normalisation", () => {
  it("turns unreadable amounts and dates into null with warnings, never guesses", () => {
    const raw = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../fixtures/extractions/pmh-invoice.json"), "utf8"));
    delete raw._comment;
    const ex = normaliseModelOutput(ModelExtraction.parse({ ...raw, printed_total: "1OO.63", document_date: "07/09/2026" }), "t");
    expect(ex.printed.totalCents).toBeNull();
    expect(ex.documentDate).toBeNull();
    expect(ex.uncertainFields).toEqual(expect.arrayContaining(["printed_total", "document_date"]));
    expect(ex.warnings.length).toBeGreaterThanOrEqual(2);
  });
});
