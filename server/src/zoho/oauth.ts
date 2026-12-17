/**
 * Zoho OAuth 2.0 (server-based client, multi data centre).
 *
 * UNVERIFIED against current Zoho docs from this build environment (zoho.com
 * was not reachable). Based on Zoho's documented multi-DC flow: the consent
 * redirect carries `accounts-server` and `location`; the token response carries
 * `api_domain`. See README "Zoho verification checklist".
 */
import type { Config } from "../config.js";
import { ZohoAuthError, ZohoRejectedError, ZohoUncertainError } from "./types.js";

export const ZOHO_SCOPES = [
  "ZohoBooks.settings.READ", // organisations, taxes
  "ZohoBooks.accountants.READ", // chart of accounts
  "ZohoBooks.contacts.READ",
  "ZohoBooks.contacts.CREATE",
  "ZohoBooks.expenses.READ",
  "ZohoBooks.expenses.CREATE",
  "ZohoBooks.expenses.UPDATE", // receipt attachment
  "ZohoBooks.bills.READ",
  "ZohoBooks.bills.CREATE",
  "ZohoBooks.bills.UPDATE", // bill attachment
];

// Only accept Zoho-owned hosts returned in redirects/token responses.
const ACCOUNTS_HOST = /^https:\/\/accounts\.zoho(?:cloud)?\.(?:com|eu|in|com\.au|jp|ca|sa|uk|com\.cn)$/;
const API_HOST = /^https:\/\/(?:www\.)?zohoapis(?:\.zohocloud)?\.(?:com|eu|in|com\.au|jp|ca|sa|uk|com\.cn)$/;

export function isTrustedAccountsServer(url: string) {
  return ACCOUNTS_HOST.test(url.replace(/\/+$/, ""));
}
export function isTrustedApiDomain(url: string) {
  return API_HOST.test(url.replace(/\/+$/, ""));
}

export function authorizeUrl(cfg: Config, state: string): string {
  const u = new URL("/oauth/v2/auth", cfg.ZOHO_ACCOUNTS_URL);
  u.searchParams.set("scope", ZOHO_SCOPES.join(","));
  u.searchParams.set("client_id", cfg.ZOHO_CLIENT_ID ?? "");
  u.searchParams.set("response_type", "code");
  u.searchParams.set("access_type", "offline");
  u.searchParams.set("prompt", "consent");
  u.searchParams.set("redirect_uri", cfg.ZOHO_REDIRECT_URI ?? "");
  u.searchParams.set("state", state);
  return u.toString();
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  apiDomain?: string;
  expiresInSec: number;
  scope?: string;
}

async function tokenRequest(cfg: Config, accountsServer: string, params: Record<string, string>): Promise<TokenSet> {
  if (!isTrustedAccountsServer(accountsServer)) throw new ZohoRejectedError("Untrusted Zoho accounts server");
  const body = new URLSearchParams({
    client_id: cfg.ZOHO_CLIENT_ID ?? "",
    client_secret: cfg.ZOHO_CLIENT_SECRET ?? "",
    ...params,
  });
  let res: Response;
  try {
    res = await fetch(`${accountsServer.replace(/\/+$/, "")}/oauth/v2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(cfg.ZOHO_HTTP_TIMEOUT_MS),
    });
  } catch {
    throw new ZohoUncertainError("Could not reach Zoho accounts server");
  }
  if (res.status >= 500) throw new ZohoUncertainError(`Zoho accounts server error ${res.status}`);
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof json.error === "string" || typeof json.access_token !== "string") {
    // Do not include the response body: it could echo credentials.
    const err = typeof json.error === "string" ? json.error : `HTTP ${res.status}`;
    if (params.grant_type === "refresh_token") throw new ZohoAuthError(`Zoho token refresh failed (${err}). Reconnect Zoho.`);
    throw new ZohoRejectedError(`Zoho token exchange failed (${err})`);
  }
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === "string" ? json.refresh_token : undefined,
    apiDomain: typeof json.api_domain === "string" ? json.api_domain : undefined,
    expiresInSec: typeof json.expires_in === "number" ? json.expires_in : 3600,
    scope: typeof json.scope === "string" ? json.scope : undefined,
  };
}

export function exchangeCode(cfg: Config, accountsServer: string, code: string) {
  return tokenRequest(cfg, accountsServer, {
    grant_type: "authorization_code",
    redirect_uri: cfg.ZOHO_REDIRECT_URI ?? "",
    code,
  });
}

export function refreshAccessToken(cfg: Config, accountsServer: string, refreshToken: string) {
  return tokenRequest(cfg, accountsServer, { grant_type: "refresh_token", refresh_token: refreshToken });
}

/** books.zoho.<tld> web host for deep links, derived from api domain (unverified link format). */
export function booksWebHost(apiDomain: string): string | null {
  const m = /zohoapis(\.zohocloud)?\.([a-z.]+)$/.exec(new URL(apiDomain).hostname);
  if (!m) return null;
  return `https://books.zoho${m[1] ?? ""}.${m[2]}`;
}
