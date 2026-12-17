import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { ZodError } from "zod";
import type { Config } from "./config.js";
import type { DB } from "./db/db.js";
import { loadAuth } from "./auth/session.js";
import { HttpError } from "./lib/errors.js";
import type { Extractor } from "./extraction/extractor.js";
import type { ImageStore } from "./storage/images.js";
import type { ZohoConnections } from "./zoho/connection.js";
import type { BooksClient } from "./zoho/types.js";
import type { CompanyRow } from "./repo.js";
import { authRoutes } from "./routes/auth.js";
import { draftRoutes } from "./routes/drafts.js";
import { adminRoutes } from "./routes/admin.js";

export interface Services {
  cfg: Config;
  db: DB;
  images: ImageStore;
  extractor: Extractor;
  zoho: ZohoConnections;
  /** Override the posting client (tests inject fakes). */
  clientFor?: (company: CompanyRow) => BooksClient;
  reconcileGraceMs?: number;
}

export async function buildApp(s: Services, opts: { logger?: boolean; webDist?: string } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger
      ? {
          level: "info",
          redact: ["req.headers.cookie", "req.headers.authorization"],
          // Never log query strings: the OAuth callback carries an authorisation code.
          serializers: { req: (req) => ({ method: req.method, url: String(req.url).split("?")[0] }) },
        }
      : false,
    bodyLimit: 1024 * 1024,
    trustProxy: true,
  });

  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: s.cfg.maxUploadBytes, files: 1, fields: 5 } });

  app.decorateRequest("auth", null);
  app.addHook("onRequest", async (req) => {
    req.auth = loadAuth(s.db, req);
    // CSRF defence: state-changing API calls must carry a custom header, which
    // cross-site forms cannot send (no CORS is enabled). Cookies are SameSite=Lax too.
    if (req.url.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers["x-crlv"] !== "1") {
      throw new HttpError(403, "csrf", "Missing request header.");
    }
  });
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "same-origin");
    reply.header("x-frame-options", "DENY");
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      return reply.status(err.statusCode).send({ error: err.code, message: err.message, ...err.extra });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: "invalid", message: "Invalid input.", issues: err.issues.slice(0, 10).map((i) => ({ path: i.path.join("."), message: i.message })) });
    }
    const e = err as { statusCode?: number; code?: string; message?: string };
    if (e.code === "FST_REQ_FILE_TOO_LARGE") {
      return reply.status(413).send({ error: "too_large", message: `Image is too large (max ${s.cfg.MAX_UPLOAD_MB} MB).` });
    }
    if (e.statusCode && e.statusCode < 500) return reply.status(e.statusCode).send({ error: "bad_request", message: e.message });
    req.log.error({ err: { message: e.message, code: e.code } }, "unhandled error");
    return reply.status(500).send({ error: "server_error", message: "Something went wrong. Your saved drafts are safe." });
  });

  app.get("/api/health", async () => ({ ok: true }));
  await app.register(async (r) => authRoutes(r, s));
  await app.register(async (r) => draftRoutes(r, s));
  await app.register(async (r) => adminRoutes(r, s));

  const dist = opts.webDist;
  if (dist && fs.existsSync(path.join(dist, "index.html"))) {
    await app.register(fastifyStatic, { root: dist, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.status(404).send({ error: "not_found", message: "Not found" });
      return reply.sendFile("index.html");
    });
  }
  return app;
}
