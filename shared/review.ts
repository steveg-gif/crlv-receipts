/**
 * Pure review logic shared by the server (authoritative) and the browser (live
 * feedback while editing): seeding the form, reconciliation checks, flags and
 * the posting plan. No I/O here so it is easy to test.
 */
import { formatZAR, type Cents } from "./money.js";
import type {
  Calculated,
  Check,
  DraftForm,
  Extraction,
  Flag,
  FormLineItem,
  PostingPlan,
} from "./types.js";

export interface ReviewOptions {
  categories: Array<{ id: string; name: string }>;
  paymentSources: Array<{ id: string; nickname: string; kind: string }>;
  taxTreatments: Array<{ id: string; label: string }>;
}

export interface ReviewContext {
  company: { name: string; legalNames: string[]; postingMode: "demo" | "live" };
  options: ReviewOptions;
  extraction: Extraction | null;
  duplicates: Array<{ draftId: string; reason: string }>;
}

export function emptyForm(): DraftForm {
  return {
    documentType: null,
    supplierName: "",
    supplierVatNumber: "",
    customerName: "",
    documentDate: "",
    dueDate: "",
    reference: "",
    currency: "ZAR",
    description: "",
    printedSubtotalCents: null,
    printedVatCents: null,
    printedTotalCents: null,
    tipCents: null,
    handwrittenTotalCents: null,
    lineItems: [],
    amountBasis: "printed_total",
    paymentStatus: null,
    paymentSourceId: null,
    categoryAccountId: null,
    taxTreatmentId: null,
    tipTaxTreatmentId: null,
    businessPurpose: "",
    vendorContactId: null,
    acknowledgements: {},
  };
}

export interface SupplierPreference {
  categoryAccountId: string | null;
  taxTreatmentId: string | null;
  vendorContactId: string | null;
}

/**
 * Build the initial form from an extraction. Payment status/source are never
 * prefilled from the document: wording alone does not establish payment.
 * When `keep` is given (re-extraction), the user's posting choices survive.
 */
export function seedForm(
  ex: Extraction | null,
  pref: SupplierPreference | null,
  keep?: DraftForm | null,
): DraftForm {
  const f = emptyForm();
  if (ex) {
    f.documentType = ex.documentType;
    f.supplierName = ex.supplierName ?? "";
    f.supplierVatNumber = ex.supplierVatNumber ?? "";
    f.customerName = ex.customerName ?? "";
    f.documentDate = ex.documentDate ?? "";
    f.dueDate = ex.dueDate ?? (ex.dueOnReceipt && ex.documentDate ? ex.documentDate : "");
    f.reference = ex.reference ?? "";
    f.currency = ex.currency ?? "ZAR";
    f.description = ex.description ?? "";
    f.printedSubtotalCents = ex.printed.subtotalCents;
    f.printedVatCents = ex.printed.vatCents;
    f.printedTotalCents = ex.printed.totalCents;
    f.tipCents = ex.handwritten.tipCents;
    f.handwrittenTotalCents = ex.handwritten.totalCents;
    f.lineItems = ex.lineItems.map<FormLineItem>((li) => ({
      description: li.description ?? "",
      quantity: li.quantity ?? "",
      unitPriceCents: li.unitPriceCents,
      amountCents: li.amountCents,
    }));
    // Handwritten totals are only suggested; the user confirms via the basis selector + ack.
    f.amountBasis = "printed_total";
  }
  if (pref) {
    f.categoryAccountId = pref.categoryAccountId;
    f.taxTreatmentId = pref.taxTreatmentId;
    f.vendorContactId = pref.vendorContactId;
  }
  if (keep) {
    f.paymentStatus = keep.paymentStatus;
    f.paymentSourceId = keep.paymentSourceId;
    f.categoryAccountId = keep.categoryAccountId ?? f.categoryAccountId;
    f.taxTreatmentId = keep.taxTreatmentId ?? f.taxTreatmentId;
    f.tipTaxTreatmentId = keep.tipTaxTreatmentId;
    f.businessPurpose = keep.businessPurpose;
  }
  return f;
}

// ---------------------------------------------------------------------------
// Reconciliation

function compare(id: string, label: string, expression: string, actual: Cents, expected: Cents): Check {
  const diff = actual - expected;
  return {
    id,
    label,
    expression,
    status: diff === 0 ? "ok" : Math.abs(diff) === 1 ? "rounding" : "mismatch",
    differenceCents: diff,
  };
}

