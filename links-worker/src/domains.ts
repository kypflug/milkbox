/**
 * Personal domains (docs/CUSTOM_DOMAINS_SPEC.md): an account's own domain for
 * its short links, beside mb.direct. A link made for the domain (`links.host`)
 * opens at both addresses. The domain opens nothing else, not even its
 * owner's other links: if it did, anyone holding an mb.direct link could try
 * its code there and learn whose it is.
 *
 * A domain counts only while its row is proven (`verified_at`) and not taken
 * down (`disabled_at`). Stage 1: an admin connects one by name, for a domain
 * in the same Cloudflare account as the Worker, so nothing asks for proof.
 */

import { HttpError } from './http';

/** As compared and stored: lower-case, and without the root's dot (`mb.direct.` is mb.direct). */
export function bareHost(host: string): string {
  return host.toLowerCase().replace(/\.+$/, '');
}

/**
 * Whether a request came in on the service's own address: mb.direct (the host
 * `wrangler dev` passes too), or SITE_ORIGIN's. Any other host is somebody's
 * domain, or nobody's, and never gets the API, sign-in or every link.
 */
export function isServiceHost(env: Env, hostname: string): boolean {
  const host = bareHost(hostname);
  return host === 'mb.direct' || host === bareHost(new URL(env.SITE_ORIGIN).hostname);
}

/** At least two labels, the last one not a number (so not an IP address), in ASCII: an international name as xn--…. */
const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;
/** Nobody's own: the service's and the app's, and where anyone can have a name. Nor is anything under them. */
const NOT_OWN = ['mb.direct', 'stuntcamp.app', 'workers.dev', 'pages.dev'];

/** The domain an account asks to connect, as stored: just a name, with no scheme, port or path. */
export function checkDomain(env: Env, value: unknown): string {
  if (typeof value !== 'string' || /[/?#@:\\]/.test(value) || !URL.canParse(`https://${value}`)) {
    throw new HttpError(400, 'bad-domain');
  }
  const host = bareHost(new URL(`https://${value}`).hostname);
  if (!DOMAIN.test(host) || isServiceHost(env, host)) throw new HttpError(400, 'bad-domain');
  if (NOT_OWN.some(taken => host === taken || host.endsWith(`.${taken}`))) throw new HttpError(400, 'bad-domain');
  return host;
}

/** SQL: a `domains` row that counts. */
const OPEN = 'domains.verified_at IS NOT NULL AND domains.disabled_at IS NULL';

/**
 * SQL: the row's `host` is a domain that counts and belongs to the row's own
 * owner. So a domain that's removed closes its links there, one added back
 * opens them again, and one that changes hands never opens the last owner's.
 */
export function onOpenDomain(table: 'links' | 'retired_codes'): string {
  return `EXISTS (SELECT 1 FROM domains WHERE domains.host = ${table}.host AND domains.owner = ${table}.owner AND ${OPEN})`;
}

/** Whether a host is a personal domain that counts, so it has a home page. */
export async function isOpenDomain(env: Env, host: string): Promise<boolean> {
  return (await env.DB.prepare(`SELECT 1 FROM domains WHERE host = ?1 AND ${OPEN}`).bind(host).first()) !== null;
}

/**
 * Whether a host is anyone's proven domain, so no link may go to it. A claim
 * without proof doesn't count, or claiming somebody's site would stop
 * everyone linking to it.
 */
export async function isProvenDomain(env: Env, host: string): Promise<boolean> {
  return (
    (await env.DB.prepare('SELECT 1 FROM domains WHERE host = ?1 AND verified_at IS NOT NULL').bind(host).first()) !== null
  );
}

/** An account's domain, as its app sees it. Only an `active` one takes new links. */
export interface OwnDomain {
  host: string;
  state: 'active' | 'inactive';
}

interface OwnDomainRow {
  host: string;
  open: number;
}

function domainOfStatement(env: Env, oid: string): D1PreparedStatement {
  return env.DB.prepare(`SELECT host, (${OPEN}) AS open FROM domains WHERE owner = ?1`).bind(oid);
}

function ownDomain(row: OwnDomainRow | null | undefined): OwnDomain | null {
  return row ? { host: row.host, state: row.open ? 'active' : 'inactive' } : null;
}

export async function domainOf(env: Env, oid: string): Promise<OwnDomain | null> {
  return ownDomain(await domainOfStatement(env, oid).first<OwnDomainRow>());
}

/**
 * Run the statements, in one transaction → the account's domain as they left
 * it. Read in the same transaction, so a change from another device right
 * after can't be taken for this one's outcome.
 */
export async function changeDomain(env: Env, oid: string, statements: D1PreparedStatement[]): Promise<OwnDomain | null> {
  const results = await env.DB.batch<OwnDomainRow>([...statements, domainOfStatement(env, oid)]);
  return ownDomain(results.at(-1)?.results[0]);
}

/** A new link's `host`: the caller's own active domain, or null for mb.direct only. */
export async function checkLinkHost(env: Env, oid: string, value: unknown): Promise<string | null> {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new HttpError(400, 'bad-host');
  const domain = await domainOf(env, oid);
  if (domain?.state !== 'active' || domain.host !== value) throw new HttpError(409, 'domain-inactive');
  return domain.host;
}

/**
 * Connect a domain to an account, with its takedown if it has one. Nothing
 * changes if the account has a domain already, or the domain an account:
 * both are unique indexes, so two requests at once can't break them.
 */
export function connectDomainStatements(env: Env, owner: string, host: string, now: number): D1PreparedStatement[] {
  return [
    env.DB.prepare(
      `INSERT INTO domains (host, owner, created_at, verified_at, disabled_at)
       SELECT asked.host, ?2, ?3, ?3, kept.disabled_at
       FROM (SELECT ?1 AS host) asked LEFT JOIN domain_takedowns kept ON kept.host = asked.host
       WHERE true
       ON CONFLICT DO NOTHING`,
    ).bind(host, owner, now),
    // Back in `domains`, so it's in one place: whoever lifts it finds it there.
    env.DB.prepare(
      `DELETE FROM domain_takedowns
       WHERE host = ?1 AND EXISTS (SELECT 1 FROM domains WHERE host = ?1 AND owner = ?2 AND disabled_at IS NOT NULL)`,
    ).bind(host, owner),
  ];
}

/**
 * Remove the `domains` row that meets `which` (SQL, with its values). Its
 * takedown stays, if it has one, so removing a domain and connecting it
 * again doesn't lift it. Only the host and when: nothing about whose it was,
 * nor the reason, which is free text and may name them.
 */
export function removeDomainStatements(env: Env, which: string, values: Array<string | number>): D1PreparedStatement[] {
  return [
    env.DB.prepare(
      `INSERT OR REPLACE INTO domain_takedowns (host, disabled_at)
       SELECT host, disabled_at FROM domains WHERE disabled_at IS NOT NULL AND ${which}`,
    ).bind(...values),
    env.DB.prepare(`DELETE FROM domains WHERE ${which}`).bind(...values),
  ];
}

/** Take down an account's domain, with all its links (api.ts): nothing opens there until it's enabled again. */
export function disableDomainStatement(env: Env, owner: string, reason: string | null, now: number): D1PreparedStatement {
  return env.DB.prepare('UPDATE domains SET disabled_at = ?2, disabled_reason = ?3 WHERE owner = ?1 AND disabled_at IS NULL').bind(
    owner,
    now,
    reason,
  );
}
