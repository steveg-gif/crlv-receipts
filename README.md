# CRLV Receipts

A mobile-first web app for **CRLV (Cape Ridgeline Ventures)** and **Nationwide Airconditioning**. Take a photo of a receipt or invoice, check the prefilled details, choose a category and payment source, and submit it to that company's own Zoho Books organisation.

> **Status at handover (17 Dec 2026).** The capture → review → draft → submit workflow is built and tested end to end in **demo mode**. Real AI extraction and the live Zoho Books integration are fully implemented but **not yet verified against the live services**: this build environment had no Anthropic key, no Zoho credentials and no access to zoho.com. See [What is demo, tested, and unverified](#what-is-demo-locally-tested-and-unverified).

## Contents

- [How it works](#how-it-works)
- [Stack and choices](#stack-and-choices)
- [Local demo (no credentials)](#local-demo-no-credentials)
- [What is demo, locally tested, and unverified](#what-is-demo-locally-tested-and-unverified)
- [Going live: setup steps](#going-live-setup-steps)
- [Zoho verification checklist](#zoho-verification-checklist)
- [Phone camera and install check](#phone-camera-and-install-check)
- [Security model](#security-model)
- [Submission reliability](#submission-reliability)
- [Assumptions](#assumptions)
- [Backup and retention](#backup-and-retention)
- [Adding a company](#adding-a-company)
- [Project layout](#project-layout)

## How it works

1. **Sign in** and pick a company. The active company stays in a coloured bar at the top of every screen. Changing company clears the open screen; drafts belong permanently to the company they were captured in.
2. **Take a photo** (opens the Android rear camera) or **upload** a JPEG/PNG. You can retake or replace it before using it. The original file is stored untouched. An upright, orientation-corrected copy is used for display and AI.
3. **Extraction** runs on the server. In `claude` mode it calls Claude's vision model with a strict JSON schema; in `demo` mode it returns clearly labelled fixtures and never reads the image.
4. **Review.** Every value is editable, with the image a tap away (zoomable). Uncertain fields are highlighted. Printed and handwritten amounts are kept apart. Live checks show whether the amounts add up (e.g. `R 228,40 + R 51,60 = R 280,00`), and calculated values are labelled as calculated.
5. **Choose** paid/unpaid, the payment source (paid only), category, tax treatment and a short business purpose. Flags such as *pro-forma*, *handwriting*, *addressed to another company*, *possible duplicate* and *payment not shown* must be ticked before submitting.
6. **Submit.** Paid items become a Zoho **expense** and unpaid supplier invoices become a **bill**. Success is only shown once the record exists **and** the image is attached. Partial failures are shown honestly, with a safe retry.
7. **History** lists each submission with its Zoho reference and link (or the DEMO id).

Drafts are saved automatically. If extraction or submission fails, the photo and all corrections are kept, so nobody has to photograph the document again.

## Stack and choices

| Concern | Choice | Why |
|---|---|---|
| Language | TypeScript throughout (Node 22+) | One language; review logic shared by server and browser |
| Server | Fastify 5 | Small, maintained, good multipart and cookie support |
| Database | SQLite via better-sqlite3, SQL migrations in `server/migrations` | Relational, zero-ops for two companies; easy to move to Postgres later |
| Web | React 19 + Vite, installable PWA (manifest + service worker) | No app store needed; Android camera via `capture="environment"` |
| Images | sharp: content validation, EXIF orientation, previews | Validates actual bytes, not file names |
| AI | Anthropic SDK, `claude-opus-5-5`, structured outputs (zod schema), server-side fallbacks | Strict JSON; key stays on the server |
| Money | Integer cents everywhere (`shared/money.ts`) | No floating-point errors |
| Tests | Vitest (56 tests) + a Playwright phone walkthrough (`e2e/phone-flow.mjs`) | |

## Local demo (no credentials)

```bash
npm install
npm run seed                      # creates CRLV + Nationwide with clearly labelled DEMO mappings
NEW_USER_PASSWORD='choose-one' npm run user:add -- --email steve@example.test --name "Steve" --companies crlv,nationwide --role admin
npm run build && COOKIE_SECURE=false npm start   # http://localhost:8787
# or for development: npm run dev  (Vite on :5173, API on :8787)
```

In demo mode the capture screen offers **Demo extraction** choices: a blank form, or the two brief samples (`restaurant slip`, `supplier tax invoice`). Synthetic, clearly labelled stand-in images for those samples are in `fixtures/images/`; they are **not** real receipts. To try recovery screens, start the server with `DEMO_FAILURES=true` and put `[[attach-fail]]`, `[[timeout]]`, `[[timeout-after-create]]` or `[[reject]]` in the business purpose.

```bash
npm test                 # unit + API tests
npm run typecheck
# phone walkthrough (server running in demo mode with DEMO_FAILURES=true, users steve@ and staff@ with E2E_PASSWORD):
BASE_URL=http://localhost:8787 E2E_PASSWORD='choose-one' OUT=./e2e-shots npm run e2e:phone
```

## What is demo, locally tested, and unverified

| Area | State |
|---|---|
| Capture, upload validation, orientation, retake/replace, private image storage | **Locally tested** (API tests + Playwright on a Pixel 7-sized emulated screen) |
| Review form, reconciliation, flags, acknowledgements, rand formatting | **Locally tested**, including both brief samples as fixtures |
| Saved drafts, autosave, version conflicts, recovery after failed extraction | **Locally tested** |
| Company switching, membership checks on every route, image access isolation | **Locally tested** |
| Duplicate protection (image hash; supplier + reference; supplier + date + amount), submission lock, reconcile-before-recreate, attachment retry, expired credentials | **Locally tested** against a fake Zoho with injected failures; mutation-checked |
| Posting to Zoho in **demo** mode | **Demo**: writes to a local `demo_zoho_records` table, labelled DEMO everywhere |
| AI extraction with Claude | **Implemented, not run live.** Request shape, error mapping and validation are tested with a stubbed SDK. Needs `ANTHROPIC_API_KEY` and a run on the real sample images. |
| The two real sample images (`1000186994.jpg`, `1000181978.jpg`) | **Not received.** Fixtures were built from the brief's descriptions instead. |
| Zoho OAuth (multi data centre), organisation discovery, sync of accounts/taxes/vendors | **Implemented, not run live.** No credentials, and zoho.com was unreachable from the build sandbox. |
| Zoho expense/bill creation, receipt/attachment upload, marker search | **Implemented, not run live**; request shapes are pinned by tests. Field names follow Zoho Books API v3 as known at build time and **must be verified** (checklist below). |
| Real Android camera + home-screen install | **Not tested on a physical phone**; see the manual check below |

Live posting stays **off** for every company until an admin has connected Zoho, picked the organisation, replaced all demo mappings with real synced accounts, and typed the company name to confirm.

## Going live: setup steps

1. **Host over HTTPS** (needed for camera access, installation and secure cookies). Run `npm run build && npm start` behind a reverse proxy (Caddy/nginx) on one instance; SQLite expects a single server process. **Do not deploy publicly without Steve's approval.**
2. **Create `.env`** from `.env.example`. Generate `TOKEN_ENCRYPTION_KEY` with the command in that file.
3. **AI:** set `EXTRACTION_MODE=claude` and `ANTHROPIC_API_KEY` (from the Claude Console) in `.env`. Before going further, run real extraction on the two samples and compare with the brief's expected values:
   ```bash
   npm run try:extract -- /path/to/1000186994.jpg --expect spur-slip
   npm run try:extract -- /path/to/1000181978.jpg --expect pmh-invoice
   ```
   It prints the extraction, the reconciliation checks, the flags for each company, and PASS/FAIL per expected value. Nothing is stored or posted. Handwritten amounts and the slip reference are "appears to be" values in the brief, so check any FAIL against the image before changing code. Run this on your own machine or the app server: an Anthropic key can't be stored as a cloud-session network secret.
4. **Zoho API client:** at <https://api-console.zoho.com> create a *Server-based Application* with multi-DC enabled. Set the redirect URI to `https://<your-host>/api/zoho/callback`, then copy the client id and secret into `.env`.
5. **Users:** `npm run seed`, then `npm run user:add` for each person (`--role admin` for whoever manages Zoho settings).
6. **Per company** (sign in as admin → *Setup*):
   1. *Connect Zoho*, sign in as a Zoho user with access to that company's organisation, and pick the organisation if asked.
   2. *Sync from Zoho*.
   3. Tick the **expense categories**, add **payment sources** by nickname (e.g. "Business debit card"), and a **"Paid personally"** source mapped to the account **your accountant specifies**. The app will not guess a reimbursement or director-loan account.
   4. Add **tax treatments** agreed with your accountant (e.g. "Standard VAT, inclusive", "No VAT / not claimable"). There is no default tax rate.
   5. Work through the **Zoho verification checklist** below using a **test organisation** or a test transaction Steve has approved.
   6. Type the company name and *Enable live posting*.

## Zoho verification checklist

These assumptions are coded in `server/src/zoho/live.ts` and `server/src/zoho/oauth.ts` and pinned by `server/test/zoho.test.ts`. Check each one against the current official docs (<https://www.zoho.com/books/api/v3/>) and against a test organisation **before** enabling live posting:

- [ ] OAuth: `…/oauth/v2/auth` with `access_type=offline&prompt=consent`. The redirect includes `accounts-server` and `location`, the token response includes `api_domain` and `refresh_token`, and refresh uses `grant_type=refresh_token`.
- [ ] Scopes are sufficient and minimal: `ZohoBooks.settings.READ, accountants.READ, contacts.READ/CREATE, expenses.READ/CREATE/UPDATE, bills.READ/CREATE/UPDATE`.
- [ ] Auth header is `Authorization: Zoho-oauthtoken <token>`, and every call takes `?organization_id=`.
- [ ] `GET /organizations`, `GET /chartofaccounts` (`account_type` values: `expense`, `cost_of_goods_sold`, `bank`, `credit_card`, `cash`, …), `GET /settings/taxes`, `GET /contacts?contact_type=vendor`, `POST /contacts`.
- [ ] `POST /expenses` with `paid_through_account_id`, `date`, `reference_number`, `description`, `is_inclusive_tax`, and `line_items[{account_id, amount, tax_id, description}]`. Check whether South African organisations need extra tax fields, and that a line without `tax_id` is accepted as "no tax".
- [ ] The expense `description` length limit (the app keeps it at 100 characters, marker first).
- [ ] `POST /expenses/{id}/receipt` with multipart field `receipt`; JPEG/PNG accepted; size limit.
- [ ] `POST /bills` with `vendor_id`, `bill_number`, `date`, `due_date`, `notes`, and `line_items[{account_id, rate, quantity, tax_id}]`; `POST /bills/{id}/attachment` with field `attachment`.
- [ ] `GET /expenses?date=` returns `description` (used to find a record by its `[RC-…]` marker after a timeout). `GET /bills?bill_number=` plus `GET /bills/{id}` returns `notes`.
- [ ] Error format `{code, message}` with `code: 0` on success; behaviour on rate limits (HTTP 429).
- [ ] Deep-link format `https://books.zoho.<dc>/app/<org_id>#/expenses/<id>`.
- [ ] One end-to-end paid expense and one unpaid bill on a test organisation, each with its image visible in Zoho.

## Phone camera and install check

Do this once on a real Android phone (Chrome) against the HTTPS deployment:

1. Open the site, sign in, choose a company: the company bar stays visible on every screen.
2. **Take photo** opens the rear camera. Take a portrait photo and a rotated landscape photo; both previews and the review image appear upright.
3. Use **Retake** and **Replace** before using a photo, and **Replace photo** on a saved draft (typed corrections stay).
4. Turn on airplane mode, edit a draft: it shows "Not saved: check connection". Turn it off: it saves on the next edit.
5. Chrome menu → **Install app** / **Add to Home screen**. Launch from the icon: it opens full-screen without browser bars.
6. Switch company mid-capture: you return to Capture, and drafts from the other company are not listed.

## Security model

- **Authentication:** email + password (scrypt), throttled login, httpOnly `SameSite=Lax` session cookie. Only a SHA-256 of the session token is stored.
- **Authorisation:** the active company comes from the **server-side session**, and membership is re-checked on **every** request (drafts, images, extraction, history, submission, admin). Company ids sent by the browser are ignored. Admin actions require the company `admin` role. A draft can never move between companies.
- **CSRF:** every state-changing API call needs the `X-CRLV: 1` header (cross-site forms cannot send it; no CORS).
- **Secrets:** Zoho refresh/access tokens are AES-256-GCM encrypted at rest and only decrypted in server memory. The Anthropic key is read by the server SDK only. Neither reaches the browser, the repository or the logs: query strings (the OAuth `code`) are not logged, and audit details are scrubbed of secret-looking keys and capped in size.
- **Images:** stored outside the web root under `DATA_DIR/images/<company>/`, served only through the authorised `/api/images/:id` route. Uploads are validated by decoding the file contents (JPEG/PNG only, size and pixel limits).
- **AI input safety:** document text is treated as data. The system prompt says so, output must match a strict schema, and nothing in the pipeline acts on extracted text. Payment status is never prefilled from document wording.
- **No card data:** payment sources are nicknames mapped to Zoho account ids. Nicknames that look like card or account numbers are rejected.
- **Audit:** logins, company switches, draft creation and edits (field names only), extraction, image replacement, each submission step, and Zoho setup changes are recorded in `audit_events`.

## Submission reliability

- One `submissions` row per draft holds the persistent state: `pending → creating → created → complete`, plus `create_uncertain`, `create_failed` and `attach_failed`.
- A server-side **lock** (token + 2-minute expiry, taken inside an immediate SQLite transaction) means a double tap or a parallel retry cannot run two creates. The second request gets *"already being submitted"*.
- Each record gets a unique marker (`[RC-XXXXXXXX]`) written into the Zoho description or notes. After a timeout or 5xx, the app **searches for the marker before creating again**, and waits at least 60 s after an uncertain create before trusting a "not found".
- Once a record may exist, the plan is frozen and the draft is locked. Retries only reconcile or re-attach; they never rebuild or re-create.
- Expired credentials or a Zoho validation error leave nothing created. The draft stays editable and can be resubmitted.
- Likely duplicates within a company (same image hash, same supplier + reference, or same supplier + date + amount) must be acknowledged.

## Assumptions

- Each company maps to exactly one Zoho Books organisation, and one organisation cannot be linked to two companies.
- Amounts are ZAR only in this release; other currencies stay as drafts.
- Paid → Zoho expense; unpaid → Zoho bill. Quotes, statements and credit notes cannot be posted. Pro-formas and till slips can only be posted as **paid** expenses, after confirmation.
- A handwritten tip is posted as a separate line with its own tax treatment, only when the user chooses "Bill + handwritten tip" and the amounts reconcile exactly.
- For bills, an existing Zoho vendor is matched by normalised name, otherwise a vendor is created from the supplier name at submission.
- Company legal names used for the recipient check are set in `server/src/seed.ts` (`Cape Ridgeline Ventures`, `CRLV`, `Nationwide Airconditioning`, …). Adjust them to the registered names.
- Email intake of forwarded receipts is not part of this release (the brief limits capture to photo and upload).
- Users are added by an operator with `npm run user:add`; there is no self-service sign-up or password reset yet.

## Backup and retention

- `npm run backup [-- --out /secure/location]` writes a consistent SQLite snapshot plus the image store. Run it daily (cron), keep copies **encrypted and off the server**, and test a restore now and then (stop the app, copy `app.db` and `images/` back into `DATA_DIR`).
- Keep `TOKEN_ENCRYPTION_KEY` separate from backups. If it is lost, reconnect Zoho; nothing else is affected.
- **Retention:** SARS generally expects records to be kept for five years. Confirm the period with your accountant. Don't delete images or audit events before then. Zoho also keeps the attached image with each record.
- Never commit real financial images; `.gitignore` excludes `data/`. Only synthetic fixtures are in the repository.

## Adding a company

Add an entry to `COMPANIES` in `server/src/seed.ts` and run `npm run seed`, or insert a `companies` row directly. Then add memberships with `npm run user:add`, and connect and map it in *Setup*. All data (drafts, images, mappings, supplier preferences, Zoho tokens) is already keyed by company.

## Project layout

```
shared/            money (integer cents), types, review rules (checks, flags, posting plan)
server/migrations/ SQL schema
server/src/
  app.ts, routes/  HTTP API (auth, drafts, images, history, admin)
  auth/            sessions, company/role guards
  extraction/      Claude adapter, demo adapter, output schema + normalisation
  zoho/            OAuth, live Books client, demo client, connection/token manager
  submission/      idempotent submission engine
  scripts/         migrate, seed, add-user, backup
server/test/       Vitest: money & review, API/authz, submission recovery, extraction, Zoho client
web/               React PWA (screens: Login, CompanyPicker, Home/capture, Review, History, Admin)
fixtures/          demo extraction JSON for the two samples + synthetic labelled images
e2e/phone-flow.mjs Playwright walkthrough on a phone-sized screen
```