/** Exact quantity × unit price, rounded half-up to the cent. Null if quantity unreadable. */
export function lineAmountCents(quantity: string, unitPriceCents: Cents): Cents | null {
  const m = /^\s*(\d+)(?:[.,](\d{1,4}))?\s*$/.exec(quantity);
  if (!m) return null;
  const dp = m[2]?.length ?? 0;
  const scaled = BigInt(m[1]! + (m[2] ?? ""));
  const scale = 10n ** BigInt(dp);
  const num = scaled * BigInt(unitPriceCents);
  const rounded = (num * 2n + scale) / (2n * scale); // half-up for positives
  return Number(rounded);
}

export function computeChecks(f: DraftForm): { checks: Check[]; calculated: Calculated[] } {
  const checks: Check[] = [];
  const calculated: Calculated[] = [];
  const { printedSubtotalCents: sub, printedVatCents: vat, printedTotalCents: tot } = f;

  if (sub !== null && vat !== null && tot !== null) {
    checks.push(
      compare(
        "printed_vat_sum",
        "Printed subtotal + VAT = printed total",
        `${formatZAR(sub)} + ${formatZAR(vat)} = ${formatZAR(sub + vat)} (printed ${formatZAR(tot)})`,
        sub + vat,
        tot,
      ),
    );
  }
  if (vat !== null && tot !== null && sub === null) {
    calculated.push({
      id: "excl_vat",
      label: "Amount excluding printed VAT (calculated)",
      cents: tot - vat,
      expression: `${formatZAR(tot)} − ${formatZAR(vat)}`,
    });
  }

  const items = f.lineItems.filter((li) => li.amountCents !== null || li.description.trim());
  items.forEach((li, i) => {
    if (li.amountCents !== null && li.unitPriceCents !== null && li.quantity.trim()) {
      const expected = lineAmountCents(li.quantity, li.unitPriceCents);
      if (expected !== null) {
        checks.push(
          compare(
            `line_${i}`,
            `Line ${i + 1}: quantity × unit price = amount`,
            `${li.quantity} × ${formatZAR(li.unitPriceCents)} = ${formatZAR(expected)} (shown ${formatZAR(li.amountCents)})`,
            li.amountCents,
            expected,
          ),
        );
      }
    }
  });
  if (items.length > 0 && items.every((li) => li.amountCents !== null)) {
    const lineSum = items.reduce((a, li) => a + (li.amountCents ?? 0), 0);
    const target = sub ?? tot;
    if (target !== null) {
      const targetLabel = sub !== null ? "printed subtotal" : "printed total";
      checks.push(
        compare(
          "line_items_sum",
          `Line items add up to ${targetLabel}`,
          `Σ lines ${formatZAR(lineSum)} (${targetLabel} ${formatZAR(target)})`,
          lineSum,
          target,
        ),
      );
    }
  }

  const tip = f.tipCents;
  const hw = f.handwrittenTotalCents;
  if (tot !== null && tip !== null && hw !== null) {
    checks.push(
      compare(
        "tip_total",
        "Printed bill + handwritten tip = handwritten total",
        `${formatZAR(tot)} + ${formatZAR(tip)} = ${formatZAR(tot + tip)} (handwritten ${formatZAR(hw)})`,
        tot + tip,
        hw,
      ),
    );
  } else if (tot !== null && hw !== null && tip === null) {
    calculated.push({
      id: "tip_calc",
      label: "Implied tip (calculated, not written on slip)",
      cents: hw - tot,
      expression: `${formatZAR(hw)} − ${formatZAR(tot)}`,
    });
  } else if (tot !== null && tip !== null && hw === null) {
    calculated.push({
      id: "final_calc",
      label: "Bill + tip (calculated)",
      cents: tot + tip,
      expression: `${formatZAR(tot)} + ${formatZAR(tip)}`,
    });
  }
  return { checks, calculated };
}

// ---------------------------------------------------------------------------
// Recipient matching

const LEGAL_SUFFIXES = /\b(pty|ltd|limited|proprietary|cc|inc|incorporated|the|t\/a|trading as)\b/g;

