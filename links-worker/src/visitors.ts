/**
 * Visitor sign-in, for private links (docs/SHORT_LINKS_SPEC.md, "Visitors:
 * sign-in on the short domain"). Visitors sign in to "Milkbox Links", an app
 * registration with no API permissions, through the consumers endpoint, so
 * only personal Microsoft accounts. Microsoft posts an ID token back
 * (form_post); the Worker checks it and keeps only the account's address, and
 * its id if the token has one, in a cookie it signs. Nothing about a visitor
 * is stored here.
 *
 * Two cookies, both HMAC-signed with SESSION_KEY, each under its own purpose
 * so neither passes for the other:
 * - `mb_a`, for one sign-in: its state, nonce, where to go after, and
 *   whether it's the owner's (so a retry asks for the same). Ten
 *   minutes, sent only to /auth/callback. SameSite=None, because Microsoft's
 *   page posts it there from another site.
 * - `mb_s`, the session: the address and any account id. Twelve hours,
 *   SameSite=Lax, so it comes with the visitor's own clicks on a link.
 */

import { HttpError, page, readBodyText } from './http';
import { EMAIL, MAX_EMAIL, verifyVisitorToken, type Visitor } from './jwt';
import { codeFromPath } from './names';
import { signInErrorPage } from './pages';

const AUTHORIZE_URL = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize';
const SESSION_COOKIE = 'mb_s';
const AUTH_COOKIE = 'mb_a';
const SESSION_S = 12 * 3600;
const AUTH_S = 10 * 60;
/** An ID token is a couple of kilobytes; Microsoft's error descriptions can run longer. */
const CALLBACK_BODY_MAX = 32 * 1024;

// ─── signing ───

let hmac: { secret: string; key: Promise<CryptoKey> } | null = null;

function hmacKey(env: Env): Promise<CryptoKey> {
  if (!env.SESSION_KEY || env.SESSION_KEY.length < 32) throw new Error('SESSION_KEY is missing or short');
  if (hmac?.secret !== env.SESSION_KEY) {
    hmac = {
      secret: env.SESSION_KEY,
      key: crypto.subtle.importKey('raw', new TextEncoder().encode(env.SESSION_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, [
        'sign',
        'verify',
      ]),
    };
  }
  return hmac.key;
}

function b64url(bytes: Uint8Array): string {
  let bin = '';
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(value: string): Uint8Array<ArrayBuffer> {
  const bin = atob(value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '='));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function randomToken(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(18)));
}

/** `<payload>.<mac>`, both base64url; the MAC covers the purpose too. */
async function seal(env: Env, purpose: string, payload: Record<string, unknown>): Promise<string> {
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const mac = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(`${purpose}.${body}`));
  return `${body}.${b64url(new Uint8Array(mac))}`;
}

/** The payload, if the MAC is right and `exp` (seconds) hasn't passed; otherwise null. */
async function unseal(env: Env, purpose: string, value: string | null): Promise<Record<string, unknown> | null> {
  const match = value ? /^([A-Za-z0-9_-]{1,4000})\.([A-Za-z0-9_-]{43})$/.exec(value) : null;
  if (!match) return null;
  const [, body, mac] = match as unknown as [string, string, string];
  try {
    const ok = await crypto.subtle.verify(
      'HMAC',
      await hmacKey(env),
      fromB64url(mac),
      new TextEncoder().encode(`${purpose}.${body}`),
    );
    if (!ok) return null;
    const payload: unknown = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
    const exp = (payload as { exp?: unknown }).exp;
    if (typeof exp !== 'number' || exp * 1000 <= Date.now()) return null;
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

// ─── cookies ───

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('Cookie') ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

function setCookie(name: string, value: string, attributes: string): string {
  return `${name}=${value}; ${attributes}`;
}

const SESSION_ATTRS = `Path=/; HttpOnly; Secure; SameSite=Lax`;
const AUTH_ATTRS = `Path=/auth/callback; HttpOnly; Secure; SameSite=None`;

/** The signed-in visitor, from the session cookie, or null. */
export async function readSession(request: Request, env: Env): Promise<Visitor | null> {
  const payload = await unseal(env, 'session', readCookie(request, SESSION_COOKIE));
  if (!payload) return null;
  const { email, oid } = payload;
  if (oid !== null && (typeof oid !== 'string' || !/^[0-9a-f-]{36}$/.test(oid))) return null;
  if (email !== null && (typeof email !== 'string' || email.length > MAX_EMAIL || !EMAIL.test(email))) return null;
  return { email, oid };
}

// ─── routes ───

/** Where to go after signing in or out: a link's own address, or the home page. Never anywhere else. */
function safeNext(value: string | null): string {
  if (!value) return '/';
  const code = codeFromPath(value);
  return code ? `/${code}` : '/';
}

/** The address Microsoft sends visitors back to: production's, or wrangler dev's (SITE_ORIGIN). */
function callbackUrl(env: Env): string {
  return `${env.SITE_ORIGIN}/auth/callback`;
}

function seeOther(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 303, headers });
}

