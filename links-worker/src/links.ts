/**
 * Short links, phase 2: public URL and text links. Create, list, revoke,
 * custom-name checks, and erasing an account's links. Every route here has
 * already passed CORS and creator-token validation.
 *
 * The client builds a link's address from its code and its own idea of the
 * service's origin, so nothing here depends on the host a request came in on.
 */

import { HttpError, json, readJsonObject } from './http';
import type { Creator } from './jwt';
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
/** A text drop at the limit, JSON-escaped at its worst (\u0000 is 6 bytes), plus the rest. */
const CREATE_BODY_MAX = MAX_TEXT * 6 + 8_192;
const LINKS_PAGE = 500;
const EXCERPT_CHARS = 200;

const DROP_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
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
  target_url: string | null;
  excerpt: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  opens: number;
  last_opened_at: number | null;
  frozen_at: number | null;
  disabled_at: number | null;
  disabled_reason: string | null;
}

/** What the owner sees of a link: everything but OneDrive's ids, with text cut to an excerpt. */
function linkView(row: LinkRow) {
  return {
    code: row.code,
    custom: row.custom === 1,
    dropId: row.drop_id,
    scopeId: row.scope_id,
    kind: row.kind,
    visibility: row.visibility,
    url: row.kind === 'url' ? row.target_url : null,
    excerpt: row.excerpt,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    opens: row.opens,
    lastOpenedAt: row.last_opened_at,
    frozenAt: row.frozen_at,
    disabledAt: row.disabled_at,
    disabledReason: row.disabled_reason,
  };
}

const VIEW_COLUMNS = `code, custom, drop_id, scope_id, kind, visibility, target_url,
       substr(text, 1, ${EXCERPT_CHARS}) AS excerpt, created_at, updated_at, expires_at, opens,
       last_opened_at, frozen_at, disabled_at, disabled_reason`;
const SELECT_VIEW = `SELECT ${VIEW_COLUMNS} FROM links`;

async function requirePro(env: Env, creator: Creator): Promise<void> {
  if (!(await entitlement(env, creator.oid)).pro) throw new HttpError(403, 'not-pro');
}

// ─── input ───

/** A URL target: http(s) only, no credentials, never mb.direct itself. Stored as parsed. */
function checkTarget(value: unknown, request: Request): string {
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
  // `mb.direct.` (fully qualified, with the root's dot) is mb.direct too.
  const bare = (host: string) => host.toLowerCase().replace(/\.+$/, '');
  const host = bare(url.hostname);
  const self = new URL(request.url);
  if (host === 'mb.direct' || host.endsWith('.mb.direct') || (host === bare(self.hostname) && url.port === self.port)) {
    throw new HttpError(400, 'self-link');
  }
  if (url.href.length > MAX_URL) throw new HttpError(400, 'bad-url');
  return url.href;
}

function checkText(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_TEXT) {
    throw new HttpError(400, 'bad-text');
  }
  return value;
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
  dropId: string;
  scopeId: string;
  kind: 'url' | 'text';
  target: string | null;
  text: string | null;
  now: number;
}

/**
 * The insert, refused (no row) while the code is retired. It returns the
 * row it wrote, so the reply is this link: a lookup by code afterwards could
 * find a different one if the name were revoked and made again meanwhile.
 */
