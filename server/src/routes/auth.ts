import type { FastifyInstance } from "fastify";
import type { Services } from "../app.js";
import { COOKIE, LoginThrottle, createSession, requireAuth } from "../auth/session.js";
import { audit } from "../lib/audit.js";
import { verifyPassword } from "../lib/crypto.js";
import { HttpError, forbidden } from "../lib/errors.js";
import { companyRef, membership, userCompanies } from "../repo.js";
import { LoginBody, SwitchCompanyBody } from "../validation.js";

// A real-looking hash so unknown emails take the same time as wrong passwords.
const DUMMY_HASH = "scrypt$32768$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

export async function authRoutes(app: FastifyInstance, s: Services) {
  const throttle = new LoginThrottle();

  app.post("/api/auth/login", async (req, reply) => {
    const body = LoginBody.parse(req.body);
    const key = `${req.ip}|${body.email.toLowerCase()}`;
    if (!throttle.check(key)) throw new HttpError(429, "throttled", "Too many attempts. Wait 15 minutes and try again.");
    const user = s.db.prepare("SELECT id, password_hash, disabled FROM users WHERE email = ?").get(body.email) as
      | { id: string; password_hash: string; disabled: number }
      | undefined;
    const ok = await verifyPassword(body.password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok || user.disabled) {
      throttle.fail(key);
      throw new HttpError(401, "invalid_login", "Email or password is incorrect.");
    }
    throttle.reset(key);
    const companies = userCompanies(s.db, user.id);
    createSession(s.db, s.cfg, reply, user.id, companies.length === 1 ? companies[0]!.id : null);
    audit(s.db, { userId: user.id, type: "login" });
    return { ok: true };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    if (req.auth) s.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(req.auth.tokenHash);
    reply.clearCookie(COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/me", async (req) => {
    const auth = requireAuth(req);
    const companies = userCompanies(s.db, auth.userId).map((c) => ({ ...companyRef(c), role: c.role }));
    const active = companies.find((c) => c.id === auth.activeCompanyId) ?? null;
    return {
      user: { id: auth.userId, email: auth.email, name: auth.name },
      companies,
      activeCompany: active,
      extractionMode: s.extractor.mode,
    };
  });

  app.post("/api/session/company", async (req) => {
    const auth = requireAuth(req);
    const { companyId } = SwitchCompanyBody.parse(req.body);
    if (!membership(s.db, auth.userId, companyId)) throw forbidden();
    s.db.prepare("UPDATE sessions SET active_company_id = ? WHERE token_hash = ?").run(companyId, auth.tokenHash);
    audit(s.db, { userId: auth.userId, companyId, type: "company_selected" });
    return { ok: true };
  });
}
