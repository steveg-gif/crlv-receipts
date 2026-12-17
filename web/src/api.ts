import type { CompanyRef, DraftForm, Extraction, Flag, Check, Calculated, PostingPlan, DraftStatus, SubmissionState } from "../../shared/types.js";

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: Record<string, any>,
  ) {
    super(body?.message ?? `Request failed (${status})`);
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { "x-crlv": "1" };
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body: payload, credentials: "same-origin" });
  } catch {
    throw new ApiError(0, { error: "offline", message: "No connection. Your work is kept on this screen; try again." });
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json);
  return json as T;
}

export const api = {
  get: <T>(url: string) => request<T>("GET", url),
  post: <T>(url: string, body?: unknown) => request<T>("POST", url, body ?? {}),
  put: <T>(url: string, body: unknown) => request<T>("PUT", url, body),
};

export interface Me {
  user: { id: string; email: string; name: string };
  companies: Array<CompanyRef & { role: "member" | "admin" }>;
  activeCompany: (CompanyRef & { role: "member" | "admin" }) | null;
  extractionMode: "demo" | "claude";
}

export interface Options {
  categories: Array<{ id: string; name: string }>;
  paymentSources: Array<{ id: string; nickname: string; kind: string }>;
  taxTreatments: Array<{ id: string; label: string }>;
  vendors: Array<{ id: string; name: string }>;
  issues: string[];
  syncedAt: string | null;
}

export interface SubmissionView {
  state: SubmissionState;
  workflow: "expense" | "bill";
  postingMode: "demo" | "live";
  marker: string;
  recordId: string | null;
  recordNumber: string | null;
  url: string | null;
  attachmentStatus: "none" | "pending" | "attached" | "failed";
  attempts: number;
  lastError: string | null;
  inProgress: boolean;
  updatedAt: string;
  completedAt: string | null;
}

export interface Draft {
  id: string;
  companyId: string;
  status: DraftStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
  image: { id: string; width: number; height: number; mime: string };
  extraction: Extraction | null;
  extractionError: string | null;
  form: DraftForm;
  review: { checks: Check[]; calculated: Calculated[]; flags: Flag[]; blockers: string[]; ready: boolean; plan: PostingPlan | null };
  duplicates: Array<{ draftId: string; reason: string }>;
  submission: SubmissionView | null;
  editable: boolean;
}

export interface DraftSummary {
  id: string;
  status: DraftStatus;
  supplierName: string;
  documentDate: string;
  totalCents: number | null;
  imageId: string;
  createdAt: string;
  updatedAt: string;
}

export interface HistoryItem extends SubmissionView {
  draftId: string;
  supplierName: string;
  documentDate: string;
  totalCents: number;
  submittedBy: string;
  createdAt: string;
}
