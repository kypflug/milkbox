-- Milkbox Pro link service, phase 3: public file links.
-- See docs/SHORT_LINKS_SPEC.md, "Shared permissions".
--
-- One row per OneDrive sharing link (permission) an account's file links
-- use, or used and the account's app hasn't removed yet. OneDrive keeps one
-- anonymous view link and one embed link per file, so links to the same file
-- share a row. Which links use it is in links.od_permissions.
--
-- `adopted`: the owner made it in OneDrive themselves (it was there before
-- any Milkbox link), so Milkbox never removes it. Milkbox making it, by any
-- link, at any time, clears it.
--
-- `released_at`: no live link uses it any more. The owner's app removes it
-- from OneDrive and then deletes the row, so a lost response, a reload or a
-- failed removal can't lose it: it stays until the app says it's gone.
-- Erasing the account hands every row to the app and deletes them.
CREATE TABLE od_permissions (
  owner          TEXT NOT NULL,     -- oid
  item_id        TEXT NOT NULL,     -- driveItem id
  permission_id  TEXT NOT NULL,
  scope_id       TEXT NOT NULL,     -- 'private' | 'chat:<id>'
  drive_id       TEXT,              -- a chat file's drive (the host's); null for the owner's own drive
  adopted        INTEGER NOT NULL,
  released_at    INTEGER,
  PRIMARY KEY (owner, item_id, permission_id)
);
CREATE INDEX od_permissions_released ON od_permissions(owner, released_at);
