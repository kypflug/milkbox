/**
 * The pages visitors see at mb.direct, and on a personal domain (domains.ts),
 * which shows its own name in their titles. They show nothing about who made
 * a link: no name, no email. Styles and the one script are the Worker's own
 * files under /_/ (public/_/), so the CSP allows nothing else, except a file
 * page's image preview, which comes from OneDrive (see http.ts).
 *
 * A private link's pages carry no Open Graph tags: a link preview only ever
 * sees its sign-in page, "Private link · Milkbox", and nothing about what
 * it holds. A signed-in visitor sees which account they're using.
 */

import type { Visitor } from './jwt';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Milkbox's bottle, as in the app (src/components/icons.ts). */
const BOTTLE = `<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3h6M9.5 3v3l-2 3.5V19a2 2 0 0 0 2 2h5a2 2 0 0 0 2-2V9.5l-2-3.5V3"/><path d="M7.5 13h9"/></svg>`;

const MILKBOX_URL = 'https://milkbox.stuntcamp.app';
/** The service's own name, for pages that aren't on a personal domain. */
export const SERVICE = 'mb.direct';
/** A Cloudflare Email Routing alias; where it forwards is never in this repo. */
const ABUSE_EMAIL = 'abuse@mb.direct';

interface Shell {
  title: string;
  body: string;
  /** Open Graph description, for link previews. */
  description?: string;
  /** Load the page script (Copy). */
  script?: boolean;
}

/** Who's looking at a private link, and the link, for the line that offers to sign out. */
export interface SignedIn {
  email: string | null;
  code: string;
}

function signedInLine(who: SignedIn): string {
  const as = who.email ? `Signed in as ${escapeHtml(who.email)}.` : 'Signed in.';
  return `<p class="lp-note lp-account">${as} <a href="/auth/signout?next=/${escapeHtml(who.code)}">Sign out</a></p>`;
}

