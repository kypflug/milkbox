-- Milkbox Pro link service: a personal domain's takedown outlives its row in
-- `domains`. Disconnecting a disabled domain, or erasing its account, puts it
-- here, with nothing about whose it was, and connecting it again (by anyone)
-- brings it back still disabled. See docs/CUSTOM_DOMAINS_SPEC.md.

CREATE TABLE domain_takedowns (
  host             TEXT PRIMARY KEY,
  disabled_at      INTEGER NOT NULL,
  disabled_reason  TEXT
);
