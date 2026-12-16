/**
 * The OneDrive half of a file link (Milkbox Pro): the anonymous sharing links
 * a short link to a file hands visitors on to, made and removed with the
 * owner's own Graph token. mb.direct never calls Graph. It records which
 * permissions each link uses, and keeps the account's list of releases:
 * permissions no live link uses any more, until this app has removed them
 * and confirmed it (links-worker/src/links.ts). A lost response, a reload or
 * a failed removal therefore loses nothing: the next refresh finds the list.
 *
 * OneDrive keeps one anonymous view link and one embed link per file, so
 * asking again returns the same permission (200, where a new one is 201)
 * and every short link to a file shares them (spec, "Shared permissions").
 *
 * Everything here that touches those permissions, or makes or revokes a link
 * that uses them, holds one Web Lock, so no two tabs (or two calls in one)
 * interleave: a removal can't land between OneDrive handing out a
 * permission and mb.direct recording the link that uses it. Devices don't
 * share the lock (spec, "Known gaps").
 *
 * A few things only this device knows, kept in IndexedDB settings until
 * they're dealt with (see LocalEntry). Signing out clears them.
 *
 * The Graph calls need the share tier (Files.ReadWrite): createLink is
 * refused under the app-folder scope, even on a file in the app folder.
 */

import { ConsentRequiredError } from './auth';
import { getChat, getSetting, putSetting } from './db';
import { GRAPH_BASE, graphFetch, isGoneError } from './graph';
import {
  confirmReleases,
  DRIVE_ID,
  fetchReleases,
  ITEM_ID,
  PERMISSION_ID,
  reportPermissions,
  validateRelease,
  type LinkPermission,
  type ReleasedPermission,
} from './links-api';

const LOCAL_KEY = 'milkbox:link-releases';
const SHARING_LOCK = 'milkbox:link-sharing';
/** Where OneDrive's sharing links for personal accounts live, as mb.direct accepts them. */
const ONEDRIVE_HOSTS = new Set(['1drv.ms', 'onedrive.live.com']);
const SCOPE_ID = /^(?:private|chat:[0-7][0-9A-HJKMNP-TV-Z]{25})$/;

export class FileGoneError extends Error {
  constructor() {
    super('The file is no longer there to share');
  }
}

/** The file's item in Graph: the user's own drive, or a chat host's. */
function itemUrl(driveId: string | null, itemId: string): string {
  const item = encodeURIComponent(itemId);
  return driveId
    ? `${GRAPH_BASE}/drives/${encodeURIComponent(driveId)}/items/${item}`
    : `${GRAPH_BASE}/me/drive/items/${item}`;
}

/**
 * The drive a drop's file is in: null for the private feed (the user's own),
 * the host's for a chat. Kept with the link, so its permissions can still
 * be removed after this device has left the chat.
 */
async function driveFor(scopeId: string): Promise<string | null> {
  if (scopeId === 'private') return null;
  const chat = scopeId.startsWith('chat:') ? await getChat(scopeId.slice(5)) : undefined;
  if (!chat) throw new FileGoneError();
  return chat.driveId;
}

// ─── the lock ───

let localQueue: Promise<unknown> = Promise.resolve();

/** One at a time, across tabs; without Web Locks, in this tab at least. Never nested. */
function withSharingLock<T>(task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) return navigator.locks.request(SHARING_LOCK, task);
  const run = localQueue.then(task);
  localQueue = run.catch(() => undefined);
  return run;
}

// ─── what only this device knows ───

/**
 * - `report`: permissions this app made for a link mb.direct may not have
 *   recorded. Written before the create goes out, so a tab closed before it
 *   answers doesn't lose them. Dropped when the create succeeds, or once
 *   mb.direct has been told (POST /api/releases): it decides, against the
 *   links it has, whether any are free.
 * - `remove`: permissions mb.direct handed over and forgot, when the account
 *   was erased: only this device can still remove them.
 */
type LocalEntry =
  | { type: 'report'; scopeId: string; driveId: string | null; itemId: string; permissionIds: string[] }
  | ({ type: 'remove' } & ReleasedPermission);

type ReportEntry = Extract<LocalEntry, { type: 'report' }>;

function validLocalEntry(value: unknown): LocalEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const entry = value as Record<string, unknown>;
  if (entry.type === 'remove') {
    const release = validateRelease(entry);
    return release ? { type: 'remove', ...release } : null;
  }
  if (entry.type !== 'report') return null;
  const { scopeId, itemId, permissionIds } = entry;
  const driveId = entry.driveId ?? null;
  if (typeof scopeId !== 'string' || !SCOPE_ID.test(scopeId)) return null;
  if (driveId !== null && (typeof driveId !== 'string' || !DRIVE_ID.test(driveId))) return null;
  if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) return null;
  if (!Array.isArray(permissionIds) || permissionIds.length === 0 || permissionIds.length > 2) return null;
  if (!permissionIds.every(id => typeof id === 'string' && PERMISSION_ID.test(id))) return null;
  return { type: 'report', scopeId, driveId, itemId, permissionIds };
}

