/**
 * Shared-chat Graph operations: chat folder CRUD in the host's approot,
 * invite links, share redemption, the member registry, roaming pointers,
 * and the listing fallback for drives where cross-drive delta is refused.
 *
 * Layout of one chat, in the HOST's OneDrive (Apps/Milkbox):
 *   chats/<chatUlid>/chat.json              — descriptor
 *   chats/<chatUlid>/drops/<ulid>.json      — the drops (delta/listing scope)
 *   chats/<chatUlid>/files/<ulid>/<name>    — binary payloads
 *   chats/<chatUlid>/members/<userId>.json  — one profile per member
 *
 * And in each MEMBER's own OneDrive (so joined chats roam across devices):
 *   chats-joined/<chatUlid>.json            — pointer into the host's drive
 */

import {
  DownloadError,
  GRAPH_BASE,
  GraphHttpError,
  PAGE_TIMEOUT_MS,
  contentUrl,
  downloadItemJson,
  graphFetch,
  isDeltaUnsupportedError,
  isGoneError,
  itemByPathUrl,
  runDelta,
  type DeltaOptions,
  type DeltaResult,
  type DriveRef,
} from './graph';
import { validateChatDescriptor, validateChatMember, validateDropMeta, validateJoinedPointer } from './validate-drop';
import { ulid } from '../utils/ulid';
import { mapLimited } from '../utils/limit';
import type {
  AuthorAttribution,
  ChatDescriptor,
  ChatMember,
  ChatRecord,
  ChatScope,
  DropRecord,
  JoinedChatPointer,
} from '../types';

const APPROOT: DriveRef = { kind: 'approot' };
const CHATS_FOLDER = 'chats';
const JOINED_FOLDER = 'chats-joined';

const chatRef = (chat: { driveId: string; itemId: string }): DriveRef =>
  ({ kind: 'item', driveId: chat.driveId, itemId: chat.itemId });

// ─── identity ───

/** The signed-in person, for author attribution. Base tier — User.Read. */
export async function getMe(): Promise<AuthorAttribution> {
  const res = await graphFetch(`${GRAPH_BASE}/me?$select=id,displayName`);
  const data = await res.json();
  if (typeof data.id !== 'string' || !data.id) throw new Error('Graph /me returned no id');
  return { id: data.id, name: typeof data.displayName === 'string' && data.displayName ? data.displayName : 'Someone' };
}

// ─── generic small-JSON helpers ───

interface GraphChildItem {
  id: string;
  name?: string;
  file?: object;
  folder?: object;
  eTag?: string;
  parentReference?: { driveId?: string };
  '@microsoft.graph.downloadUrl'?: string;
}

/**
 * Every child of a folder, or null when the folder does not exist.
 *
 * Only the opening request can say that. "Gone" on a later page is a listing
 * that broke off part-way, and it rejects like any other failed page. The
 * callers read a missing folder as one that holds nothing, and the registry
 * pass acts on it: said of a later page, it would clear the chats of that
 * role held on this device, unsent drops included (see
 * reconcileChatRegistry). runDelta draws the same line for drops.
 */
async function listChildren(
  ref: DriveRef,
  path: string,
  select: string,
  tier: 'base' | 'share',
): Promise<GraphChildItem[] | null> {
  const start = `${itemByPathUrl(ref, path)}:/children?$select=${select}`;
  let url = start;
  const items: GraphChildItem[] = [];
  while (url) {
    let res: Response;
    try {
      res = await graphFetch(url, { timeoutMs: PAGE_TIMEOUT_MS }, tier);
    } catch (err) {
      if (url === start && isGoneError(err)) return null;
      throw err;
    }
    const data: { value: GraphChildItem[]; '@odata.nextLink'?: string } = await res.json();
    items.push(...data.value);
    url = data['@odata.nextLink'] || '';
  }
  return items;
}

