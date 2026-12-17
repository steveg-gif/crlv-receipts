import { z } from "zod";
import { parseAmountToCents } from "../../../shared/money.js";
import { DOCUMENT_TYPES, type Extraction } from "../../../shared/types.js";

/**
 * The JSON shape requested from the vision model. Amounts are decimal STRINGS
 * exactly as printed so we can convert to cents without floating point. The
 * schema is kept to the structured-output-friendly subset (no regex/min/max);
 * semantic validation happens in `normaliseModelOutput`.
 */
const amount = z.string().nullable().describe("Amount exactly as printed, digits and decimal point only, e.g. \"228.40\". null if absent or unreadable.");
const text = z.string().nullable();

export const ModelExtraction = z.object({
  document_type: z.enum(DOCUMENT_TYPES).nullable(),
  supplier_name: text,
  supplier_vat_number: text.describe("Supplier VAT registration number only if printed. Never guess."),
  customer_name: text.describe("Name of the customer / recipient the document is addressed to, if printed."),
  document_date: text.describe("YYYY-MM-DD"),
  document_time: text.describe("HH:MM 24h, if printed"),
  due_date: text.describe("YYYY-MM-DD if a due date is printed"),
  due_on_receipt: z.boolean(),
  reference: text.describe("Invoice / slip / receipt number as printed"),
  purchase_order: text,
  currency: text.describe("ISO 4217 code, e.g. ZAR when amounts are in rand (R)"),
  description: text.describe("Short neutral description of what was purchased"),
  printed_subtotal: amount,
  printed_vat_amount: amount.describe("VAT amount printed on the document. Never calculate it."),
  printed_total: amount,
  printed_amount_tendered: amount,
  printed_balance_due: amount,
  handwriting_present: z.boolean(),
  handwritten_tip: amount,
  handwritten_total: amount,
  handwritten_notes: text.describe("Other handwriting transcribed as literally as possible; mark unreadable parts with [?]"),
  line_items: z.array(
    z.object({
      description: text,
      quantity: text.describe("Decimal quantity as printed, e.g. \"0.25\""),
      unit_price: amount,
      amount: amount,
    }),
  ),
  payment_wording: text.describe("Any wording about payment (e.g. 'PAID', 'CARD', 'TENDERED 0.00'), verbatim. Not proof of payment."),
  pro_forma_wording: z.boolean().describe("true if the document says pro-forma"),
  uncertain_fields: z.array(z.string()).describe("Names of fields above you are not confident about"),
  warnings: z.array(z.string()).describe("Short notes for the reviewer, e.g. conflicting totals or cut-off text"),
});
export type ModelExtraction = z.infer<typeof ModelExtraction>;

const isoDate = (s: string | null): string | null => {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s.trim() ? null : s.trim();
};
const clean = (s: string | null, max = 200): string | null => {
  if (s === null) return null;
  const t = s.replace(/[\u0000-\u001f]/g, " ").trim();
  return t ? t.slice(0, max) : null;
};

/** Convert validated model JSON into our normalised Extraction (cents, nulls, warnings). */
export function normaliseModelOutput(m: ModelExtraction, sourceLabel: string): Extraction {
  const warnings = [...m.warnings.map((w) => clean(w, 300)).filter((w): w is string => !!w)].slice(0, 10);
  const uncertain = new Set(m.uncertain_fields.map((f) => clean(f, 60)).filter((f): f is string => !!f));

  const money = (field: string, v: string | null) => {
    if (v === null || v.trim() === "") return null;
    const c = parseAmountToCents(v);
    if (c === null) {
      warnings.push(`Could not read ${field.replace(/_/g, " ")} ("${v.slice(0, 20)}"); left blank.`);
      uncertain.add(field);
    }
    return c;
  };
  const date = (field: string, v: string | null) => {
    const d = isoDate(v);
    if (v && !d) {
      warnings.push(`Unrecognised ${field.replace(/_/g, " ")} "${v.slice(0, 20)}"; left blank.`);
      uncertain.add(field);
    }
    return d;
  };
  const time = m.document_time && /^\d{2}:\d{2}$/.test(m.document_time.trim()) ? m.document_time.trim() : null;
  const currency = m.currency && /^[A-Za-z]{3}$/.test(m.currency.trim()) ? m.currency.trim().toUpperCase() : null;

  return {
    source: "claude",
    sourceLabel,
    documentType: m.document_type,
    supplierName: clean(m.supplier_name),
    supplierVatNumber: clean(m.supplier_vat_number, 30),
    customerName: clean(m.customer_name),
    documentDate: date("document_date", m.document_date),
    documentTime: time,
    dueDate: date("due_date", m.due_date),
    dueOnReceipt: m.due_on_receipt,
    reference: clean(m.reference, 60),
    purchaseOrder: clean(m.purchase_order, 60),
    currency,
    description: clean(m.description, 300),
    printed: {
      subtotalCents: money("printed_subtotal", m.printed_subtotal),
      vatCents: money("printed_vat_amount", m.printed_vat_amount),
      totalCents: money("printed_total", m.printed_total),
      amountTenderedCents: money("printed_amount_tendered", m.printed_amount_tendered),
      balanceDueCents: money("printed_balance_due", m.printed_balance_due),
    },
    handwritten: {
      present: m.handwriting_present,
      tipCents: money("handwritten_tip", m.handwritten_tip),
      totalCents: money("handwritten_total", m.handwritten_total),
      notes: clean(m.handwritten_notes, 300),
    },
    lineItems: m.line_items.slice(0, 100).map((li, i) => ({
      description: clean(li.description, 200),
      quantity: clean(li.quantity, 20),
      unitPriceCents: money(`line_${i + 1}_unit_price`, li.unit_price),
      amountCents: money(`line_${i + 1}_amount`, li.amount),
    })),
    paymentWording: clean(m.payment_wording, 200),
    proFormaWording: m.pro_forma_wording,
    uncertainFields: [...uncertain],
    confidence: Object.fromEntries([...uncertain].map((f) => [f, "low" as const])),
    warnings,
  };
}
