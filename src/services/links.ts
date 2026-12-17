/**
 * Short links (Milkbox Pro): the account's links, mirrored in IndexedDB
 * settings so cards can show their badge offline, and making and revoking
 * them.
 *
 * Like pro.ts, this only ever talks to mb.direct for an account that turned
 * Pro on: the mirror refreshes whenever the Pro record does (launch, focus,
 * opening Settings), and an account without that record has none.
 *
 * Links go to URL, text and file drops, public or private. A private link
 * names the people who may open it, by address. A link follows its drop: an
 * edit changes it and a deletion ends it (link-lifecycle.ts). One that has
 * expired is cleared away by mb.direct, as if revoked, at the next refresh
 * at the latest. A file link also needs OneDrive permissions on the
 * file (link-sharing.ts): sharing links, or an invite per person, made
 * before the link, and removed when no link uses them any more. Making,
 * changing who can open, revoking and erasing go through there, under its
 * lock.
 */

import { onBroadcast, postBroadcast } from './broadcast';
import { getSetting, putSetting } from './db';
import {
  changeShortLink,
  createShortLink,
  deleteMyData,
  deleteShortLink,
  listShortLinks,
  validateShortLink,
  type LinkAccess,
  type NewShortLink,
  type ShortLink,
} from './links-api';
import { eraseWithReleases, FileGoneError, flushReleases, revokeWithReleases, shareFile } from './link-sharing';
import type { DropMeta } from '../types';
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
 * How the mirror stays right with several tabs open. `gen` goes up with
 * every write, in any tab, and each check of it holds the lock together
 * with the write that follows, so no other write lands between them.
 *
 * - A refresh writes its list only if `gen` hasn't moved since before it
 *   asked mb.direct. If it has, something wrote meanwhile: a create or
 *   revoke its list may predate, or another tab's refresh whose list may be
 *   newer. It lists again, so the mirror never goes back to an older list.
 * - A create or revoke is applied only after mb.direct has committed it,
 *   so any refresh that lists afterwards already has it.
 * - A create whose response arrives after any other write can't know
 *   whether its link is still live (a revoke from a tab that had already
 *   listed it, or a refresh that saw it revoked on another device), so it
 *   re-lists.
 *
 * What's left heals at the next refresh (launch, focus, Settings): a link
 * revoked on another device while no tab here was refreshing, a tab closed
 * between mb.direct committing and the mirror being written, and, in
 * browsers without Web Locks, two tabs writing at once.
 */
interface Mirror {
  links: ShortLink[];
  /** Bumped by every write, in any tab. */
  gen: number;
}

async function readMirror(): Promise<Mirror> {
  const raw = await getSetting<unknown>(LINKS_KEY);
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { links?: unknown }).links)) return { links: [], gen: 0 };
  const gen = (raw as { gen?: unknown }).gen;
  const links: ShortLink[] = [];
  for (const entry of (raw as { links: unknown[] }).links) {
    try {
      links.push(validateShortLink(entry));
    } catch {
      /* written by another build, or damaged: the next refresh replaces it */
    }
  }
  return { links, gen: typeof gen === 'number' && Number.isSafeInteger(gen) ? gen : 0 };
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
  await putSetting(LINKS_KEY, { links: mirror.links, gen: mirror.gen, checkedAt: Date.now() });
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
    await writeMirror({ links: change(mirror.links), gen: mirror.gen + 1 });
  });
}

/** Whether this account can make links now: Pro, and still connected. */
export function canMakeLinks(record: ProRecord | null): boolean {
  return Boolean(record?.status.pro && !record.consentLost);
}