function shell({ title, body, description, script }: Shell): string {
  const t = escapeHtml(title);
  const og = description
    ? `
<meta property="og:title" content="${t}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:site_name" content="Milkbox">
<meta name="twitter:card" content="summary">`
    : '';
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>${t}</title>${og}
<link rel="icon" href="/_/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/_/landing.css">${script ? '\n<script src="/_/landing.js" defer></script>' : ''}
<body>
<main class="lp-sheet">
<header class="lp-head"><span class="lp-mark">${BOTTLE}</span><span class="lp-brand">Milkbox</span></header>
${body}
</main>
<footer class="lp-foot">Shared with <a href="${MILKBOX_URL}">Milkbox</a> · <a href="https://${SERVICE}/">${SERVICE}</a> · <a href="mailto:${ABUSE_EMAIL}">Report abuse</a></footer>
</body>
</html>
`;
}

/** A page that says one thing. `site` is the address it's on: mb.direct, or a personal domain. */
function message(site: string, title: string, lines: string[]): string {
  return shell({
    title: title === site ? site : `${title} · ${site}`,
    body: `<h1 class="lp-title">${escapeHtml(title)}</h1>\n${lines.map(line => `<p class="lp-message">${line}</p>`).join('\n')}`,
  });
}

export function homePage(site: string): string {
  return message(site, site, [
    site === SERVICE
      ? `This is where <a href="${MILKBOX_URL}">Milkbox</a> short links live.`
      : `This is someone’s own address for short links they make with <a href="${MILKBOX_URL}">Milkbox</a>.`,
    `If a link here is being used for phishing, malware or spam, email <a href="mailto:${ABUSE_EMAIL}">${ABUSE_EMAIL}</a> with the link.`,
  ]);
}

export function notFoundPage(site: string): string {
  return message(site, 'Nothing here', ['There’s no link at this address. Check it and try again.']);
}

export function gonePage(site: string): string {
  return message(site, 'This link no longer exists', ['Whoever shared it has taken it down, or it expired.']);
}

export function expiredPage(site: string): string {
  return message(site, 'This link has expired', ['Ask whoever shared it for a new one.']);
}

/** The rules are mb.direct's wherever the link is: Milkbox runs the service. */
export function disabledPage(site: string): string {
  return message(site, 'This link has been disabled', [`It broke ${SERVICE}’s rules, so it no longer opens.`]);
}

/** What every private link shows before sign-in, and all a link preview ever sees of one. */
export function gatePage(code: string): string {
  return shell({
    title: 'Private link · Milkbox',
    description: 'Only the people it was shared with can open it.',
    body: `<h1 class="lp-title">This link is private</h1>
<p class="lp-message">Only the people it was shared with can open it. Sign in with the Microsoft account for the address it was shared with.</p>
<div class="lp-actions"><a class="lp-button" href="/auth/start?next=/${escapeHtml(code)}">Sign in with Microsoft</a></div>
<p class="lp-note">Microsoft will ask once whether Milkbox Links may see your email address. That’s all it’s used for.</p>`,
  });
}

/**
 * Signed in, but not as anyone the link names. Nothing about the link. The
 * owner gets this too when the sign-in had no account id to know them by
 * (jwt.ts), so then everyone is offered the sign-in that asks for one.
 */
export function deniedPage(code: string, { email, oid }: Visitor): string {
  const said = email
    ? `You’re signed in as ${escapeHtml(email)}, and this link wasn’t shared with that account.`
    : 'Your Microsoft account has no email address, so it can’t open links shared by address.';
  return shell({
    title: 'Private link · Milkbox',
    body: `<h1 class="lp-title">This link wasn’t shared with you</h1>
<p class="lp-message">${said}</p>
<div class="lp-actions"><a class="lp-button" href="/auth/start?next=/${escapeHtml(code)}&amp;switch=1">Use another account</a></div>
${oid === null ? `<p class="lp-note">Did you make this link? <a href="/auth/start?next=/${escapeHtml(code)}&amp;owner=1">Sign in as its owner</a>. Microsoft may ask to share your basic profile, so mb.direct can tell it’s you.</p>\n` : ''}<p class="lp-note"><a href="/auth/signout?next=/${escapeHtml(code)}">Sign out</a></p>`,
  });
}

/**
 * Microsoft sent back an error, or the sign-in couldn't be matched to this
 * browser's. `reason` is a short fixed code saying which, since nothing is
 * logged: whoever reports the page can read it out.
 */
export function signInErrorPage(next: string, reason: string, owner = false): string {
  const retry = next === '/' ? '' : `<div class="lp-actions"><a class="lp-button" href="/auth/start?next=${escapeHtml(next)}${owner ? '&amp;owner=1' : ''}">Try again</a></div>`;
  return shell({
    title: 'Sign-in didn’t finish · mb.direct',
    body: `<h1 class="lp-title">Microsoft couldn’t finish signing you in</h1>
<p class="lp-message">${retry ? 'Try again. If another Microsoft sign-in window is open, close it first.' : 'Open the link you were given and sign in again.'}</p>
${retry}
<p class="lp-note">Error code: ${escapeHtml(reason)}</p>`,
  });
}

/** Text that can't be in a bare URL: space, quotes and angle brackets, which usually wrap one. */
const BARE_URL = /https?:\/\/[^\s<>"']+/g;
const CLOSERS = new Map([
  [')', '('],
  [']', '['],
  ['}', '{'],
]);
const OPENERS = new Set(CLOSERS.values());
const SENTENCE_END = '.,!?:;';

/**
 * Trailing punctuation is the sentence's, not the URL's: "see
 * https://example.com." doesn't take the full stop along. A closing bracket
 * stays when it closes one the URL opened, as in
 * https://en.wikipedia.org/wiki/Function_(mathematics).
 */
function trimUrl(match: string): string {
  // One count up front, kept as the end moves left: linear, however many
  // brackets a text piles on the end.
  const counts = new Map<string, number>();
  for (const char of match) {
    if (CLOSERS.has(char) || OPENERS.has(char)) counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let end = match.length;
  while (end > 0) {
    const last = match.charAt(end - 1);
    const opener = CLOSERS.get(last);
    if (opener !== undefined) {
      const closed = counts.get(last) ?? 0;
      if (closed <= (counts.get(opener) ?? 0)) break;
      counts.set(last, closed - 1);
    } else if (!SENTENCE_END.includes(last)) {
      break;
    }
    end--;
  }
  return match.slice(0, end);
}

/** The text, escaped, with its bare URLs as links. Every piece is escaped, the links' addresses too. */
function linkify(text: string): string {
  let out = '';
  let from = 0;
  for (const match of text.matchAll(BARE_URL)) {
    const url = trimUrl(match[0]);
    if (!url.replace(/^https?:\/\//, '')) continue;
    const at = match.index ?? 0;
    out += `${escapeHtml(text.slice(from, at))}<a href="${escapeHtml(url)}" rel="noopener nofollow ugc">${escapeHtml(url)}</a>`;
    from = at + url.length;
  }
  return out + escapeHtml(text.slice(from));
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
}

/** A sheet of paper, for a file's tile. */
const FILE_ICON = `<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>`;

/** Plain names for common types; anything else goes by its extension. */
const TYPE_NAMES: Record<string, string> = {
  'application/pdf': 'PDF',
  'application/zip': 'ZIP archive',
  'application/msword': 'Word document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word document',
  'application/vnd.ms-excel': 'Excel workbook',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel workbook',
  'application/vnd.ms-powerpoint': 'PowerPoint presentation',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PowerPoint presentation',
  'text/plain': 'Text file',
  'text/csv': 'CSV file',
};

function typeName(mime: string | null, name: string): string {
  const known = mime ? TYPE_NAMES[mime] : undefined;
  if (known) return known;
  const extension = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toUpperCase();
  const family = mime?.split('/')[0];
  const noun = family === 'image' ? 'image' : family === 'video' ? 'video' : family === 'audio' ? 'audio file' : 'file';
  return extension ? `${extension} ${noun}` : noun.charAt(0).toUpperCase() + noun.slice(1);
}

/** 1.2 MB, as a file manager would put it (decimal units). */
export function formatSize(bytes: number): string {
  if (bytes < 1000) return bytes === 1 ? '1 byte' : `${bytes} bytes`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export interface FileLink {
  name: string;
  size: number | null;
  mime: string | null;
  caption: string | null;
  /** OneDrive's view link (or, private, the file's own address, shared with each person named): its viewer has Download. */
  viewUrl: string;
  /** OneDrive's embed link, for an image's preview. Public links only. */
  embedUrl: string | null;
}

/**
 * A file link: an image's preview (public only), the file's name, type and
 * size, its caption, and Open in OneDrive. There's no Download button here:
 * an anonymous visitor can't download from OneDrive directly, only from its
 * viewer. The preview retries once and then gives way to the tile below it.
 * A private one goes to the file's own address, which OneDrive opens only
 * for the people it was shared with, after its own sign-in.
 */
export function filePage(file: FileLink, signedIn: SignedIn | null = null): string {
  const what = [typeName(file.mime, file.name), file.size === null ? null : formatSize(file.size)].filter(Boolean).join(' · ');
  const caption = file.caption?.trim() ? file.caption : null;
  const preview = file.embedUrl
    ? `<figure class="lp-preview" data-preview><img src="${escapeHtml(file.embedUrl)}" alt="${escapeHtml(file.name)}" data-preview-src="${escapeHtml(file.embedUrl)}" referrerpolicy="no-referrer"></figure>\n`
    : '';
  const note = signedIn
    ? `<p class="lp-note">OneDrive asks you to sign in with the same account, then shows the file with a Download button.</p>
${signedInLine(signedIn)}`
    : '<p class="lp-note">OneDrive shows the file, with a Download button.</p>';
  return shell({
    title: clip(file.name, 80),
    ...(signedIn ? {} : { description: caption ? clip(caption.replace(/\s+/g, ' ').trim(), 200) : what }),
    script: Boolean(file.embedUrl),
    body: `${preview}<div class="lp-file">
<span class="lp-file-icon">${FILE_ICON}</span>
<div class="lp-file-main"><span class="lp-file-name">${escapeHtml(file.name)}</span><span class="lp-file-meta">${escapeHtml(what)}</span></div>
</div>
${caption ? `<div class="lp-text lp-caption">${linkify(caption)}</div>\n` : ''}<div class="lp-actions"><a class="lp-button" href="${escapeHtml(file.viewUrl)}" rel="noopener noreferrer">Open in OneDrive</a></div>
${note}`,
  });
}

/** A text link: the text, whitespace kept, URLs linked, and Copy. */
export function textPage(text: string, signedIn: SignedIn | null = null): string {
  const firstLine = text.split('\n').map(line => line.trim()).find(Boolean) ?? '';
  const title = clip(firstLine, 80) || 'A note shared with Milkbox';
  const description = clip(text.replace(/\s+/g, ' ').trim(), 200);
  return shell({
    title,
    ...(signedIn ? {} : { description }),
    script: true,
    body: `<div class="lp-text" id="lp-text">${linkify(text)}</div>
<div class="lp-actions"><button class="lp-button" type="button" data-copy="lp-text" hidden>Copy</button></div>${
      signedIn ? `\n${signedInLine(signedIn)}` : ''
    }`,
  });
}
