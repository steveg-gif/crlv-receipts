import type { DB } from "../db/db.js";
import { now } from "../db/db.js";

const SECRET_KEYS = /token|secret|password|authorization|cookie|api[_-]?key|code$/i;

/** Strip anything secret-looking and cap size; audit must never hold credentials or whole documents. */
function scrub(v: unknown, depth = 0): unknown {
  if (depth > 4) return "[depth]";
  if (typeof v === "string") return v.length > 300 ? `${v.slice(0, 300)}…` : v;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => scrub(x, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = SECRET_KEYS.test(k) ? "[redacted]" : scrub(val, depth + 1);
    return out;
  }
  return v;
}

export interface AuditInput {
  companyId?: string | null;
  userId?: string | null;
  draftId?: string | null;
  type: string;
  detail?: Record<string, unknown>;
}

export function audit(db: DB, e: AuditInput) {
  db.prepare(
    "INSERT INTO audit_events (company_id, user_id, draft_id, type, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(e.companyId ?? null, e.userId ?? null, e.draftId ?? null, e.type, JSON.stringify(scrub(e.detail ?? {})), now());
}
