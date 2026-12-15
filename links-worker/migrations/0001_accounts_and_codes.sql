-- Milkbox Pro link service, phase 1: accounts and upgrade codes.
-- Short links (links, retired_codes) arrive with phase 2's migration.
-- See docs/SHORT_LINKS_SPEC.md, "Data model (D1)".

CREATE TABLE accounts (
  oid          TEXT PRIMARY KEY,
  name         TEXT,              -- display name, for the admin list
  created_at   INTEGER NOT NULL
);

CREATE TABLE upgrade_codes (
  id            TEXT PRIMARY KEY, -- ulid
  code_hash     TEXT NOT NULL UNIQUE,
  code_last4    TEXT NOT NULL,
  label         TEXT,
  created_by    TEXT NOT NULL,    -- admin oid
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER,          -- unredeemed expiry
  redeemed_by   TEXT,             -- oid
  redeemed_at   INTEGER,
  revoked_at    INTEGER
);
CREATE UNIQUE INDEX one_code_per_account ON upgrade_codes(redeemed_by)
  WHERE redeemed_by IS NOT NULL AND revoked_at IS NULL;
CREATE INDEX codes_by_created ON upgrade_codes(created_at);

-- Per-account redeem attempts: 5 per 10 minutes. Per-IP limits use the
-- rate-limiting binding instead, so no IP is stored.
CREATE TABLE redeem_attempts (
  oid           TEXT PRIMARY KEY,
  window_start  INTEGER NOT NULL,
  count         INTEGER NOT NULL
);
