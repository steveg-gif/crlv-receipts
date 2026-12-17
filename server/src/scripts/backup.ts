/**
 * Consistent online backup of the database plus a copy of the private image store.
 *   npm run backup -- [--out /path/to/backups]
 * Store backups encrypted and off the server (they contain financial documents).
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../config.js";
import { openDb } from "../db/db.js";

const cfg = loadConfig();
const { values } = parseArgs({ options: { out: { type: "string" } } });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dest = path.resolve(values.out ?? path.join(cfg.dataDir, "backups"), stamp);
fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
const db = openDb(path.join(cfg.dataDir, "app.db"));
await db.backup(path.join(dest, "app.db"));
db.close();
const images = path.join(cfg.dataDir, "images");
if (fs.existsSync(images)) fs.cpSync(images, path.join(dest, "images"), { recursive: true });
console.log(`Backup written to ${dest}`);