export function normaliseName(s: string): string {
  return s
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[()[\].,'"’`\-]/g, " ")
    .replace(LEGAL_SUFFIXES, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function recipientMatchesCompany(recipient: string, names: string[]): boolean {
  const r = normaliseName(recipient);
  if (!r) return true;
  return names.some((n) => {
    const c = normaliseName(n);
    if (!c) return false;
    if (r === c) return true;
    return (r.length >= 4 && c.includes(r)) || (c.length >= 4 && r.includes(c));
  });
}

// ---------------------------------------------------------------------------
// Flags & submission readiness

const BILLABLE_TYPES = new Set(["tax_invoice", "invoice"]);
const NEVER_POSTABLE = new Set(["quote", "statement", "credit_note"]);
const TYPE_LABEL: Record<string, string> = {
  till_slip: "till slip",
  tax_invoice: "tax invoice",
  invoice: "invoice",
  pro_forma_invoice: "pro-forma invoice",
  quote: "quote",
  statement: "statement",
  credit_note: "credit note",
  other: "document",
};

export function computeFlags(f: DraftForm, ctx: ReviewContext): Flag[] {
  const flags: Flag[] = [];
  const ex = ctx.extraction;
  const add = (fl: Flag) => flags.push(fl);
  const { checks } = computeChecks(f);

  if (ctx.company.postingMode === "demo") {
    add({
      code: "demo_mode",
      severity: "info",
      requiresAck: false,
      message: "Demo mode: submitting records a demo entry only. Nothing is sent to Zoho Books.",
    });
  }
  if (ex?.source === "demo") {
    add({
      code: "demo_extraction",
      severity: "info",
      requiresAck: false,
      message: `${ex.sourceLabel}. These values were NOT read from your image.`,
    });
  }

  const proForma = f.documentType === "pro_forma_invoice" || !!ex?.proFormaWording;
  if (proForma) {
    add({
      code: "pro_forma",
      severity: "review",
      requiresAck: true,
      message: "The document says PRO-FORMA. A pro-forma does not prove payment.",
    });
  }

  const handwriting = !!ex?.handwritten.present || f.tipCents !== null || f.handwrittenTotalCents !== null;
  if (handwriting) {
    add({
      code: "handwriting",
      severity: "review",
      requiresAck: true,
      message:
        "Handwriting on the document (tip, total or notes) must be checked against the image." +
        (ex?.handwritten.notes ? ` Notes read: “${ex.handwritten.notes}”.` : ""),
    });
  }

  const mismatches = checks.filter((c) => c.status === "mismatch");
  if (mismatches.length) {
    add({
      code: "total_conflict",
      severity: "review",
      requiresAck: true,
      message: `Totals do not reconcile: ${mismatches.map((c) => c.label).join("; ")}.`,
    });
  }
  if (checks.some((c) => c.status === "rounding")) {
    add({ code: "rounding", severity: "info", requiresAck: false, message: "A 1-cent rounding difference was found." });
  }

  if (f.customerName.trim() && !recipientMatchesCompany(f.customerName, [ctx.company.name, ...ctx.company.legalNames])) {
    add({
      code: "recipient_mismatch",
      severity: "review",
      requiresAck: true,
      field: "customerName",
      message: `Addressed to “${f.customerName.trim()}”, not ${ctx.company.name}. Confirm it really is a ${ctx.company.name} expense before submitting.`,
    });
  }

  if (ex && ex.uncertainFields.length) {
    add({
      code: "uncertain",
      severity: "info",
      requiresAck: false,
      message: `Check carefully, the reader was unsure about: ${ex.uncertainFields.map((f) => f.replace(/^printed_/, "printed ").replace(/_/g, " ")).join(", ")}.`,
    });
  }
  for (const w of ex?.warnings ?? []) {
    add({ code: "extraction_warning", severity: "info", requiresAck: false, message: w });
  }

  if (ctx.duplicates.length) {
    add({
      code: "possible_duplicate",
      severity: "review",
      requiresAck: true,
      message: `Possible duplicate in ${ctx.company.name}: ${ctx.duplicates.map((d) => d.reason).join("; ")}.`,
    });
  }

  if (f.paymentStatus === "paid") {
    const tendered = ex?.printed.amountTenderedCents;
    const balance = ex?.printed.balanceDueCents;
    if (proForma || tendered === 0 || (balance !== null && balance !== undefined && balance > 0)) {
      add({
        code: "payment_unconfirmed",
        severity: "review",
        requiresAck: true,
        message: "The document does not show that it was paid. Confirm you paid it with the selected source.",
      });
    }
  }

  return flags;
}

export interface Readiness {
  ready: boolean;
  blockers: string[];
  plan: PostingPlan | null;
}

export function evaluateSubmission(f: DraftForm, ctx: ReviewContext): Readiness & { flags: Flag[] } {
  const flags = computeFlags(f, ctx);
  const blockers: string[] = [];
  const { checks } = computeChecks(f);
  const opts = ctx.options;
  const catOk = (id: string | null) => !!id && opts.categories.some((c) => c.id === id);
  const taxOk = (id: string | null) => !!id && opts.taxTreatments.some((t) => t.id === id);

  if (f.currency && f.currency.toUpperCase() !== "ZAR") {
    blockers.push(`Currency ${f.currency} is not supported yet (ZAR only). Keep as draft.`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.documentDate)) blockers.push("Enter the document date.");
  if (f.printedTotalCents === null || f.printedTotalCents <= 0) blockers.push("Enter the printed total.");
  if (!f.businessPurpose.trim()) blockers.push("Enter a short business purpose.");
  if (!f.paymentStatus) blockers.push("Choose whether this was paid or is unpaid.");

  if (!f.categoryAccountId) blockers.push("Choose an expense category.");
  else if (!catOk(f.categoryAccountId))
    blockers.push(`The selected category is not one of ${ctx.company.name}'s Zoho categories. Choose again.`);
  if (!f.taxTreatmentId) blockers.push("Choose the tax treatment (no default is assumed).");
  else if (!taxOk(f.taxTreatmentId))
    blockers.push(`The selected tax treatment is not configured for ${ctx.company.name}. Choose again.`);

  if (f.paymentStatus === "paid") {
    if (!f.paymentSourceId) blockers.push("Choose the payment source.");
    else if (!opts.paymentSources.some((p) => p.id === f.paymentSourceId))
      blockers.push(`The selected payment source is not configured for ${ctx.company.name}. Choose again.`);
  }

  const type = f.documentType ?? "other";
  if (NEVER_POSTABLE.has(type)) {
    blockers.push(`A ${TYPE_LABEL[type]} cannot be posted. Keep it as a draft and capture the final invoice or receipt.`);
  }
  if (f.paymentStatus === "unpaid") {
    if (!BILLABLE_TYPES.has(type)) {
      blockers.push(
        `Unpaid items are posted as supplier bills, which need a supplier invoice. A ${TYPE_LABEL[type]} is not suitable. Keep it as a draft, or mark it paid if you paid it.`,
      );
    }
    if (!f.supplierName.trim()) blockers.push("A bill needs the supplier (vendor) name.");
    if (!f.reference.trim()) blockers.push("A bill needs the supplier's invoice number (reference).");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.dueDate)) blockers.push("A bill needs a due date (use the invoice date if due on receipt).");
  }

  let lines: PostingPlan["lines"] = [];
  const total = f.printedTotalCents;
  if (f.amountBasis === "handwritten_total") {
    if (f.handwrittenTotalCents === null) blockers.push("No handwritten total entered. Post the printed total instead, or enter it.");
    if (f.tipCents === null) blockers.push("Enter the handwritten tip, or post the printed total only.");
    const tipCheck = checks.find((c) => c.id === "tip_total");
    if (tipCheck && tipCheck.status !== "ok") blockers.push("Printed bill + tip must equal the handwritten total before posting it.");
    if (f.tipCents !== null && f.tipCents > 0 && !taxOk(f.tipTaxTreatmentId))
      blockers.push("Choose a tax treatment for the tip (VAT is never assumed on a tip).");
  }

  for (const fl of flags) {
    if (fl.severity === "block") blockers.push(fl.message);
    if (fl.requiresAck && !f.acknowledgements[fl.code]) blockers.push(`Confirm: ${fl.message}`);
  }

  if (blockers.length === 0 && total !== null && f.categoryAccountId && f.taxTreatmentId) {
    const desc = [f.businessPurpose.trim(), f.supplierName.trim()].filter(Boolean).join(" · ");
    lines.push({
      label: "Printed bill",
      accountId: f.categoryAccountId,
      amountCents: total,
      taxTreatmentId: f.taxTreatmentId,
      description: desc,
    });
    if (f.amountBasis === "handwritten_total" && f.tipCents && f.tipCents > 0 && f.tipTaxTreatmentId) {
      lines.push({
        label: "Tip",
        accountId: f.categoryAccountId,
        amountCents: f.tipCents,
        taxTreatmentId: f.tipTaxTreatmentId,
        description: `Tip · ${desc}`,
      });
    }
  } else {
    lines = [];
  }

  const plan: PostingPlan | null =
    blockers.length === 0 && lines.length
      ? {
          workflow: f.paymentStatus === "unpaid" ? "bill" : "expense",
          totalCents: lines.reduce((a, l) => a + l.amountCents, 0),
          lines,
        }
      : null;
  return { ready: blockers.length === 0 && !!plan, blockers: [...new Set(blockers)], plan, flags };
}
