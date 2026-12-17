import type { FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "../config.js";
import type { DB } from "../db/db.js";
import { now } from "../db/db.js";
import { randomToken, sha256 } from "../lib/crypto.js";
import { HttpError, forbidden } from "../lib/errors.js";
import { type CompanyRow, getCompany, membership } from "../repo.js";

export const COOKIE = "crlv_sid";

export interface AuthContext {
  userId: string;
  email: string;
  name: string;
  tokenHash: string;
  activeCompanyId: string | null;
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}

export function createSession(db: DB, cfg: Config, reply: FastifyReply, userId: string, activeCompanyId: string | null) {
  const token = randomToken(32);
  const expires = new Date(Date.now() + cfg.SESSION_DAYS * 86400_000);
  db.prepare("INSERT INTO sessions (token_hash, user_id, active_company_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(
    sha256(token),
    userId,
    activeCompanyId,
    now(),
    expires.toISOString(),
  );
  reply.setCookie(COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: cfg.cookieSecure,
    path: "/",
    expires,
  });
}

export function loadAuth(db: DB, req: FastifyRequest): AuthContext | null {
  const token = req.cookies[COOKIE];
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT s.token_hash, s.user_id, s.active_company_id, s.expires_at, u.email, u.name, u.disabled
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
    )
    .get(sha256(token)) as
    | { token_hash: string; user_id: string; active_company_id: string | null; expires_at: string; email: string; name: string; disabled: number }
    | undefined;
  if (!row || row.disabled || row.expires_at < now()) return null;
  return { userId: row.user_id, email: row.email, name: row.name, tokenHash: row.token_hash, activeCompanyId: row.active_company_id };
}

export function requireAuth(req: FastifyRequest): AuthContext {
  if (!req.auth) throw new HttpError(401, "unauthenticated", "Please sign in.");
  return req.auth;
}

/**
 * The company for this request comes from the server-side session, never from
 * the browser, and membership is re-checked on every call.
 */
export function requireCompany(db: DB, req: FastifyRequest): { auth: AuthContext; company: CompanyRow; role: "member" | "admin" } {
  const auth = requireAuth(req);
  if (!auth.activeCompanyId) throw new HttpError(409, "no_company", "Select a company first.");
  const m = membership(db, auth.userId, auth.activeCompanyId);
  if (!m) throw forbidden();
  const company = getCompany(db, auth.activeCompanyId);
  if (!company) throw forbidden();
  return { auth, company, role: m.role };
}

export function requireAdmin(db: DB, req: FastifyRequest) {
  const ctx = requireCompany(db, req);
  if (ctx.role !== "admin") throw forbidden("Only a company admin can change Zoho settings.");
  return ctx;
}

/** Tiny in-memory login throttle (per process). */
export class LoginThrottle {
  private hits = new Map<string, { n: number; first: number }>();
  constructor(
    private max = 10,
    private windowMs = 15 * 60_000,
  ) {}
  check(key: string) {
    const t = Date.now();
    const h = this.hits.get(key);
    if (!h || t - h.first > this.windowMs) return true;
    return h.n < this.max;
  }
  fail(key: string) {
    const t = Date.now();
    const h = this.hits.get(key);
    if (!h || t - h.first > this.windowMs) this.hits.set(key, { n: 1, first: t });
    else h.n++;
  }
  reset(key: string) {
    this.hits.delete(key);
  }
}
