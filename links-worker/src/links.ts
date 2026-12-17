/**
 * Short links: URL, text and file links, public or private. Create, list,
 * change, revoke, expire, custom-name checks, and erasing an account's
 * links. Every route here has already passed CORS and creator-token
 * validation.
 *
 * When Pro ends, an account's links are frozen: they keep opening, and the
 * owner can still revoke them, but not change them or make more. That's what
 * a change or a create asks of an account that isn't Pro, so nothing marks
 * the links, and becoming Pro again unfreezes them. (`links.frozen_at` is
 * unused.)
 *
 * A private link names the people who may open it, by address (at most 25);
 * resolve.ts asks visitors to sign in and checks. A private file link also
 * has OneDrive check: each person gets an invite on the file itself.
 *
 * A file link points at OneDrive permissions the owner's client made on the
 * file: a public one at a view link (and for images an embed link, for the
 * preview), a private one at an invite per person. OneDrive keeps one view
 * and one embed link per file, and one invite per person and file, so links
 * to the same file share them.
 * `od_permissions` has a row for each (migration 0003): when no live link
 * uses one any more it's released, and it stays on the account's list of
 * releases until the owner's app has removed it from OneDrive and says so.
 * Every change to that table is in the same transaction as the change to
 * `links` it follows from. This Worker never calls Graph.
 *
 * A link made for its owner's personal domain has that in `host`, and opens
 * there as well as at mb.direct (domains.ts). Codes and names are one set,
 * whatever the address. The client builds a link's address from its code and
 * `host`, or its own idea of the service's origin.
 */

import { bareHost, checkLinkHost, isProvenDomain, onOpenDomain } from './domains';
import { HttpError, json, noContent, readJsonObject } from './http';
import { EMAIL, MAX_EMAIL, type Creator } from './jwt';
import { nameProblem, newRandomCode } from './names';
import { entitlement, touchAccount } from './pro';

const DAY_MS = 86_400_000;
/** A revoked custom name stays its owner's for this long. */
export const NAME_HOLD_MS = 30 * DAY_MS;
const CREATE_WINDOW_MS = DAY_MS;
const CREATES_PER_WINDOW = 200;
/** As validate-drop.ts. */
const MAX_URL = 2_048;
const MAX_TEXT = 65_536;
const MAX_REASON = 200;
/** People a private link may name. */
const MAX_EMAILS = 25;
/**
 * A create, or a change: a text drop at the limit, JSON-escaped at its worst
 * (\u0000 is 6 bytes), plus the rest, with up to 25 addresses and their invites.
 */
const LINK_BODY_MAX = MAX_TEXT * 6 + 32_768;
/** The furthest off a link may expire, if it does at all. */
const MAX_EXPIRY_MS = 366 * DAY_MS;
const LINKS_PAGE = 500;
const EXCERPT_CHARS = 200;

/** As validate-drop.ts. */
const MAX_FILE_NAME = 255;
const MAX_MIME = 128;

const DROP_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/*
 * OneDrive ids, which the client puts in Graph URLs. Room for shapes beyond
 * today's, but nothing that could steer a URL: no slashes or percent signs,
 * and never `.` or `..`, which a URL resolves as a path step.
 */
/** A personal OneDrive driveItem id: `<drive>!<n>`, or the newer `<drive>!s<hex>`. */
const ITEM_ID = /^(?!\.{1,2}$)[A-Za-z0-9!._-]{1,200}$/;
/** A drive id: hex for a personal drive. */
const DRIVE_ID = /^(?!\.{1,2}$)[A-Za-z0-9!._-]{1,200}$/;
/** View and embed permission ids are GUIDs; an invite's is the base64 of the person's sign-in name, so longer. */
const PERMISSION_ID = /^(?!\.{1,2}$)[A-Za-z0-9._=+-]{1,400}$/;
/** A file link create's id, from the client (a UUID), so a report can cancel it. */
const ATTEMPT_ID = /^[A-Za-z0-9-]{8,64}$/;
/** The account's releases come a page at a time, oldest first: the client confirms a page and asks again. */
const RELEASES_PAGE = 100;
/** Released permissions an account may have waiting, past which a report is refused. */
const RELEASES_MAX = 1_000;
/** Where OneDrive's sharing links for personal accounts live. */
const ONEDRIVE_HOSTS = new Set(['1drv.ms', 'onedrive.live.com']);
const SCOPE_ID = /^(?:private|chat:[0-7][0-9A-HJKMNP-TV-Z]{25})$/;
const CODE = /^[a-z0-9-]{3,32}$/;
const CURSOR = /^(\d{1,16})\.([a-z0-9-]{3,32})$/;

interface LinkRow {
  code: string;
  custom: number;
  drop_id: string;
  scope_id: string;
  kind: 'url' | 'text' | 'file';
  visibility: 'public' | 'private';
  allowed_emails: string | null;
  target_url: string | null;
  excerpt: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  opens: number;
  last_opened_at: number | null;
  disabled_at: number | null;
  disabled_reason: string | null;
  file_name: string | null;
  file_size: number | null;
  file_mime: string | null;
  host: string | null;
}

/** One OneDrive permission a file link uses, as listed in its `od_permissions`. */
interface LinkPermission {
  permissionId: string;
  kind: 'view' | 'embed' | 'invite';
  /** An invite's person, as the link names them. */
  email?: string;
}

/** A OneDrive permission for the client to remove, with where its file is. */
interface Release {
  scopeId: string;
  /** A chat file's drive (the host's); null for the owner's own drive. */
  driveId: string | null;
  itemId: string;
  permissionId: string;
}

interface ReleaseRow {
  scope_id: string;
  drive_id: string | null;
  item_id: string;
  permission_id: string;
}

function releaseView(row: ReleaseRow): Release {
  return { scopeId: row.scope_id, driveId: row.drive_id, itemId: row.item_id, permissionId: row.permission_id };
}

/** The account's releases, a page of them: permissions no live link uses, until its app says they're gone from OneDrive. */
function ledgerStatement(env: Env, owner: string): D1PreparedStatement {
  return env.DB.prepare(
    `SELECT scope_id, drive_id, item_id, permission_id FROM od_permissions
     WHERE owner = ?1 AND released_at IS NOT NULL
     ORDER BY released_at, item_id, permission_id LIMIT ?2`,
  ).bind(owner, RELEASES_PAGE);
}

/**
 * SQL: whether a live link of the row's owner lists the `od_permissions`
 * row's permission. `which` narrows the links that count, as `other`: a
 * revoke leaves out the link it's revoking.
 */
function usedByLiveLink(which: string | null): string {
  return `EXISTS (
    SELECT 1 FROM links AS other, json_each(other.od_permissions) AS used
    WHERE other.owner = od_permissions.owner AND other.od_item_id = od_permissions.item_id
      ${which ? `AND ${which}` : ''}
      AND json_extract(used.value, '$.permissionId') = od_permissions.permission_id)`;
}

/** A private link's addresses, from `allowed_emails`. */
function namedEmails(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((email): email is string => typeof email === 'string') : [];
  } catch {
    return [];
  }
}

