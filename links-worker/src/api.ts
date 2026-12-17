/**
 * The Milkbox API: entitlement, redeem, erase, personal domains, and admin:
 * codes and takedown (short links are in links.ts). Every route here has
 * already passed CORS and creator-token validation.
 */

import { canonicalCode, displayCode, hashCode, newCodeBody, ulid } from './codes';
import {
  bareHost,
  changeDomain,
  checkDomain,
  connectDomainStatements,
  disableDomainStatement,
  domainOf,
  removeDomainStatements,
  type OwnDomain,
} from './domains';
import { HttpError, json, noContent, readJsonObject } from './http';
import type { Creator } from './jwt';
import {
  checkReason,
  disableLinksStatement,
  ERASE_ALLOWED,
  ERASE_BLOCKED,
  ERASE_RELEASES,
  erasedReleases,
  eraseLinksStatements,
  findLink,
  removesReleases,
} from './links';
import { entitlement, isAdmin, touchAccount, touchDomainOwnerStatement, type Entitlement } from './pro';

const DAY_MS = 86_400_000;
const REDEEM_WINDOW_MS = 10 * 60_000;
const REDEEM_MAX_PER_WINDOW = 5;
const DEFAULT_CODE_EXPIRY_MS = 30 * DAY_MS;
const MAX_CODE_EXPIRY_MS = 366 * DAY_MS;
const LABEL_MAX = 60;
const CODE_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** What an account is, for its app: Pro or not, and its personal domain if it has one. */
async function accountView(env: Env, oid: string): Promise<Entitlement & { domain?: OwnDomain }> {
  const [status, domain] = await Promise.all([entitlement(env, oid), domainOf(env, oid)]);
  return domain ? { ...status, domain } : status;
}

/**
 * GET /api/me — what this account is. Read-only: an account row is written
 * only when there's something to keep (a redeemed or minted code, a link or
 * a domain), so a device that merely checks never re-creates data the owner
 * deleted.
 */
export async function getMe(env: Env, creator: Creator): Promise<Response> {
  return json(await accountView(env, creator.oid));
}

/**
 * DELETE /api/me[?release=1] — erase the account: every link (its code
 * retired, never reissued), its personal domain and the account row, in one
 * transaction. (A domain that's been taken down leaves its name behind, so
 * that it stays down, but nothing about whose it was.) Every
 * OneDrive permission Milkbox made for its links joins the list of releases
 * → `{ release }`, its first page, for the client to remove and confirm as
 * after a revoke (see DELETE /api/links/:code). They stay listed until it
 * does, at most 30 days. Without `release=1` (an app from before file links)
 * it's refused while there are any. A redeemed code stays bound to the account id, so erasing data
 * doesn't end Pro. The redeem and create counters outlive this until their
 * windows end, so erasing can't reset a limit; the daily cron prunes them
 * after that.
 */
export async function deleteMe(request: Request, env: Env, creator: Creator): Promise<Response> {
  const release = removesReleases(request);
  const results = await env.DB.batch([
    ...eraseLinksStatements(env, creator.oid, Date.now(), release),
    ...removeDomainStatements(env, `owner = ?1 AND ${ERASE_ALLOWED}`, [creator.oid, release ? 1 : 0]),
    env.DB.prepare(`DELETE FROM accounts WHERE oid = ?1 AND ${ERASE_ALLOWED}`).bind(creator.oid, release ? 1 : 0),
  ]);
  const blocked = (results[ERASE_BLOCKED]?.results[0] as { blocked?: number } | undefined)?.blocked;
  if (blocked) throw new HttpError(409, 'update-app');
  return json({ release: erasedReleases(results[ERASE_RELEASES]?.results ?? []) });
}

/** Counters past their window are just account ids at rest. The daily cron
 *  prunes them, so none outlives a deletion by more than a day. */
export async function pruneRedeemAttempts(env: Env, now = Date.now()): Promise<void> {
  await env.DB.prepare('DELETE FROM redeem_attempts WHERE window_start <= ?1').bind(now - REDEEM_WINDOW_MS).run();
}

