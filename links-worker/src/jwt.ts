/**
 * Microsoft tokens from the personal-accounts (consumers) tenant, checked
 * against its published keys:
 *
 * - Creator tokens: the Milkbox client's `links`-tier access tokens, for
 *   Milkbox's own API. Spike S1 (docs/SHORT_LINKS_SPEC.md) confirmed their
 *   shape: v2.0, RS256, a `kid` in the consumers JWKS, no `nonce` header,
 *   `aud` = the bare client id, `scp` "links", and `oid` =
 *   00000000-0000-0000-<Graph id>.
 * - Visitor ID tokens: from signing in to "Milkbox Links" to open a private
 *   link (S4): `aud` = that app, the `nonce` this Worker sent, and `email`.
 *   Microsoft adds `oid` only for an account that has let the app see its
 *   profile; it's then the same as in Milkbox's own tokens.
 */

import { HttpError } from './http';

const CONSUMERS_TID = '9188040d-6c67-4c5b-b112-36a304b66dad';
const ISSUER = `https://login.microsoftonline.com/${CONSUMERS_TID}/v2.0`;
const JWKS_URL = 'https://login.microsoftonline.com/consumers/discovery/v2.0/keys';
/** Clock skew allowed on `exp` and `nbf`. */
const SKEW_S = 300;
const JWKS_TTL_MS = 24 * 3600_000;
/** An unknown `kid` refetches the keys at most this often. */
const JWKS_REFETCH_MS = 5 * 60_000;
/** After a failed fetch, no request tries again for this long, stale or not. */
const JWKS_RETRY_MS = 30_000;

export interface Creator {
  /** The account key: the token's `oid`, lower-cased. */
  oid: string;
  /** Display name, for the admin list. */
  name: string | null;
}

interface Jwk {
  kty?: string;
  use?: string;
  kid?: string;
  n?: string;
  e?: string;
  issuer?: string;
}

let keys: Map<string, CryptoKey> = new Map();
let fetchedAt = 0;
let lastAttempt = 0;
let lastFailure = 0;
/** The fetch in flight, shared by every request that needs it. */
let loading: Promise<void> | null = null;

