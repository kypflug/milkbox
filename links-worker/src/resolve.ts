/**
 * GET /<code>: a URL link redirects, a text or file link shows its page. A
 * private link first needs a signed-in visitor (visitors.ts) whose address
 * it names, or its owner; anyone else gets its sign-in page, which says
 * nothing about it. An opened link counts once per real visit: not for HEAD,
 * not for a browser's prefetch, not for link-preview bots, and for a private
 * link only once it opens.
 *
 * On a personal domain (domains.ts) only links made for it open, and a
 * private one goes to mb.direct: sign-in and its cookie exist only there.
 */

import { onOpenDomain } from './domains';
import { page, redirect } from './http';
import {
  deniedPage,
  disabledPage,
  expiredPage,
  filePage,
  gatePage,
  gonePage,
  notFoundPage,
  SERVICE,
  textPage,
  type SignedIn,
} from './pages';
import type { Visitor } from './jwt';
import { readSession } from './visitors';

/**
 * Link-preview fetchers and crawlers, by the names they fetch under
 * (Slackbot, Twitterbot, Discordbot, TelegramBot, LinkedInBot, … all end in
 * "bot"), not by app: an app's own in-app browser is a real visit. Not
 * exhaustive, so counts are approximate, and the app says so.
 */
const NOT_A_VISIT =
  /bot\b|bot\/|crawler|spider|facebookexternalhit|whatsapp\/|skypeuripreview|embedly|iframely|vkshare|pinterest\/|mastodon\/|cardyb|curl\/|wget\/|python-requests|go-http-client|okhttp/i;

function isVisit(request: Request): boolean {
  if (request.method !== 'GET') return false;
  const purpose = `${request.headers.get('Sec-Purpose') ?? ''} ${request.headers.get('Purpose') ?? ''}`;
  if (/prefetch|prerender/i.test(purpose)) return false;
  const agent = request.headers.get('User-Agent') ?? '';
  return agent.length > 0 && !NOT_A_VISIT.test(agent);
}

interface Resolved {
  owner: string;
  kind: 'url' | 'text' | 'file';
  visibility: 'public' | 'private';
  allowed_emails: string | null;
  target_url: string | null;
  text: string | null;
  embed_url: string | null;
  file_name: string | null;
  file_size: number | null;
  file_mime: string | null;
  expires_at: number | null;
  disabled_at: number | null;
  created_at: number;
}

/** The link's owner, or someone it names by address. */
function mayOpen(row: Resolved, visitor: Visitor): boolean {
  if (visitor.oid !== null && visitor.oid === row.owner) return true;
  if (!visitor.email || !row.allowed_emails) return false;
  try {
    const named: unknown = JSON.parse(row.allowed_emails);
    return Array.isArray(named) && named.includes(visitor.email);
  } catch {
    return false;
  }
}

/** `domain`: the personal domain the request came in on, or null for mb.direct. */
export async function resolve(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  code: string,
  domain: string | null,
): Promise<Response> {
  // Any code opens at mb.direct. On a personal domain the query itself is
  // what keeps it to links made for that domain, by the account it belongs to.
  const here = (table: 'links' | 'retired_codes') => (domain === null ? '' : ` AND host = ?2 AND ${onOpenDomain(table)}`);
  const keys = domain === null ? [code] : [code, domain];
  const site = domain ?? SERVICE;
  const row = await env.DB.prepare(
    `SELECT owner, kind, visibility, allowed_emails, target_url, text, embed_url, file_name, file_size, file_mime,
            expires_at, disabled_at, created_at
     FROM links WHERE code = ?1${here('links')}`,
  )
    .bind(...keys)
    .first<Resolved>();
  if (!row) {
    const retired = await env.DB.prepare(`SELECT 1 FROM retired_codes WHERE code = ?1${here('retired_codes')}`)
      .bind(...keys)
      .first();
    return retired ? page(gonePage(site), 410) : page(notFoundPage(site), 404);
  }
  if (row.disabled_at !== null) return page(disabledPage(site), 410);
  const now = Date.now();
  if (row.expires_at !== null && row.expires_at <= now) return page(expiredPage(site), 410);
  let signedIn: SignedIn | null = null;
  if (row.visibility === 'private') {
    // Nothing is read or set here: whoever runs a personal domain could
    // point it elsewhere and collect any cookie its visitors' browsers send.
    if (domain !== null) return redirect(`${env.SITE_ORIGIN}/${code}`);
    const visitor = await readSession(request, env);
    if (!visitor) return page(gatePage(code));
    if (!mayOpen(row, visitor)) return page(deniedPage(code, visitor), 403);
    signedIn = { email: visitor.email, code };
  }

  let response: Response;
  if (row.kind === 'url' && row.target_url) response = redirect(row.target_url);
  else if (row.kind === 'text' && row.text !== null) response = page(textPage(row.text, signedIn), 200, { script: true });
  else if (row.kind === 'file' && row.target_url && row.file_name) {
    const preview = Boolean(!signedIn && row.embed_url && row.file_mime?.startsWith('image/'));
    response = page(
      filePage({
        name: row.file_name,
        size: row.file_size,
        mime: row.file_mime,
        caption: row.text,
        viewUrl: row.target_url,
        embedUrl: preview ? row.embed_url : null,
      }, signedIn),
      200,
      { preview },
    );
  } else return page(notFoundPage(site), 404);

  if (isVisit(request)) {
    // The count is for the link this visit saw: a custom name revoked and
    // made again meanwhile is a new link (created_at). Visits can be counted
    // out of order, so last_opened_at only ever moves forward.
    ctx.waitUntil(
      env.DB.prepare(
        `UPDATE links SET opens = opens + 1, last_opened_at = MAX(COALESCE(last_opened_at, 0), ?2)
         WHERE code = ?1 AND created_at = ?3`,
      )
        .bind(code, now, row.created_at)
        .run()
        .then(
          () => undefined,
          err => console.error('[resolve] count failed:', err instanceof Error ? err.message : 'unknown'),
        ),
    );
  }
  return response;
}
