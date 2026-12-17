/** Create the CRLV and Nationwide companies with clearly labelled DEMO mappings. Safe to re-run. */
import path from "node:path";
import { loadConfig } from "../config.js";
import { migrate, openDb } from "../db/db.js";
import { ensureCompanies, seedDemoMappings } from "../seed.js";

const cfg = loadConfig();
const db = openDb(path.join(cfg.dataDir, "app.db"));
migrate(db);
const ids = ensureCompanies(db);
for (const [slug, id] of Object.entries(ids)) {
  const seeded = await seedDemoMappings(db, id);
  console.log(`${slug}: ${seeded ? "demo mappings created" : "already has mappings (unchanged)"}`);
}
console.log("Next: npm run user:add -- --email you@example.com --name \"Your Name\" --companies crlv,nationwide --role admin");