/** The ids in a link's `od_permissions`. */
function permissionIdsOf(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap(entry =>
      typeof entry === 'object' && entry !== null && typeof (entry as { permissionId?: unknown }).permissionId === 'string'
        ? [(entry as { permissionId: string }).permissionId]
        : [],
    );
  } catch {
    return [];
  }
}

/** What the owner sees of a link: everything but OneDrive's ids, with text cut to an excerpt. */
function linkView(row: LinkRow) {
  return {
    code: row.code,
    host: row.host,
    custom: row.custom === 1,
    dropId: row.drop_id,
    scopeId: row.scope_id,
    kind: row.kind,
    visibility: row.visibility,
    allowedEmails: row.visibility === 'private' ? namedEmails(row.allowed_emails) : [],
    url: row.kind === 'url' ? row.target_url : null,
    excerpt: row.excerpt,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    opens: row.opens,
    lastOpenedAt: row.last_opened_at,
    disabledAt: row.disabled_at,
    disabledReason: row.disabled_reason,
    file: row.kind === 'file' ? { name: row.file_name, size: row.file_size, mime: row.file_mime } : null,
  };
}

/** `host` is the personal domain the link opens on now: null if it was made for none, or that one's off. */
const VIEW_COLUMNS = `code, custom, drop_id, scope_id, kind, visibility, allowed_emails, target_url,
       substr(text, 1, ${EXCERPT_CHARS}) AS excerpt, created_at, updated_at, expires_at, opens,
       last_opened_at, disabled_at, disabled_reason, file_name, file_size, file_mime,
       CASE WHEN ${onOpenDomain('links')} THEN host END AS host`;
const SELECT_VIEW = `SELECT ${VIEW_COLUMNS} FROM links`;

async function requirePro(env: Env, creator: Creator): Promise<void> {
  if (!(await entitlement(env, creator.oid)).pro) throw new HttpError(403, 'not-pro');
}

// ─── input ───

/**
 * A URL target: http(s) only, no credentials, never mb.direct itself or
 * anyone's personal domain (a chain of short links hides where it goes).
 * Stored as parsed.
 */
async function checkTarget(env: Env, value: unknown, request: Request): Promise<string> {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL) throw new HttpError(400, 'bad-url');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, 'bad-url');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new HttpError(400, 'bad-url');
  // `https://bank.example@evil.example` reads as the bank and goes to evil.
  if (url.username || url.password) throw new HttpError(400, 'bad-url');
  const host = bareHost(url.hostname);
  const self = new URL(request.url);
  if (host === 'mb.direct' || host.endsWith('.mb.direct') || (host === bareHost(self.hostname) && url.port === self.port)) {
    throw new HttpError(400, 'self-link');
  }
  if (url.href.length > MAX_URL) throw new HttpError(400, 'bad-url');
  // Only that exact host: the rest of somebody's domain is ordinary pages.
  if (await isProvenDomain(env, host)) throw new HttpError(400, 'self-link');
  return url.href;
}

function checkText(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_TEXT) {
    throw new HttpError(400, 'bad-text');
  }
  return value;
}

/** A file drop's caption: optional, at most as long as a text drop. */
function checkCaption(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > MAX_TEXT) throw new HttpError(400, 'bad-text');
  return value.trim() ? value : null;
}

/** A OneDrive sharing link: https on OneDrive's own hosts, nothing else, so a file link can't send visitors elsewhere. */
function checkOneDriveUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL) throw new HttpError(400, 'bad-file');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, 'bad-file');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !ONEDRIVE_HOSTS.has(url.hostname)) {
    throw new HttpError(400, 'bad-file');
  }
  if (url.href.length > MAX_URL) throw new HttpError(400, 'bad-file');
  return url.href;
}

/** When a link expires: a time from now to a year off, or null for never. */
function checkExpiry(value: unknown, now: number): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= now || value > now + MAX_EXPIRY_MS) {
    throw new HttpError(400, 'bad-expiry');
  }
  return value;
}

/** Who can open a link: anyone with it, or the people it names. */
interface Access {
  visibility: 'public' | 'private';
  /** Private: lower-cased, no repeats, in the owner's order. Public: none. */
  emails: string[];
}

/** `visibility`, and for a private link `allowedEmails` (1–25 addresses). */
function checkAccess(body: Record<string, unknown>): Access {
  const raw = body.allowedEmails;
  if (body.visibility === 'public') {
    if (raw !== undefined && raw !== null && !(Array.isArray(raw) && raw.length === 0)) throw new HttpError(400, 'bad-emails');
    return { visibility: 'public', emails: [] };
  }
  if (body.visibility !== 'private') throw new HttpError(400, 'bad-visibility');
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_EMAILS) throw new HttpError(400, 'bad-emails');
  const emails = raw.map(value => {
    const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (email.length > MAX_EMAIL || !EMAIL.test(email)) throw new HttpError(400, 'bad-emails');
    return email;
  });
  if (new Set(emails).size !== emails.length) throw new HttpError(400, 'bad-emails');
  return { visibility: 'private', emails };
}

/** A file's name, size and type, as the link's page shows them. */
interface FileMeta {
  name: string;
  size: number;
  mime: string;
}

function checkFileMeta(file: Record<string, unknown>): FileMeta {
  const { name, size, mime } = file;
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > MAX_FILE_NAME) throw new HttpError(400, 'bad-file');
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new HttpError(400, 'bad-file');
  if (typeof mime !== 'string' || mime.length > MAX_MIME || !/^[\w.+-]+\/[\w.+-]+$/.test(mime)) throw new HttpError(400, 'bad-file');
  return { name, size, mime: mime.toLowerCase() };
}

/** Where a file link sends visitors, and the OneDrive permissions behind it. */
interface FileShare {
  /** A chat file's drive (the host's); null for the owner's own drive. */
  driveId: string | null;
  itemId: string;
  viewUrl: string;
  embedUrl: string | null;
  /**
   * As the client got them: `created` is one Milkbox made (new on OneDrive),
   * or one it had let go of and is using again; otherwise OneDrive already
   * had it, made by another link or by the owner.
   */
  permissions: Array<LinkPermission & { created: boolean }>;
}

/**
 * `{ driveId?, itemId, viewUrl, embedUrl?, permissions }`. Public: one view
 * permission, and an embed one exactly when there's an embed URL (images
 * only: the preview). Private: one invite for each person named, and no
 * embed URL; `viewUrl` is the file's own address, which OneDrive opens only
 * for them.
 */
