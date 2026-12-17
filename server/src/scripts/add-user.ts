/**
 * Add or update a user.
 *   npm run user:add -- --email a@b.co --name "Name" --companies crlv,nationwide [--role admin]
 * Password comes from NEW_USER_PASSWORD, or a random one is generated and printed once.
 */
import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../config.js";
import { migrate, openDb } from "../db/db.js";
import { randomToken } from "../lib/crypto.js";
import { addUser } from "../seed.js";

const { values } = parseArgs({
  options: { email: { type: "string" }, name: { type: "string" }, companies: { type: "string" }, role: { type: "string", default: "member" } },
});
if (!values.email || !values.name || !values.companies) {
  console.error('Usage: npm run user:add -- --email a@b.co --name "Name" --companies crlv,nationwide [--role admin]');
  process.exit(1);
}
const role = values.role === "admin" ? "admin" : "member";
const cfg = loadConfig();
const db = openDb(path.join(cfg.dataDir, "app.db"));
migrate(db);
const memberships = values.companies.split(",").map((slug) => {
  const row = db.prepare("SELECT id FROM companies WHERE slug = ?").get(slug.trim()) as { id: string } | undefined;
  if (!row) {
    console.error(`Unknown company "${slug}". Run npm run seed first.`);
    process.exit(1);
  }
  return { companyId: row.id, role: role as "member" | "admin" };
});
const generated = !process.env.NEW_USER_PASSWORD;
const password = process.env.NEW_USER_PASSWORD ?? randomToken(12);
await addUser(db, { email: values.email, name: values.name, password, memberships });
console.log(`User ${values.email} saved (${role} of ${values.companies}).`);
if (generated) console.log(`Temporary password (shown once): ${password}`);
