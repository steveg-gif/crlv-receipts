/**
 * Run REAL AI extraction on one image and compare it with the brief's expected values.
 *
 *   npm run try:extract -- path/to/1000186994.jpg --expect spur-slip
 *   npm run try:extract -- path/to/1000181978.jpg --expect pmh-invoice
 *
 * Needs ANTHROPIC_API_KEY (in .env or the environment). Sends the image to the
 * Anthropic API; nothing is stored or posted to Zoho. Prints the extraction,
 * the reconciliation checks and flags, and a pass/fail line per expected value.
 */
import fs from "node:fs";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { loadConfig } from "../server/src/config.js";
import { ClaudeExtractor } from "../server/src/extraction/extractor.js";
import { formatZAR } from "../shared/money.js";
import { computeChecks, computeFlags, seedForm } from "../shared/review.js";
import type { Extraction } from "../shared/types.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { expect: { type: "string" } } });
const file = positionals[0];
if (!file || !fs.existsSync(file)) {
  console.error("Usage: npm run try:extract -- <image.jpg|png> [--expect spur-slip|pmh-invoice]");
  process.exit(1);
}
if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
  console.error("Set ANTHROPIC_API_KEY first (in .env or your shell).");
  process.exit(1);
}

// Expected values from the build brief. Handwriting and the slip reference are
// "appears to be" values in the brief, so a mismatch there needs a human look, not a code fix.
const EXPECTED: Record<string, Array<[string, (e: Extraction) => unknown, unknown]>> = {
  "spur-slip": [
    ["supplier mentions Spur", (e) => /spur/i.test(e.supplierName ?? ""), true],
    ["date", (e) => e.documentDate, "2026-10-16"],
    ["time", (e) => e.documentTime, "11:16"],
    ["reference (verify on image)", (e) => e.reference, "02086484"],
    ["printed total", (e) => e.printed.totalCents, 22840],
    ["printed VAT", (e) => e.printed.vatCents, 2979],
    ["handwritten tip (verify)", (e) => e.handwritten.tipCents, 5160],
    ["handwritten total (verify)", (e) => e.handwritten.totalCents, 28000],
    ["pro-forma detected", (e) => e.proFormaWording || e.documentType === "pro_forma_invoice", true],
    ["handwriting detected", (e) => e.handwritten.present, true],
  ],
  "pmh-invoice": [
    ["supplier mentions PMH", (e) => /pmh/i.test(e.supplierName ?? ""), true],
    ["customer mentions Marble Hall", (e) => /marble hall/i.test(e.customerName ?? ""), true],
    ["invoice number", (e) => e.reference, "INV-007299"],
    ["date", (e) => e.documentDate, "2026-09-07"],
    ["purchase order", (e) => (e.purchaseOrder ?? "").replace(/[^0-9]/g, ""), "3376"],
    ["subtotal", (e) => e.printed.subtotalCents, 8750],
    ["VAT", (e) => e.printed.vatCents, 1313],
    ["total", (e) => e.printed.totalCents, 10063],
    ["one line item of R87.50", (e) => e.lineItems.map((l) => l.amountCents).join(","), "8750"],
  ],
};

const cfg = loadConfig();
const preview = await sharp(fs.readFileSync(file)).rotate().jpeg({ quality: 90 }).toBuffer();
console.log(`Extracting ${file} with ${cfg.ANTHROPIC_MODEL} (effort ${cfg.ANTHROPIC_EFFORT})…`);
const t0 = Date.now();
const ex = await new ClaudeExtractor(cfg.ANTHROPIC_MODEL, cfg.ANTHROPIC_EFFORT, cfg.EXTRACTION_TIMEOUT_MS).extract({ preview });
console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)} s · ${ex.sourceLabel}\n`);
console.log(JSON.stringify(ex, null, 2));

const form = seedForm(ex, null);
const { checks, calculated } = computeChecks(form);
console.log("\nChecks:");
for (const c of checks) console.log(`  ${c.status === "ok" ? "✓" : c.status === "rounding" ? "≈" : "✗"} ${c.label}: ${c.expression}`);
for (const c of calculated) console.log(`  = ${c.label}: ${formatZAR(c.cents)}`);
for (const company of [
  { name: "CRLV", legalNames: ["Cape Ridgeline Ventures", "CRLV"] },
  { name: "Nationwide Airconditioning", legalNames: ["Nationwide Airconditioning", "Nationwide Air Conditioning"] },
]) {
  const flags = computeFlags(form, {
    company: { ...company, postingMode: "live" },
    options: { categories: [], paymentSources: [], taxTreatments: [] },
    extraction: ex,
    duplicates: [],
  });
  console.log(`\nFlags for ${company.name}: ${flags.filter((f) => f.requiresAck).map((f) => f.code).join(", ") || "none"}`);
}

if (values.expect) {
  const exp = EXPECTED[values.expect];
  if (!exp) {
    console.error(`Unknown --expect ${values.expect}`);
    process.exit(1);
  }
  let failed = 0;
  console.log(`\nExpected values (${values.expect}):`);
  for (const [label, get, want] of exp) {
    const got = get(ex);
    const ok = got === want;
    if (!ok) failed++;
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}: got ${JSON.stringify(got)}${ok ? "" : `, expected ${JSON.stringify(want)}`}`);
  }
  console.log(failed ? `\n${failed} value(s) differ. Check them against the image before changing code.` : "\nAll expected values match.");
  process.exitCode = failed ? 2 : 0;
}