function checkFileShare(file: Record<string, unknown>, access: Access, mime: string): FileShare {
  const { itemId } = file;
  if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) throw new HttpError(400, 'bad-file');
  const driveId = file.driveId === undefined || file.driveId === null ? null : file.driveId;
  if (driveId !== null && (typeof driveId !== 'string' || !DRIVE_ID.test(driveId))) throw new HttpError(400, 'bad-file');
  const viewUrl = checkOneDriveUrl(file.viewUrl);
  const embedUrl = file.embedUrl === undefined || file.embedUrl === null ? null : checkOneDriveUrl(file.embedUrl);
  if (embedUrl && (access.visibility === 'private' || !mime.startsWith('image/'))) throw new HttpError(400, 'bad-file');
  const most = access.visibility === 'private' ? MAX_EMAILS : 2;
  if (!Array.isArray(file.permissions) || file.permissions.length === 0 || file.permissions.length > most) {
    throw new HttpError(400, 'bad-file');
  }
  const permissions = file.permissions.map((entry): FileShare['permissions'][number] => {
    if (typeof entry !== 'object' || entry === null) throw new HttpError(400, 'bad-file');
    const { permissionId, kind, created, email } = entry as Record<string, unknown>;
    if (typeof permissionId !== 'string' || !PERMISSION_ID.test(permissionId)) throw new HttpError(400, 'bad-file');
    if (typeof created !== 'boolean') throw new HttpError(400, 'bad-file');
    if (kind === 'invite') {
      if (typeof email !== 'string' || !access.emails.includes(email)) throw new HttpError(400, 'bad-file');
      return { permissionId, kind, created, email };
    }
    if ((kind !== 'view' && kind !== 'embed') || email !== undefined) throw new HttpError(400, 'bad-file');
    return { permissionId, kind, created };
  });
  if (access.visibility === 'public') {
    const kinds = permissions.map(p => p.kind).sort().join();
    if (kinds !== (embedUrl ? 'embed,view' : 'view')) throw new HttpError(400, 'bad-file');
  } else {
    // One invite per person, every person invited.
    const invited = new Set(permissions.map(p => (p.kind === 'invite' ? p.email : null)));
    if (permissions.length !== access.emails.length || access.emails.some(email => !invited.has(email))) {
      throw new HttpError(400, 'bad-file');
    }
  }
  if (new Set(permissions.map(p => p.permissionId)).size !== permissions.length) throw new HttpError(400, 'bad-file');
  return { driveId, itemId, viewUrl, embedUrl, permissions };
}

/** `od_permissions` as stored: each permission's id and kind, and an invite's person. */
function storedPermissions(permissions: LinkPermission[]): string {
  return JSON.stringify(
    permissions.map(({ permissionId, kind, email }) => (email ? { permissionId, kind, email } : { permissionId, kind })),
  );
}

/** Lower-cased and checked, or a 400 that says why. */
function checkName(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'bad-name');
  const name = value.trim().toLowerCase();
  const problem = nameProblem(name);
  if (problem === 'reserved') throw new HttpError(400, 'name-reserved');
  if (problem) throw new HttpError(400, 'bad-name');
  return name;
}

// ─── the daily create cap ───

async function countCreate(env: Env, oid: string, now: number): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO link_creates (oid, window_start, count) VALUES (?1, ?2, 1)
     ON CONFLICT(oid) DO UPDATE SET
       count = CASE WHEN window_start <= ?2 - ?3 THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN window_start <= ?2 - ?3 THEN ?2 ELSE window_start END
     RETURNING count`,
  )
    .bind(oid, now, CREATE_WINDOW_MS)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

// ─── create ───

interface NewLink {
  owner: string;
  /** The owner's personal domain, to open there too; null for mb.direct only. */
  host: string | null;
  dropId: string;
  scopeId: string;
  kind: 'url' | 'text' | 'file';
  /** URL: the destination. File: OneDrive's view link. */
  target: string | null;
  /** Text: the body. File: the caption. */
  text: string | null;
  access: Access;
  expiresAt: number | null;
  file: (FileMeta & Omit<FileShare, 'viewUrl'> & { scopeId: string }) | null;
  /** A file link's create (see link_attempts); null for other kinds. */
  attemptId: string | null;
  now: number;
  /** This write's own id: see written(). */
  writeId: string;
}

/**
 * The insert, refused (no row) while the code is retired, or once the
 * create's attempt is known (cancelled by a report, or already made). It
 * returns the row it wrote, so the reply is this link: a lookup by code
 * afterwards could find a different one if the name were revoked and made
 * again meanwhile.
 */
function insertLink(env: Env, code: string, custom: boolean, link: NewLink): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO links (code, custom, owner, drop_id, scope_id, kind, visibility, target_url, text, created_at, updated_at,
                        embed_url, file_name, file_size, file_mime, od_item_id, od_permissions, allowed_emails, write_id,
                        host, expires_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?17, ?7, ?8, ?9, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?18, ?19, ?20, ?21
     WHERE NOT EXISTS (SELECT 1 FROM retired_codes WHERE code = ?1)
       AND NOT EXISTS (SELECT 1 FROM link_attempts WHERE owner = ?3 AND attempt_id = ?16)
     RETURNING ${VIEW_COLUMNS}`,
  ).bind(
    code,
    custom ? 1 : 0,
    link.owner,
    link.dropId,
    link.scopeId,
    link.kind,
    link.target,
    link.text,
    link.now,
    link.file?.embedUrl ?? null,
    link.file?.name ?? null,
    link.file?.size ?? null,
    link.file?.mime ?? null,
    link.file?.itemId ?? null,
    link.file ? storedPermissions(link.file.permissions) : null,
    link.attemptId,
    link.access.visibility,
    link.access.visibility === 'private' ? JSON.stringify(link.access.emails) : null,
    link.writeId,
    link.host,
    link.expiresAt,
  );
}

/**
 * SQL: whether this create's or change's own write went through: the link
 * (its code and write id as the given parameters, ?1 the owner) carries its
 * id. The statements after a write are gated on this, not on its timestamp,
 * which another write in the same millisecond can share.
 */
function written(code: string, writeId: string): string {
  return `EXISTS (SELECT 1 FROM links WHERE code = ${code} AND owner = ?1 AND write_id = ${writeId})`;
}

/**
 * A file link's permissions, in the same transaction as the write that
 * gives it them (a create, or a change of access) and only if that wrote.
 * A permission on the account's list of releases is taken back, and one
 * Milkbox made stops being adopted however the links that use it came: so
 * two links made at once to the same file agree, whichever is recorded
 * first. One OneDrive already had that no row knows was made by the owner
 * in OneDrive: adopted. The attempt is marked made, so a report for it
 * later frees nothing a link uses and the write can't happen twice.
 */
function permissionStatements(
  env: Env,
  link: { code: string; owner: string; writeId: string; now: number; attemptId: string | null },
  file: { scopeId: string; driveId: string | null; itemId: string; permissions: FileShare['permissions'] },
): D1PreparedStatement[] {
  const attempt = env.DB.prepare(
    `INSERT INTO link_attempts (owner, attempt_id, state, at)
     SELECT ?1, ?2, 'made', ?3
     WHERE ?2 IS NOT NULL AND ${written('?4', '?5')}
     ON CONFLICT (owner, attempt_id) DO NOTHING`,
  ).bind(link.owner, link.attemptId, link.now, link.code, link.writeId);
  const permissions = file.permissions.map(permission =>
    env.DB.prepare(
      `INSERT INTO od_permissions (owner, item_id, permission_id, scope_id, drive_id, adopted, released_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, NULL
       WHERE ${written('?7', '?8')}
       ON CONFLICT (owner, item_id, permission_id) DO UPDATE SET
         adopted = min(od_permissions.adopted, excluded.adopted),
         released_at = NULL,
         scope_id = excluded.scope_id,
         drive_id = excluded.drive_id`,
    ).bind(
      link.owner,
      file.itemId,
      permission.permissionId,
      file.scopeId,
      file.driveId,
      permission.created ? 0 : 1,
      link.code,
      link.writeId,
    ),
  );
  return [...permissions, attempt];
}

