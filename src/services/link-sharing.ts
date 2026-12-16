/**
 * The OneDrive half of a file link (Milkbox Pro): the anonymous sharing links
 * a short link to a file hands visitors on to, made and removed with the
 * owner's own Graph token. mb.direct never calls Graph; it only records
 * which permissions each link uses and says, on a revoke, which ones no link
 * uses any more ("release").
 *
 * OneDrive keeps one anonymous view link and one embed link per file, so
 * asking again returns the same permission (200, where a new one is 201)
 * and every short link to a file shares them (spec, "Shared permissions").
 *
 * A removal that fails (offline, throttled, consent gone) is kept in a
 * durable list in IndexedDB settings and tried again on the next links
 * refresh, so a revoked link's public OneDrive link doesn't outlive it.
 * Phase 5's link outbox takes this list over.
 *
 * Every call here needs the share tier (Files.ReadWrite): createLink is
 * refused under the app-folder scope, even on a file in the app folder.
 */

import { ConsentRequiredError } from './auth';
import { getChat, getSetting, putSetting } from './db';
import { GRAPH_BASE, graphFetch, isGoneError } from './graph';
import type { LinkPermission, ReleasedPermission, ShortLink } from './links-api';

const RELEASES_KEY = 'milkbox:link-releases';
const RELEASES_LOCK = 'milkbox:link-releases';
/** Where OneDrive's sharing links for personal accounts live, as mb.direct accepts them. */
const ONEDRIVE_HOSTS = new Set(['1drv.ms', 'onedrive.live.com']);
const PERMISSION_ID = /^[A-Za-z0-9._=+-]{1,200}$/;

/** The file's item in Graph: the user's own drive, or a chat's host's drive. */
async function itemUrl(scopeId: string, itemId: string): Promise<string | null> {
  const item = encodeURIComponent(itemId);
  if (scopeId === 'private') return `${GRAPH_BASE}/me/drive/items/${item}`;
  if (!scopeId.startsWith('chat:')) return null;
  const chat = await getChat(scopeId.slice(5));
  return chat ? `${GRAPH_BASE}/drives/${encodeURIComponent(chat.driveId)}/items/${item}` : null;
}

export class FileGoneError extends Error {
  constructor() {
    super('The file is no longer there to share');
  }
}

function sharingUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('createLink returned no link');
  const url = new URL(value);
  if (url.protocol !== 'https:' || !ONEDRIVE_HOSTS.has(url.hostname)) throw new Error('createLink returned an unexpected link');
  return url.href;
}

async function createSharingLink(base: string, type: 'view' | 'embed'): Promise<{ id: string; url: string; isNew: boolean }> {
  const res = await graphFetch(
    `${base}/createLink`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, scope: 'anonymous' }),
    },
    'share',
  );
  const data = (await res.json()) as { id?: unknown; link?: { webUrl?: unknown; type?: unknown } };
  if (typeof data.id !== 'string' || !PERMISSION_ID.test(data.id) || data.link?.type !== type) {
    throw new Error('createLink returned an unexpected permission');
  }
  return { id: data.id, url: sharingUrl(data.link.webUrl), isNew: res.status === 201 };
}

export interface SharedFile {
  viewUrl: string;
  embedUrl: string | null;
  permissions: LinkPermission[];
}

/**
 * Make (or find) the file's anonymous view link, and for an image its embed
 * link too, for the preview. A permission this device had let go of and
 * still meant to remove counts as created: the link about to be made will
 * use it, so it comes off that list, and mb.direct mustn't take it for one
 * the owner made in OneDrive.
 */
export async function shareFile(scopeId: string, itemId: string, preview: boolean): Promise<SharedFile> {
  const base = await itemUrl(scopeId, itemId);
  if (!base) throw new FileGoneError();
  const made: Array<{ id: string; isNew: boolean }> = [];
  try {
    const view = await createSharingLink(base, 'view');
    made.push(view);
    const embed = preview ? await createSharingLink(base, 'embed') : null;
    if (embed) made.push(embed);
    const reused = await takeBackReleases(itemId, made.map(m => m.id));
    return {
      viewUrl: view.url,
      embedUrl: embed?.url ?? null,
      permissions: [
        { permissionId: view.id, kind: 'view', created: view.isNew || reused.has(view.id) },
        ...(embed ? [{ permissionId: embed.id, kind: 'embed' as const, created: embed.isNew || reused.has(embed.id) }] : []),
      ],
    };
  } catch (err) {
    // The embed failed after a new view link: don't leave that behind.
    await releasePermissions(made.filter(m => m.isNew).map(m => ({ scopeId, itemId, permissionId: m.id })));
    if (isGoneError(err)) throw new FileGoneError();
    throw err;
  }
}

