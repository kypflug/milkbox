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

const listeners = new Set<() => void>();

/** Called whenever the mirror changes. Returns an unsubscribe. */
export function onLinksChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

/** The mirrored links, newest first; empty when there are none (or Pro was never on). */
export async function getLinks(): Promise<ShortLink[]> {
  const raw = await getSetting<unknown>(LINKS_KEY);
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { links?: unknown }).links)) return [];
  const links: ShortLink[] = [];
  for (const entry of (raw as { links: unknown[] }).links) {
    try {
      links.push(validateShortLink(entry));
    } catch {
      /* written by another build, or damaged: the next refresh replaces it */
    }
  }
  return links;
}

async function save(links: ShortLink[]): Promise<void> {
  await putSetting(LINKS_KEY, { links, checkedAt: Date.now() });
  notify();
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
    liveByDrop.set(key, [...(liveByDrop.get(key) ?? []), link]);
  }
  return { canLink: canMakeLinks(record), liveByDrop };
}

/** Links of one drop, newest first. */
export async function linksForDrop(scopeId: string, dropId: string): Promise<ShortLink[]> {
  return (await getLinks()).filter(link => link.scopeId === scopeId && link.dropId === dropId);
}

// ─── refresh ───

/**
 * Bumped by every create and revoke. A refresh that started before one may
 * have read the list without it, so it doesn't write; it runs again instead.
 */
let epoch = 0;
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
        const started = epoch;
        let links: ShortLink[];
        try {
          links = await listShortLinks();
        } catch (err) {
          console.debug('[Links] Refresh failed:', err instanceof Error ? err.message : err);
          return;
        }
        if (epoch !== started) {
          again = true;
          continue;
        }
        await save(links);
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
  const link = await createShortLink(input);
  epoch++;
  const links = await getLinks();
  await save([link, ...links.filter(other => other.code !== link.code)]);
  return link;
}

/** Revoke a link: its address stops working at once and its code is retired. */
export async function revokeLink(code: string): Promise<void> {
  // Phase 3: OneDrive permissions in the response's `release` list are
  // removed here. URL and text links have none.
  await deleteShortLink(code);
  epoch++;
  await save((await getLinks()).filter(link => link.code !== code));
}

/**
 * Delete every link and what mb.direct keeps for this account. Pro itself
 * stays on: the redeemed code stays bound to the account.
 */
export async function deleteAllLinks(): Promise<void> {
  // Phase 3: each file link is revoked first, so its OneDrive permissions
  // are released; erasing the account retires the rest.
  await deleteMyData();
  epoch++;
  await save([]);
  await refreshPro();
}
