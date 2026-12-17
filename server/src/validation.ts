import { z } from "zod";
import { DOCUMENT_TYPES } from "../../shared/types.js";

const cents = z.number().int().min(-100_000_000_00).max(100_000_000_00).nullable();
const str = (max: number) => z.string().max(max);
const date = z.union([z.literal(""), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]);

/** Server-side validation of the editable review form. Unknown keys are dropped. */
export const DraftFormSchema = z.object({
  documentType: z.enum(DOCUMENT_TYPES).nullable(),
  supplierName: str(200),
  supplierVatNumber: str(30),
  customerName: str(200),
  documentDate: date,
  dueDate: date,
  reference: str(60),
  currency: str(3),
  description: str(300),
  printedSubtotalCents: cents,
  printedVatCents: cents,
  printedTotalCents: cents,
  tipCents: cents,
  handwrittenTotalCents: cents,
  lineItems: z
    .array(
      z.object({
        description: str(200),
        quantity: str(20),
        unitPriceCents: cents,
        amountCents: cents,
      }),
    )
    .max(100),
  amountBasis: z.enum(["printed_total", "handwritten_total"]),
  paymentStatus: z.enum(["paid", "unpaid"]).nullable(),
  paymentSourceId: str(64).nullable(),
  categoryAccountId: str(64).nullable(),
  taxTreatmentId: str(64).nullable(),
  tipTaxTreatmentId: str(64).nullable(),
  businessPurpose: str(120),
  vendorContactId: str(64).nullable(),
  acknowledgements: z.record(z.string().max(40), z.boolean()),
});

export const LoginBody = z.object({ email: z.string().email().max(200), password: z.string().min(1).max(200) });
export const SwitchCompanyBody = z.object({ companyId: z.string().max(64) });
export const UpdateDraftBody = z.object({ version: z.number().int().positive(), form: DraftFormSchema });