/** The account's own domain, if new links can go on it; null for mb.direct only. */
export function linkDomain(record: ProRecord | null): string | null {
  const domain = record?.status.domain;
  return domain?.state === 'active' ? domain.host : null;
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
/** When this page asked for the newest list it has written. */
let listedAt = 0;

/** Whether the mirror has been read from mb.direct since `at`, so it has any link made elsewhere before then. */
export function listedSince(at: number): boolean {
  return listedAt > at;
}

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
        // Any write (here or in another tab) while the list is being read
        // may be newer than it: a create or revoke missing from it, or
        // another refresh. Then the list isn't written, and it's read again.
        const started = (await readMirror()).gen;
        const asked = Date.now();
        let links: ShortLink[];
        let pendingReleases: number;
        try {
          ({ links, pendingReleases } = await listShortLinks());
        } catch (err) {
          console.debug('[Links] Refresh failed:', err instanceof Error ? err.message : err);
          return;
        }
        const wrote = await withMirrorLock(async () => {
          if ((await readMirror()).gen !== started) return false;
          listedAt = asked;
          await writeMirror({ links, gen: started + 1 });
          return true;
        });
        if (!wrote) again = true;
        // OneDrive sharing links waiting to be removed (see link-sharing.ts).
        else void flushReleases(pendingReleases);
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

/**
 * A file or image drop's link: OneDrive's permissions on the file first
 * (sharing links, or an invite per person; the share tier:
 * ConsentRequiredError until it's granted), then the link. If mb.direct
 * doesn't make it, what this attempt made on OneDrive is removed again
 * unless a link uses it, never what the owner made there.
 */
export async function createFileLink(
  drop: DropMeta,
  scopeId: string,
  opts: Pick<NewShortLink, 'name' | 'host' | 'access' | 'expiresAt'>,
): Promise<ShortLink> {
  const file = drop.file;
  if (!file?.path) throw new FileGoneError();
  const { name, host, access, expiresAt } = opts;
  return shareFile({ scopeId, path: file.path, access, preview: drop.kind === 'image' }, shared =>
    createLink({
      kind: 'file',
      dropId: drop.id,
      scopeId,
      access,
      expiresAt,
      attemptId: shared.attemptId,
      ...(name ? { name } : {}),
      ...(host ? { host } : {}),
      file: {
        name: file.name,
        size: file.size,
        // A file the browser couldn't type has none.
        mime: file.mime || 'application/octet-stream',
        driveId: shared.driveId,
        // The item found at the drop's path, not the id in its JSON.
        itemId: shared.itemId,
        viewUrl: shared.viewUrl,
        embedUrl: shared.embedUrl,
        permissions: shared.permissions,
      },
      ...(drop.text?.trim() ? { text: drop.text } : {}),
    }),
  );
}

/**
 * Change who can open a link (anyone with it, or the people it names), when
 * it expires, or both; what's left out stays. A file link's OneDrive
 * permissions change with who can open it (link-sharing.ts): the new ones
 * are made first, and the old ones no link uses any more are removed after.
 * `drop` is the link's drop, to find its file.
 */
export async function changeLink(
  link: ShortLink,
  drop: DropMeta,
  { access, expiresAt }: { access?: LinkAccess; expiresAt?: number | null },
): Promise<ShortLink> {
  let changed: ShortLink;
  if (link.kind === 'file' && access) {
    const file = drop.file;
    if (!file?.path) throw new FileGoneError();
    ({ link: changed } = await shareFile(
      { scopeId: link.scopeId, path: file.path, access, preview: drop.kind === 'image' },
      async shared => {
        const { attemptId, ...share } = shared;
        const answer = await changeShortLink(link, { access, file: { share, attemptId }, expiresAt });
        await changeMirror(links => withChanged(links, answer.link));
        return answer;
      },
      answer => answer.release,
    ));
  } else {
    ({ link: changed } = await changeShortLink(link, { access, expiresAt }));
    await changeMirror(links => withChanged(links, changed));
  }
  return changed;
}

/** Give a link its drop's new address or text (link-lifecycle.ts). */
export async function changeLinkContent(link: ShortLink, content: { url: string } | { text: string }): Promise<void> {
  const { link: changed } = await changeShortLink(link, content);
  await changeMirror(links => withChanged(links, changed));
}

/**
 * The list with a changed link in it, unless what's there is newer: the
 * answer to a change can arrive after a refresh that already saw a later
 * change from another device.
 */
export function withChanged(links: ShortLink[], changed: ShortLink): ShortLink[] {
  return links.map(other => (sameLink(other, changed) && other.updatedAt <= changed.updatedAt ? changed : other));
}

/** Whether two entries are the same link: a custom name made again is a new one. */
export function sameLink(a: Pick<ShortLink, 'code' | 'createdAt'>, b: Pick<ShortLink, 'code' | 'createdAt'>): boolean {
  return a.code === b.code && a.createdAt === b.createdAt;
}

/**
 * Revoke a link: its address stops working at once and its code is retired.
 * A file link's OneDrive sharing links go too, unless another of the
 * owner's links to the file still uses them.
 */
export async function revokeLink(link: Pick<ShortLink, 'code' | 'createdAt'>): Promise<void> {
  await revokeWithReleases(async () => {
    const release = await deleteShortLink(link);
    await changeMirror(links => links.filter(other => !sameLink(other, link)));
    return release;
  });
}

/**
 * Delete every link and what mb.direct keeps for this account. Pro itself
 * stays on: the redeemed code stays bound to the account.
 */
export async function deleteAllLinks(): Promise<void> {
  // File links are revoked one by one first, so their OneDrive links are
  // removed while mb.direct still lists them, and confirmed: the erase's
  // own answer is all there is of what it hands over, so it should be
  // nothing but links made meanwhile.
  await refreshLinks();
  for (const link of await getLinks()) {
    if (link.kind === 'file') await revokeLink(link);
  }
  await eraseWithReleases(async () => {
    const release = await deleteMyData();
    await changeMirror(() => []);
    return release;
  });
  await refreshPro();
}
