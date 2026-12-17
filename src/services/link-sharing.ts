/**
 * The OneDrive half of a file link (Milkbox Pro): the permissions a short
 * link to a file hands visitors on to, made and removed with the owner's own
 * Graph token. A public link uses an anonymous sharing link (and an image's
 * embed link, for the preview); a private one an invite on the file for
 * each person it names, which OneDrive checks again when they open it.
 * mb.direct never calls Graph. It records which
 * permissions each link uses, and keeps the account's list of releases:
 * permissions no live link uses any more, until this app has removed them
 * and confirmed it (links-worker/src/links.ts). A lost response, a reload or
 * a failed removal therefore loses nothing: the next refresh finds the list.
 *
 * OneDrive keeps one anonymous view link and one embed link per file, so
 * asking again returns the same permission (200, where a new one is 201)
 * and every short link to a file shares them (spec, "Shared permissions").
 * An invite is one per person and file in the same way, but OneDrive
 * answers 200 either way, so what the file had before says which are new.
 *
 * Everything here that touches those permissions, or makes or revokes a link
 * that uses them, holds one Web Lock, so no two tabs (or two calls in one)
 * interleave: a removal can't land between OneDrive handing out a
 * permission and mb.direct recording the link that uses it. Devices don't
 * share the lock (spec, "Known gaps").
 *
 * What a create (or a change of who can open a link) has made on OneDrive
 * is kept on this device (IndexedDB settings) from the moment each
 * permission comes back until mb.direct has the link, or has been told about
 * them (see PermissionReport). Signing out clears that.
 *
 * The Graph calls need the share tier (Files.ReadWrite): createLink and
 * invite are refused under the app-folder scope, even on a file in the app
 * folder.
 */

import { ConsentRequiredError } from './auth';
import { getChat, getSetting, putSetting } from './db';
import { GRAPH_BASE, GraphHttpError, graphFetch, isGoneError, itemByPathUrl, type DriveRef } from './graph';
import {
  confirmReleases,
  DRIVE_ID,
  fetchReleases,
  ITEM_ID,
  MAX_NAMED,
  PERMISSION_ID,
  RELEASES_PAGE,
  reportPermissions,
  type LinkAccess,
  type LinkFileShare,
  type PermissionReport,
  type ReleasedPermission,
} from './links-api';

const LOCAL_KEY = 'milkbox:link-releases';
const SHARING_LOCK = 'milkbox:link-sharing';
/** Where OneDrive's sharing links for personal accounts live, as mb.direct accepts them. */
const ONEDRIVE_HOSTS = new Set(['1drv.ms', 'onedrive.live.com']);
const SCOPE_ID = /^(?:private|chat:[0-7][0-9A-HJKMNP-TV-Z]{25})$/;
const ATTEMPT_ID = /^[A-Za-z0-9-]{8,64}$/;
/** Pages of releases one drain works through before leaving the rest to the next refresh. */
const DRAIN_PAGES = 20;

export class FileGoneError extends Error {
  constructor() {
    super('The file is no longer there to share');
  }
}

/**
 * OneDrive wouldn't invite these people, so nothing was made: `no-account`,
 * an address with no Microsoft account (spike S3: 400 sharingFailed);
 * `same-account`, two addresses of one account; `refused`, an address
 * OneDrive gives more than view access, such as the owner's own;
 * `unremovable`, one whose invite couldn't be removed again (inviteId).
 */
export class InviteProblemError extends Error {
  constructor(
    readonly emails: string[],
    readonly reason: 'no-account' | 'same-account' | 'refused' | 'unremovable',
  ) {
    super(`OneDrive couldn't invite ${emails.length} address(es): ${reason}`);
  }
}

/**
 * Naming people on a file needs the file to be in the user's own OneDrive.
 * In a chat someone else hosts, OneDrive shows a guest only the permissions
 * that apply to them, so this app couldn't tell an invite it made from one
 * the host did, and would remove the host's with the link.
 */
export class HostOnlyError extends Error {
  constructor() {
    super('Only the chat’s host can share its files with named people');
  }
}

/** OneDrive answered, but not with what it should have, so the answer isn't acted on. */
export class OneDriveAnswerError extends Error {}