/** A new link's permission statements, if it's a file link. */
function newLinkPermissions(env: Env, code: string, link: NewLink): D1PreparedStatement[] {
  if (!link.file) return [];
  return permissionStatements(
    env,
    { code, owner: link.owner, writeId: link.writeId, now: link.now, attemptId: link.attemptId },
    link.file,
  );
}

/** Whether this create's (or change's) attempt was cancelled, or used, before it arrived: refused, not retried. */
async function attemptTaken(env: Env, link: { owner: string; attemptId: string | null }): Promise<boolean> {
  if (!link.attemptId) return false;
  const row = await env.DB.prepare('SELECT 1 FROM link_attempts WHERE owner = ?1 AND attempt_id = ?2')
    .bind(link.owner, link.attemptId)
    .first();
  return row !== null;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE|PRIMARY KEY/i.test(err.message);
}

async function insertRandom(env: Env, link: NewLink): Promise<LinkRow> {
  // 31⁸ codes: a collision with a live or retired one is rare; retry anyway.
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newRandomCode();
    try {
      const [inserted] = await env.DB.batch<LinkRow>([insertLink(env, code, false, link), ...newLinkPermissions(env, code, link)]);
      const row = inserted?.results[0];
      if (row) return row;
      if (await attemptTaken(env, link)) throw new HttpError(409, 'attempt-cancelled');
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
  }
  throw new HttpError(500, 'create-failed');
}

async function insertNamed(env: Env, name: string, link: NewLink): Promise<LinkRow> {
  const retired = await env.DB.prepare('SELECT owner, custom, retired_at FROM retired_codes WHERE code = ?1')
    .bind(name)
    .first<{ owner: string; custom: number; retired_at: number }>();
  const lapsed = link.now - NAME_HOLD_MS;
  if (retired) {
    // A retired random code is never issued again, even by name.
    if (retired.custom !== 1) throw new HttpError(409, 'name-taken');
    if (retired.owner !== link.owner && retired.retired_at > lapsed) throw new HttpError(409, 'name-held');
  }
  // Free the hold (the owner's own, or one past its 30 days) and take the
  // name in one transaction: if the insert fails, the hold comes back.
  const statements = [
    ...(retired
      ? [
          env.DB.prepare(
            'DELETE FROM retired_codes WHERE code = ?1 AND custom = 1 AND (owner = ?2 OR retired_at <= ?3)',
          ).bind(name, link.owner, lapsed),
        ]
      : []),
    insertLink(env, name, true, link),
    ...newLinkPermissions(env, name, link),
  ];
  const inserted = retired ? 1 : 0;
  let row: LinkRow | undefined;
  try {
    const results = await env.DB.batch<LinkRow>(statements);
    row = results[inserted]?.results[0];
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'name-taken');
    throw err;
  }
  if (!row && (await attemptTaken(env, link))) throw new HttpError(409, 'attempt-cancelled');
  // Someone else's hold appeared between the read and the batch.
  if (!row) throw new HttpError(409, 'name-held');
  return row;
}

/**
 * POST /api/links { kind, visibility, allowedEmails?, dropId, scopeId, name?,
 * host?, expiresAt?, url | text | file, attemptId?, text? } → 201 with the link. A
 * private link names 1–25 people by address; a private file link has an
 * invite on the file for each. A file link's `text` is its caption, and
 * `attemptId` names the create (see link_attempts). `host` is the caller's
 * personal domain, for a link that opens there too; without it (or from an
 * app that doesn't know about them) it opens at mb.direct only. Without
 * `expiresAt` it never expires.
 */
export async function createLink(request: Request, env: Env, creator: Creator): Promise<Response> {
  await requirePro(env, creator);
  const body = await readJsonObject(request, LINK_BODY_MAX);
  const now = Date.now();

  const kind = body.kind;
  if (kind !== 'url' && kind !== 'text' && kind !== 'file') throw new HttpError(400, 'bad-kind');
  const access = checkAccess(body);
  if (typeof body.dropId !== 'string' || !DROP_ID.test(body.dropId)) throw new HttpError(400, 'bad-drop');
  if (typeof body.scopeId !== 'string' || !SCOPE_ID.test(body.scopeId)) throw new HttpError(400, 'bad-scope');

  let file: (FileMeta & FileShare) | null = null;
  if (kind === 'file') {
    if (typeof body.file !== 'object' || body.file === null || Array.isArray(body.file)) throw new HttpError(400, 'bad-file');
    const raw = body.file as Record<string, unknown>;
    const meta = checkFileMeta(raw);
    file = { ...meta, ...checkFileShare(raw, access, meta.mime) };
  }
  const link: NewLink = {
    owner: creator.oid,
    host: await checkLinkHost(env, creator.oid, body.host),
    dropId: body.dropId,
    scopeId: body.scopeId,
    kind,
    target: kind === 'url' ? await checkTarget(env, body.url, request) : file ? file.viewUrl : null,
    text: kind === 'text' ? checkText(body.text) : kind === 'file' ? checkCaption(body.text) : null,
    access,
    expiresAt: checkExpiry(body.expiresAt ?? null, now),
    file: null,
    attemptId: null,
    now,
    writeId: crypto.randomUUID(),
  };
  if (file) {
    if (typeof body.attemptId !== 'string' || !ATTEMPT_ID.test(body.attemptId)) throw new HttpError(400, 'bad-file');
    link.attemptId = body.attemptId;
  }
  const name = body.name === undefined || body.name === null || body.name === '' ? null : checkName(body.name);

  // Counted before the insert, so failed tries (a taken name) count too.
  if ((await countCreate(env, creator.oid, now)) > CREATES_PER_WINDOW) throw new HttpError(429, 'too-many-links');
  await touchAccount(env, creator);
  if (file) {
    // A chat file is in the host's drive, which the owner's app names; the
    // owner's own is just theirs.
    if ((link.scopeId === 'private') !== (file.driveId === null)) throw new HttpError(400, 'bad-file');
    link.file = {
      scopeId: link.scopeId,
      driveId: file.driveId,
      itemId: file.itemId,
      name: file.name,
      size: file.size,
      mime: file.mime,
      embedUrl: file.embedUrl,
      permissions: file.permissions,
    };
  }
  const row = name ? await insertNamed(env, name, link) : await insertRandom(env, link);
  return json(linkView(row), 201);
}

// ─── list ───

/**
 * GET /api/links[?before=<cursor>] — the caller's links, newest first, a page
 * at a time. The cursor is `<createdAt>.<code>` of the last link on a page.
 * Pro or not: the owner can always see and revoke them. Any that have
 * expired are cleared away first (see expireStatements).
 */
