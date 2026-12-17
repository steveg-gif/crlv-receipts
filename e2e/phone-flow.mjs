// Phone-sized end-to-end walkthrough against a running server (demo mode).
// Usage: BASE_URL=http://localhost:8787 OUT=./e2e-shots node e2e/phone-flow.mjs
// Requires users from README "Local demo" (steve@example.test / staff@example.test).
import { createRequire } from "node:module";
// Uses a globally installed Playwright if present (see README), otherwise a local one.
const { chromium, devices } = createRequire(import.meta.url)("playwright");
import fs from "node:fs";
import path from "node:path";

const BASE = process.env.BASE_URL ?? "http://localhost:8787";
const OUT = process.env.OUT ?? "e2e-shots";
const PASS = process.env.E2E_PASSWORD ?? "demo-pass-123";
fs.mkdirSync(OUT, { recursive: true });
const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
const log = (...a) => console.log("•", ...a);
const fail = (m) => {
  throw new Error(m);
};

const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices["Pixel 7"] });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.error("PAGE ERROR", e.message));

async function login(email) {
  await page.goto(BASE);
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', PASS);
  await page.click('button:has-text("Sign in")');
}

async function capture(file, fixture) {
  await page.goto(`${BASE}/#/`);
  await page.setInputFiles('input[capture="environment"]', file);
  await page.selectOption(".demo-select select", fixture);
  await page.click('button:has-text("Use photo")');
  await page.waitForURL(/#\/draft\//);
  await page.waitForSelector(".review-head");
}

async function selectByLabel(label, optionText) {
  const sel = page.locator(".field", { hasText: label }).locator("select");
  const value = await sel.locator("option", { hasText: optionText }).first().getAttribute("value");
  await sel.selectOption(value);
}

async function ackAll() {
  for (const box of await page.locator(".ack input[type=checkbox]").all()) if (!(await box.isChecked())) await box.check();
}

// 1. Sign in, choose company
await login("steve@example.test");
await page.waitForSelector("text=Choose company");
await shot(page, "01-company-picker");
await page.click('button.company-choice:has-text("CRLV")');
await page.waitForSelector("text=Take photo");
await shot(page, "02-home-crlv");
log("signed in, CRLV active");

// 2. Restaurant slip (paid, bill + tip)
await capture("fixtures/images/fixture-restaurant-slip.jpg", "spur-slip");
await shot(page, "03-review-slip-prefilled");
const tipCheck = await page.locator(".check", { hasText: "handwritten tip" }).innerText();
if (!/228,40/.test(tipCheck.replace(/\s/g, " ")) || !/280,00/.test(tipCheck.replace(/\s/g, " "))) fail("tip reconciliation not shown: " + tipCheck);
await page.click('label:has-text("Bill + handwritten tip")');
await page.click('.segmented button:has-text("Paid")');
await selectByLabel("Paid with", "Business card");
await selectByLabel("Expense category", "Meals");
await selectByLabel("Tax treatment in Books", "Standard VAT");
await selectByLabel("Tax treatment for the tip", "No VAT");
await page.fill('.field:has-text("Business purpose") input', "Client lunch, Somerset West site");
await ackAll();
await page.waitForSelector(".save-saved");
await shot(page, "04-review-slip-ready");
await page.click('button:has-text("Submit (demo)")');
await page.waitForSelector(".banner >> text=Demo record only");
await shot(page, "05-slip-submitted-demo");
const slipUrl = page.url();
log("slip submitted (demo), plan R280 = R228.40 + R51.60");

// 3. Draft recovery after reload: corrections survive
await capture("fixtures/images/fixture-restaurant-slip.jpg", "spur-slip").catch(() => {});
// Same image again → duplicate warning
if (await page.locator("text=already captured").count()) {
  await shot(page, "06-duplicate-warning");
  await page.click('button:has-text("Capture anyway")');
  await page.waitForURL(/#\/draft\//);
}
await page.waitForSelector(".review-head");
await page.fill('.field:has-text("Reference") input', "02086485");
await page.fill('.field:has-text("Business purpose") input', "Corrected before reload");
await page.waitForSelector(".save-saved");
await page.reload();
await page.waitForSelector(".review-head");
const ref = await page.locator('.field:has-text("Reference") input').inputValue();
if (ref !== "02086485") fail("correction lost after reload");
if (!(await page.locator(".flag", { hasText: "Possible duplicate" }).count())) fail("duplicate flag missing");
log("draft corrections persisted across reload; duplicate flagged");

// 4. Switch to Nationwide: CRLV draft must not open there
await page.click(".company-name");
await page.click('button.company-choice:has-text("Nationwide")');
await page.waitForSelector("text=Take photo");
await page.goto(slipUrl);
await page.waitForSelector("text=belongs to CRLV");
await shot(page, "07-other-company-blocked");
await page.goto(`${BASE}/#/`);
log("company switch isolates CRLV draft");

// 5. Supplier invoice → unpaid bill in Nationwide (recipient mismatch must be confirmed)
await capture("fixtures/images/fixture-supplier-invoice.png", "pmh-invoice");
if (!(await page.locator(".ack", { hasText: "Marble Hall Citrus" }).count())) fail("recipient mismatch not flagged");
await page.click('.segmented button:has-text("Unpaid")');
await selectByLabel("Expense category", "Subcontractors");
await selectByLabel("Tax treatment in Books", "Standard VAT");
await page.fill('.field:has-text("Business purpose") input', "TEST SAMPLE ONLY: labour");
await page.waitForTimeout(300);
const blockedBeforeAck = await page.locator('button:has-text("Submit (demo)")').isDisabled();
if (!blockedBeforeAck) fail("submit should be blocked before acknowledging recipient mismatch");
await ackAll();
await page.waitForSelector(".save-saved");
await shot(page, "08-invoice-unpaid-bill");
await page.click('button:has-text("Submit (demo)")');
await page.waitForSelector(".banner >> text=Demo record only");
if (!(await page.locator(".banner", { hasText: "Bill" }).count())) fail("expected bill workflow");
log("supplier invoice posted as demo bill after explicit recipient confirmation");

// 6. Attachment failure + recovery (DEMO_FAILURES=true on server)
await capture("fixtures/images/fixture-supplier-invoice.png", "spur-slip").catch(() => {});
if (await page.locator("text=already captured").count()) {
  await page.click('button:has-text("Capture anyway")');
  await page.waitForURL(/#\/draft\//);
  await page.waitForSelector(".review-head");
}
await page.click('.segmented button:has-text("Paid")');
await selectByLabel("Paid with", "Business card");
await selectByLabel("Expense category", "Meals");
await selectByLabel("Tax treatment in Books", "Standard VAT");
await page.fill('.field:has-text("Business purpose") input', "Recovery test [[attach-fail]]");
await ackAll();
await page.waitForSelector(".save-saved");
await page.click('button:has-text("Submit (demo)")');
await page.waitForSelector("text=Partly done");
await shot(page, "09-partial-attachment-failed");
await page.click('button:has-text("Retry attachment")');
await page.waitForSelector(".banner >> text=Demo record only");
log("attachment failure shown honestly, retry attached without re-creating");

// 7. History
await page.goto(`${BASE}/#/history`);
await page.waitForSelector("text=Submission history");
await shot(page, "10-history-nationwide");

// 8. Staff (Nationwide only) cannot open CRLV draft
await page.click('button:has-text("Sign out")');
await login("staff@example.test");
await page.waitForSelector("text=Take photo");
await page.goto(slipUrl);
await page.waitForSelector("text=Draft not found");
log("non-member cannot open CRLV draft");

await browser.close();
console.log("E2E PASSED");
