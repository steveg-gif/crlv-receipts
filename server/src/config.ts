import path from "node:path";
import { z } from "zod";

const Env = z.object({
  NODE_ENV: z.string().default("development"),
  PORT: z.coerce.number().int().default(8787),
  HOST: z.string().default("127.0.0.1"),
  APP_BASE_URL: z.string().url().default("http://localhost:5173"),
  DATA_DIR: z.string().default("./data"),
  /** base64 of 32 random bytes; encrypts Zoho tokens at rest. */
  TOKEN_ENCRYPTION_KEY: z.string().optional(),
  COOKIE_SECURE: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true")),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(15),
  SESSION_DAYS: z.coerce.number().positive().default(14),

  EXTRACTION_MODE: z.enum(["demo", "claude"]).default("demo"),
  ANTHROPIC_MODEL: z.string().default("claude-opus-5-5"),
  ANTHROPIC_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
  EXTRACTION_TIMEOUT_MS: z.coerce.number().int().default(90_000),

  ZOHO_CLIENT_ID: z.string().optional(),
  ZOHO_CLIENT_SECRET: z.string().optional(),
  ZOHO_REDIRECT_URI: z.string().optional(),
  /** Where the consent screen starts; Zoho redirects back with the user's real accounts server. */
  ZOHO_ACCOUNTS_URL: z.string().url().default("https://accounts.zoho.com"),
  ZOHO_HTTP_TIMEOUT_MS: z.coerce.number().int().default(30_000),
});

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const e = Env.parse(env);
  const production = e.NODE_ENV === "production";
  return {
    ...e,
    production,
    dataDir: path.resolve(e.DATA_DIR),
    cookieSecure: e.COOKIE_SECURE ?? production,
    maxUploadBytes: Math.round(e.MAX_UPLOAD_MB * 1024 * 1024),
    zohoConfigured: !!(e.ZOHO_CLIENT_ID && e.ZOHO_CLIENT_SECRET && e.ZOHO_REDIRECT_URI && e.TOKEN_ENCRYPTION_KEY),
  };
}