export async function listLinks(request: Request, env: Env, creator: Creator): Promise<Response> {
  const before = new URL(request.url).searchParams.get('before');
  const cursor = before === null ? null : CURSOR.exec(before);
  if (before !== null && !cursor) throw new HttpError(400, 'bad-cursor');
  if (!cursor) await expireOwnLinks(env, creator.oid, Date.now());
  const statement = cursor
    ? env.DB.prepare(
        `${SELECT_VIEW} WHERE owner = ?1 AND (created_at < ?2 OR (created_at = ?2 AND code < ?3))
         ORDER BY created_at DESC, code DESC LIMIT ?4`,
      ).bind(creator.oid, Number(cursor[1]), cursor[2], LINKS_PAGE + 1)
    : env.DB.prepare(`${SELECT_VIEW} WHERE owner = ?1 ORDER BY created_at DESC, code DESC LIMIT ?2`).bind(
        creator.oid,
        LINKS_PAGE + 1,
      );
  const { results } = await statement.all<LinkRow>();
  const page = results.slice(0, LINKS_PAGE);
  const last = page.at(-1);
  // With the first page, how many OneDrive permissions wait on the app to
  // remove them, so it asks for the list only when there are some.
  const pending = cursor
    ? null
    : await env.DB.prepare('SELECT count(*) AS n FROM od_permissions WHERE owner = ?1 AND released_at IS NOT NULL')
        .bind(creator.oid)
        .first<{ n: number }>();
  return json({
    links: page.map(linkView),
    next: results.length > LINKS_PAGE && last ? `${last.created_at}.${last.code}` : null,
    ...(pending ? { pendingReleases: pending.n } : {}),
  });
}

// ─── revoke ───

/**
 * Whether the client removes released OneDrive permissions (`release=1`).
 * Apps from before file links don't, so they may not revoke or erase one:
 * its public OneDrive link would stay on the file.
 */
export function removesReleases(request: Request): boolean {
  return new URL(request.url).searchParams.get('release') === '1';
}

/**
 * SQL: the link a revoke means, as `links`. ?1 code, ?2 owner, ?4 its
 * createdAt or null for any, ?5 1 when the client removes released
 * permissions (an older app can't revoke a file link).
 */
const REVOKED = `links.code = ?1 AND links.owner = ?2 AND (?4 IS NULL OR links.created_at = ?4)
  AND (?5 = 1 OR links.kind != 'file')`;

/** SQL: the revoked link lists the `od_permissions` row's permission. */
const LISTED_BY_REVOKED = `EXISTS (
  SELECT 1 FROM links, json_each(links.od_permissions) AS listed
  WHERE ${REVOKED} AND links.od_item_id = od_permissions.item_id
    AND json_extract(listed.value, '$.permissionId') = od_permissions.permission_id)`;

/**
 * DELETE /api/links/:code[?created=<createdAt>][&release=1] — the owner
 * revokes a link, whether or not they're still Pro. The code is retired.
 * `release` is the account's list of releases: the OneDrive permissions no
 * live link uses any more, for the client to remove (and then confirm, at
 * POST /api/releases/done). A file link's permissions join it when no other
 * live link of the owner uses them, unless the owner made them in OneDrive.
 *
 * Revoking a link already revoked by the same owner answers the same, so a
 * retry after a dropped response neither fails nor loses the list.
 *
 * A custom name can be revoked and then made again by its owner, so
 * `created` says which link the revoke is for: a later link with the same
 * name is left alone, and the one meant counts as already revoked.
 */
export async function deleteLink(env: Env, creator: Creator, rawCode: string, request: Request): Promise<Response> {
  const code = rawCode.toLowerCase();
  if (!CODE.test(code)) throw new HttpError(404, 'not-found');
  const createdParam = new URL(request.url).searchParams.get('created');
  if (createdParam !== null && !/^\d{1,16}$/.test(createdParam)) throw new HttpError(400, 'bad-created');
  const created = createdParam === null ? null : Number(createdParam);
  const release = removesReleases(request) ? 1 : 0;
  const now = Date.now();
  const bind = (statement: D1PreparedStatement) => statement.bind(code, creator.oid, now, created, release);
  // One transaction: the permissions are released (or forgotten, if
  // adopted) while the link still lists them, and only those no other live
  // link lists; then the code is retired and the link deleted.
  const results = await env.DB.batch([
    bind(
      env.DB.prepare(
        `UPDATE od_permissions SET released_at = ?3
         WHERE owner = ?2 AND adopted = 0 AND released_at IS NULL
           AND ${LISTED_BY_REVOKED} AND NOT ${usedByLiveLink('other.code != ?1')}`,
      ),
    ),
    bind(
      env.DB.prepare(
        `DELETE FROM od_permissions WHERE owner = ?2 AND adopted = 1 AND ${LISTED_BY_REVOKED} AND NOT ${usedByLiveLink('other.code != ?1')}`,
      ),
    ),
    bind(
      env.DB.prepare(
        `INSERT OR REPLACE INTO retired_codes (code, owner, custom, retired_at, host)
         SELECT code, owner, custom, ?3, host FROM links WHERE ${REVOKED}`,
      ),
    ),
    bind(env.DB.prepare(`DELETE FROM links WHERE ${REVOKED}`)),
    ledgerStatement(env, creator.oid),
  ]);
  const removed = results[3];
  if (!removed || removed.meta.changes === 0) {
    const live = await env.DB.prepare(
      'SELECT kind FROM links WHERE code = ?1 AND owner = ?2 AND (?3 IS NULL OR created_at = ?3)',
    )
      .bind(code, creator.oid, created)
      .first<{ kind: string }>();
    if (live?.kind === 'file' && !release) throw new HttpError(409, 'update-app');
    const mine = await env.DB.prepare(
      `SELECT 1 FROM retired_codes WHERE code = ?1 AND owner = ?2
       UNION ALL SELECT 1 FROM links WHERE code = ?1 AND owner = ?2 AND ?3 IS NOT NULL`,
    )
      .bind(code, creator.oid, created)
      .first();
    if (!mine) throw new HttpError(404, 'not-found');
  }
  return json({ release: ((results[4]?.results ?? []) as ReleaseRow[]).map(releaseView) });
}

// ─── change ───

interface ChangeRow {
  kind: 'url' | 'text' | 'file';
  scope_id: string;
  file_mime: string | null;
  od_item_id: string | null;
  od_permissions: string | null;
  updated_at: number;
  expires_at: number | null;
  disabled_at: number | null;
}

/**
 * PATCH /api/links/:code?created=<createdAt> { updatedAt, visibility?,
 * allowedEmails?, file?, attemptId?, url?, text?, expiresAt? } →
 * { link, release }: change who can open the link, where a URL link goes,
 * what a text link says, or when it expires (null: never). What isn't given
 * stays as it is. The owner's, while they're Pro (after that their links are
 * frozen), and not once it's disabled or expired. `updatedAt` is the link as
 * the client last saw it: if it changed since (on another device),
 * `409 link-changed`, and nothing does.
 *
 * `visibility` (with a private link's `allowedEmails`) is who can open it,
 * from now on. For a file link it comes with `file`, `{ driveId?, itemId,
 * viewUrl, embedUrl?, permissions }` as for a create: every permission it's
 * to use from now on (the client asks OneDrive again for ones it keeps: the
 * same ids come back), under a new `attemptId`. In one transaction the link
 * takes them, and its old ones that no live link uses any more join the list
 * of releases, as after a revoke; `release` is that list.
 */