function downloadJson(
  item: GraphChildItem,
  driveId: string | undefined,
  tier: 'base' | 'share',
  opts?: Pick<DeltaOptions, 'signal' | 'stats'>,
): Promise<unknown> {
  const fallback = driveId
    ? `${GRAPH_BASE}/drives/${driveId}/items/${item.id}/content`
    : `${GRAPH_BASE}/me/drive/items/${item.id}/content`;
  return downloadItemJson(item, fallback, tier, opts);
}

async function putJson(ref: DriveRef, path: string, body: unknown, tier: 'base' | 'share'): Promise<void> {
  await graphFetch(contentUrl(ref, path), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body, null, 2),
  }, tier);
}

// ─── chat creation (host) ───

/**
 * Create the chat folder tree in the host's own approot and return the
 * registry record. Approot writes ride the base tier; the share tier is only
 * needed later, for the invite link.
 */
export async function createChatFolder(name: string, me: AuthorAttribution): Promise<ChatRecord> {
  const chatId = ulid();
  const createdAt = Date.now();
  const descriptor: ChatDescriptor = { v: 1, id: chatId, name, createdAt, host: me };

  // Path-based PUT auto-creates chats/<id>/ (and the approot itself) — the
  // same multi-level auto-create the private feed's files/<id>/<name>
  // uploads have always relied on.
  await putJson(APPROOT, `${CHATS_FOLDER}/${chatId}/chat.json`, descriptor, 'base');

  const folderRes = await graphFetch(
    `${itemByPathUrl(APPROOT, `${CHATS_FOLDER}/${chatId}`)}?$select=id,parentReference`,
  );
  const folderItem = await folderRes.json();
  const driveId = folderItem.parentReference?.driveId as string | undefined;
  if (!driveId || !folderItem.id) throw new Error('Chat folder creation incomplete');

  // drops/ must exist up front — it is the delta target. Children are
  // created against the folder's item id: the path-addressed form
  // (…approot:/chats/<id>:/children) is rejected with 400 invalidRequest
  // by consumer OneDrive.
  let dropsItemId: string | undefined;
  for (const folder of ['drops', 'members', 'files']) {
    try {
      const res = await graphFetch(`${GRAPH_BASE}/me/drive/items/${folderItem.id}/children`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: folder, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
      });
      const created = await res.json();
      if (folder === 'drops') dropsItemId = created.id as string | undefined;
    } catch (err) {
      // 409 nameAlreadyExists is fine (retry after a partial create)
      if (!(err instanceof GraphHttpError && err.status === 409)) throw err;
    }
  }
  if (!dropsItemId) {
    // The drops/ folder pre-existed (409 above) — resolve its id.
    const dropsRes = await graphFetch(
      `${itemByPathUrl(APPROOT, `${CHATS_FOLDER}/${chatId}/drops`)}?$select=id`,
    );
    dropsItemId = (await dropsRes.json()).id as string | undefined;
  }
  if (!dropsItemId) throw new Error('Chat folder creation incomplete');

  const record: ChatRecord = {
    id: chatId,
    name,
    role: 'host',
    driveId,
    itemId: folderItem.id as string,
    dropsItemId,
    host: me,
    joinedAt: createdAt,
    state: 'active',
  };

  await putMemberSelf(record, { v: 1, id: me.id, name: me.name, joinedAt: createdAt, updatedAt: createdAt });
  return record;
}

/**
 * The chat's descriptor as OneDrive currently holds it — the one place a
 * chat's name lives, so every device (host's or guest's) reads it back from
 * here. Null when the body is not a valid descriptor for this chat.
 */
export async function fetchChatDescriptor(
  chat: { id: string; driveId: string; itemId: string; role: 'host' | 'guest' },
): Promise<ChatDescriptor | null> {
  const tier = chat.role === 'host' ? 'base' : 'share';
  const res = await graphFetch(contentUrl(chatRef(chat), 'chat.json'), undefined, tier);
  const descriptor = validateChatDescriptor(await res.json());
  return descriptor && descriptor.id === chat.id ? descriptor : null;
}