/** Whether this scope's files are in the user's own OneDrive: the private feed's, or a chat's they host. */
export async function ownsFiles(scopeId: string): Promise<boolean> {
  if (scopeId === 'private') return true;
  return scopeId.startsWith('chat:') && (await getChat(scopeId.slice(5)))?.role === 'host';
}

/** The file's item in Graph: the user's own drive, or a chat host's. */
function itemUrl(driveId: string | null, itemId: string): string {
  const item = encodeURIComponent(itemId);
  return driveId
    ? `${GRAPH_BASE}/drives/${encodeURIComponent(driveId)}/items/${item}`
    : `${GRAPH_BASE}/me/drive/items/${item}`;
}

interface Place {
  /** The chat host's drive, kept with the link so its permissions can be removed after leaving; null for the user's own. */
  driveId: string | null;
  /** The folder the drop's paths start from. */
  root: DriveRef;
}

async function placeFor(scopeId: string): Promise<Place> {
  if (scopeId === 'private') return { driveId: null, root: { kind: 'approot' } };
  const chat = scopeId.startsWith('chat:') ? await getChat(scopeId.slice(5)) : undefined;
  if (!chat) throw new FileGoneError();
  return { driveId: chat.driveId, root: { kind: 'item', driveId: chat.driveId, itemId: chat.itemId } };
}

/**
 * The drop's file, found by its path under the drop's own folder (the
 * private feed's, or the chat's), not by the item id its JSON carries:
 * anyone in a chat can write a drop's JSON, but validate-drop.ts keeps its
 * path inside `files/<drop id>/`, so only that drop's file can be shared,
 * never another item in the drive. A folder there is refused.
 */
async function resolveFile(root: DriveRef, path: string): Promise<{ itemId: string; webUrl: unknown }> {
  let item: { id?: unknown; file?: unknown; webUrl?: unknown };
  try {
    const res = await graphFetch(`${itemByPathUrl(root, path)}?$select=id,file,webUrl`, undefined, 'share');
    item = (await res.json()) as typeof item;
  } catch (err) {
    if (isGoneError(err)) throw new FileGoneError();
    throw err;
  }
  if (typeof item.id !== 'string' || !ITEM_ID.test(item.id) || typeof item.file !== 'object' || item.file === null) {
    throw new FileGoneError();
  }
  return { itemId: item.id, webUrl: item.webUrl };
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

/*
 * One PermissionReport per create attempt that hasn't settled: the
 * permissions Milkbox made for it, written as each comes back from
 * OneDrive. Dropped when mb.direct records the link, or once it has been
 * told (POST /api/releases): that cancels the attempt, so a create still on
 * its way is refused, and frees whichever permissions no link it has uses.
 * An entry can have none left, when a later attempt took them over; it's
 * still sent, to cancel its attempt.
 */

function validLocalEntry(value: unknown): PermissionReport | null {
  if (typeof value !== 'object' || value === null) return null;
  const entry = value as Record<string, unknown>;
  const { attemptId, scopeId, itemId, permissionIds } = entry;
  const driveId = entry.driveId ?? null;
  if (typeof attemptId !== 'string' || !ATTEMPT_ID.test(attemptId)) return null;
  if (typeof scopeId !== 'string' || !SCOPE_ID.test(scopeId)) return null;
  if (driveId !== null && (typeof driveId !== 'string' || !DRIVE_ID.test(driveId))) return null;
  if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) return null;
  if (!Array.isArray(permissionIds) || permissionIds.length > MAX_NAMED) return null;
  if (!permissionIds.every(id => typeof id === 'string' && PERMISSION_ID.test(id))) return null;
  return { attemptId, scopeId, driveId, itemId, permissionIds };
}