export async function changeLink(request: Request, env: Env, creator: Creator, rawCode: string): Promise<Response> {
  if (!(await entitlement(env, creator.oid)).pro) throw new HttpError(403, 'link-frozen');
  const code = rawCode.toLowerCase();
  if (!CODE.test(code)) throw new HttpError(404, 'not-found');
  const createdParam = new URL(request.url).searchParams.get('created');
  if (createdParam === null || !/^\d{1,16}$/.test(createdParam)) throw new HttpError(400, 'bad-created');
  const created = Number(createdParam);
  const body = await readJsonObject(request, LINK_BODY_MAX);
  const started = Date.now();
  const changesAccess = body.visibility !== undefined;
  if (!changesAccess && (body.allowedEmails !== undefined || body.file !== undefined)) throw new HttpError(400, 'bad-visibility');
  const access = changesAccess ? checkAccess(body) : null;
  const expiresAt = body.expiresAt === undefined ? undefined : checkExpiry(body.expiresAt, started);
  if (!access && expiresAt === undefined && body.url === undefined && body.text === undefined) {
    throw new HttpError(400, 'no-change');
  }
  const expected = body.updatedAt;
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) throw new HttpError(400, 'bad-updated');

  const row = await env.DB.prepare(
    `SELECT kind, scope_id, file_mime, od_item_id, od_permissions, updated_at, expires_at, disabled_at
     FROM links WHERE code = ?1 AND owner = ?2 AND created_at = ?3`,
  )
    .bind(code, creator.oid, created)
    .first<ChangeRow>();
  if (!row) throw new HttpError(404, 'not-found');
  if (row.disabled_at !== null) throw new HttpError(409, 'link-disabled');
  // Never brought back: it may be cleared away at any moment, here or by the cron.
  if (row.expires_at !== null && row.expires_at <= started) throw new HttpError(409, 'link-expired');
  if (row.updated_at !== expected) throw new HttpError(409, 'link-changed');

  if (body.url !== undefined && row.kind !== 'url') throw new HttpError(400, 'bad-url');
  if (body.text !== undefined && row.kind !== 'text') throw new HttpError(400, 'bad-text');
  const target = body.url === undefined ? undefined : await checkTarget(env, body.url, request);
  const text = body.text === undefined ? undefined : checkText(body.text);

  let share: FileShare | null = null;
  let attemptId: string | null = null;
  if (access && row.kind === 'file') {
    if (typeof body.file !== 'object' || body.file === null || Array.isArray(body.file)) throw new HttpError(400, 'bad-file');
    share = checkFileShare(body.file as Record<string, unknown>, access, row.file_mime ?? '');
    // The same file, in the same place: a new item would be a new link.
    if (share.itemId !== row.od_item_id) throw new HttpError(409, 'file-changed');
    if ((row.scope_id === 'private') !== (share.driveId === null)) throw new HttpError(400, 'bad-file');
    if (typeof body.attemptId !== 'string' || !ATTEMPT_ID.test(body.attemptId)) throw new HttpError(400, 'bad-file');
    attemptId = body.attemptId;
  } else if (body.file !== undefined) {
    throw new HttpError(400, 'bad-file');
  }

  const now = Math.max(Date.now(), expected + 1);
  // Counted with creates: a file link's change makes OneDrive permissions too.
  if ((await countCreate(env, creator.oid, now)) > CREATES_PER_WINDOW) throw new HttpError(429, 'too-many-links');

  // Marks this write, so the statements after it take effect only if it went through.
  const writeId = crypto.randomUUID();
  const values: Array<string | number | null> = [code, creator.oid, created, expected, started, attemptId];
  const param = (value: string | number | null) => `?${values.push(value)}`;
  const sets = [`updated_at = ${param(now)}`, `write_id = ${param(writeId)}`];
  if (access) {
    sets.push(
      `visibility = ${param(access.visibility)}`,
      `allowed_emails = ${param(access.visibility === 'private' ? JSON.stringify(access.emails) : null)}`,
    );
  }
  if (share) {
    sets.push(
      `target_url = ${param(share.viewUrl)}`,
      `embed_url = ${param(share.embedUrl)}`,
      `od_permissions = ${param(storedPermissions(share.permissions))}`,
    );
  }
  if (target !== undefined) sets.push(`target_url = ${param(target)}`);
  if (text !== undefined) sets.push(`text = ${param(text)}`);
  if (expiresAt !== undefined) sets.push(`expires_at = ${param(expiresAt)}`);
  const update = env.DB.prepare(
    `UPDATE links SET ${sets.join(', ')}
     WHERE code = ?1 AND owner = ?2 AND created_at = ?3 AND updated_at = ?4
       AND disabled_at IS NULL AND (expires_at IS NULL OR expires_at > ?5)
       AND NOT EXISTS (SELECT 1 FROM link_attempts WHERE owner = ?2 AND attempt_id = ?6)
     RETURNING ${VIEW_COLUMNS}`,
  ).bind(...values);
  const statements = [update];
  if (share) {
    const write = { code, owner: creator.oid, writeId, now, attemptId };
    statements.push(...permissionStatements(env, write, { scopeId: row.scope_id, ...share }));
    // Its old permissions, now that the link lists its new ones: released if
    // no live link uses them, forgotten if adopted, as after a revoke.
    const old = JSON.stringify(permissionIdsOf(row.od_permissions));
    const oldUnused = `owner = ?1 AND item_id = ?2 AND permission_id IN (SELECT value FROM json_each(?3))
      AND NOT ${usedByLiveLink(null)} AND ${written('?4', '?5')}`;
    statements.push(
      env.DB.prepare(
        `UPDATE od_permissions SET released_at = ?6 WHERE adopted = 0 AND released_at IS NULL AND ${oldUnused}`,
      ).bind(creator.oid, share.itemId, old, code, writeId, now),
      env.DB.prepare(`DELETE FROM od_permissions WHERE adopted = 1 AND ${oldUnused}`).bind(
        creator.oid,
        share.itemId,
        old,
        code,
        writeId,
      ),
      ledgerStatement(env, creator.oid),
    );
  }
  const results = await env.DB.batch(statements);
  const changed = results[0]?.results[0] as LinkRow | undefined;
  if (!changed) {
    if (attemptId && (await attemptTaken(env, { owner: creator.oid, attemptId }))) {
      throw new HttpError(409, 'attempt-cancelled');
    }
    // Changed, revoked, disabled or cleared away between the read and the write.
    throw new HttpError(409, 'link-changed');
  }
  const release = share ? ((results.at(-1)?.results ?? []) as ReleaseRow[]).map(releaseView) : [];
  return json({ link: linkView(changed), release });
}

// ─── expiry ───

/**
 * Clear away every link that's expired by `now` (of one account, or of all
 * of them), as a revoke would: its code is retired, and its OneDrive
 * permissions that no other link uses join the account's list of releases,
 * for its app to remove. The Worker refuses a link from the moment it
 * expires (resolve.ts), so this only decides when its OneDrive sharing goes.
 * It's decided here, not by the app, so a device whose clock is wrong can't
 * end a link early. One transaction, like a revoke.
 */
