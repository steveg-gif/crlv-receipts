/**
 * DEMO Books client. Stores records in the local `demo_zoho_records` table so
 * the whole flow can be exercised without Zoho credentials. Every record id is
 * prefixed DEMO- and the UI labels results as not sent to Zoho.
 *
 * Simulated failures (only when DEMO_FAILURES=true): put [[timeout]],
 * [[timeout-after-create]], [[reject]] or [[attach-fail]] in the business purpose.
 */
import type { DB } from "../db/db.js";
import { now } from "../db/db.js";
import { newId } from "../lib/crypto.js";
import {
  type AttachmentFile,
  type BillInput,
  type BooksClient,
  type CreatedRecord,
  type ExpenseInput,
  type RecordKind,
  type ZohoAccount,
  type ZohoTax,
  type ZohoVendor,
  ZohoRejectedError,
  ZohoUncertainError,
} from "./types.js";

export const DEMO_ACCOUNTS: ZohoAccount[] = [
  { account_id: "demo-acc-meals", account_name: "Meals & Entertainment (demo)", account_type: "expense", is_active: true },
  { account_id: "demo-acc-travel", account_name: "Travel (demo)", account_type: "expense", is_active: true },
  { account_id: "demo-acc-fuel", account_name: "Fuel (demo)", account_type: "expense", is_active: true },
  { account_id: "demo-acc-repairs", account_name: "Repairs & Maintenance (demo)", account_type: "expense", is_active: true },
  { account_id: "demo-acc-subcontract", account_name: "Subcontractors (demo)", account_type: "cost_of_goods_sold", is_active: true },
  { account_id: "demo-acc-office", account_name: "Office Supplies (demo)", account_type: "expense", is_active: true },
  { account_id: "demo-acc-bizcard", account_name: "Business Credit Card (demo)", account_type: "credit_card", is_active: true },
  { account_id: "demo-acc-bank", account_name: "Business Cheque Account (demo)", account_type: "bank", is_active: true },
  { account_id: "demo-acc-petty", account_name: "Petty Cash (demo)", account_type: "cash", is_active: true },
  { account_id: "demo-acc-reimb", account_name: "Employee Reimbursements (demo)", account_type: "other_current_liability", is_active: true },
];
export const DEMO_TAXES: ZohoTax[] = [
  { tax_id: "demo-tax-std", tax_name: "Standard rate VAT (demo)", tax_percentage: "15" },
  { tax_id: "demo-tax-zero", tax_name: "Zero rated (demo)", tax_percentage: "0" },
];

export class DemoBooksClient implements BooksClient {
  readonly mode = "demo" as const;
  constructor(
    private db: DB,
    private companyId: string,
    private simulateFailures: boolean,
  ) {}

  private sim(text: string, token: string) {
    return this.simulateFailures && text.includes(`[[${token}]]`);
  }

  async listOrganizations() {
    return [{ organization_id: `demo-org-${this.companyId.slice(0, 8)}`, name: "Demo organisation" }];
  }
  async listAccounts() {
    return DEMO_ACCOUNTS;
  }
  async listTaxes() {
    return DEMO_TAXES;
  }
  async listVendors(): Promise<ZohoVendor[]> {
    return this.db
      .prepare("SELECT id AS contact_id, json_extract(payload,'$.name') AS contact_name FROM demo_zoho_records WHERE company_id = ? AND kind = 'vendor'")
      .all(this.companyId) as ZohoVendor[];
  }
  async createVendor(name: string): Promise<ZohoVendor> {
    const id = `DEMO-VND-${newId().slice(0, 8)}`;
    this.db.prepare("INSERT INTO demo_zoho_records (id, company_id, kind, payload, created_at) VALUES (?, ?, 'vendor', ?, ?)").run(id, this.companyId, JSON.stringify({ name }), now());
    return { contact_id: id, contact_name: name };
  }

  private create(kind: RecordKind, payload: object, text: string): CreatedRecord {
    if (this.sim(text, "timeout")) throw new ZohoUncertainError("Simulated timeout before the record was created");
    if (this.sim(text, "reject")) throw new ZohoRejectedError("Simulated validation error from Zoho", 1001, 400);
    const id = `DEMO-${kind === "expense" ? "EXP" : "BILL"}-${newId().slice(0, 8).toUpperCase()}`;
    this.db.prepare("INSERT INTO demo_zoho_records (id, company_id, kind, payload, created_at) VALUES (?, ?, ?, ?, ?)").run(id, this.companyId, kind, JSON.stringify(payload), now());
    if (this.sim(text, "timeout-after-create")) {
      // Record exists but the "response" is lost: recovery must reconcile, not create again.
      // Remove the token so the retry succeeds.
      this.db.prepare("UPDATE demo_zoho_records SET payload = replace(payload, '[[timeout-after-create]]', '') WHERE id = ?").run(id);
      throw new ZohoUncertainError("Simulated timeout after the record was created");
    }
    return { id, number: id, url: null };
  }

  async createExpense(input: ExpenseInput) {
    return this.create("expense", input, input.description);
  }
  async createBill(input: BillInput) {
    return this.create("bill", input, input.notes);
  }
  async findByMarker(kind: RecordKind, q: { marker: string }) {
    const row = this.db
      .prepare("SELECT id FROM demo_zoho_records WHERE company_id = ? AND kind = ? AND instr(payload, ?) > 0")
      .get(this.companyId, kind, q.marker) as { id: string } | undefined;
    return row ? { id: row.id, number: row.id, url: null } : null;
  }
  async attach(_kind: RecordKind, recordId: string, file: AttachmentFile) {
    const row = this.db.prepare("SELECT payload, attachment FROM demo_zoho_records WHERE id = ?").get(recordId) as { payload: string; attachment: string | null } | undefined;
    if (!row) throw new ZohoRejectedError("Demo record not found");
    if (this.sim(row.payload, "attach-fail") && !row.attachment) {
      // Fail once, then succeed on retry.
      this.db.prepare("UPDATE demo_zoho_records SET attachment = 'failed-once' WHERE id = ?").run(recordId);
      throw new ZohoUncertainError("Simulated attachment upload failure");
    }
    this.db.prepare("UPDATE demo_zoho_records SET attachment = ? WHERE id = ?").run(`${file.filename} (${file.buf.length} bytes)`, recordId);
  }
}
