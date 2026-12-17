import type { Config } from "../config.js";
import type { DB } from "../db/db.js";
import { now } from "../db/db.js";
import { SecretBox } from "../lib/crypto.js";
import { DemoBooksClient } from "./demo.js";
import { LiveBooksClient, type TokenProvider } from "./live.js";
import { isTrustedApiDomain, refreshAccessToken, type TokenSet } from "./oauth.js";
import { type BooksClient, ZohoAuthError, ZohoNotConfiguredError } from "./types.js";

interface ConnRow {
  company_id: string;
  accounts_server: string;
  api_domain: string;
  organization_id: string | null;
  organization_name: string | null;
  refresh_token_enc: string;
  access_token_enc: string | null;
  access_expires_at: string | null;
  status: "connected" | "reauth_required";
  connected_at: string;
  last_error: string | null;
}

export interface ConnectionStatus {
  connected: boolean;
  status: "not_connected" | "connected" | "reauth_required";
  organizationId: string | null;
  organizationName: string | null;
  apiDomain: string | null;
  connectedAt: string | null;
  lastError: string | null;
}

/** Owns Zoho credentials. Tokens are only ever decrypted here, in memory, on the server. */
export class ZohoConnections {
  private box: SecretBox | null;
  private refreshing = new Map<string, Promise<string>>();

  constructor(
    private db: DB,
    private cfg: Config,
    private opts: { simulateDemoFailures: boolean } = { simulateDemoFailures: false },
  ) {
    this.box = cfg.TOKEN_ENCRYPTION_KEY ? new SecretBox(cfg.TOKEN_ENCRYPTION_KEY) : null;
  }

  private row(companyId: string) {
    return this.db.prepare("SELECT * FROM zoho_connections WHERE company_id = ?").get(companyId) as ConnRow | undefined;
  }

  status(companyId: string): ConnectionStatus {
    const r = this.row(companyId);
    if (!r) return { connected: false, status: "not_connected", organizationId: null, organizationName: null, apiDomain: null, connectedAt: null, lastError: null };
    return {
      connected: r.status === "connected",
      status: r.status,
      organizationId: r.organization_id,
      organizationName: r.organization_name,
      apiDomain: r.api_domain,
      connectedAt: r.connected_at,
      lastError: r.last_error,
    };
  }

  private requireBox(): SecretBox {
    if (!this.box) throw new ZohoNotConfiguredError("TOKEN_ENCRYPTION_KEY is not set on the server");
    return this.box;
  }

  saveTokens(companyId: string, userId: string, accountsServer: string, t: TokenSet) {
    const box = this.requireBox();
    if (!t.refreshToken) throw new ZohoAuthError("Zoho did not return a refresh token. Reconnect and approve offline access.");
    if (!t.apiDomain || !isTrustedApiDomain(t.apiDomain)) throw new ZohoAuthError("Zoho did not return a recognised API domain.");
    const expires = new Date(Date.now() + (t.expiresInSec - 120) * 1000).toISOString();
    this.db
      .prepare(
        `INSERT INTO zoho_connections (company_id, accounts_server, api_domain, refresh_token_enc, access_token_enc, access_expires_at, scopes, status, connected_by, connected_at, organization_id, organization_name, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'connected', ?, ?, NULL, NULL, NULL)
         ON CONFLICT(company_id) DO UPDATE SET accounts_server = excluded.accounts_server, api_domain = excluded.api_domain,
           refresh_token_enc = excluded.refresh_token_enc, access_token_enc = excluded.access_token_enc,
           access_expires_at = excluded.access_expires_at, scopes = excluded.scopes, status = 'connected',
           connected_by = excluded.connected_by, connected_at = excluded.connected_at, last_error = NULL`,
      )
      .run(companyId, accountsServer, t.apiDomain, box.seal(t.refreshToken), box.seal(t.accessToken), expires, t.scope ?? null, userId, now());
  }

  setOrganization(companyId: string, orgId: string, orgName: string) {
    // One Zoho organisation may only be linked to one company.
    const clash = this.db
      .prepare("SELECT company_id FROM zoho_connections WHERE organization_id = ? AND company_id <> ?")
      .get(orgId, companyId);
    if (clash) throw new ZohoAuthError("That Zoho organisation is already linked to another company.");
    this.db.prepare("UPDATE zoho_connections SET organization_id = ?, organization_name = ? WHERE company_id = ?").run(orgId, orgName, companyId);
  }

  disconnect(companyId: string) {
    this.db.prepare("DELETE FROM zoho_connections WHERE company_id = ?").run(companyId);
  }

  private markReauth(companyId: string, message: string) {
    this.db.prepare("UPDATE zoho_connections SET status = 'reauth_required', last_error = ?, access_token_enc = NULL WHERE company_id = ?").run(message.slice(0, 300), companyId);
  }

  tokenProvider(companyId: string): TokenProvider {
    const r = this.row(companyId);
    if (!r) throw new ZohoNotConfiguredError("Zoho is not connected for this company");
    if (r.status !== "connected") throw new ZohoAuthError("Zoho credentials expired or were revoked. An admin must reconnect Zoho.");
    const box = this.requireBox();
    return {
      apiDomain: r.api_domain,
      organizationId: r.organization_id,
      accessToken: async (force = false) => {
        const cur = this.row(companyId);
        if (!cur || cur.status !== "connected") throw new ZohoAuthError("Zoho credentials expired. An admin must reconnect Zoho.");
        if (!force && cur.access_token_enc && cur.access_expires_at && cur.access_expires_at > now()) {
          return box.open(cur.access_token_enc);
        }
        // Single-flight refresh per company.
        let p = this.refreshing.get(companyId);
        if (!p) {
          p = (async () => {
            try {
              const t = await refreshAccessToken(this.cfg, cur.accounts_server, box.open(cur.refresh_token_enc));
              const expires = new Date(Date.now() + (t.expiresInSec - 120) * 1000).toISOString();
              this.db.prepare("UPDATE zoho_connections SET access_token_enc = ?, access_expires_at = ?, last_error = NULL WHERE company_id = ?").run(box.seal(t.accessToken), expires, companyId);
              return t.accessToken;
            } catch (e) {
              if (e instanceof ZohoAuthError) this.markReauth(companyId, e.message);
              throw e;
            } finally {
              this.refreshing.delete(companyId);
            }
          })();
          this.refreshing.set(companyId, p);
        }
        return p;
      },
    };
  }

  /** Live client for an org-linked connection (used for sync and live posting). */
  liveClient(companyId: string): LiveBooksClient {
    if (!this.cfg.zohoConfigured) throw new ZohoNotConfiguredError("Zoho OAuth is not configured on the server (see README).");
    return new LiveBooksClient(this.tokenProvider(companyId), this.cfg.ZOHO_HTTP_TIMEOUT_MS);
  }

  demoClient(companyId: string): DemoBooksClient {
    return new DemoBooksClient(this.db, companyId, this.opts.simulateDemoFailures);
  }

  /** Client used for posting, per company posting mode. */
  postingClient(company: { id: string; posting_mode: string }): BooksClient {
    if (company.posting_mode !== "live") return this.demoClient(company.id);
    const s = this.status(company.id);
    if (!s.organizationId) throw new ZohoNotConfiguredError("No Zoho organisation selected for this company.");
    return this.liveClient(company.id);
  }

  /** Client used for reference-data sync: live when connected, otherwise demo data. */
  syncClient(companyId: string): BooksClient {
    const s = this.status(companyId);
    return s.status !== "not_connected" && s.organizationId ? this.liveClient(companyId) : this.demoClient(companyId);
  }
}