function expireStatements(env: Env, now: number, owner: string | null): D1PreparedStatement[] {
  const expired = 'links.expires_at <= ?1 AND (?2 IS NULL OR links.owner = ?2)';
  const unused = `(owner, item_id, permission_id) IN (
      SELECT links.owner, links.od_item_id, json_extract(listed.value, '$.permissionId')
      FROM links, json_each(links.od_permissions) AS listed WHERE ${expired})
    AND NOT ${usedByLiveLink('(other.expires_at IS NULL OR other.expires_at > ?1)')}`;
  return [
    `UPDATE od_permissions SET released_at = ?1 WHERE adopted = 0 AND released_at IS NULL AND ${unused}`,
    `DELETE FROM od_permissions WHERE adopted = 1 AND ${unused}`,
    `INSERT OR REPLACE INTO retired_codes (code, owner, custom, retired_at, host)
     SELECT code, owner, custom, ?1, host FROM links WHERE ${expired}`,
    `DELETE FROM links WHERE ${expired}`,
  ].map(sql => env.DB.prepare(sql).bind(now, owner));
}

/** The caller's own, when their app asks for the list: that's when it can remove what they release. */
async function expireOwnLinks(env: Env, owner: string, now: number): Promise<void> {
  const due = await env.DB.prepare('SELECT 1 FROM links WHERE owner = ?1 AND expires_at <= ?2 LIMIT 1').bind(owner, now).first();
  if (due) await env.DB.batch(expireStatements(env, now, owner));
}

// ─── takedown ───

/** Why a link was disabled, which its owner sees: a short line, or null for none given. */
export function checkReason(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > MAX_REASON) throw new HttpError(400, 'bad-reason');
  return value.replace(/\s+/g, ' ').trim() || null;
}

/**
 * A link by code, for an admin. With `host`, only one made for that personal
 * domain: the address reported is the link meant.
 */
export async function findLink(
  env: Env,
  rawCode: string,
  host: string | null,
): Promise<{ code: string; owner: string; createdAt: number } | null> {
  const code = rawCode.toLowerCase();
  if (!CODE.test(code)) return null;
  const row = await env.DB.prepare('SELECT owner, created_at FROM links WHERE code = ?1 AND (?2 IS NULL OR host = ?2)')
    .bind(code, host)
    .first<{ owner: string; created_at: number }>();
  return row && { code, owner: row.owner, createdAt: row.created_at };
}

/**
 * Disable links: the page says so, and they can't be changed, only revoked.
 * One link, or with `only` null every link the account has. Its OneDrive
 * sharing stays, since only the owner's app can remove that, so a visitor
 * who kept a file's own OneDrive address can still open it.
 */