function insertLink(env: Env, code: string, custom: boolean, link: NewLink): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO links (code, custom, owner, drop_id, scope_id, kind, visibility, target_url, text, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'public', ?7, ?8, ?9, ?9
     WHERE NOT EXISTS (SELECT 1 FROM retired_codes WHERE code = ?1)
     RETURNING ${VIEW_COLUMNS}`,
  ).bind(code, custom ? 1 : 0, link.owner, link.dropId, link.scopeId, link.kind, link.target, link.text, link.now);
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE|PRIMARY KEY/i.test(err.message);
}

async function insertRandom(env: Env, link: NewLink): Promise<LinkRow> {
  // 31⁸ codes: a collision with a live or retired one is rare; retry anyway.
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newRandomCode();
    try {
      const row = await insertLink(env, code, false, link).first<LinkRow>();
      if (row) return row;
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
  ];
  let row: LinkRow | undefined;
  try {
    const results = await env.DB.batch<LinkRow>(statements);
    row = results.at(-1)?.results[0];
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'name-taken');
    throw err;
  }
  // Someone else's hold appeared between the read and the batch.
  if (!row) throw new HttpError(409, 'name-held');
  return row;
}

/**
 * POST /api/links { kind, visibility, dropId, scopeId, name?, url | text }
 * → 201 with the link. Phase 2 makes public URL and text links; file and
 * private links are refused as `unsupported` until their phases.
 */
export async function createLink(request: Request, env: Env, creator: Creator): Promise<Response> {
  await requirePro(env, creator);
  const body = await readJsonObject(request, CREATE_BODY_MAX);
  const now = Date.now();

  const kind = body.kind;
  if (kind === 'file') throw new HttpError(400, 'unsupported');
  if (kind !== 'url' && kind !== 'text') throw new HttpError(400, 'bad-kind');
  if (body.visibility === 'private') throw new HttpError(400, 'unsupported');
  if (body.visibility !== 'public') throw new HttpError(400, 'bad-visibility');
  if (typeof body.dropId !== 'string' || !DROP_ID.test(body.dropId)) throw new HttpError(400, 'bad-drop');
  if (typeof body.scopeId !== 'string' || !SCOPE_ID.test(body.scopeId)) throw new HttpError(400, 'bad-scope');

  const link: NewLink = {
    owner: creator.oid,
    dropId: body.dropId,
    scopeId: body.scopeId,
    kind,
    target: kind === 'url' ? checkTarget(body.url, request) : null,
    text: kind === 'text' ? checkText(body.text) : null,
    now,
  };
  const name = body.name === undefined || body.name === null || body.name === '' ? null : checkName(body.name);

  // Counted before the insert, so failed tries (a taken name) count too.
  if ((await countCreate(env, creator.oid, now)) > CREATES_PER_WINDOW) throw new HttpError(429, 'too-many-links');
  await touchAccount(env, creator);
  const row = name ? await insertNamed(env, name, link) : await insertRandom(env, link);
  return json(linkView(row), 201);
}

// ─── list ───

/**
 * GET /api/links[?before=<cursor>] — the caller's links, newest first, a page
 * at a time. The cursor is `<createdAt>.<code>` of the last link on a page.
 * Frozen links are listed too: the owner can always see and revoke them.
 */
export async function listLinks(request: Request, env: Env, creator: Creator): Promise<Response> {
  const before = new URL(request.url).searchParams.get('before');
  const cursor = before === null ? null : CURSOR.exec(before);
  if (before !== null && !cursor) throw new HttpError(400, 'bad-cursor');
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
  return json({
    links: page.map(linkView),
    next: results.length > LINKS_PAGE && last ? `${last.created_at}.${last.code}` : null,
  });
}

// ─── revoke ───

/**
 * DELETE /api/links/:code[?created=<createdAt>] — the owner revokes a link,
 * whether or not they're still Pro. The code is retired. `release` lists the
 * OneDrive permissions the client should now remove: none until file links
 * (phase 3). Revoking a link already revoked by the same owner answers the
 * same, so a retry after a dropped response doesn't fail.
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
  // ?4 is null without `created`, matching any link with this code.
  const which = 'code = ?1 AND owner = ?2 AND (?4 IS NULL OR created_at = ?4)';
  const now = Date.now();
  const [, removed] = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR REPLACE INTO retired_codes (code, owner, custom, retired_at)
       SELECT code, owner, custom, ?3 FROM links WHERE ${which}`,
    ).bind(code, creator.oid, now, created),
    env.DB.prepare(`DELETE FROM links WHERE ${which}`).bind(code, creator.oid, now, created),
  ]);
  if (!removed || removed.meta.changes === 0) {
    const mine = await env.DB.prepare(
      `SELECT 1 FROM retired_codes WHERE code = ?1 AND owner = ?2
       UNION ALL SELECT 1 FROM links WHERE code = ?1 AND owner = ?2 AND ?3 IS NOT NULL`,
    )
      .bind(code, creator.oid, created)
      .first();
    if (!mine) throw new HttpError(404, 'not-found');
  }
  return json({ release: [] });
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
 * Every link of the account, retired (never reissued) and deleted, and the
 * account's id blanked on codes it retired before: part of DELETE /api/me.
 * Returned as statements so the caller commits them with the account row.
 */
export function eraseLinksStatements(env: Env, oid: string, now: number): D1PreparedStatement[] {
  return [
    env.DB.prepare(
      `INSERT OR REPLACE INTO retired_codes (code, owner, custom, retired_at)
       SELECT code, '', custom, ?2 FROM links WHERE owner = ?1`,
    ).bind(oid, now),
    env.DB.prepare('DELETE FROM links WHERE owner = ?1').bind(oid),
    env.DB.prepare("UPDATE retired_codes SET owner = '' WHERE owner = ?1").bind(oid),
  ];
}

/**
 * Daily: create counters past their window go, custom names past their hold
 * are freed, and a retired random code (kept forever, so it's never issued
 * again) stops naming its owner.
 */
export async function pruneLinks(env: Env, now = Date.now()): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM link_creates WHERE window_start <= ?1').bind(now - CREATE_WINDOW_MS),
    env.DB.prepare('DELETE FROM retired_codes WHERE custom = 1 AND retired_at <= ?1').bind(now - NAME_HOLD_MS),
    env.DB.prepare(
      "UPDATE retired_codes SET owner = '' WHERE custom = 0 AND owner != '' AND retired_at <= ?1",
    ).bind(now - NAME_HOLD_MS),
  ]);
}
