-- Initial schema. All money is integer cents. Timestamps are ISO-8601 UTC text.

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  disabled      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL
);

-- A company maps to exactly one Zoho Books organisation. Add rows to add companies.
CREATE TABLE companies (
  id           TEXT PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  legal_names  TEXT NOT NULL DEFAULT '[]', -- JSON array, used for recipient checks
  colour       TEXT NOT NULL DEFAULT '#1f6feb',
  posting_mode TEXT NOT NULL DEFAULT 'demo' CHECK (posting_mode IN ('demo','live')),
  created_at   TEXT NOT NULL
);

CREATE TABLE memberships (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  role       TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member','admin')),
  PRIMARY KEY (user_id, company_id)
);

CREATE TABLE sessions (
  token_hash        TEXT PRIMARY KEY,           -- sha256 of the cookie token; raw token never stored
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_company_id TEXT REFERENCES companies(id),
  created_at        TEXT NOT NULL,
  expires_at        TEXT NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

-- Zoho OAuth connection per company. Tokens are AES-256-GCM encrypted at rest.
CREATE TABLE zoho_connections (
  company_id         TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  accounts_server    TEXT NOT NULL,
  api_domain         TEXT NOT NULL,
  organization_id    TEXT,
  organization_name  TEXT,
  refresh_token_enc  TEXT NOT NULL,
  access_token_enc   TEXT,
  access_expires_at  TEXT,
  scopes             TEXT,
  status             TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected','reauth_required')),
  connected_by       TEXT REFERENCES users(id),
  connected_at       TEXT NOT NULL,
  last_error         TEXT
);

CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

-- Cached Zoho reference data (synced per company; never shared across companies).
CREATE TABLE zoho_accounts (
  company_id   TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  account_id   TEXT NOT NULL,
  name         TEXT NOT NULL,
  account_type TEXT NOT NULL,
  is_active    INTEGER NOT NULL DEFAULT 1,
  synced_at    TEXT NOT NULL,
  PRIMARY KEY (company_id, account_id)
);

CREATE TABLE zoho_taxes (
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  tax_id     TEXT NOT NULL,
  name       TEXT NOT NULL,
  percentage TEXT,
  synced_at  TEXT NOT NULL,
  PRIMARY KEY (company_id, tax_id)
);

CREATE TABLE zoho_vendors (
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  contact_id TEXT NOT NULL,
  name       TEXT NOT NULL,
  synced_at  TEXT NOT NULL,
  PRIMARY KEY (company_id, contact_id)
);

-- Which synced accounts appear as expense categories (admin-curated).
CREATE TABLE expense_categories (
  id          TEXT PRIMARY KEY,
  company_id  TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  account_id  TEXT NOT NULL,
  name        TEXT NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1,
  UNIQUE (company_id, account_id)
);

-- Nicknames for payment accounts. Never store card numbers or banking credentials.
CREATE TABLE payment_sources (
  id          TEXT PRIMARY KEY,
  company_id  TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  nickname    TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('card','bank','cash','personal')),
  account_id  TEXT NOT NULL, -- Zoho paid-through account id
  active      INTEGER NOT NULL DEFAULT 1
);

-- Accountant-configured tax treatments. zoho_tax_id NULL means "no tax applied".
CREATE TABLE tax_treatments (
  id           TEXT PRIMARY KEY,
  company_id   TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  label        TEXT NOT NULL,
  zoho_tax_id  TEXT,
  inclusive    INTEGER NOT NULL DEFAULT 1,
  active       INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE supplier_preferences (
  company_id          TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  supplier_key        TEXT NOT NULL,
  category_account_id TEXT,
  tax_treatment_id    TEXT,
  vendor_contact_id   TEXT,
  updated_by          TEXT REFERENCES users(id),
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (company_id, supplier_key)
);

CREATE TABLE images (
  id           TEXT PRIMARY KEY,
  company_id   TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  uploaded_by  TEXT NOT NULL REFERENCES users(id),
  sha256       TEXT NOT NULL,
  mime         TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  width        INTEGER,
  height       INTEGER,
  storage_key  TEXT NOT NULL, -- relative path under DATA_DIR/images, original bytes untouched
  preview_key  TEXT NOT NULL, -- orientation-corrected JPEG for display and AI
  created_at   TEXT NOT NULL
);
CREATE INDEX images_company_hash ON images(company_id, sha256);

CREATE TABLE drafts (
  id                 TEXT PRIMARY KEY,
  company_id         TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  created_by         TEXT NOT NULL REFERENCES users(id),
  image_id           TEXT NOT NULL REFERENCES images(id),
  status             TEXT NOT NULL,
  extraction_json    TEXT,
  extraction_error   TEXT,
  form_json          TEXT NOT NULL,
  version            INTEGER NOT NULL DEFAULT 1,
  supplier_key       TEXT,
  reference_key      TEXT,
  document_date      TEXT,
  total_cents        INTEGER,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX drafts_company_status ON drafts(company_id, status);
CREATE INDEX drafts_dupe ON drafts(company_id, supplier_key, document_date);

-- One submission per draft; persistent attempt state for idempotent recovery.
CREATE TABLE submissions (
  id                 TEXT PRIMARY KEY,
  draft_id           TEXT NOT NULL UNIQUE REFERENCES drafts(id) ON DELETE CASCADE,
  company_id         TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  marker             TEXT NOT NULL UNIQUE, -- written into the Zoho record for reconciliation
  posting_mode       TEXT NOT NULL,
  workflow           TEXT NOT NULL CHECK (workflow IN ('expense','bill')),
  plan_json          TEXT NOT NULL,
  state              TEXT NOT NULL,
  zoho_record_id     TEXT,
  zoho_record_number TEXT,
  zoho_url           TEXT,
  attachment_status  TEXT NOT NULL DEFAULT 'none' CHECK (attachment_status IN ('none','pending','attached','failed')),
  attempts           INTEGER NOT NULL DEFAULT 0,
  create_started_at  TEXT, -- when the latest create request was sent (for reconcile grace)
  last_error         TEXT,
  lock_token         TEXT,
  lock_expires_at    TEXT,
  submitted_by       TEXT NOT NULL REFERENCES users(id),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  completed_at       TEXT
);
CREATE INDEX submissions_company ON submissions(company_id, created_at);

-- Demo "Zoho" records so the full flow can be exercised without credentials.
CREATE TABLE demo_zoho_records (
  id          TEXT PRIMARY KEY,
  company_id  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  payload     TEXT NOT NULL,
  attachment  TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE audit_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id  TEXT,
  user_id     TEXT,
  draft_id    TEXT,
  type        TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '{}', -- never secrets, tokens or whole documents
  created_at  TEXT NOT NULL
);
CREATE INDEX audit_company ON audit_events(company_id, created_at);
