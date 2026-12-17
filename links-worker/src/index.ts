/**
 * Milkbox Pro link service at https://mb.direct (docs/SHORT_LINKS_SPEC.md):
 * Pro entitlement and upgrade codes, and short links: public and private
 * URL, text and file links, with visitor sign-in for private ones.
 *
 * It also answers on personal domains (docs/CUSTOM_DOMAINS_SPEC.md), which get
 * a small site of their own: which site a request is for is settled by its
 * host, before its path is looked at.
 *
 * The Worker never calls Graph and never sees a Graph token. It logs nothing
 * personal: no tokens, emails, codes, account ids or IPs.
 */

import {
  connectDomain,
  deleteMe,
  disableLink,
  disconnectDomain,
  getMe,
  listCodes,
  mintCode,
  pruneRedeemAttempts,
  redeem,
  revokeCode,
} from './api';
import { bareHost, isOpenDomain, isServiceHost } from './domains';
import { corsHeaders, errorJson, HttpError, noContent, page, redirect, text, withHeaders } from './http';
import { bearer, verifyCreatorToken } from './jwt';
import {
  changeLink,
  checkNameAvailable,
  confirmReleases,
  createLink,
  deleteLink,
  listLinks,
  listReleases,
  pruneLinks,
  reportPermissions,
} from './links';
import { codeFromPath } from './names';
import { homePage, notFoundPage, SERVICE } from './pages';
import { resolve } from './resolve';
import { finishSignIn, signOut, startSignIn } from './visitors';

async function api(request: Request, env: Env, url: URL): Promise<Response> {
  const cors = corsHeaders(request, env);
  if (request.method === 'OPTIONS') {
    return cors ? withHeaders(noContent(), cors) : new Response(null, { status: 403 });
  }
  try {
    return withHeaders(await route(request, env, url.pathname), cors);
  } catch (err) {
    if (err instanceof HttpError) return withHeaders(errorJson(err), cors);
    console.error('[api] failed:', err instanceof Error ? err.message : 'unknown');
    return withHeaders(errorJson(new HttpError(500, 'server-error')), cors);
  }
}

async function route(request: Request, env: Env, path: string): Promise<Response> {
  const method = request.method;
  const creator = await verifyCreatorToken(bearer(request), env);

  if (path === '/api/me') {
    if (method === 'GET') return getMe(env, creator);
    if (method === 'DELETE') return deleteMe(request, env, creator);
    throw new HttpError(405, 'method-not-allowed');
  }
  if (path === '/api/redeem') {
    if (method === 'POST') return redeem(request, env, creator);
    throw new HttpError(405, 'method-not-allowed');
  }
  if (path === '/api/domain') {
    if (method === 'PUT') return connectDomain(request, env, creator);
    if (method === 'DELETE') return disconnectDomain(request, env, creator);
    throw new HttpError(405, 'method-not-allowed');
  }
  if (path === '/api/links') {
    if (method === 'GET') return listLinks(request, env, creator);
    if (method === 'POST') return createLink(request, env, creator);
    throw new HttpError(405, 'method-not-allowed');
  }
  if (path === '/api/releases') {
    if (method === 'GET') return listReleases(env, creator);
    if (method === 'POST') return reportPermissions(request, env, creator);
    throw new HttpError(405, 'method-not-allowed');
  }
  if (path === '/api/releases/done') {
    if (method === 'POST') return confirmReleases(request, env, creator);
    throw new HttpError(405, 'method-not-allowed');
  }
  const link = /^\/api\/links\/([^/]+)$/.exec(path);
  if (link?.[1]) {
    if (method === 'DELETE') return deleteLink(env, creator, link[1], request);
    if (method === 'PATCH') return changeLink(request, env, creator, link[1]);
    throw new HttpError(405, 'method-not-allowed');
  }
  const name = /^\/api\/names\/([^/]+)$/.exec(path);
  if (name?.[1]) {
    if (method === 'GET') return checkNameAvailable(env, creator, name[1]);
    throw new HttpError(405, 'method-not-allowed');
  }
  if (path === '/api/admin/codes') {
    if (method === 'POST') return mintCode(request, env, creator);
    if (method === 'GET') return listCodes(request, env, creator);
    throw new HttpError(405, 'method-not-allowed');
  }
  const revoke = /^\/api\/admin\/codes\/([^/]+)\/revoke$/.exec(path);
  if (revoke?.[1]) {
    if (method === 'POST') return revokeCode(request, env, creator, revoke[1]);
    throw new HttpError(405, 'method-not-allowed');
  }
  const disable = /^\/api\/admin\/links\/([^/]+)\/disable$/.exec(path);
  if (disable?.[1]) {
    if (method === 'POST') return disableLink(request, env, creator, disable[1]);
    throw new HttpError(405, 'method-not-allowed');
  }
  throw new HttpError(404, 'not-found');
}

