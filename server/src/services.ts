import path from "node:path";
import type { Config } from "./config.js";
import { type DB, migrate, openDb } from "./db/db.js";
import { ClaudeExtractor, DemoExtractor, type Extractor } from "./extraction/extractor.js";
import { ImageStore } from "./storage/images.js";
import { ZohoConnections } from "./zoho/connection.js";
import type { Services } from "./app.js";

export function createServices(cfg: Config, overrides: Partial<Services> & { db?: DB } = {}): Services {
  const db = overrides.db ?? openDb(path.join(cfg.dataDir, "app.db"));
  migrate(db);
  // Recover from a crash/restart during extraction: keep the photo, let the user retry or type details.
  db.prepare(
    "UPDATE drafts SET status = 'extraction_failed', extraction_error = 'Extraction was interrupted. Your photo is saved; try again or type the details.' WHERE status = 'extracting'",
  ).run();
  const extractor: Extractor =
    overrides.extractor ??
    (cfg.EXTRACTION_MODE === "claude" ? new ClaudeExtractor(cfg.ANTHROPIC_MODEL, cfg.ANTHROPIC_EFFORT, cfg.EXTRACTION_TIMEOUT_MS) : new DemoExtractor());
  return {
    cfg,
    db,
    extractor,
    images: overrides.images ?? new ImageStore(path.join(cfg.dataDir, "images"), cfg.maxUploadBytes),
    zoho: overrides.zoho ?? new ZohoConnections(db, cfg, { simulateDemoFailures: process.env.DEMO_FAILURES === "true" }),
    clientFor: overrides.clientFor,
    reconcileGraceMs: overrides.reconcileGraceMs,
  };
}
