import path from "node:path";
import { loadConfig } from "../config.js";
import { migrate, openDb } from "../db/db.js";

const cfg = loadConfig();
const db = openDb(path.join(cfg.dataDir, "app.db"));
const ran = migrate(db);
console.log(ran.length ? `Applied: ${ran.join(", ")}` : "Database is up to date.");
