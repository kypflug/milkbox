/**
 * GET /<code>: a URL link redirects, a text or file link shows its page.
 * Public links only: a private one is "nothing here" until phase 4. An
 * opened link counts once per real visit: not for HEAD, not for a browser's
 * prefetch, not for link-preview bots.
 */

import { page, redirect } from './http';
import { DISABLED_PAGE, EXPIRED_PAGE, GONE_PAGE, NOT_FOUND_PAGE, filePage, textPage } from './pages';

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
  kind: 'url' | 'text' | 'file';
  visibility: 'public' | 'private';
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

export async function resolve(request: Request, env: Env, ctx: ExecutionContext, code: string): Promise<Response> {
  const row = await env.DB.prepare(
    `SELECT kind, visibility, target_url, text, embed_url, file_name, file_size, file_mime, expires_at, disabled_at, created_at
     FROM links WHERE code = ?1`,
  )
    .bind(code)
    .first<Resolved>();
  if (!row) {
    const retired = await env.DB.prepare('SELECT 1 FROM retired_codes WHERE code = ?1').bind(code).first();
    return page(retired ? GONE_PAGE : NOT_FOUND_PAGE, retired ? 410 : 404);
  }
  if (row.disabled_at !== null) return page(DISABLED_PAGE, 410);
  const now = Date.now();
  if (row.expires_at !== null && row.expires_at <= now) return page(EXPIRED_PAGE, 410);
  // Private links don't resolve until phase 4.
  if (row.visibility !== 'public') return page(NOT_FOUND_PAGE, 404);

  let response: Response;
  if (row.kind === 'url' && row.target_url) response = redirect(row.target_url);
  else if (row.kind === 'text' && row.text !== null) response = page(textPage(row.text), 200, { script: true });
  else if (row.kind === 'file' && row.target_url && row.file_name) {
    const preview = Boolean(row.embed_url && row.file_mime?.startsWith('image/'));
    response = page(
      filePage({
        name: row.file_name,
        size: row.file_size,
        mime: row.file_mime,
        caption: row.text,
        viewUrl: row.target_url,
        embedUrl: preview ? row.embed_url : null,
      }),
      200,
      { preview },
    );
  } else return page(NOT_FOUND_PAGE, 404);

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