async function loadKeys(): Promise<void> {
  lastAttempt = Date.now();
  const res = await fetch(JWKS_URL, { cf: { cacheTtl: 3600 } });
  if (!res.ok) throw new Error(`JWKS ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  const next = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (jwk.kty !== 'RSA' || !jwk.kid || !jwk.n || !jwk.e) continue;
    if (jwk.use && jwk.use !== 'sig') continue;
    // MSA keys name their issuer; skip any key that isn't for this tenant.
    if (jwk.issuer && jwk.issuer !== ISSUER) continue;
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    next.set(jwk.kid, key);
  }
  keys = next;
  fetchedAt = Date.now();
}

/** One fetch at a time; a failure starts the cooldown instead of throwing. */
function refreshKeys(): Promise<void> {
  loading ??= loadKeys()
    .then(
      () => {
        lastFailure = 0;
      },
      err => {
        lastFailure = Date.now();
        console.error('[jwt] JWKS fetch failed:', err instanceof Error ? err.message : 'unknown');
      },
    )
    .finally(() => {
      loading = null;
    });
  return loading;
}

/**
 * The key for `kid`. Stale keys keep serving while a refetch is cooling down
 * after a failure, so an identity-provider outage costs one fetch per
 * cooldown, not one per request. With no keys at all, that's a 503: the
 * token may be fine, the service can't tell yet.
 */
async function keyFor(kid: string): Promise<CryptoKey | null> {
  const now = Date.now();
  const coolingDown = now - lastFailure < JWKS_RETRY_MS;
  const stale = now - fetchedAt > JWKS_TTL_MS;
  const unknown = !keys.has(kid) && now - lastAttempt > JWKS_REFETCH_MS;
  if (!coolingDown && (stale || unknown)) await refreshKeys();
  else if (loading && (stale || !keys.has(kid))) await loading;
  const key = keys.get(kid);
  if (key) return key;
  if (keys.size === 0) throw new HttpError(503, 'keys-unavailable');
  return null;
}

function b64urlBytes(part: string): Uint8Array<ArrayBuffer> {
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlJson(part: string): Record<string, unknown> {
  const value: unknown = JSON.parse(new TextDecoder().decode(b64urlBytes(part)));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not an object');
  return value as Record<string, unknown>;
}

const unauthorized = () => new HttpError(401, 'unauthorized');

const OID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/**
 * A token's claims, once its signature checks out against a consumers key
 * and it's a v2.0 token from the consumers tenant, current and for
 * `audience`. Throws HttpError(401) otherwise.
 */
async function verifiedClaims(token: string, audience: string): Promise<Record<string, unknown>> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) throw unauthorized();
  const [h, p, s] = parts as [string, string, string];

  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = b64urlJson(h);
    claims = b64urlJson(p);
  } catch {
    throw unauthorized();
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw unauthorized();

  const key = await keyFor(header.kid);
  if (!key) throw unauthorized();
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64urlBytes(s),
    new TextEncoder().encode(`${h}.${p}`),
  );
  if (!valid) throw unauthorized();

  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== ISSUER || claims.tid !== CONSUMERS_TID || claims.ver !== '2.0') throw unauthorized();
  if (claims.aud !== audience) throw unauthorized();
  if (typeof claims.exp !== 'number' || claims.exp < now - SKEW_S) throw unauthorized();
  if (typeof claims.nbf === 'number' && claims.nbf > now + SKEW_S) throw unauthorized();
  return claims;
}

/** The token's account id, lower-cased, or null if it has none. */
function accountId(claims: Record<string, unknown>): string | null {
  return typeof claims.oid === 'string' && OID.test(claims.oid) ? claims.oid.toLowerCase() : null;
}

/** Validate a `links`-tier access token; throws HttpError(401) if it isn't one. */
export async function verifyCreatorToken(token: string, env: Env): Promise<Creator> {
  const claims = await verifiedClaims(token, env.CLIENT_ID);
  // `aud` alone isn't enough: a Milkbox ID token has the same audience. Only
  // an access token for the links scope, requested by Milkbox itself, counts.
  if (claims.azp !== env.CLIENT_ID) throw unauthorized();
  if (typeof claims.scp !== 'string' || !claims.scp.split(' ').includes('links')) throw unauthorized();
  const oid = accountId(claims);
  if (!oid) throw unauthorized();
  const name = typeof claims.name === 'string' ? claims.name.trim().slice(0, 100) || null : null;
  return { oid, name };
}

export interface Visitor {
  /** The address the account signs in with, lower-cased; null for an account with none (a phone number). */
  email: string | null;
  /**
   * The account, as in Milkbox's own tokens: a link's owner can always open
   * it. Null for most visitors, who aren't asked for their profile.
   */
  oid: string | null;
}

/** An address as private links name them; anything else counts as none. */
export const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
export const MAX_EMAIL = 254;

/**
 * Validate the ID token Microsoft posts back after a visitor signs in to
 * "Milkbox Links": for that app, carrying the nonce this Worker sent. An ID
 * token has no `scp`; a creator access token for Milkbox has a different
 * audience, so neither passes for the other.
 */
export async function verifyVisitorToken(token: string, env: Env, nonce: string): Promise<Visitor> {
  const claims = await verifiedClaims(token, env.VISITOR_CLIENT_ID);
  if (typeof claims.nonce !== 'string' || claims.nonce !== nonce || claims.scp !== undefined) throw unauthorized();
  // MSA keeps the case the address was typed in at sign-up (S4).
  const raw = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  const email = raw.length <= MAX_EMAIL && EMAIL.test(raw) ? raw : null;
  return { email, oid: accountId(claims) };
}

/** The bearer token on a request, or a 401. */
export function bearer(request: Request): string {
  const auth = request.headers.get('Authorization') ?? '';
  const match = /^Bearer ([A-Za-z0-9._-]{20,8192})$/.exec(auth);
  if (!match?.[1]) throw unauthorized();
  return match[1];
}