async function readLocal(): Promise<PermissionReport[]> {
  const raw = await getSetting<unknown>(LOCAL_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.map(validLocalEntry).filter((entry): entry is PermissionReport => entry !== null);
}

/** Inside the lock, like every write of the list. */
async function removeLocal(attemptId: string): Promise<void> {
  const local = await readLocal();
  const kept = local.filter(entry => entry.attemptId !== attemptId);
  if (kept.length !== local.length) await putSetting(LOCAL_KEY, kept);
}

/**
 * Note what an attempt has made so far, in one write. Any of it another
 * entry held (made by an attempt that didn't settle) moves to this one,
 * since this link will use it: Milkbox made it, so it joins `created`, as
 * every new (201) permission does. The attempt's entry then holds exactly
 * the created ones.
 */
async function recordMade(report: PermissionReport, made: Made[], created: Set<string>): Promise<void> {
  const ids = made.map(m => m.id);
  const kept: PermissionReport[] = [];
  for (const entry of await readLocal()) {
    if (entry.attemptId === report.attemptId) continue;
    if (entry.itemId !== report.itemId) {
      kept.push(entry);
      continue;
    }
    for (const id of entry.permissionIds) if (ids.includes(id)) created.add(id);
    kept.push({ ...entry, permissionIds: entry.permissionIds.filter(id => !ids.includes(id)) });
  }
  for (const m of made) if (m.isNew) created.add(m.id);
  report.permissionIds = ids.filter(id => created.has(id));
  if (report.permissionIds.length) kept.push({ ...report });
  await putSetting(LOCAL_KEY, kept);
}

// ─── OneDrive ───

/** An address visitors can be sent to: https, on OneDrive's own hosts. */
function sharingUrl(value: unknown): string {
  if (typeof value !== 'string') throw new OneDriveAnswerError('OneDrive returned no link');
  const url = new URL(value);
  if (url.protocol !== 'https:' || !ONEDRIVE_HOSTS.has(url.hostname)) throw new OneDriveAnswerError('OneDrive returned an unexpected link');
  return url.href;
}

function sharingUrlOrNull(value: unknown): string | null {
  try {
    return sharingUrl(value);
  } catch {
    return null;
  }
}

/**
 * A permission as OneDrive returned it. Only its id is checked here: once
 * there's an id there may be new access on the file, so it's recorded
 * (recordMade) before anything else about the answer can fail.
 */
interface Made {
  kind: 'view' | 'embed' | 'invite';
  id: string;
  isNew: boolean;
  /** An invite's person. */
  email?: string;
}

async function createSharingLink(
  base: string,
  kind: 'view' | 'embed',
): Promise<{ made: Made; link: { webUrl?: unknown; type?: unknown } | undefined }> {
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
  if (typeof data.id !== 'string' || !PERMISSION_ID.test(data.id)) {
    throw new OneDriveAnswerError('createLink returned an unexpected permission');
  }
  return { made: { kind, id: data.id, isNew: res.status === 201 }, link: data.link };
}

/**
 * The ids of every permission the file has now. Only for a file in the
 * user's own OneDrive (ownsFiles): anyone else is shown only the ones that
 * apply to them. A list that can't be read to its end, or with anything in
 * it that isn't a permission with an id, is an error: what's missing would
 * pass for not being on the file, and the owner's own invite for one this
 * app made.
 */
async function permissionIdsOn(base: string): Promise<Set<string>> {
  return new Set((await permissionsOn(base, '?$select=id')).map(permission => permission.id));
}

interface ListedPermission {
  id: string;
  link?: { scope?: unknown; type?: unknown } | null;
  inheritedFrom?: unknown;
}

async function permissionsOn(base: string, query = ''): Promise<ListedPermission[]> {
  const listed: ListedPermission[] = [];
  let url: string | null = `${base}/permissions${query}`;
  // A file has a handful; the pages are a guard, not an expectation.
  for (let page = 0; url && page < 10; page++) {
    const res = await graphFetch(url, undefined, 'share');
    const data = (await res.json()) as { value?: unknown; '@odata.nextLink'?: unknown } | null;
    if (!Array.isArray(data?.value)) throw new OneDriveAnswerError('OneDrive returned an unexpected permissions page');
    for (const permission of data.value as Array<(Omit<ListedPermission, 'id'> & { id?: unknown }) | null>) {
      const id = permission?.id;
      if (typeof id !== 'string' || !id) throw new OneDriveAnswerError('OneDrive returned a permission without an id');
      listed.push({ ...permission, id });
    }
    const next = data['@odata.nextLink'] ?? null;
    if (next !== null && !(typeof next === 'string' && next.startsWith(`${GRAPH_BASE}/`))) {
      throw new OneDriveAnswerError('OneDrive returned an unexpected permissions page');
    }
    url = next;
  }
  if (url) throw new OneDriveAnswerError('The file has too many permissions to list');
  return listed;
}

/**
 * The id OneDrive gives a person's invite (S3): the base64 of their sign-in
 * name, without its padding. For a few addresses that has a `/` (`zoë@`, or
 * a `?` in the right place), and OneDrive can't find a permission by such an
 * id: it splits the URL there, encoded or not. It may write `_` instead,
 * which would be fine, but no account at such an address was there to try:
 * until then, nobody is invited who might not be uninvited.
 */
function inviteId(email: string): string {
  const name = new TextEncoder().encode(`i:0#.f|membership|${email}`);
  return btoa(String.fromCharCode(...name)).replace(/=+$/, '');
}

/**
 * Invite one person to view the file, without OneDrive emailing them
 * (spike S3: `requireSignIn` with `sendInvitation: false`). The permission
 * is theirs on this file whoever asks, so `before` (every permission on the
 * file beforehand) says whether this made it. `viewOnly`: it lets them view,
 * and nothing more; the owner's own address answers with theirs. `viewUrl`:
 * the address it came with, if it did (S3: the file's `1drv.ms` address,
 * the same for everyone invited). OneDrive promises one only for sharing
 * links, so nothing depends on it.
 */
async function invitePerson(
  base: string,
  email: string,
  before: Set<string>,
): Promise<{ made: Made & { email: string }; viewOnly: boolean; viewUrl: string | null }> {
  let res: Response;
  try {
    res = await graphFetch(
      `${base}/invite`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipients: [{ email }], roles: ['read'], requireSignIn: true, sendInvitation: false }),
      },
      'share',
    );
  } catch (err) {
    // The address has no Microsoft account (S3), the only 400 a checked address gets.
    if (err instanceof GraphHttpError && err.status === 400) throw new InviteProblemError([email], 'no-account');
    throw err;
  }
  const data = (await res.json()) as { value?: Array<{ id?: unknown; roles?: unknown; link?: { webUrl?: unknown } | null }> };
  const permission = data.value?.length === 1 ? data.value[0] : undefined;
  if (!permission || typeof permission.id !== 'string' || !PERMISSION_ID.test(permission.id)) {
    throw new OneDriveAnswerError('invite returned an unexpected permission');
  }
  const roles = permission.roles;
  return {
    made: { kind: 'invite', id: permission.id, isNew: !before.has(permission.id), email },
    viewOnly: Array.isArray(roles) && roles.length === 1 && roles[0] === 'read',
    viewUrl: sharingUrlOrNull(permission.link?.webUrl),
  };
}

