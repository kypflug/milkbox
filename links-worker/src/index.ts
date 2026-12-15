/**
 * Milkbox Pro link service at https://mb.direct. Phase 1 of
 * docs/SHORT_LINKS_SPEC.md: Pro entitlement and upgrade codes. Short links
 * (resolving `/<code>`) arrive in phase 2.
 *
 * The Worker never calls Graph and never sees a Graph token. It logs nothing
 * personal: no tokens, emails, codes, account ids or IPs.
 */

import { deleteMe, getMe, listCodes, mintCode, pruneRedeemAttempts, redeem, revokeCode } from './api';
import { corsHeaders, errorJson, HttpError, noContent, page, text, withHeaders } from './http';
import { bearer, verifyCreatorToken } from './jwt';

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
    if (method === 'DELETE') return deleteMe(env, creator);
    throw new HttpError(405, 'method-not-allowed');
  }
  if (path === '/api/redeem') {
    if (method === 'POST') return redeem(request, env, creator);
    throw new HttpError(405, 'method-not-allowed');
  }
  if (path === '/api/admin/codes') {
    if (method === 'POST') return mintCode(request, env, creator);
    if (method === 'GET') return listCodes(request, env, creator);
    throw new HttpError(405, 'method-not-allowed');
  }
  const revoke = /^\/api\/admin\/codes\/([^/]+)\/revoke$/.exec(path);
  if (revoke?.[1]) {
    if (method === 'POST') return revokeCode(env, creator, revoke[1]);
    throw new HttpError(405, 'method-not-allowed');
  }
  throw new HttpError(404, 'not-found');
}

// ─── the public site ───

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>body{font:17px/1.55 system-ui,sans-serif;max-width:34rem;margin:18vh auto;padding:0 1.5rem}</style>
<body>
${body}
</body>
</html>
`;
}

const HOME = shell(
  'mb.direct',
  '<p><strong>mb.direct</strong> is where <a href="https://milkbox.stuntcamp.app">Milkbox</a> short links live.</p>',
);

const NOT_FOUND = shell(
  'Not found · mb.direct',
  '<p>There’s nothing at this address.</p><p><a href="/">mb.direct</a></p>',
);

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

function site(request: Request, url: URL): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } });
  }
  let response: Response;
  if (url.pathname === '/') response = page(HOME);
  else if (url.pathname === '/.well-known/security.txt') response = text(securityTxt());
  else response = page(NOT_FOUND, 404);
  return request.method === 'HEAD' ? new Response(null, response) : response;
}

/** Once a browser has seen mb.direct over HTTPS, it never tries plain HTTP. */
const HSTS = { 'Strict-Transport-Security': 'max-age=31536000' };
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    // Plain HTTP reaches no route (wrangler dev excepted): redirect, keeping
    // the method, before anything is read or answered.
    if (url.protocol === 'http:' && !LOCAL_HOSTS.has(url.hostname)) {
      url.protocol = 'https:';
      return new Response(null, { status: 308, headers: { Location: url.toString(), 'Cache-Control': 'max-age=86400' } });
    }
    const response =
      url.pathname === '/api' || url.pathname.startsWith('/api/') ? await api(request, env, url) : site(request, url);
    return url.protocol === 'https:' ? withHeaders(response, HSTS) : response;
  },

  async scheduled(_controller, env): Promise<void> {
    await pruneRedeemAttempts(env);
  },
} satisfies ExportedHandler<Env>;