async function countRedeemAttempt(env: Env, oid: string, now: number): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO redeem_attempts (oid, window_start, count) VALUES (?1, ?2, 1)
     ON CONFLICT(oid) DO UPDATE SET
       count = CASE WHEN window_start <= ?2 - ?3 THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN window_start <= ?2 - ?3 THEN ?2 ELSE window_start END
     RETURNING count`,
  )
    .bind(oid, now, REDEEM_WINDOW_MS)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/** POST /api/redeem { code } — bind a code to the caller. */
export async function redeem(request: Request, env: Env, creator: Creator): Promise<Response> {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
  if (!(await env.REDEEM_IP_LIMITER.limit({ key: ip })).success) throw new HttpError(429, 'rate-limited');
  const now = Date.now();
  if ((await countRedeemAttempt(env, creator.oid, now)) > REDEEM_MAX_PER_WINDOW) {
    throw new HttpError(429, 'rate-limited');
  }

  const body = await readJsonObject(request);
  const canon = typeof body.code === 'string' ? canonicalCode(body.code) : null;
  if (!canon) throw new HttpError(400, 'invalid-code');

  const row = await env.DB.prepare(
    'SELECT id, redeemed_by, revoked_at, expires_at FROM upgrade_codes WHERE code_hash = ?1',
  )
    .bind(await hashCode(canon, env.CODE_PEPPER))
    .first<{ id: string; redeemed_by: string | null; revoked_at: number | null; expires_at: number | null }>();

  if (!row || row.revoked_at !== null) throw new HttpError(404, 'invalid-code');
  // Re-entering your own code is a no-op (and records the account again if
  // its data was erased).
  if (row.redeemed_by === creator.oid) {
    await touchAccount(env, creator);
    return json(await accountView(env, creator.oid));
  }
  if (row.redeemed_by !== null) throw new HttpError(409, 'code-used');
  if (row.expires_at !== null && row.expires_at <= now) throw new HttpError(410, 'code-expired');
  // Already Pro: say so, and don't spend the code.
  if ((await entitlement(env, creator.oid)).pro) throw new HttpError(409, 'already-pro');

  let changes = 0;
  try {
    const result = await env.DB.prepare(
      `UPDATE upgrade_codes SET redeemed_by = ?1, redeemed_at = ?2
       WHERE id = ?3 AND redeemed_by IS NULL AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?2)`,
    )
      .bind(creator.oid, now, row.id)
      .run();
    changes = result.meta.changes;
  } catch (err) {
    // one_code_per_account: a second redeem raced this one and won.
    if (err instanceof Error && /UNIQUE/i.test(err.message)) throw new HttpError(409, 'already-pro');
    throw err;
  }
  if (changes !== 1) throw new HttpError(409, 'code-used');
  await touchAccount(env, creator);
  return json(await accountView(env, creator.oid));
}

// ─── personal domain ───

/**
 * PUT /api/domain { host } — connect a domain to the caller's account, for
 * its short links → the account, as /api/me. Admins only, with no proof
 * asked: the domain's route to this Worker is set up in the Cloudflare
 * account it runs in, which is theirs. One per account, and one account per
 * domain. Connecting the one that's already connected changes nothing. One
 * that's been taken down stays down, disconnected or not: see "Undoing a
 * takedown" in docs/SHORT_LINKS_SPEC.md.
 */
export async function connectDomain(request: Request, env: Env, creator: Creator): Promise<Response> {
  requireAdmin(env, creator);
  const host = checkDomain(env, (await readJsonObject(request)).host);
  // One transaction, so an erase on another device is before all of it or after.
  const domain = await changeDomain(env, creator.oid, [
    ...connectDomainStatements(env, creator.oid, host, Date.now()),
    touchDomainOwnerStatement(env, creator, host),
  ]);
  if (domain?.host !== host) throw new HttpError(409, domain ? 'domain-exists' : 'domain-taken');
  return json({ ...(await entitlement(env, creator.oid)), domain });
}

/**
 * DELETE /api/domain { host } — disconnect the caller's domain → the account,
 * as /api/me. Pro or not. Only the one named: if it's another by now
 * (changed on another device), `409 domain-changed`, and nothing is removed.
 * Its links keep `host`, so they stop opening there, carry on at mb.direct,
 * and open there again if it's connected again.
 */
export async function disconnectDomain(request: Request, env: Env, creator: Creator): Promise<Response> {
  const host = (await readJsonObject(request)).host;
  if (typeof host !== 'string' || !host) throw new HttpError(400, 'bad-domain');
  const left = await changeDomain(
    env,
    creator.oid,
    removeDomainStatements(env, 'owner = ?1 AND host = ?2', [creator.oid, bareHost(host)]),
  );
  if (left) throw new HttpError(409, 'domain-changed');
  return json(await entitlement(env, creator.oid));
}

// ─── admin ───

function requireAdmin(env: Env, creator: Creator): void {
  if (!isAdmin(env, creator.oid)) throw new HttpError(403, 'forbidden');
}

type CodeStatus = 'unredeemed' | 'redeemed' | 'revoked' | 'expired';

interface CodeRow {
  id: string;
  code_last4: string;
  label: string | null;
  created_at: number;
  expires_at: number | null;
  redeemed: number;
  redeemed_at: number | null;
  revoked_at: number | null;
  redeemer_name: string | null;
}

function codeView(row: CodeRow, now: number) {
  const status: CodeStatus =
    row.revoked_at !== null
      ? 'revoked'
      : row.redeemed
        ? 'redeemed'
        : row.expires_at !== null && row.expires_at <= now
          ? 'expired'
          : 'unredeemed';
  return {
    id: row.id,
    last4: row.code_last4,
    label: row.label,
    status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    redeemedAt: row.redeemed_at,
    revokedAt: row.revoked_at,
    // A redeemer who erased their data shows as null: the code stays bound,
    // the name doesn't.
    redeemer: row.redeemed ? row.redeemer_name : null,
  };
}

/** POST /api/admin/codes { label?, expiresAt? } — the plaintext code appears only here. */
export async function mintCode(request: Request, env: Env, creator: Creator): Promise<Response> {
  requireAdmin(env, creator);
  const body = await readJsonObject(request);
  const now = Date.now();

  let label: string | null = null;
  if (body.label !== undefined && body.label !== null) {
    if (typeof body.label !== 'string') throw new HttpError(400, 'bad-label');
    label = body.label.trim().slice(0, LABEL_MAX) || null;
  }

  let expiresAt: number | null = now + DEFAULT_CODE_EXPIRY_MS;
  if ('expiresAt' in body) {
    if (body.expiresAt === null) {
      expiresAt = null;
    } else if (
      typeof body.expiresAt === 'number' &&
      Number.isInteger(body.expiresAt) &&
      body.expiresAt > now &&
      body.expiresAt <= now + MAX_CODE_EXPIRY_MS
    ) {
      expiresAt = body.expiresAt;
    } else {
      throw new HttpError(400, 'bad-expiry');
    }
  }

  await touchAccount(env, creator);
  for (let attempt = 0; attempt < 3; attempt++) {
    const codeBody = newCodeBody();
    const id = ulid(now);
    try {
      await env.DB.prepare(
        `INSERT INTO upgrade_codes (id, code_hash, code_last4, label, created_by, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
        .bind(id, await hashCode(codeBody, env.CODE_PEPPER), codeBody.slice(-4), label, creator.oid, now, expiresAt)
        .run();
      return json({ id, code: displayCode(codeBody), label, expiresAt }, 201);
    } catch (err) {
      // A 60-bit collision: astronomically rare, but retry rather than fail.
      if (err instanceof Error && /UNIQUE/i.test(err.message)) continue;
      throw err;
    }
  }
  throw new HttpError(500, 'mint-failed');
}

