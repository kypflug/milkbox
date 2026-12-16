-- Milkbox Pro link service, phase 2: short links.
-- See docs/SHORT_LINKS_SPEC.md, "Data model (D1)". The table has every
-- column the later phases use (files, private links, freezing, takedown), so
-- they add behaviour, not schema; phase 2 writes only URL and text links.

CREATE TABLE links (
  code            TEXT PRIMARY KEY, -- lowercase: random 8 chars, or a custom name
  custom          INTEGER NOT NULL DEFAULT 0,
  owner           TEXT NOT NULL,    -- oid
  drop_id         TEXT NOT NULL,
  scope_id        TEXT NOT NULL,    -- 'private' | 'chat:<id>', so the client can find the drop
  kind            TEXT NOT NULL CHECK (kind IN ('url','text','file')),
  visibility      TEXT NOT NULL CHECK (visibility IN ('public','private')),
  target_url      TEXT,             -- url: destination; file: OneDrive link
  embed_url       TEXT,             -- file, public images and PDFs only
  text            TEXT,             -- text body, or file caption (<= 65 536, as drops)
  file_name       TEXT,
  file_size       INTEGER,
  file_mime       TEXT,
  od_item_id      TEXT,             -- file: driveItem id
  od_permissions  TEXT,             -- file: JSON [{permissionId, kind, email?, adopted?}]
  allowed_emails  TEXT,             -- private: JSON [email], lower-cased
  expires_at      INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  opens           INTEGER NOT NULL DEFAULT 0,
  last_opened_at  INTEGER,
  frozen_at       INTEGER,          -- pro ended
  disabled_at     INTEGER,          -- admin takedown
  disabled_reason TEXT
);
CREATE INDEX links_by_owner ON links(owner, created_at);
CREATE INDEX links_by_drop  ON links(owner, drop_id);
CREATE INDEX links_by_item  ON links(owner, od_item_id);

-- A deleted link's code: random codes are never issued again, and a custom
-- name is held for its previous owner for 30 days (the daily cron frees it
-- after that). `owner` is blanked when that account erases its data.
CREATE TABLE retired_codes (
  code        TEXT PRIMARY KEY,
  owner       TEXT NOT NULL,
  custom      INTEGER NOT NULL,
  retired_at  INTEGER NOT NULL
);
CREATE INDEX retired_by_owner ON retired_codes(owner);

-- Per-account link creates: 200 a day. Like redeem_attempts, it outlives
-- an erase until its window ends, so erasing can't reset the cap.
CREATE TABLE link_creates (
  oid           TEXT PRIMARY KEY,
  window_start  INTEGER NOT NULL,
  count         INTEGER NOT NULL
);
