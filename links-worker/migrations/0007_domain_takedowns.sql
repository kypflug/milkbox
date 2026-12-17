-- Milkbox Pro link service: a personal domain's takedown outlives its row in
-- `domains`. Disconnecting a disabled domain, or erasing its account, puts it
-- here, and connecting it again (by anyone) brings it back still disabled.
-- Nothing about whose it was comes along, nor the reason, which is free text
-- and may name them. See docs/CUSTOM_DOMAINS_SPEC.md.

CREATE TABLE domain_takedowns (
  host             TEXT PRIMARY KEY,
  disabled_at      INTEGER NOT NULL
);