// ─── the public site ───

function securityTxt(): string {
  const expires = new Date(Date.now() + 180 * 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z');
  return [
    'Contact: https://github.com/kypflug/milkbox/security/advisories/new',
    `Expires: ${expires}`,
    'Preferred-Languages: en',
    'Canonical: https://mb.direct/.well-known/security.txt',
    'Policy: https://github.com/kypflug/milkbox/blob/main/SECURITY.md',
    '',
  ].join('\n');
}

/** The landing pages' own files (public/_/), served through the Worker so they get its headers. */
async function asset(request: Request, env: Env, site: string): Promise<Response> {
  const response = await env.ASSETS.fetch(request);
  // A 304 is a browser's cached copy still being good, not a missing file.
  if (!response.ok && response.status !== 304) return page(notFoundPage(site), 404);
  return withHeaders(response, { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=3600' });
}

async function site(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  // Microsoft's form post, the one route that takes a POST.
  if (url.pathname === '/auth/callback') {
    if (request.method === 'POST') return finishSignIn(request, env);
    return new Response(null, { status: 405, headers: { Allow: 'POST', 'Cache-Control': 'no-store' } });
  }
  if (!isRead(request)) return readOnly();
  let response: Response;
  if (url.pathname === '/') response = page(homePage(SERVICE));
  else if (url.pathname === '/.well-known/security.txt') response = text(securityTxt());
  else if (url.pathname.startsWith('/_/')) response = await asset(request, env, SERVICE);
  else if (url.pathname === '/auth/start') response = await startSignIn(request, env);
  else if (url.pathname === '/auth/signout') response = signOut(request);
  else {
    const code = codeFromPath(url.pathname);
    response = code ? await resolve(request, env, ctx, code, null) : page(notFoundPage(SERVICE), 404);
  }
  return request.method === 'HEAD' ? new Response(null, response) : response;
}

function isRead(request: Request): boolean {
  return request.method === 'GET' || request.method === 'HEAD';
}

function readOnly(): Response {
  return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } });
}

// ─── a personal domain's site ───

/** The service's own pages, which a personal domain sends on to mb.direct. */
const SERVICE_PAGES = new Set(['/.well-known/security.txt', '/privacy', '/terms']);

/**
 * Any host but mb.direct: the links made for it, a home page, and the pages'
 * own files. No API, no sign-in, no cookies. A host that isn't an active
 * domain gets 404s (and those files, so the 404 page has its styles).
 */
async function personalSite(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (!isRead(request)) return readOnly();
  const host = bareHost(url.hostname);
  const path = url.pathname;
  let response: Response;
  if (path.startsWith('/_/')) response = await asset(request, env, host);
  else if (path === '/' || SERVICE_PAGES.has(path)) {
    if (!(await isOpenDomain(env, host))) response = page(notFoundPage(host), 404);
    else response = path === '/' ? page(homePage(host)) : redirect(`${env.SITE_ORIGIN}${path}`);
  } else {
    const code = codeFromPath(path);
    response = code ? await resolve(request, env, ctx, code, host) : page(notFoundPage(host), 404);
  }
  return request.method === 'HEAD' ? new Response(null, response) : response;
}

/** Once a browser has seen mb.direct over HTTPS, it never tries plain HTTP. */
const HSTS = { 'Strict-Transport-Security': 'max-age=31536000' };
/** A day on a personal domain, so its owner can take it elsewhere, even to a plain HTTP site. */
const PERSONAL_HSTS = { 'Strict-Transport-Security': 'max-age=86400' };
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    // Plain HTTP reaches no route (wrangler dev excepted): redirect, keeping
    // the method, before anything is read or answered.
    if (url.protocol === 'http:' && !LOCAL_HOSTS.has(url.hostname)) {
      url.protocol = 'https:';
      return new Response(null, { status: 308, headers: { Location: url.toString(), 'Cache-Control': 'max-age=86400' } });
    }
    const service = isServiceHost(env, url.hostname);
    let response: Response;
    if (!service) response = await personalSite(request, env, ctx, url);
    else if (url.pathname === '/api' || url.pathname.startsWith('/api/')) response = await api(request, env, url);
    else response = await site(request, env, ctx, url);
    return url.protocol === 'https:' ? withHeaders(response, service ? HSTS : PERSONAL_HSTS) : response;
  },

  async scheduled(_controller, env): Promise<void> {
    await pruneRedeemAttempts(env);
    await pruneLinks(env);
  },
} satisfies ExportedHandler<Env>;
