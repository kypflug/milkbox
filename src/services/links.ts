/**
 * Short links (Milkbox Pro): the account's links, mirrored in IndexedDB
 * settings so cards can show their badge offline, and making and revoking
 * them.
 *
 * Like pro.ts, this only ever talks to mb.direct for an account that turned
 * Pro on: the mirror refreshes whenever the Pro record does (launch, focus,
 * opening Settings), and an account without that record has none.
 *
 * Phase 2 links are public URL and text links. A link holds a copy of its
 * drop as it was made; editing or deleting the drop doesn't change it yet.
 */

import { onBroadcast, postBroadcast } from './broadcast';
import { getSetting, putSetting } from './db';
import {
  createShortLink,
  deleteMyData,
  deleteShortLink,
  listShortLinks,
  validateShortLink,
  type NewShortLink,
  type ShortLink,
} from './links-api';
import { getProRecord, onProChange, refreshPro, type ProRecord } from './pro';

const LINKS_KEY = 'milkbox:links';
/** Held for every write to the mirror, by every tab, so no write is lost to another. */
const LINKS_LOCK = 'milkbox:links';

const listeners = new Set<() => void>();

/** Called whenever the mirror changes. Returns an unsubscribe. */
export function onLinksChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

/*
 * How the mirror stays right with several tabs open:
 *
 * - A create or revoke bumps `rev` only after mb.direct has committed it.
 *   So a refresh that read `rev` after the bump also lists after the commit,
 *   and its list already has the change.
 * - A refresh that read `rev` before the bump either writes first (and the
 *   change is then applied on top of its list) or finds `rev` moved and
 *   lists again. Its check and write hold the lock, so nothing lands between.
 * - A create whose response arrives after any other write (a change, or a
 *   refresh that may already have seen this link revoked on another device)
 *   can't know whether the link is still live, so it re-lists. `gen` counts
 *   every write for that.
 *
 * What's left heals at the next refresh (launch, focus, Settings): a tab
 * closed between mb.direct committing and the mirror being written, and,
 * in browsers without Web Locks, two tabs writing at once.
 */
interface Mirror {
  links: ShortLink[];
  /** Bumped by every create and revoke, in any tab. */
  rev: number;
  /** Bumped by every write, refreshes too. */
  gen: number;
}

async function readMirror(): Promise<Mirror> {
  const raw = await getSetting<unknown>(LINKS_KEY);
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { links?: unknown }).links)) return { links: [], rev: 0, gen: 0 };
  const { rev, gen } = raw as { rev?: unknown; gen?: unknown };
  const count = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) ? value : 0);
  const links: ShortLink[] = [];
  for (const entry of (raw as { links: unknown[] }).links) {
    try {
      links.push(validateShortLink(entry));
    } catch {
      /* written by another build, or damaged: the next refresh replaces it */
    }
  }
  return { links, rev: count(rev), gen: count(gen) };
}

/** The mirrored links, newest first; empty when there are none (or Pro was never on). */
export async function getLinks(): Promise<ShortLink[]> {
  return (await readMirror()).links;
}

let localQueue: Promise<unknown> = Promise.resolve();

/**
 * Run a read-and-write of the mirror while holding its lock, so two changes
 * (in this tab or another) can't both read the old list and lose one.
 * Without Web Locks, writes in this tab still queue behind each other.
 */
function withMirrorLock<T>(task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(LINKS_LOCK, task);
  }
  const run = localQueue.then(task);
  localQueue = run.catch(() => undefined);
  return run;
}

async function writeMirror(mirror: Mirror): Promise<void> {
  await putSetting(LINKS_KEY, { links: mirror.links, rev: mirror.rev, gen: mirror.gen, checkedAt: Date.now() });
  notify();
  postBroadcast({ type: 'links-changed' });
}

// Another tab wrote the mirror: what this tab draws from it is out of date.
onBroadcast(event => {
  if (event.type === 'links-changed') notify();
});

/** Apply a create or revoke to the mirror, and mark it so a refresh already under way doesn't undo it. */
function changeMirror(change: (links: ShortLink[]) => ShortLink[]): Promise<void> {
  return withMirrorLock(async () => {
    const mirror = await readMirror();
    await writeMirror({ links: change(mirror.links), rev: mirror.rev + 1, gen: mirror.gen + 1 });
  });
}

/** Whether this account can make links now: Pro, and still connected. */
export function canMakeLinks(record: ProRecord | null): boolean {
  return Boolean(record?.status.pro && !record.consentLost);
}