export function disableLinksStatement(
  env: Env,
  owner: string,
  only: { code: string; createdAt: number } | null,
  reason: string | null,
  now: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE links SET disabled_at = ?2, disabled_reason = ?3, updated_at = max(?2, updated_at + 1)
     WHERE owner = ?1 AND disabled_at IS NULL AND (?4 IS NULL OR (code = ?4 AND created_at = ?5))`,
  ).bind(owner, now, reason, only?.code ?? null, only?.createdAt ?? null);
}

// ─── releases ───

/** GET /api/releases → { release }: the OneDrive permissions waiting on the app to remove them. */
export async function listReleases(env: Env, creator: Creator): Promise<Response> {
  const { results } = await ledgerStatement(env, creator.oid).all<ReleaseRow>();
  return json({ release: results.map(releaseView) });
}

const CONFIRM_MAX = 100;

/**
 * POST /api/releases/done { release: [{ itemId, permissionId }] } — the app
 * removed these from OneDrive (or found them gone): off the list. One a new
 * link has taken back meanwhile isn't released any more, and stays.
 */
export async function confirmReleases(request: Request, env: Env, creator: Creator): Promise<Response> {
  // A full batch of the longest ids allowed, with room to spare.
  const body = await readJsonObject(request, CONFIRM_MAX * 1024);
  if (!Array.isArray(body.release) || body.release.length === 0 || body.release.length > CONFIRM_MAX) {
    throw new HttpError(400, 'bad-release');
  }
  const statements = body.release.map(entry => {
    if (typeof entry !== 'object' || entry === null) throw new HttpError(400, 'bad-release');
    const { itemId, permissionId } = entry as Record<string, unknown>;
    if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) throw new HttpError(400, 'bad-release');
    if (typeof permissionId !== 'string' || !PERMISSION_ID.test(permissionId)) throw new HttpError(400, 'bad-release');
    return env.DB.prepare(
      'DELETE FROM od_permissions WHERE owner = ?1 AND item_id = ?2 AND permission_id = ?3 AND released_at IS NOT NULL',
    ).bind(creator.oid, itemId, permissionId);
  });
  await env.DB.batch(statements);
  return noContent();
}

/**
 * POST /api/releases { attemptId, scopeId, driveId?, itemId, permissionIds (0–25) }
 * — the app made these permissions for a create or a change of access
 * (`attemptId`) mb.direct may not have recorded: it was refused, or its
 * answer was lost. In one
 * transaction the attempt is cancelled, so if that create is still on its
 * way it's refused when it lands; the permissions are marked Milkbox's
 * (never adopted); and any no live link uses join the list of releases →
 * { release }. A link that was recorded after all keeps them.
 *
 * No Pro needed (an account that just lost it still cleans up), but each
 * report counts toward the daily create limit, as the create it follows did,
 * and an account with RELEASES_MAX waiting is refused until it removes some.
 */
export async function reportPermissions(request: Request, env: Env, creator: Creator): Promise<Response> {
  // 25 invites' ids at their longest.
  const body = await readJsonObject(request, 16 * 1024);
  const { attemptId, scopeId, itemId, permissionIds } = body;
  if (typeof attemptId !== 'string' || !ATTEMPT_ID.test(attemptId)) throw new HttpError(400, 'bad-attempt');
  const driveId = body.driveId === undefined || body.driveId === null ? null : body.driveId;
  if (typeof scopeId !== 'string' || !SCOPE_ID.test(scopeId)) throw new HttpError(400, 'bad-scope');
  if (driveId !== null && (typeof driveId !== 'string' || !DRIVE_ID.test(driveId))) throw new HttpError(400, 'bad-file');
  if ((scopeId === 'private') !== (driveId === null)) throw new HttpError(400, 'bad-file');
  if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) throw new HttpError(400, 'bad-file');
  // None: an attempt whose permissions a later one took over, cancelled all the same.
  if (!Array.isArray(permissionIds) || permissionIds.length > MAX_EMAILS) throw new HttpError(400, 'bad-file');
  for (const id of permissionIds) {
    if (typeof id !== 'string' || !PERMISSION_ID.test(id)) throw new HttpError(400, 'bad-file');
  }
  const now = Date.now();
  if ((await countCreate(env, creator.oid, now)) > CREATES_PER_WINDOW) throw new HttpError(429, 'too-many-links');
  const waiting = await env.DB.prepare(
    'SELECT count(*) AS n FROM od_permissions WHERE owner = ?1 AND released_at IS NOT NULL',
  )
    .bind(creator.oid)
    .first<{ n: number }>();
  if ((waiting?.n ?? 0) >= RELEASES_MAX) throw new HttpError(429, 'too-many-releases');
  const cancel = env.DB.prepare(
    `INSERT INTO link_attempts (owner, attempt_id, state, at) VALUES (?1, ?2, 'cancelled', ?3)
     ON CONFLICT (owner, attempt_id) DO NOTHING`,
  ).bind(creator.oid, attemptId, now);
  const statements = (permissionIds as string[]).flatMap(permissionId => [
    env.DB.prepare(
      `INSERT INTO od_permissions (owner, item_id, permission_id, scope_id, drive_id, adopted, released_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 0, NULL)
       ON CONFLICT (owner, item_id, permission_id) DO UPDATE SET adopted = 0`,
    ).bind(creator.oid, itemId, permissionId, scopeId, driveId),
    env.DB.prepare(
      `UPDATE od_permissions SET released_at = ?4
       WHERE owner = ?1 AND item_id = ?2 AND permission_id = ?3 AND released_at IS NULL AND NOT ${usedByLiveLink(null)}`,
    ).bind(creator.oid, itemId, permissionId, now),
  ]);
  const results = await env.DB.batch([cancel, ...statements, ledgerStatement(env, creator.oid)]);
  return json({ release: ((results.at(-1)?.results ?? []) as ReleaseRow[]).map(releaseView) });
}

// ─── names ───

/**
 * GET /api/names/:name → { available, reason? }: whether the caller could
 * take this custom name now. `reason` is malformed, reserved, taken (a live
 * link, or a retired random code) or held (someone else's, for 30 days).
 */
export async function checkNameAvailable(env: Env, creator: Creator, rawName: string): Promise<Response> {
  await requirePro(env, creator);
  if (!(await env.NAMES_LIMITER.limit({ key: creator.oid })).success) throw new HttpError(429, 'rate-limited');
  let name: string;
  try {
    name = decodeURIComponent(rawName).trim().toLowerCase();
  } catch {
    return json({ available: false, reason: 'malformed' });
  }
  const problem = nameProblem(name);
  if (problem) return json({ available: false, reason: problem });
  const live = await env.DB.prepare('SELECT 1 FROM links WHERE code = ?1').bind(name).first();
  if (live) return json({ available: false, reason: 'taken' });
  const retired = await env.DB.prepare('SELECT owner, custom, retired_at FROM retired_codes WHERE code = ?1')
    .bind(name)
    .first<{ owner: string; custom: number; retired_at: number }>();
  if (retired) {
    if (retired.custom !== 1) return json({ available: false, reason: 'taken' });
    if (retired.owner !== creator.oid && retired.retired_at > Date.now() - NAME_HOLD_MS) {
      return json({ available: false, reason: 'held' });
    }
  }
  return json({ available: true });
}

// ─── erase and housekeeping ───

/**
 * SQL: whether DELETE /api/me may go ahead. ?1 the account, ?2 1 when the
 * client removes released permissions. An older app may erase only an
 * account with no OneDrive permission Milkbox made: it would leave them on
 * the files. Part of every erase statement, so the check and the erase are
 * one transaction (no statement adds or drops such a permission).
 */
export const ERASE_ALLOWED = '(?2 = 1 OR NOT EXISTS (SELECT 1 FROM od_permissions WHERE owner = ?1 AND adopted = 0))';

/**
 * Every link of the account, retired (never reissued) and deleted, and the
 * account's id and domain blanked on every code it retired: part of DELETE
 * /api/me.
 * Every OneDrive permission Milkbox made for the account's links is
 * released, not forgotten: it stays on the list of releases until the
 * client confirms it's gone from OneDrive, so an erase whose answer is lost
 * loses nothing (the daily cron deletes them 30 days on, removed or not).
 * Adopted ones are forgotten. Returned as statements so the caller commits
 * them with the account row; see ERASE_BLOCKED and ERASE_RELEASES.
 */
export function eraseLinksStatements(env: Env, oid: string, now: number, release: boolean): D1PreparedStatement[] {
  const removes = release ? 1 : 0;
  return [
    env.DB.prepare(`SELECT NOT ${ERASE_ALLOWED} AS blocked`).bind(oid, removes),
    env.DB.prepare(
      `INSERT OR REPLACE INTO retired_codes (code, owner, custom, retired_at)
       SELECT code, '', custom, ?3 FROM links WHERE owner = ?1 AND ${ERASE_ALLOWED}`,
    ).bind(oid, removes, now),
    env.DB.prepare(`DELETE FROM links WHERE owner = ?1 AND ${ERASE_ALLOWED}`).bind(oid, removes),
    env.DB.prepare(`UPDATE retired_codes SET owner = '', host = NULL WHERE owner = ?1 AND ${ERASE_ALLOWED}`).bind(oid, removes),
    env.DB.prepare(`DELETE FROM od_permissions WHERE owner = ?1 AND adopted = 1 AND ${ERASE_ALLOWED}`).bind(oid, removes),
    // Every one, its timestamp new: the 30 days count from the erase.
    env.DB.prepare(`UPDATE od_permissions SET released_at = ?3 WHERE owner = ?1 AND ${ERASE_ALLOWED}`).bind(oid, removes, now),
    ledgerStatement(env, oid),
  ];
}

/** Where eraseLinksStatements' results say an older app was refused, and the first page of releases. */
export const ERASE_BLOCKED = 0;
export const ERASE_RELEASES = 6;

/** The rows at ERASE_RELEASES, as the client takes them. */
export function erasedReleases(rows: unknown[]): Release[] {
  return (rows as ReleaseRow[]).map(releaseView);
}

/**
 * Daily: expired links are cleared away (expireStatements), create counters and
 * attempts past their day go, custom names past
 * their hold are freed, a retired random code (kept forever, so it's never
 * issued again) stops naming its owner and their domain, and an erased
 * account's OneDrive permissions are forgotten 30 days on, whether or not its
 * app removed them.
 */
export async function pruneLinks(env: Env, now = Date.now()): Promise<void> {
  await env.DB.batch(expireStatements(env, now, null));
  await env.DB.batch([
    env.DB.prepare('DELETE FROM link_creates WHERE window_start <= ?1').bind(now - CREATE_WINDOW_MS),
    env.DB.prepare('DELETE FROM link_attempts WHERE at <= ?1').bind(now - CREATE_WINDOW_MS),
    env.DB.prepare(
      `DELETE FROM od_permissions WHERE released_at <= ?1
       AND NOT EXISTS (SELECT 1 FROM accounts WHERE oid = od_permissions.owner)`,
    ).bind(now - NAME_HOLD_MS),
    env.DB.prepare('DELETE FROM retired_codes WHERE custom = 1 AND retired_at <= ?1').bind(now - NAME_HOLD_MS),
    env.DB.prepare(
      "UPDATE retired_codes SET owner = '', host = NULL WHERE custom = 0 AND owner != '' AND retired_at <= ?1",
    ).bind(now - NAME_HOLD_MS),
  ]);
}