/**
 * GET /auth/start?next=/<code>[&switch=1][&owner=1] — off to Microsoft.
 * `switch` asks Microsoft to offer other accounts (`prompt=select_account`),
 * for "Use another account". `owner` asks for the account id too, for "Sign
 * in as its owner".
 */
export async function startSignIn(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const next = safeNext(url.searchParams.get('next'));
  const owner = url.searchParams.get('owner') === '1';
  const state = randomToken();
  const nonce = randomToken();
  const sealed = await seal(env, 'auth', { state, nonce, next, owner, exp: Math.floor(Date.now() / 1000) + AUTH_S });
  const authorize = new URL(AUTHORIZE_URL);
  authorize.search = new URLSearchParams({
    client_id: env.VISITOR_CLIENT_ID,
    response_type: 'id_token',
    response_mode: 'form_post',
    redirect_uri: callbackUrl(env),
    // `email` without `profile`, so the consent screen asks people for no
    // more than their address. Microsoft then leaves out the account id,
    // which only a link's owner needs.
    scope: owner ? 'openid profile email' : 'openid email',
    state,
    nonce,
    ...(url.searchParams.get('switch') === '1' ? { prompt: 'select_account' } : {}),
  }).toString();
  const headers = new Headers({ Location: authorize.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  headers.append('Set-Cookie', setCookie(AUTH_COOKIE, sealed, `${AUTH_ATTRS}; Max-Age=${AUTH_S}`));
  return new Response(null, { status: 302, headers });
}

const CLEAR_AUTH = setCookie(AUTH_COOKIE, '', `${AUTH_ATTRS}; Max-Age=0`);

function failed(retry: { next: string; owner?: boolean }, reason: string, status = 400): Response {
  const response = page(signInErrorPage(retry.next, reason, retry.owner), status);
  response.headers.append('Set-Cookie', CLEAR_AUTH);
  return response;
}

/**
 * POST /auth/callback — Microsoft's form post: an ID token, or an error
 * (S4 once saw `server_error` when a second consent screen was open). The
 * state must match this browser's sign-in, and the token must carry its
 * nonce. Then the session cookie, and back to the link.
 */
export async function finishSignIn(request: Request, env: Env): Promise<Response> {
  const type = request.headers.get('Content-Type') ?? '';
  if (!type.toLowerCase().startsWith('application/x-www-form-urlencoded')) return failed({ next: '/' }, 'form');
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await readBodyText(request, CALLBACK_BODY_MAX));
  } catch (err) {
    if (err instanceof HttpError) return failed({ next: '/' }, 'form', err.status);
    throw err;
  }
  const auth = await unseal(env, 'auth', readCookie(request, AUTH_COOKIE));
  const next = safeNext(typeof auth?.next === 'string' ? auth.next : null);
  const retry = { next, owner: auth?.owner === true };
  // No sign-in of this browser's, or one that took too long: start again.
  if (!auth || typeof auth.state !== 'string' || typeof auth.nonce !== 'string') return failed(retry, 'expired');
  if (form.get('state') !== auth.state) return failed(retry, 'state');
  const error = form.get('error');
  if (error !== null) return failed(retry, /^[a-z_]{1,40}$/.test(error) ? `microsoft-${error}` : 'microsoft');
  const token = form.get('id_token');
  if (!token || token.length > 16_384) return failed(retry, 'no-token');
  let visitor: Visitor;
  try {
    visitor = await verifyVisitorToken(token, env, auth.nonce);
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) return failed(retry, 'token');
    throw err;
  }
  const session = await seal(env, 'session', {
    email: visitor.email,
    oid: visitor.oid,
    exp: Math.floor(Date.now() / 1000) + SESSION_S,
  });
  return seeOther(next, [setCookie(SESSION_COOKIE, session, `${SESSION_ATTRS}; Max-Age=${SESSION_S}`), CLEAR_AUTH]);
}

/** GET /auth/signout?next=/<code> — forget the session, back to the link (its sign-in page). */
export function signOut(request: Request): Response {
  const next = safeNext(new URL(request.url).searchParams.get('next'));
  return seeOther(next, [setCookie(SESSION_COOKIE, '', `${SESSION_ATTRS}; Max-Age=0`)]);
}