const CODES_PAGE = 100;

/**
 * GET /api/admin/codes[?before=<id>] — newest first, a page at a time, so
 * every code stays reachable (and revocable) however many there are. Ids are
 * ULIDs, so id order is mint order. `next` is the cursor for the page after,
 * or null on the last one.
 */
export async function listCodes(request: Request, env: Env, creator: Creator): Promise<Response> {
  requireAdmin(env, creator);
  const before = new URL(request.url).searchParams.get('before');
  if (before !== null && !CODE_ID.test(before)) throw new HttpError(400, 'bad-cursor');
  const select = `SELECT c.id, c.code_last4, c.label, c.created_at, c.expires_at, c.redeemed_at, c.revoked_at,
            (c.redeemed_by IS NOT NULL) AS redeemed, a.name AS redeemer_name
     FROM upgrade_codes c LEFT JOIN accounts a ON a.oid = c.redeemed_by`;
  // Two statements, not "?1 IS NULL OR c.id < ?1": with the cursor bound,
  // only a plain range lets SQLite seek to it rather than scan past every
  // newer code on each older page.
  const statement =
    before === null
      ? env.DB.prepare(`${select} ORDER BY c.id DESC LIMIT ?1`).bind(CODES_PAGE + 1)
      : env.DB.prepare(`${select} WHERE c.id < ?1 ORDER BY c.id DESC LIMIT ?2`).bind(before, CODES_PAGE + 1);
  const { results } = await statement.all<CodeRow>();
  const page = results.slice(0, CODES_PAGE);
  const now = Date.now();
  return json({
    codes: page.map(row => codeView(row, now)),
    next: results.length > CODES_PAGE ? (page.at(-1)?.id ?? null) : null,
  });
}