/** A link that still opens: not taken down, not expired. */
export function isLive(link: ShortLink, now = Date.now()): boolean {
  return link.disabledAt === null && (link.expiresAt === null || link.expiresAt > now);
}

export function dropKey(scopeId: string, dropId: string): string {
  return `${scopeId}/${dropId}`;
}

export interface LinkState {
  /** Show the Link action (on the user's own URL and text drops). */
  canLink: boolean;
  /** Live links by dropKey(), for the card badge. */
  liveByDrop: Map<string, ShortLink[]>;
}

/** What the feed needs to draw cards: read from the caches only, no request. */
export async function getLinkState(): Promise<LinkState> {
  const [record, links] = await Promise.all([getProRecord(), getLinks()]);
  const liveByDrop = new Map<string, ShortLink[]>();
  const now = Date.now();
  for (const link of links) {
    if (!isLive(link, now)) continue;
    const key = dropKey(link.scopeId, link.dropId);
    const group = liveByDrop.get(key);
    // Appended in place: copying the group per link would be quadratic.
    if (group) group.push(link);
    else liveByDrop.set(key, [link]);
  }
  return { canLink: canMakeLinks(record), liveByDrop };
}

/** Links of one drop, newest first. */
export async function linksForDrop(scopeId: string, dropId: string): Promise<ShortLink[]> {
  return (await getLinks()).filter(link => link.scopeId === scopeId && link.dropId === dropId);
}

// ─── refresh ───

let refreshing: Promise<void> | null = null;
let again = false;

/** Re-read the list from mb.direct: only for an account that turned Pro on and is still connected. */
export function refreshLinks(): Promise<void> {
  if (refreshing) {
    again = true;
    return refreshing;
  }
  refreshing = (async () => {
    try {
      do {
        again = false;
        const record = await getProRecord();
        if (!record || record.consentLost) return;
        // A create or revoke (here or in another tab) that lands while the
        // list is being read may be missing from it, or still in it: then
        // the list isn't written, and it's read again.
        const started = (await readMirror()).rev;
        let links: ShortLink[];
        try {
          links = await listShortLinks();
        } catch (err) {
          console.debug('[Links] Refresh failed:', err instanceof Error ? err.message : err);
          return;
        }
        const wrote = await withMirrorLock(async () => {
          const current = await readMirror();
          if (current.rev !== started) return false;
          await writeMirror({ links, rev: started, gen: current.gen + 1 });
          return true;
        });
        if (!wrote) again = true;
      } while (again);
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

// Every Pro refresh (launch, focus, Settings) brings the list with it.
onProChange(() => void refreshLinks());

// ─── make and revoke ───

/** Create a link (it needs a connection; nothing is queued) and add it to the mirror. */
export async function createLink(input: NewShortLink): Promise<ShortLink> {
  const sent = (await readMirror()).gen;
  const link = await createShortLink(input);
  let overlapped = false;
  await withMirrorLock(async () => {
    const mirror = await readMirror();
    overlapped = mirror.gen !== sent;
    await writeMirror({
      links: [link, ...mirror.links.filter(other => other.code !== link.code)],
      rev: mirror.rev + 1,
      gen: mirror.gen + 1,
    });
  });
  // Something else wrote the mirror while this was on its way: a revoke from
  // a tab that had already listed this link, or a refresh that saw it
  // revoked on another device. It could now show a link that's gone, so
  // check with mb.direct.
  if (overlapped) void refreshLinks();
  return link;
}

/** Whether two entries are the same link: a custom name made again is a new one. */
export function sameLink(a: Pick<ShortLink, 'code' | 'createdAt'>, b: Pick<ShortLink, 'code' | 'createdAt'>): boolean {
  return a.code === b.code && a.createdAt === b.createdAt;
}

/** Revoke a link: its address stops working at once and its code is retired. */
export async function revokeLink(link: Pick<ShortLink, 'code' | 'createdAt'>): Promise<void> {
  // Phase 3: OneDrive permissions in the response's `release` list are
  // removed here. URL and text links have none.
  await deleteShortLink(link);
  await changeMirror(links => links.filter(other => !sameLink(other, link)));
}

/**
 * Delete every link and what mb.direct keeps for this account. Pro itself
 * stays on: the redeemed code stays bound to the account.
 */
export async function deleteAllLinks(): Promise<void> {
  // Phase 3: each file link is revoked first, so its OneDrive permissions
  // are released; erasing the account retires the rest.
  await deleteMyData();
  await changeMirror(() => []);
  await refreshPro();
}