/** Host: rewrite the descriptor in the own approot (base tier). */
export function putChatDescriptor(descriptor: ChatDescriptor): Promise<void> {
  return putJson(APPROOT, `${CHATS_FOLDER}/${descriptor.id}/chat.json`, descriptor, 'base');
}

/** Host: delete the whole chat folder — ends the chat for everyone. */
export async function deleteChatFolder(chatId: string): Promise<void> {
  try {
    await graphFetch(itemByPathUrl(APPROOT, `${CHATS_FOLDER}/${chatId}`), { method: 'DELETE' });
  } catch (err) {
    if (isGoneError(err)) return;
    throw err;
  }
}

/**
 * Whether the account's own OneDrive holds a chat's folder: whether it hosts
 * the chat. As with hasJoinedPointer, only a 404 says no.
 */
export async function hasHostedChat(chatId: string): Promise<boolean> {
  try {
    await graphFetch(`${itemByPathUrl(APPROOT, `${CHATS_FOLDER}/${chatId}`)}?$select=id`);
    return true;
  } catch (err) {
    if (isGoneError(err)) return false;
    throw err;
  }
}

// ─── invite links ───

export interface InviteLink {
  permissionId: string;
  webUrl: string;
}

/** Host: mint an edit sharing link on the chat folder (share tier). */
export async function createInviteLink(chat: { driveId: string; itemId: string }): Promise<InviteLink> {
  const res = await graphFetch(`${GRAPH_BASE}/drives/${chat.driveId}/items/${chat.itemId}/createLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'edit' }),
  }, 'share');
  const data = await res.json();
  const webUrl = data.link?.webUrl as string | undefined;
  const permissionId = data.id as string | undefined;
  if (!webUrl || !permissionId) throw new Error('createLink returned no link');
  return { permissionId, webUrl };
}

/** 'u!' + unpadded base64url — the /shares/{id} sharing-token encoding. */
export function encodeShareUrl(url: string): string {
  const base64 = btoa(String.fromCharCode(...new TextEncoder().encode(url)));
  return 'u!' + base64.replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');
}

/**
 * Strict shape check for a sharing token before it goes anywhere near a URL:
 * 'u!' + unpadded base64url only. Everything a #join= link carries must pass
 * this — the alphabet has no '=', '/' or '?', so a token can neither confuse
 * MSAL's redirect detection nor steer the /shares/{token} Graph path.
 */
export function isValidShareToken(token: string): boolean {
  return /^u![A-Za-z0-9_-]+$/.test(token) && token.length <= 4096;
}

// ─── joining (guest) ───

export interface SharedChatResolution {
  driveId: string;
  itemId: string;
  dropsItemId: string;
  descriptor: ChatDescriptor;
}

/**
 * Redeem a sharing token (durable access grant) and resolve the chat behind
 * it. Throws GraphHttpError for dead/rotated links; returns null when the
 * folder is reachable but is not a Milkbox chat.
 */
export async function resolveSharedChat(shareToken: string): Promise<SharedChatResolution | null> {
  if (!isValidShareToken(shareToken)) {
    throw new GraphHttpError(400, 'shares', 'Malformed sharing token');
  }
  const res = await graphFetch(`${GRAPH_BASE}/shares/${shareToken}/driveItem?$select=id,name,parentReference`, {
    headers: { Prefer: 'redeemSharingLink' },
  }, 'share');
  const item = await res.json();
  const driveId = item.parentReference?.driveId as string | undefined;
  const itemId = item.id as string | undefined;
  if (!driveId || !itemId) return null;

  const ref = chatRef({ driveId, itemId });
  let descriptor: ChatDescriptor | null;
  try {
    const bodyRes = await graphFetch(contentUrl(ref, 'chat.json'), undefined, 'share');
    descriptor = validateChatDescriptor(await bodyRes.json());
  } catch (err) {
    if (isGoneError(err)) return null; // shared folder, but not a chat
    throw err;
  }
  if (!descriptor) return null;

  const dropsRes = await graphFetch(`${itemByPathUrl(ref, 'drops')}?$select=id`, undefined, 'share');
  const dropsItem = await dropsRes.json();
  if (!dropsItem.id) return null;

  return { driveId, itemId, dropsItemId: dropsItem.id as string, descriptor };
}

// ─── member registry ───

export async function putMemberSelf(
  chat: { driveId: string; itemId: string; role?: 'host' | 'guest' },
  member: ChatMember,
): Promise<void> {
  await putJson(chatRef(chat), `members/${member.id}.json`, member, 'share');
}

export async function deleteMemberFile(chat: { driveId: string; itemId: string }, memberId: string): Promise<void> {
  try {
    await graphFetch(itemByPathUrl(chatRef(chat), `members/${memberId}.json`), { method: 'DELETE' }, 'share');
  } catch (err) {
    if (isGoneError(err)) return;
    throw err;
  }
}

export async function listMembers(chat: { driveId: string; itemId: string }): Promise<ChatMember[]> {
  const items = await listChildren(chatRef(chat), 'members', 'id,name,file,@microsoft.graph.downloadUrl', 'share');
  if (!items) return [];
  const files = items.filter(item => item.file && item.name?.endsWith('.json'));
  const members = await mapLimited(files, 4, async item => {
    try {
      return validateChatMember(await downloadJson(item, chat.driveId, 'share'));
    } catch {
      return null; // one unreadable member file must not hide the roster
    }
  });
  return members
    .filter((member): member is ChatMember => member !== null)
    .sort((a, b) => a.joinedAt - b.joinedAt);
}

// ─── permissions (host moderation) ───

export interface ChatPermission {
  id: string;
  isLink: boolean;
  roles: string[];
  /** Display names of individual grantees (link grantees included, when exposed). */
  granteeNames: string[];
  granteeIds: string[];
}

/**
 * Who can open the chat, as its host is told: all of it, or an error. A
 * member missing from a list cut short would pass for one with no access.
 */
export async function listChatPermissions(chat: { driveId: string; itemId: string }): Promise<ChatPermission[]> {
  const listed: Array<Record<string, unknown>> = [];
  let url = `${GRAPH_BASE}/drives/${chat.driveId}/items/${chat.itemId}/permissions`;
  while (url) {
    const res = await graphFetch(url, undefined, 'share');
    const data: { value?: Array<Record<string, unknown>>; '@odata.nextLink'?: string } = await res.json();
    if (!Array.isArray(data.value)) throw new Error('OneDrive returned an unexpected permissions page');
    listed.push(...data.value);
    url = data['@odata.nextLink'] || '';
  }
  return listed.map(raw => {
    const identities: Array<{ user?: { id?: string; displayName?: string } }> = [];
    const v2 = raw.grantedToIdentitiesV2;
    if (Array.isArray(v2)) identities.push(...(v2 as typeof identities));
    const single = raw.grantedToV2 as { user?: { id?: string; displayName?: string } } | undefined;
    if (single) identities.push(single);
    return {
      id: String(raw.id ?? ''),
      isLink: raw.link !== undefined && raw.link !== null,
      roles: Array.isArray(raw.roles) ? (raw.roles as string[]) : [],
      granteeNames: identities.map(i => i.user?.displayName || '').filter(Boolean),
      granteeIds: identities.map(i => i.user?.id || '').filter(Boolean),
    };
  }).filter(p => p.id);
}

/** A member's own grant on the chat: deleting it removes them. Undefined when they have none, or only a link's. */
export function directGrant(permissions: ChatPermission[], memberId: string): ChatPermission | undefined {
  return permissions.find(permission => !permission.isLink && permission.granteeIds.includes(memberId));
}

export async function deleteChatPermission(chat: { driveId: string; itemId: string }, permissionId: string): Promise<void> {
  try {
    await graphFetch(`${GRAPH_BASE}/drives/${chat.driveId}/items/${chat.itemId}/permissions/${permissionId}`, {
      method: 'DELETE',
    }, 'share');
  } catch (err) {
    if (isGoneError(err)) return;
    throw err;
  }
}

// ─── roaming pointers (member's own approot) ───

export async function putJoinedPointer(pointer: JoinedChatPointer): Promise<void> {
  await putJson(APPROOT, `${JOINED_FOLDER}/${pointer.chatId}.json`, pointer, 'base');
}

export async function deleteJoinedPointer(chatId: string): Promise<void> {
  try {
    await graphFetch(itemByPathUrl(APPROOT, `${JOINED_FOLDER}/${chatId}.json`), { method: 'DELETE' });
  } catch (err) {
    if (isGoneError(err)) return;
    throw err;
  }
}

/**
 * Whether the account's pointer for a chat is on OneDrive now: one small GET
 * by path, base tier. Present means named in the folder, as it does to
 * listJoinedPointers: a pointer that cannot be read is still the account
 * saying it is in the chat. Anything short of an answer rejects, so a
 * request that failed is never taken for "no pointer".
 */
export async function hasJoinedPointer(chatId: string): Promise<boolean> {
  try {
    await graphFetch(`${itemByPathUrl(APPROOT, `${JOINED_FOLDER}/${chatId}.json`)}?$select=id`);
    return true;
  } catch (err) {
    if (isGoneError(err)) return false;
    throw err;
  }
}

/**
 * One registry folder as OneDrive currently holds it. `ids` is every entry
 * the listing named — the complete remote registry, which reconciliation
 * compares local records against — while `pointers`/`records` carry only
 * the entries the caller did not already know, fully resolved. Keeping the
 * two apart matters: an entry that cannot be read is still present remotely
 * and must never read as a removal.
 *
 * A listing that resolves is a whole answer: the caller records the registry
 * as reconciled on the strength of it (see hydrateChatRegistry) and does not
 * list again until a folder changes. So the only entries it may leave out
 * are those unreadable in themselves (see isEntryUnreadable). An entry whose
 * read merely failed rejects the listing instead, and so does a page of the
 * listing that failed, "gone" for any page after the first included (see
 * listChildren).
 */
export interface JoinedPointerListing {
  ids: Set<string>;
  pointers: JoinedChatPointer[];
}

/**
 * Whether a failed read of one registry entry says something about the entry:
 * an answer that would be the same on the next try (a chat folder with no
 * chat.json, a pointer deleted since it was listed). Such an entry is
 * skipped, or it would fail the listing on every poll tick.
 *
 * Anything else (a throttle, a server error, a timeout, a dropped connection)
 * says nothing about the entry and has to fail the listing. Skipped, the
 * entry would be missing from a listing its caller goes on to record as
 * complete, and the chat would not turn up on this device until its folder
 * next changed.
 */
function isEntryUnreadable(err: unknown): boolean {
  if (!(err instanceof GraphHttpError || err instanceof DownloadError)) return false;
  // 408 and 429 are 4xx in number only: "ask again", not a verdict on the entry.
  return err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;
}

export async function listJoinedPointers(skipChatIds?: ReadonlySet<string>): Promise<JoinedPointerListing> {
  const ids = new Set<string>();
  const pointers: JoinedChatPointer[] = [];
  const items = await listChildren(APPROOT, JOINED_FOLDER, 'id,name,file,@microsoft.graph.downloadUrl', 'base');
  if (!items) return { ids, pointers }; // folder never created — no joined chats
  const unknown: Array<{ item: GraphChildItem; chatId: string }> = [];
  for (const item of items) {
    if (!item.file || !item.name?.endsWith('.json')) continue;
    // Pointer files are named <chatId>.json — chats the caller already knows
    // need no download, keeping recurring hydration to the one listing GET.
    const chatId = item.name.slice(0, -5);
    ids.add(chatId);
    if (!skipChatIds?.has(chatId)) unknown.push({ item, chatId });
  }
  const resolved = await mapLimited(unknown, 4, async ({ item, chatId }) => {
    try {
      const pointer = validateJoinedPointer(await downloadJson(item, undefined, 'base'));
      return pointer && pointer.chatId === chatId ? pointer : null;
    } catch (err) {
      if (!isEntryUnreadable(err)) throw err;
      return null; // unreadable pointer — it stays in ids, so it is not a removal
    }
  });
  for (const pointer of resolved) if (pointer) pointers.push(pointer);
  return { ids, pointers };
}

export interface HostChatListing {
  ids: Set<string>;
  records: ChatRecord[];
}

/**
 * The cTags of the two registry folders, one tiny GET each — the cheap
 * "did the registry change?" probe the poll tick runs before paying for a
 * listing. A folder that does not exist yet reports the 'missing' sentinel
 * so its later creation still reads as a change.
 */
export interface RegistryCTags {
  hosted: string;
  joined: string;
}

export const REGISTRY_FOLDER_MISSING = 'missing';

async function folderCTag(path: string): Promise<string> {
  try {
    const res = await graphFetch(`${itemByPathUrl(APPROOT, path)}?$select=cTag`);
    const data = await res.json();
    return typeof data.cTag === 'string' && data.cTag ? data.cTag : `unknown:${Date.now()}`;
  } catch (err) {
    if (isGoneError(err)) return REGISTRY_FOLDER_MISSING;
    throw err;
  }
}

export async function getRegistryCTags(): Promise<RegistryCTags> {
  const [hosted, joined] = await Promise.all([folderCTag(CHATS_FOLDER), folderCTag(JOINED_FOLDER)]);
  return { hosted, joined };
}

/**
 * Rediscover chats this account hosts by listing approot:/chats — rebuilds
 * the registry on a fresh device and, on the recurring hydration passes,
 * picks up chats created on other devices while this one was running.
 */
export async function listHostChats(me: AuthorAttribution, skipChatIds?: ReadonlySet<string>): Promise<HostChatListing> {
  const ids = new Set<string>();
  const records: ChatRecord[] = [];
  const items = await listChildren(APPROOT, CHATS_FOLDER, 'id,name,folder,parentReference', 'base');
  if (!items) return { ids, records }; // folder never created — no hosted chats
  const unknown: Array<GraphChildItem & { name: string }> = [];
  for (const item of items) {
    if (!item.folder || !item.name) continue;
    // Folders are named by chat id — chats the caller already knows need no
    // descriptor/drops reads, keeping recurring hydration to the listing GET.
    ids.add(item.name);
    if (!skipChatIds?.has(item.name)) unknown.push({ ...item, name: item.name });
  }
  const resolved = await mapLimited(unknown, 3, async (item): Promise<ChatRecord | null> => {
    try {
      // The descriptor and the drops folder id are independent — ask for both at once.
      const [descriptor, dropsItem] = await Promise.all([
        graphFetch(contentUrl(APPROOT, `${CHATS_FOLDER}/${item.name}/chat.json`))
          // graphFetch has already read the body, so what fails here is a
          // body that is not JSON: this folder's own problem, like any
          // other descriptor that fails validation.
          .then(res => res.json().catch(() => undefined))
          .then(validateChatDescriptor),
        graphFetch(`${itemByPathUrl(APPROOT, `${CHATS_FOLDER}/${item.name}/drops`)}?$select=id`)
          .then(res => res.json() as Promise<{ id?: string }>),
      ]);
      const driveId = item.parentReference?.driveId;
      if (!descriptor || descriptor.id !== item.name || !driveId || !dropsItem.id) return null;
      return {
        id: descriptor.id,
        name: descriptor.name,
        role: 'host',
        driveId,
        itemId: item.id,
        dropsItemId: dropsItem.id,
        host: me,
        joinedAt: descriptor.createdAt,
        state: 'active',
      };
    } catch (err) {
      if (!isEntryUnreadable(err)) throw err;
      return null; // a chat folder we can't read — it stays in ids, so it is not a removal
    }
  });
  for (const record of resolved) if (record) records.push(record);
  return { ids, records };
}

// ─── sync: delta with listing fallback ───

/**
 * Full reconcile of a chat's drops via a plain children listing — the
 * fallback when cross-drive delta is refused. Downloads bodies only for new
 * ids or changed eTags; everything known locally but absent remotely is a
 * removal. Chats are small (a page or two), so this stays cheap.
 */
export async function listChatDrops(
  scope: ChatScope,
  known: ReadonlyMap<string, string | undefined>,
  opts: Pick<DeltaOptions, 'signal' | 'stats'> = {},
): Promise<DeltaResult> {
  const { signal, stats } = opts;
  let url = `${GRAPH_BASE}/drives/${scope.driveId}/items/${scope.dropsItemId}/children?$select=id,name,file,eTag,@microsoft.graph.downloadUrl`;
  const upserts: DropRecord[] = [];
  const seen = new Set<string>();

  while (url) {
    const res = await graphFetch(url, { signal, timeoutMs: PAGE_TIMEOUT_MS }, 'share');
    const data: { value: GraphChildItem[]; '@odata.nextLink'?: string } = await res.json();
    if (stats) stats.pages++;
    const changed: Array<{ item: GraphChildItem; id: string }> = [];
    for (const item of data.value) {
      const name = item.name || '';
      if (!item.file || !name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      seen.add(id);
      if (stats) stats.enumerated++;
      if (known.has(id) && known.get(id) === item.eTag) {
        if (stats) stats.skipped++;
        continue;
      }
      changed.push({ item, id });
    }
    const records = await mapLimited(changed, 6, async ({ item, id }) => {
      const parsed = await downloadJson(item, scope.driveId, 'share', { signal, stats });
      if (stats) stats.downloaded++;
      const meta = validateDropMeta(parsed, { expectedId: id, requireAuthor: true });
      if (!meta) {
        console.debug('[Sync] Discarding malformed drop JSON: %s', item.name);
        if (stats) stats.malformed++;
        return null;
      }
      return { meta, eTag: item.eTag };
    }, signal);
    for (const record of records) if (record) upserts.push(record);
    url = data['@odata.nextLink'] || '';
  }

  const removals = [...known.keys()].filter(id => !seen.has(id));
  // NOT a fullResync: unchanged known drops are deliberately absent from
  // upserts (their bodies were never downloaded), so a scope-replacing
  // reconcile would wipe them. upserts + removals reconcile exactly.
  return { upserts, removals, fullResync: false, seenIds: seen };
}

/**
 * One chat sync pass: delta when the drive supports it, silently learning
 * the listing fallback when it doesn't. Returns the strategy that worked so
 * the caller can persist it on the chat record.
 */
export async function runChatSync(
  scope: ChatScope,
  strategy: 'delta' | 'listing' | undefined,
  known: ReadonlyMap<string, string | undefined>,
  opts: DeltaOptions = {},
): Promise<{ result: DeltaResult; strategy: 'delta' | 'listing' }> {
  if (strategy !== 'listing') {
    try {
      return { result: await runDelta(scope, { ...opts, known }), strategy: 'delta' };
    } catch (err) {
      if (!isDeltaUnsupportedError(err)) throw err;
      console.debug('[Sync] Delta unsupported for chat %s — falling back to children listing', scope.chatId);
    }
  }
  return { result: await listChatDrops(scope, known, opts), strategy: 'listing' };
}