async function readLocal(): Promise<LocalEntry[]> {
  const raw = await getSetting<unknown>(LOCAL_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.map(validLocalEntry).filter((entry): entry is LocalEntry => entry !== null);
}

function entryKey(entry: LocalEntry): string {
  return entry.type === 'remove'
    ? `remove ${entry.itemId} ${entry.permissionId}`
    : `report ${entry.itemId} ${entry.permissionIds.join(' ')}`;
}

/** Inside the lock, like every write of the list. */
async function addLocal(entries: LocalEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const local = await readLocal();
  const keys = new Set(local.map(entryKey));
  for (const entry of entries) if (!keys.has(entryKey(entry))) local.push(entry);
  await putSetting(LOCAL_KEY, local);
}

async function removeLocal(entry: LocalEntry): Promise<void> {
  const key = entryKey(entry);
  const local = await readLocal();
  const kept = local.filter(other => entryKey(other) !== key);
  if (kept.length !== local.length) await putSetting(LOCAL_KEY, kept);
}

/**
 * A new link is about to use these permissions: off this device's list,
 * where they were waiting to be reported or removed → the ones that were.
 * Milkbox made those, so the link says so.
 */
async function takeBackLocal(itemId: string, permissionIds: string[]): Promise<Set<string>> {
  const local = await readLocal();
  const taken = new Set<string>();
  const kept: LocalEntry[] = [];
  for (const entry of local) {
    if (entry.itemId !== itemId) kept.push(entry);
    else if (entry.type === 'remove') {
      if (permissionIds.includes(entry.permissionId)) taken.add(entry.permissionId);
      else kept.push(entry);
    } else {
      for (const id of entry.permissionIds) if (permissionIds.includes(id)) taken.add(id);
      const rest = entry.permissionIds.filter(id => !permissionIds.includes(id));
      if (rest.length) kept.push({ ...entry, permissionIds: rest });
    }
  }
  if (taken.size) await putSetting(LOCAL_KEY, kept);
  return taken;
}

// ─── OneDrive ───

function sharingUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('createLink returned no link');
  const url = new URL(value);
  if (url.protocol !== 'https:' || !ONEDRIVE_HOSTS.has(url.hostname)) throw new Error('createLink returned an unexpected link');
  return url.href;
}

interface Made {
  kind: 'view' | 'embed';
  id: string;
  url: string;
  isNew: boolean;
}

async function createSharingLink(base: string, kind: 'view' | 'embed'): Promise<Made> {
  const res = await graphFetch(
    `${base}/createLink`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: kind, scope: 'anonymous' }),
    },
    'share',
  );
  const data = (await res.json()) as { id?: unknown; link?: { webUrl?: unknown; type?: unknown } };
  if (typeof data.id !== 'string' || !PERMISSION_ID.test(data.id) || data.link?.type !== kind) {
    throw new Error('createLink returned an unexpected permission');
  }
  return { kind, id: data.id, url: sharingUrl(data.link.webUrl), isNew: res.status === 201 };
}

/** Remove one permission. Already gone (the file, or the permission) counts as done. */
async function removePermission(release: ReleasedPermission): Promise<void> {
  try {
    await graphFetch(
      `${itemUrl(release.driveId, release.itemId)}/permissions/${encodeURIComponent(release.permissionId)}`,
      { method: 'DELETE' },
      'share',
    );
  } catch (err) {
    if (!isGoneError(err)) throw err;
  }
}

/** Remove what it can → the ones that went. No consent or no connection stops the rest, which would fail the same way. */
async function removeEach<T extends ReleasedPermission>(releases: T[]): Promise<T[]> {
  const done: T[] = [];
  for (const release of releases) {
    try {
      await removePermission(release);
      done.push(release);
    } catch (err) {
      if (err instanceof ConsentRequiredError || !navigator.onLine) break;
      console.debug('[Links] Removing a OneDrive sharing link failed; will retry');
    }
  }
  return done;
}

// ─── inside the lock ───

/**
 * Remove the account's releases from OneDrive and confirm the ones that
 * went. Never throws: what's left stays on mb.direct's list for next time.
 */
async function drain(releases: ReleasedPermission[]): Promise<void> {
  const done = await removeEach(releases);
  if (done.length === 0) return;
  try {
    await confirmReleases(done);
  } catch {
    // Still listed: the next try finds them gone from OneDrive and confirms.
  }
}

/** Tell mb.direct about a report entry, then remove whatever it frees. Never throws: on failure the entry stays. */
async function settleReport(entry: ReportEntry): Promise<void> {
  if (entry.permissionIds.length === 0) return;
  await addLocal([entry]);
  let releases: ReleasedPermission[];
  try {
    releases = await reportPermissions(entry.scopeId, entry.driveId, entry.itemId, entry.permissionIds);
  } catch {
    console.debug('[Links] Reporting OneDrive sharing links failed; will retry');
    return;
  }
  await removeLocal(entry);
  await drain(releases);
}