/**
 * Remove one permission. Already gone (the file, or the permission) counts
 * as done. OneDrive answers 400 or 403, not 404, for an invite that isn't
 * there (the owner removed it in OneDrive): then the file's list says, where
 * this account can see all of it. Elsewhere it stays listed, to try again.
 */
async function removePermission(release: ReleasedPermission): Promise<void> {
  const base = itemUrl(release.driveId, release.itemId);
  try {
    await graphFetch(`${base}/permissions/${encodeURIComponent(release.permissionId)}`, { method: 'DELETE' }, 'share');
  } catch (err) {
    if (isGoneError(err)) return;
    if (err instanceof GraphHttpError && (err.status === 400 || err.status === 403) && (await ownsFiles(release.scopeId))) {
      let ids: Set<string>;
      try {
        ids = await permissionIdsOn(base);
      } catch (listErr) {
        if (isGoneError(listErr)) return;
        throw err;
      }
      if (!ids.has(release.permissionId)) return;
    }
    throw err;
  }
}

/** Remove what it can → the ones that went. No consent or no connection stops the rest, which would fail the same way. */
async function removeEach(releases: ReleasedPermission[]): Promise<ReleasedPermission[]> {
  const done: ReleasedPermission[] = [];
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

/**
 * The host, after removing a member from a chat: take the "anyone" view and
 * embed links off one of that member's files. The member made them, for
 * their own short links or by hand, and can't reach the file to remove them
 * any more. What the file inherits from the chat stays, as do invites. The
 * file is found by its path, as everywhere here; one that's gone is done.
 */
export async function removeAnyoneLinks(scopeId: string, path: string): Promise<void> {
  try {
    const { driveId, root } = await placeFor(scopeId);
    const { itemId } = await resolveFile(root, path);
    for (const { id, link, inheritedFrom } of await permissionsOn(itemUrl(driveId, itemId))) {
      if (inheritedFrom || link?.scope !== 'anonymous' || (link.type !== 'view' && link.type !== 'embed')) continue;
      await removePermission({ scopeId, driveId, itemId, permissionId: id });
    }
  } catch (err) {
    if (err instanceof FileGoneError || isGoneError(err)) return;
    throw err;
  }
}

// ─── inside the lock ───

/**
 * Remove the account's releases from OneDrive and confirm the ones that
 * went, a page at a time while pages come full and removals go through.
 * Never throws: what's left stays on mb.direct's list for next time.
 */
async function drain(first: ReleasedPermission[]): Promise<void> {
  let page = first;
  for (let round = 0; round < DRAIN_PAGES; round++) {
    const done = await removeEach(page);
    if (done.length === 0) return;
    try {
      await confirmReleases(done);
    } catch {
      // Still listed: the next try finds them gone from OneDrive and confirms.
      return;
    }
    if (page.length < RELEASES_PAGE) return;
    try {
      page = await fetchReleases();
    } catch {
      return;
    }
  }
}

/** After a create failed: tell mb.direct, then remove whatever it frees. Never throws: on failure the entry stays. */
async function settleReport(report: PermissionReport): Promise<void> {
  // Nothing Milkbox made: nothing to free, and no record was kept.
  if (report.permissionIds.length === 0) return;
  let releases: ReleasedPermission[];
  try {
    releases = await reportPermissions(report);
  } catch {
    console.debug('[Links] Reporting OneDrive sharing links failed; will retry');
    return;
  }
  await removeLocal(report.attemptId);
  await drain(releases);
}

/** Send every entry on this device's list → the account's releases as the last report returned them (so fresh), or null if none went. */
async function settleLocal(): Promise<ReleasedPermission[] | null> {
  let releases: ReleasedPermission[] | null = null;
  for (const entry of await readLocal()) {
    try {
      releases = await reportPermissions(entry);
      await removeLocal(entry.attemptId);
    } catch {
      /* stays for next time */
    }
  }
  return releases;
}

// ─── for links.ts and pro.ts ───

export interface FileTarget {
  scopeId: string;
  /** The drop's `file.path`, under its folder. */
  path: string;
  /** Who the link is for: an anonymous sharing link, or an invite per person. */
  access: LinkAccess;
  /** An image: a public link gets an embed link too, for the page's preview. */
  preview: boolean;
}

/** What the link is to use, made under `attemptId` (named to mb.direct, so a report can cancel it). */
export interface SharedFile extends LinkFileShare {
  attemptId: string;
}

/**
 * The permissions a link with this access uses, made (or found) on the file
 * → where the link sends visitors. Each is recorded as soon as OneDrive
 * returns it, before the rest of its answer is looked at: whatever goes
 * wrong from there on (or a tab closed) leaves a record of it.
 */
async function makePermissions(
  target: FileTarget,
  base: string,
  webUrl: unknown,
  report: PermissionReport,
  made: Made[],
  created: Set<string>,
): Promise<{ viewUrl: string; embedUrl: string | null }> {
  if (target.access.visibility === 'public') {
    const make = async (kind: 'view' | 'embed'): Promise<string> => {
      const { made: permission, link } = await createSharingLink(base, kind);
      made.push(permission);
      await recordMade(report, made, created);
      if (link?.type !== kind) throw new OneDriveAnswerError('createLink returned another kind of link');
      return sharingUrl(link.webUrl);
    };
    const viewUrl = await make('view');
    return { viewUrl, embedUrl: target.preview ? await make('embed') : null };
  }
  if (!(await ownsFiles(target.scopeId))) throw new HostOnlyError();
  const unremovable = target.access.emails.filter(email => !PERMISSION_ID.test(inviteId(email)));
  if (unremovable.length) throw new InviteProblemError(unremovable, 'unremovable');
  // Both addresses are the file's, and OneDrive opens it only for the people
  // invited. The one that comes with an invite is what S3 saw an invited
  // person open; the item's own stands in when there's none, and is checked
  // before anyone is invited, so a link always has somewhere to go.
  const ownUrl = sharingUrl(webUrl);
  let inviteUrl: string | null = null;
  const before = await permissionIdsOn(base);
  // Everyone is tried, so the sheet can mark every address without an account at once.
  const noAccount: string[] = [];
  for (const email of target.access.emails) {
    let invite: Awaited<ReturnType<typeof invitePerson>>;
    try {
      invite = await invitePerson(base, email, before);
    } catch (err) {
      if (err instanceof InviteProblemError && err.reason === 'no-account') {
        noAccount.push(email);
        continue;
      }
      throw err;
    }
    const twin = made.find(other => other.id === invite.made.id);
    if (twin?.email) throw new InviteProblemError([twin.email, email], 'same-account');
    made.push(invite.made);
    await recordMade(report, made, created);
    if (!invite.viewOnly) throw new InviteProblemError([email], 'refused');
    inviteUrl ??= invite.viewUrl;
  }
  if (noAccount.length) throw new InviteProblemError(noAccount, 'no-account');
  return { viewUrl: inviteUrl ?? ownUrl, embedUrl: null };
}

/**
 * Give a file link the OneDrive permissions `target.access` calls for, then
 * `send` them to mb.direct, which records them: a create, or a change of
 * who can open a link. The share tier is needed: ConsentRequiredError until
 * it's granted. `released` picks the account's releases out of a change's
 * answer, which are then removed.
 *
 * A permission this app made, or took over from an attempt that didn't
 * settle, counts as created, so mb.direct never takes it for one the owner
 * made in OneDrive. If `send` fails, mb.direct is told about those, and it
 * frees any that no link it has uses: never one the owner made, and never
 * one a link it did record (an answer that was lost) still uses. So does a
 * private link with an address OneDrive won't invite: nothing is made.
 */
export function shareFile<T>(
  target: FileTarget,
  send: (shared: SharedFile) => Promise<T>,
  released?: (result: T) => ReleasedPermission[],
): Promise<T> {
  return withSharingLock(async () => {
    const { scopeId } = target;
    const place = await placeFor(scopeId);
    const { itemId, webUrl } = await resolveFile(place.root, target.path);
    const base = itemUrl(place.driveId, itemId);
    const report: PermissionReport = {
      attemptId: crypto.randomUUID(),
      scopeId,
      driveId: place.driveId,
      itemId,
      permissionIds: [],
    };
    const made: Made[] = [];
    const created = new Set<string>();
    let urls: { viewUrl: string; embedUrl: string | null };
    try {
      urls = await makePermissions(target, base, webUrl, report, made, created);
    } catch (err) {
      // Some were made before the failure (an embed after a view link, the
      // invites before a refused address): don't leave them behind.
      await settleReport(report);
      if (isGoneError(err)) throw new FileGoneError();
      throw err;
    }
    let result: T;
    try {
      result = await send({
        attemptId: report.attemptId,
        driveId: place.driveId,
        itemId,
        ...urls,
        permissions: made.map(m => ({
          permissionId: m.id,
          kind: m.kind,
          ...(m.email ? { email: m.email } : {}),
          created: created.has(m.id),
        })),
      });
    } catch (err) {
      await settleReport(report);
      throw err;
    }
    await removeLocal(report.attemptId);
    if (released) await drain(released(result));
    return result;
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
 * Erase the account at mb.direct (`erase` → its releases, now every
 * permission Milkbox made for its links), then remove them. This device's
 * reports go first, so mb.direct has everything to hand back; it keeps them
 * listed until each is confirmed, so an erase whose answer is lost loses
 * nothing.
 */
export function eraseWithReleases(erase: () => Promise<ReleasedPermission[]>): Promise<void> {
  return withSharingLock(async () => {
    await settleLocal();
    await drain(await erase());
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
