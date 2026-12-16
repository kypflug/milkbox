-- Milkbox Pro link service, phase 4: private links.
-- See docs/SHORT_LINKS_SPEC.md, "Shared permissions".
--
-- The last create or change of access that wrote the link, by a random id
-- the Worker gives each one. The statements after that write in its
-- transaction (its OneDrive permissions, the releases, its attempt) take
-- effect only if the link carries their own write's id. Its timestamps can't
-- say that: two writes can share a millisecond, and the one that was refused
-- would pass for the other. Null on links last written before this.
ALTER TABLE links ADD COLUMN write_id TEXT;
