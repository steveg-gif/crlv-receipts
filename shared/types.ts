import type { Cents } from "./money.js";

export const DOCUMENT_TYPES = [
  "till_slip",
  "tax_invoice",
  "invoice",
  "pro_forma_invoice",
  "quote",
  "statement",
  "credit_note",
  "other",
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export type Confidence = "high" | "medium" | "low";

export interface ExtractedLineItem {
  description: string | null;
  quantity: string | null;
  unitPriceCents: Cents | null;
  amountCents: Cents | null;
}

/**
 * Normalised extraction result (server-validated). Values the AI could not read
 * are null. Printed and handwritten amounts are kept separate.
 */
export interface Extraction {
  source: "claude" | "demo";
  /** Human label shown in the UI, e.g. "DEMO fixture: restaurant slip". */
  sourceLabel: string;
  documentType: DocumentType | null;
  supplierName: string | null;
  supplierVatNumber: string | null;
  customerName: string | null;
  documentDate: string | null; // YYYY-MM-DD
  documentTime: string | null; // HH:MM
  dueDate: string | null;
  dueOnReceipt: boolean;
  reference: string | null;
  purchaseOrder: string | null;
  currency: string | null;
  description: string | null;
  printed: {
    subtotalCents: Cents | null;
    vatCents: Cents | null;
    totalCents: Cents | null;
    amountTenderedCents: Cents | null;
    balanceDueCents: Cents | null;
  };
  handwritten: {
    present: boolean;
    tipCents: Cents | null;
    totalCents: Cents | null;
    notes: string | null;
  };
  lineItems: ExtractedLineItem[];
  /** Wording on the document about payment, verbatim-ish. Never proof of payment. */
  paymentWording: string | null;
  proFormaWording: boolean;
  /** Fields the model was unsure about. */
  uncertainFields: string[];
  confidence: Partial<Record<string, Confidence>>;
  warnings: string[];
}

export type PaymentStatus = "paid" | "unpaid";
export type AmountBasis = "printed_total" | "handwritten_total";

export interface FormLineItem {
  description: string;
  quantity: string;
  unitPriceCents: Cents | null;
  amountCents: Cents | null;
}

/** The editable review form. Everything the user can correct lives here. */
export interface DraftForm {
  documentType: DocumentType | null;
  supplierName: string;
  supplierVatNumber: string;
  customerName: string;
  documentDate: string;
  dueDate: string;
  reference: string;
  currency: string;
  description: string;
  printedSubtotalCents: Cents | null;
  printedVatCents: Cents | null;
  printedTotalCents: Cents | null;
  tipCents: Cents | null;
  handwrittenTotalCents: Cents | null;
  lineItems: FormLineItem[];
  amountBasis: AmountBasis;
  paymentStatus: PaymentStatus | null;
  paymentSourceId: string | null;
  categoryAccountId: string | null;
  taxTreatmentId: string | null;
  tipTaxTreatmentId: string | null;
  businessPurpose: string;
  vendorContactId: string | null;
  /** Flag codes the user has explicitly acknowledged. */
  acknowledgements: Record<string, boolean>;
}

export type FlagSeverity = "block" | "review" | "info";

export interface Flag {
  code: string;
  severity: FlagSeverity;
  message: string;
  /** If true the user must tick an acknowledgement before submitting. */
  requiresAck: boolean;
  field?: string;
}

export interface Check {
  id: string;
  label: string;
  expression: string;
  status: "ok" | "mismatch" | "rounding" | "not_applicable";
  differenceCents?: Cents;
}

export interface Calculated {
  id: string;
  label: string;
  cents: Cents;
  expression: string;
}

export interface CompanyRef {
  id: string;
  slug: string;
  name: string;
  legalNames: string[];
  colour: string;
  postingMode: "demo" | "live";
}

export type DraftStatus =
  | "extracting"
  | "extraction_failed"
  | "needs_review"
  | "submitting"
  | "submit_uncertain"
  | "submit_failed"
  | "partial"
  | "submitted"
  | "discarded";

export type SubmissionState =
  | "pending"
  | "creating"
  | "create_uncertain"
  | "create_failed"
  | "created"
  | "attach_failed"
  | "complete";

export interface PostingPlanLine {
  label: string;
  accountId: string;
  amountCents: Cents;
  taxTreatmentId: string;
  description: string;
}

export interface PostingPlan {
  workflow: "expense" | "bill";
  totalCents: Cents;
  lines: PostingPlanLine[];
}
