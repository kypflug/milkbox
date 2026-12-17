-- Milkbox Pro link service: personal domains for short links.
-- See docs/CUSTOM_DOMAINS_SPEC.md, "Data model". The table has the columns
-- stage 2 uses too (claims, DNS checks, takedown), so it adds behaviour, not
-- schema. In stage 1 a row is written by hand, so the CHECK catches a typo:
-- a host is lower-case, with no scheme, path, port or trailing dot. One that
-- could never match a request would just look like it wasn't working.

CREATE TABLE domains (
  host             TEXT NOT NULL    -- ASCII (an international name as xn--…)
    CHECK (host GLOB '[a-z0-9]*.*[a-z0-9]' AND host NOT GLOB '*[^a-z0-9.-]*'),
  owner            TEXT NOT NULL,   -- oid
  created_at       INTEGER NOT NULL,
  verified_at      INTEGER,         -- null: claimed, not proven, serves nothing
  failing_since    INTEGER,         -- stage 2: stopped pointing here
  disabled_at      INTEGER,         -- admin takedown
  disabled_reason  TEXT,
  token            TEXT,            -- stage 2: the DNS proof; null if attached by hand
  cf_hostname_id   TEXT,            -- stage 2: Cloudflare's id; null if attached by hand
  checked_at       INTEGER,         -- stage 2
  PRIMARY KEY (host, owner)
);
-- Any account may claim a host, but only one can have proven it.
CREATE UNIQUE INDEX one_owner_per_domain ON domains(host) WHERE verified_at IS NOT NULL;
CREATE UNIQUE INDEX one_domain_per_account ON domains(owner);

-- The personal domain a link was made for, as well as mb.direct. Null:
-- mb.direct only, as for every link made before this.
ALTER TABLE links ADD COLUMN host TEXT;
-- The same, for a revoked one, so it answers 410 on that domain too. Blanked
-- whenever `owner` is.
ALTER TABLE retired_codes ADD COLUMN host TEXT;
