/**
 * Zoho Books adapter contract. Two implementations: LiveBooksClient (real API)
 * and DemoBooksClient (local, clearly labelled). The submission engine only
 * talks to this interface, which also makes failure-injection tests easy.
 */

export type RecordKind = "expense" | "bill";

export interface CreatedRecord {
  id: string;
  number: string | null;
  url: string | null;
}

export interface ExpenseLine {
  accountId: string;
  amount: string; // decimal string, e.g. "228.40"
  taxId: string | null;
  description: string;
}

export interface ExpenseInput {
  date: string;
  paidThroughAccountId: string;
  referenceNumber: string | null;
  description: string; // includes the reconciliation marker
  vendorId: string | null;
  isInclusiveTax: boolean;
  lines: ExpenseLine[];
}

export interface BillInput {
  vendorId: string;
  billNumber: string;
  date: string;
  dueDate: string;
  referenceNumber: string | null;
  notes: string; // includes the reconciliation marker
  isInclusiveTax: boolean;
  lines: ExpenseLine[];
}

export interface ZohoAccount {
  account_id: string;
  account_name: string;
  account_type: string;
  is_active: boolean;
}
export interface ZohoTax {
  tax_id: string;
  tax_name: string;
  tax_percentage: string | null;
}
export interface ZohoVendor {
  contact_id: string;
  contact_name: string;
}
export interface ZohoOrganization {
  organization_id: string;
  name: string;
}

export interface AttachmentFile {
  buf: Buffer;
  filename: string;
  mime: string;
}

export interface BooksClient {
  readonly mode: "demo" | "live";
  listOrganizations(): Promise<ZohoOrganization[]>;
  listAccounts(): Promise<ZohoAccount[]>;
  listTaxes(): Promise<ZohoTax[]>;
  listVendors(): Promise<ZohoVendor[]>;
  createVendor(name: string): Promise<ZohoVendor>;
  createExpense(input: ExpenseInput): Promise<CreatedRecord>;
  createBill(input: BillInput): Promise<CreatedRecord>;
  /** Find a record this app created, by the marker written into it. Used after uncertain outcomes. */
  findByMarker(kind: RecordKind, q: { date: string; marker: string; reference: string | null }): Promise<CreatedRecord | null>;
  attach(kind: RecordKind, recordId: string, file: AttachmentFile): Promise<void>;
}

/** Outcome unknown: timeout, dropped connection or 5xx. The record MAY exist. */
export class ZohoUncertainError extends Error {
  readonly kind = "uncertain";
}
/** Zoho definitely rejected the request (validation etc.). Nothing was created. */
export class ZohoRejectedError extends Error {
  readonly kind = "rejected";
  constructor(
    message: string,
    public zohoCode?: number | string,
    public httpStatus?: number,
  ) {
    super(message);
  }
}
/** Credentials expired/revoked; an admin must reconnect. Nothing was created. */
export class ZohoAuthError extends Error {
  readonly kind = "auth";
}
/** Live posting not possible because setup is incomplete. */
export class ZohoNotConfiguredError extends Error {
  readonly kind = "not_configured";
}

export type ZohoError = ZohoUncertainError | ZohoRejectedError | ZohoAuthError | ZohoNotConfiguredError;

export function isZohoError(e: unknown): e is ZohoError {
  return (
    e instanceof ZohoUncertainError ||
    e instanceof ZohoRejectedError ||
    e instanceof ZohoAuthError ||
    e instanceof ZohoNotConfiguredError
  );
}
