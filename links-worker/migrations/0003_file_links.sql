-- Milkbox Pro link service, phase 3: public file links.
-- See docs/SHORT_LINKS_SPEC.md, "Shared permissions". A revoked file link
-- keeps where its OneDrive permissions are, so a revoke retried after a lost
-- response can still tell the client which ones to remove. The daily cron
-- clears them once a code's 30 days are up, and erasing an account clears
-- them at once. Nullable, so the phase 2 Worker's inserts still work.

ALTER TABLE retired_codes ADD COLUMN scope_id TEXT;
ALTER TABLE retired_codes ADD COLUMN od_item_id TEXT;
ALTER TABLE retired_codes ADD COLUMN od_permissions TEXT;