/** Disable every link an account has, and its personal domain: the first result's changes count the links. */
function disableAccountStatements(env: Env, owner: string, reason: string | null, now: number): D1PreparedStatement[] {
  return [disableLinksStatement(env, owner, null, reason, now), disableDomainStatement(env, owner, reason, now)];
}

/**
 * POST /api/admin/codes/:id/revoke [{ disableLinks?, reason? }] — the
 * redeemer stops being Pro (unless allowlisted), so their links are frozen:
 * still open, and theirs to revoke, but not to change. `disableLinks`
 * disables them all instead, and their domain → { disabled }, how many it
 * did. It works on a code already revoked too, for abuse found afterwards.
 */
export async function revokeCode(request: Request, env: Env, creator: Creator, id: string): Promise<Response> {
  requireAdmin(env, creator);
  if (!CODE_ID.test(id)) throw new HttpError(404, 'not-found');
  // A plain revoke has no body, as from apps before takedown.
  const body = request.headers.has('Content-Type') ? await readJsonObject(request) : {};
  const { disableLinks = false } = body;
  if (typeof disableLinks !== 'boolean') throw new HttpError(400, 'bad-request');
  const reason = checkReason(body.reason);
  const row = await env.DB.prepare('SELECT redeemed_by FROM upgrade_codes WHERE id = ?1').bind(id).first<{ redeemed_by: string | null }>();
  if (!row) throw new HttpError(404, 'not-found');
  const now = Date.now();
  const results = await env.DB.batch([
    env.DB.prepare('UPDATE upgrade_codes SET revoked_at = ?2 WHERE id = ?1 AND revoked_at IS NULL').bind(id, now),
    ...(disableLinks && row.redeemed_by ? disableAccountStatements(env, row.redeemed_by, reason, now) : []),
  ]);
  return disableLinks ? json({ disabled: results[1]?.meta.changes ?? 0 }) : noContent();
}

/**
 * POST /api/admin/links/:code/disable { reason, host?, all? } → { disabled }:
 * take down a link, or with `all` every link its owner has and their domain,
 * so an admin needs only a reported address, never an account id. `host` is
 * the personal domain in that address, if it had one: the link must be one
 * made for it. `disabled` is 0 when there was nothing left to disable.
 */
export async function disableLink(request: Request, env: Env, creator: Creator, code: string): Promise<Response> {
  requireAdmin(env, creator);
  const body = await readJsonObject(request);
  const { all = false, host = null } = body;
  if (typeof all !== 'boolean' || (host !== null && typeof host !== 'string')) throw new HttpError(400, 'bad-request');
  const reason = checkReason(body.reason);
  if (!reason) throw new HttpError(400, 'bad-reason');
  const link = await findLink(env, code, host === null ? null : bareHost(host));
  if (!link) throw new HttpError(404, 'not-found');
  const now = Date.now();
  const results = await env.DB.batch(
    all ? disableAccountStatements(env, link.owner, reason, now) : [disableLinksStatement(env, link.owner, link, reason, now)],
  );
  return json({ disabled: results[0]?.meta.changes ?? 0 });
}