/**
 * Deal with this device's list: reports go to mb.direct, removals to
 * OneDrive → the account's releases as the last report returned them (so
 * fresh), or null if none was sent.
 */
async function settleLocal(): Promise<ReleasedPermission[] | null> {
  let releases: ReleasedPermission[] | null = null;
  let graphDown = false;
  for (const entry of await readLocal()) {
    if (entry.type === 'report') {
      try {
        releases = await reportPermissions(entry.scopeId, entry.driveId, entry.itemId, entry.permissionIds);
        await removeLocal(entry);
      } catch {
        /* stays for next time */
      }
    } else if (!graphDown) {
      try {
        await removePermission(entry);
        await removeLocal(entry);
      } catch (err) {
        graphDown = err instanceof ConsentRequiredError || !navigator.onLine;
      }
    }
  }
  return releases;
}

// ─── for links.ts and pro.ts ───

export interface FileTarget {
  scopeId: string;
  itemId: string;
  /** An image: an embed link too, for the page's preview. */
  preview: boolean;
}

export interface SharedFile {
  /** A chat file's drive (the host's); null for the user's own. */
  driveId: string | null;
  viewUrl: string;
  embedUrl: string | null;
  permissions: LinkPermission[];
}

/**
 * Make a file link: the file's anonymous view link (and for an image its
 * embed link) first, then `create`, which records the link at mb.direct
 * with them. The share tier is needed: ConsentRequiredError until granted.
 *
 * A permission this app made, or had let go of and is using again, counts
 * as created, so mb.direct never takes it for one the owner made in
 * OneDrive. If `create` fails, mb.direct is told about those, and it frees
 * any that no link it has uses: never one the owner made, and never one a
 * link it did record (an answer that was lost) still uses.
 */
export function createWithSharedFile<T>(target: FileTarget, create: (shared: SharedFile) => Promise<T>): Promise<T> {
  return withSharingLock(async () => {
    const { scopeId, itemId } = target;
    const driveId = await driveFor(scopeId);
    const base = itemUrl(driveId, itemId);
    const made: Made[] = [];
    try {
      made.push(await createSharingLink(base, 'view'));
      if (target.preview) made.push(await createSharingLink(base, 'embed'));
    } catch (err) {
      // The embed failed after a new view link: don't leave that behind.
      const ids = made.filter(m => m.isNew).map(m => m.id);
      await settleReport({ type: 'report', scopeId, driveId, itemId, permissionIds: ids });
      if (isGoneError(err)) throw new FileGoneError();
      throw err;
    }
    const reused = await takeBackLocal(itemId, made.map(m => m.id));
    const permissions = made.map(m => ({ permissionId: m.id, kind: m.kind, created: m.isNew || reused.has(m.id) }));
    const report: ReportEntry = {
      type: 'report',
      scopeId,
      driveId,
      itemId,
      permissionIds: permissions.filter(p => p.created).map(p => p.permissionId),
    };
    // Before mb.direct hears of the link: a tab closed before it answers
    // leaves them for the next refresh to report.
    if (report.permissionIds.length) await addLocal([report]);
    try {
      const result = await create({
        driveId,
        viewUrl: made[0]!.url,
        embedUrl: made.find(m => m.kind === 'embed')?.url ?? null,
        permissions,
      });
      if (report.permissionIds.length) await removeLocal(report);
      return result;
    } catch (err) {
      await settleReport(report);
      throw err;
    }
  });
}

/**
 * Revoke a link (`revoke` → the account's releases, from mb.direct), then
 * remove those from OneDrive. Removing never fails the revoke: what's left
 * stays listed for the next refresh.
 */
export function revokeWithReleases(revoke: () => Promise<ReleasedPermission[]>): Promise<void> {
  return withSharingLock(async () => drain(await revoke()));
}

/**
 * Erase the account at mb.direct (`erase` → every OneDrive permission it
 * still had for the account, now forgotten there). Everything already
 * listed goes first, so the erase normally hands nothing over; what it does
 * is kept on this device before any removal is tried.
 */
export function eraseWithReleases(erase: () => Promise<ReleasedPermission[]>): Promise<void> {
  return withSharingLock(async () => {
    const releases = (await settleLocal()) ?? (await fetchReleases());
    await drain(releases);
    const left = await erase();
    await addLocal(left.map(release => ({ type: 'remove' as const, ...release })));
    await settleLocal();
  });
}

/**
 * After a refresh: this device's list, then the account's releases if
 * there are any (`pending`, from the list just read; the list itself is read
 * again inside the lock). Never throws.
 */
export async function flushReleases(pending: number): Promise<void> {
  if (pending === 0 && (await readLocal()).length === 0) return;
  await withSharingLock(async () => {
    try {
      const releases = (await settleLocal()) ?? (pending > 0 ? await fetchReleases() : []);
      await drain(releases);
    } catch {
      console.debug('[Links] Reading the OneDrive links to remove failed; will retry');
    }
  });
}