/** Remove one permission. Already gone (the file, or the permission) counts as done. */
async function removePermission(release: ReleasedPermission): Promise<'done' | 'unreachable'> {
  const base = await itemUrl(release.scopeId, release.itemId);
  // A chat this device no longer has: nothing here can reach its files.
  if (!base) return 'unreachable';
  try {
    await graphFetch(`${base}/permissions/${encodeURIComponent(release.permissionId)}`, { method: 'DELETE' }, 'share');
  } catch (err) {
    if (isGoneError(err)) return 'done';
    throw err;
  }
  return 'done';
}

// ─── the durable list ───

/**
 * A permission waiting to be removed. `unlessLinked` names the drop it was
 * made for when it isn't known whether mb.direct kept the link it was made
 * for (the create's answer was lost): it's removed only once a fresh list
 * shows no live link to that drop, since every link to one file uses it.
 */
interface PendingRelease extends ReleasedPermission {
  unlessLinked?: string;
}

function withReleasesLock<T>(task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) return navigator.locks.request(RELEASES_LOCK, task);
  return task();
}

async function readPending(): Promise<PendingRelease[]> {
  const raw = await getSetting<unknown>(RELEASES_KEY);
  return Array.isArray(raw) ? (raw as PendingRelease[]) : [];
}

function samePermission(a: ReleasedPermission, b: ReleasedPermission): boolean {
  return a.itemId === b.itemId && a.permissionId === b.permissionId;
}

async function addPending(entries: PendingRelease[]): Promise<void> {
  if (entries.length === 0) return;
  await withReleasesLock(async () => {
    const pending = await readPending();
    for (const entry of entries) if (!pending.some(other => samePermission(other, entry))) pending.push(entry);
    await putSetting(RELEASES_KEY, pending);
  });
}

/** Take a file's permissions off the list, because a new link is about to use them → the ones that were on it. */
async function takeBackReleases(itemId: string, permissionIds: string[]): Promise<Set<string>> {
  return withReleasesLock(async () => {
    const pending = await readPending();
    const taken = new Set<string>();
    const kept = pending.filter(entry => {
      const reuse = entry.itemId === itemId && permissionIds.includes(entry.permissionId);
      if (reuse) taken.add(entry.permissionId);
      return !reuse;
    });
    if (taken.size) await putSetting(RELEASES_KEY, kept);
    return taken;
  });
}

/**
 * Remove permissions mb.direct released, now. Never throws: what can't be
 * removed now is kept and tried again on the next refresh.
 */
export async function releasePermissions(releases: ReleasedPermission[], opts: { unlessLinked?: string } = {}): Promise<void> {
  const left: PendingRelease[] = [];
  for (const release of releases) {
    if (opts.unlessLinked) {
      left.push({ ...release, unlessLinked: opts.unlessLinked });
      continue;
    }
    try {
      await removePermission(release);
    } catch (err) {
      if (!(err instanceof ConsentRequiredError)) console.debug('[Links] Removing a OneDrive permission failed; will retry');
      left.push(release);
    }
  }
  await addPending(left);
}

/**
 * Try the list again. `links` is a list just read from mb.direct, or null
 * when there isn't one: entries waiting on a fresh list (`unlessLinked`)
 * stay until there is.
 */
export async function flushReleases(links: ShortLink[] | null): Promise<void> {
  await withReleasesLock(async () => {
    const pending = await readPending();
    if (pending.length === 0) return;
    const linked = new Set(links?.map(link => `${link.scopeId}/${link.dropId}`));
    const kept: PendingRelease[] = [];
    let stop = false;
    for (const entry of pending) {
      if (stop) {
        kept.push(entry);
        continue;
      }
      if (entry.unlessLinked) {
        if (!links) {
          kept.push(entry);
          continue;
        }
        // A live link to the drop uses this permission: it isn't Milkbox's to remove.
        if (linked.has(`${entry.scopeId}/${entry.unlessLinked}`)) continue;
      }
      try {
        // Unreachable (the chat is gone from this device): nothing to try again.
        await removePermission(entry);
      } catch (err) {
        kept.push(entry);
        // No consent, no connection: the rest would fail the same way.
        stop = err instanceof ConsentRequiredError || !navigator.onLine;
      }
    }
    await putSetting(RELEASES_KEY, kept);
  });
}
