/**
 * Short links follow their drops (docs/SHORT_LINKS_SPEC.md, "Lifecycle"):
 *
 * - The user edits a linked drop here: its links get the new address or text
 *   once the edit is in OneDrive. Only their own edits do: one a sync pass
 *   brings was made on another device, which sends it, or by someone else.
 * - A drop is deleted, wherever that happened: its links are revoked.
 * - A chat is left, deleted, or lost: so are the user's links to drops in it.
 * - The user removes someone from a chat they host, or resets its invite
 *   link: the files of whoever that cuts off lose their "anyone" links, which
 *   they can't reach to remove any more.
 *
 * Deletions aren't queued. The links mb.direct lists are compared with the
 * drops held here, and a drop that's missing is looked for in OneDrive
 * before its links go: a revoke can't be undone, and a drop can be missing
 * here for other reasons (a device still on its first sync, or behind). So a
 * deletion nobody saw, or a revoke that failed, is caught the next time
 * anything changes. One thing is let be: if the whole Apps/Milkbox folder
 * was deleted since a link was made, its drop's absence says nothing about
 * it, and the link stays.
 *
 * Like links.ts, this asks mb.direct for nothing unless Pro was turned on.
 */

import { directGrant, hasHostedChat, hasJoinedPointer, listChatDrops, listChatPermissions } from './chats';
import { getChat, getOutbox, getScopeDropIds, getScopeDrops } from './db';
import { appFolderCreatedAt, GraphHttpError, hasDropJson, isGoneError, isThrottleError, readDropJson, readFeedCTag } from './graph';
import { deferLinkOp, finishLinkOp, getLinkOps, linkOpRow, queueEndLinks, type LinkOp } from './link-outbox';
import { removeAnyoneLinks } from './link-sharing';
import { changeLinkContent, getLinks, isLive, linksForDrop, listedSince, onLinksChange, refreshLinks, revokeLink } from './links';
import { LinksHttpError, shortUrlLabel, type ShortLink } from './links-api';
import { getProRecord } from './pro';
import * as coordinator from './sync-coordinator';
import { validateDropMeta } from './validate-drop';
import { showToast } from '../components/toast';
import type { ChatRecord, DropMeta } from '../types';

const LOCK = 'milkbox:link-lifecycle';
/** A sync says "something changed" many times over: one look after it settles. */
const SETTLE_MS = 1_500;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_CAP_MS = 30 * 60_000;
/** A missing drop that OneDrive still has isn't looked for again this soon. */
const FOUND_FOR_MS = 30 * 60_000;
/**
 * OneDrive can say "not there" of something just made. A drop this page has
 * never held isn't taken for deleted until its link is this old; by then it
 * has been in OneDrive at least as long.
 */
const NEW_LINK_MS = 10 * 60_000;
/**
 * A chat this device doesn't know may be one just joined on another, whose
 * record of it is still on its way: a link this new isn't judged by it.
 */
const CHAT_GRACE_MS = 24 * 60 * 60_000;
/** How long leaving a chat waits for its links to end. */
const LEAVE_WAIT_MS = 20_000;

type EditOp = Extract<LinkOp, { op: 'edit' }>;
type CutOffOp = Extract<LinkOp, { op: 'member-files' | 'reset-files' }>;
type EndLinksOp = Extract<LinkOp, { op: 'end-links' }>;

// ─── when ───

let timer: ReturnType<typeof setTimeout> | undefined;
let due = Infinity;
let running = false;
let again = false;

function schedule(delay = SETTLE_MS): void {
  const at = Date.now() + delay;
  if (timer !== undefined && due <= at) return;
  clearTimeout(timer);
  due = at;
  timer = setTimeout(() => {
    timer = undefined;
    due = Infinity;
    void run();
  }, delay);
}

async function run(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    // One tab at a time; without Web Locks two may do the same work twice, which does no harm.
    if (navigator.locks) await navigator.locks.request(LOCK, catchUp);
    else await catchUp();
  } catch (err) {
    // Looked at again on the next change, refresh or launch.
    console.debug('[Links] Keeping links with their drops failed; will retry:', err instanceof Error ? err.message : err);
  } finally {
    running = false;
    if (again) {
      again = false;
      schedule();
    }
  }
}

async function catchUp(): Promise<void> {
  if (coordinator.isThrottled()) {
    schedule(coordinator.throttledForMs());
    return;
  }
  await settleOps();
  await endOrphans();
}

/** Once, at launch. */
export function startLinkLifecycle(): void {
  coordinator.onCoordinatorEvent(event => {
    if (event.type === 'feed-updated' || event.type === 'sync-complete' || event.type === 'chats-changed') schedule();
  });
  onLinksChange(() => schedule());
  window.addEventListener('online', () => schedule());
  schedule();
}

// ─── what's queued ───

/**
 * What the user's edit of a drop asks for its links: that they have what it
 * says. The rows to store with the edit itself (sync-coordinator's
 * enqueueEdit), so that neither is ever there without the other.
 */
export async function editFollowUp(scopeId: string, meta: DropMeta): Promise<Array<[string, unknown]>> {
  const kind = meta.kind === 'link' ? 'url' : meta.kind;
  if (kind !== 'url' && kind !== 'text') return [];
  const value = kind === 'url' ? meta.url : meta.text;
  if (!value || !(await getProRecord())?.status.pro) return [];
  return [linkOpRow({ op: 'edit', scopeId, dropId: meta.id, kind, value })];
}

/** Do what an op asks. Resolves false to leave it queued for the next look. */
function settle(op: LinkOp): Promise<boolean> {
  switch (op.op) {
    case 'edit':
      return sendEdit(op);
    case 'member-files':
    case 'reset-files':
      return clearCutOffFiles(op);
    case 'end-links':
      return endOwed(op);
  }
}

async function settleOps(): Promise<void> {
  let next = Infinity;
  for (const op of await getLinkOps()) {
    if (op.nextAt > Date.now()) {
      next = Math.min(next, op.nextAt);
      continue;
    }
    try {
      if (await settle(op)) await finishLinkOp(op);
    } catch (err) {
      coordinator.noteThrottle(err);
      const asked = err instanceof GraphHttpError && isThrottleError(err) ? (err.retryAfterSeconds ?? 0) * 1000 : 0;
      const nextAt = Date.now() + Math.max(asked, Math.min(BACKOFF_BASE_MS * 2 ** op.attempts, BACKOFF_CAP_MS));
      await deferLinkOp(op, nextAt);
      next = Math.min(next, nextAt);
      console.debug('[Links] A queued %s failed; will retry:', op.op, err instanceof Error ? err.message : err);
    }
  }
  if (next < Infinity) schedule(Math.max(0, next - Date.now()));
}

/**
 * Give a drop's links what the user's edit says, if that edit is what
 * OneDrive holds now. If it isn't, it was refused or discarded, or the drop
 * has been edited since, and whoever did that sends theirs. Which links it
 * has comes from a list newer than the edit: an older one may lack a link
 * made on another device. Resolves false to wait for the edit to be sent,
 * for Pro to be reconnected, or for a connection.
 */
async function sendEdit(op: EditOp): Promise<boolean> {
  const record = await getProRecord();
  // Frozen: after Pro ends, links stay as they are.
  if (!record?.status.pro) return true;
  if (record.consentLost) return false;
  if ((await getOutbox()).some(queued => queued.id === op.dropId)) return false;
  if (!listedSince(op.enqueuedAt)) {
    if (!navigator.onLine) return false;
    await refreshLinks();
    if (!listedSince(op.enqueuedAt)) throw new Error('No list of links from after the edit yet');
  }
  const links = (await linksForDrop(op.scopeId, op.dropId)).filter(link => isLive(link) && link.kind === op.kind);
  if (!links.length) return true;
  const scope = await coordinator.resolveScope(op.scopeId);
  if (!scope) return true;
  const raw = await readDropJson(scope, op.dropId);
  const held = raw === null ? null : validateDropMeta(raw, { expectedId: op.dropId, requireAuthor: scope.kind === 'chat' });
  if (!held || (op.kind === 'url' ? held.url : held.text) !== op.value) return true;
  for (const link of links) await sendTo(link, op);
  return true;
}

async function sendTo(link: ShortLink, op: EditOp): Promise<void> {
  try {
    await changeLinkContent(link, op.kind === 'url' ? { url: op.value } : { text: op.value });
  } catch (err) {
    if (!(err instanceof LinksHttpError)) throw err;
    switch (err.code) {
      // Changed on another device: who can open it, or what it holds, for an
      // edit newer than this one. So the op stays, and starts over from what
      // OneDrive holds by then.
      case 'link-changed':
        await refreshLinks();
        throw err;
      // It can't be changed any more, and the next refresh shows why.
      case 'not-found':
      case 'link-disabled':
      case 'link-expired':
      case 'link-frozen':
        void refreshLinks();
        return;
      // An address mb.direct won't link to: the drop has it, the link can't.
      case 'bad-url':
      case 'self-link':
      case 'bad-text':
        showToast(
          `${shortUrlLabel(link)} can’t use this drop’s new ${op.kind === 'url' ? 'address' : 'text'}, so it still has the old one.`,
          'error',
        );
        return;
      default:
        throw err;
    }
  }
}

/**
 * Whose files a removal or a reset has left to be cleared, or null if it
 * never happened: it didn't say whether it went through, and what it was to
 * delete is still there.
 *
 * A reset is judged by who is left. Some members may have a grant of their
 * own, which outlasts the link they joined with, and some may have joined
 * again with the new one. Anyone OneDrive doesn't name as having access is
 * taken to have none.
 */
async function cutOffBy(op: CutOffOp, chat: ChatRecord): Promise<((authorId: string) => boolean) | null> {
  if (op.op === 'member-files') {
    if (!op.removed && directGrant(await listChatPermissions(chat), op.memberId)) return null;
    return id => id === op.memberId;
  }
  const permissions = await listChatPermissions(chat);
  if (!op.reset && permissions.some(permission => op.links.includes(permission.id))) return null;
  const left = permissions.filter(permission => !op.links.includes(permission.id));
  const inIt = new Set([chat.host.id, ...left.flatMap(permission => permission.granteeIds)]);
  return id => !inIt.has(id);
}

/**
 * Take the "anyone" links off the files of whoever a removal or a reset cut
 * off, found in OneDrive as well as here: they may have sent one since this
 * device last synced, and once they're out they can't send another. Starting
 * over after a failure finds the ones done already bare.
 */
async function clearCutOffFiles(op: CutOffOp): Promise<boolean> {
  const chat = await getChat(op.chatId);
  // Deleted since, and the files with it.
  if (!chat || chat.role !== 'host') return true;
  const scopeId = `chat:${op.chatId}`;
  const scope = await coordinator.resolveScope(scopeId);
  if (scope?.kind !== 'chat') return true;
  try {
    const isCutOff = await cutOffBy(op, chat);
    if (!isCutOff) return true;
    const held = await getScopeDrops(scopeId);
    const { upserts } = await listChatDrops(scope, new Map(held.map(drop => [drop.meta.id, drop.eTag])));
    const paths = new Set<string>();
    // Theirs by either version of a drop: anyone in the chat could have rewritten it.
    for (const { meta } of [...held, ...upserts]) if (meta.author && isCutOff(meta.author.id) && meta.file) paths.add(meta.file.path);
    for (const path of paths) await removeAnyoneLinks(scopeId, path);
  } catch (err) {
    // Deleted in OneDrive. One drop going while it was read isn't that.
    if (isGoneError(err) && !(await hasHostedChat(op.chatId))) return true;
    throw err;
  }
  return true;
}

/** Revoke the links the user had in a chat they've left or deleted: those ones, and none made since they came back. */
async function endOwed(op: EndLinksOp): Promise<boolean> {
  const record = await getProRecord();
  if (!record) return true;
  if (record.consentLost || !navigator.onLine) return false;
  for (const link of op.links) {
    try {
      // Again, after a failure, for any that were: that does no harm.
      await revokeLink(link);
    } catch (err) {
      // Erased since ("Delete all my links"): as good as revoked.
      if (!(err instanceof LinksHttpError && err.code === 'not-found')) throw err;
    }
  }
  return true;
}

// ─── links without a drop ───

/** Drops and chats missing here that OneDrive still has, and when it said so. */
const found = new Map<string, number>();

/** Linked drops this page has held, so that one missing now was removed. */
const held = new Set<string>();

function foundLately(key: string): boolean {
  return (found.get(key) ?? 0) > Date.now() - FOUND_FOR_MS;
}

async function endOrphans(): Promise<void> {
  const record = await getProRecord();
  if (!record || record.consentLost || !navigator.onLine) return;
  const byScope = new Map<string, ShortLink[]>();
  for (const link of await getLinks()) {
    const group = byScope.get(link.scopeId);
    if (group) group.push(link);
    else byScope.set(link.scopeId, [link]);
  }
  for (const [scopeId, links] of byScope) {
    try {
      for (const link of await orphansIn(scopeId, links)) {
        await revokeLink(link);
        console.debug('[Links] Revoked a link whose drop is gone');
      }
    } catch (err) {
      // One chat that can't be reached doesn't hold up the rest.
      console.debug('[Links] Could not check the links in %s:', scopeId, err instanceof Error ? err.message : err);
      coordinator.noteThrottle(err);
      if (isThrottleError(err)) return;
    }
  }
}

/** Without the links older than the app's folder: it was deleted whole since they were made, and they stay. */
async function madeInThisFolder(links: ShortLink[]): Promise<ShortLink[]> {
  if (!links.length) return links;
  const created = await appFolderCreatedAt();
  return created === null ? [] : links.filter(link => link.createdAt > created);
}

async function orphansIn(scopeId: string, links: ShortLink[]): Promise<ShortLink[]> {
  const chat = scopeId === 'private' ? null : await getChat(scopeId.slice(5));
  if (chat === undefined || (chat?.state === 'gone' && chat.role === 'host')) return inAbsentChat(scopeId, links);
  // The host deleted it, or removed the user: several passes in a row were refused.
  if (chat?.state === 'gone') return links;
  if (chat?.state === 'needs-consent' || (await coordinator.isFirstSyncPending(scopeId))) return [];

  const here = new Set(await getScopeDropIds(scopeId));
  // One being sent isn't stored yet.
  for (const queued of await getOutbox()) here.add(queued.id);
  let missing: ShortLink[] = [];
  for (const link of links) {
    const key = `${scopeId}/${link.dropId}`;
    const settlesIn = link.createdAt + NEW_LINK_MS - Date.now();
    if (here.has(link.dropId)) {
      held.add(key);
      found.delete(key);
    } else if (!held.has(key) && settlesIn > 0) schedule(Math.min(settlesIn, NEW_LINK_MS));
    else if (!foundLately(key)) missing.push(link);
  }
  if (!chat) missing = await madeInThisFolder(missing);
  if (!missing.length) return [];

  const scope = await coordinator.resolveScope(scopeId);
  if (!scope) return [];
  const gone = new Set<string>();
  for (const dropId of new Set(missing.map(link => link.dropId))) {
    if (await hasDropJson(scope, dropId)) found.set(`${scopeId}/${dropId}`, Date.now());
    else gone.add(dropId);
  }
  // In a chat, "not there" is also what losing the chat looks like: this throws then, and nothing goes.
  if (chat && gone.size) await readFeedCTag(scope);
  return missing.filter(link => gone.has(link.dropId));
}

/** A chat that isn't here: gone only if the account neither hosts it nor has it on its list of chats joined. */
async function inAbsentChat(scopeId: string, links: ShortLink[]): Promise<ShortLink[]> {
  if (foundLately(scopeId)) return [];
  const old = await madeInThisFolder(links.filter(link => link.createdAt < Date.now() - CHAT_GRACE_MS));
  if (!old.length) return [];
  const chatId = scopeId.slice(5);
  if ((await hasJoinedPointer(chatId)) || (await hasHostedChat(chatId))) {
    found.set(scopeId, Date.now());
    return [];
  }
  return old;
}

/** How many of the user's links to a chat's drops still open, for the question before leaving or deleting it. */
export async function countLinksIn(scopeId: string): Promise<number> {
  return (await getLinks()).filter(link => link.scopeId === scopeId && isLive(link)).length;
}

/**
 * Revoke the user's links to a chat's drops: before leaving it, while a
 * guest can still remove the OneDrive sharing behind them, or after deleting
 * it. Which links is stored first, so they end even if that can't happen now
 * and the chat is joined again before it can. With `stay`, the one the
 * user's screen was drawn for, nothing is done if the chat here isn't in it
 * any more: a later stay's links aren't this leave's to end.
 *
 * Throws only if that can't be stored, with nothing revoked. It stops
 * waiting after a while: leaving mustn't depend on mb.direct.
 */
export async function endLinksIn(scopeId: string, stay?: { generation: string | undefined }): Promise<void> {
  /** Until this is done waiting, the queue leaves them to it. */
  const owe = async () => {
    const links = (await getLinks()).filter(link => link.scopeId === scopeId);
    return !links.length || (await queueEndLinks(scopeId, links, Date.now() + LEAVE_WAIT_MS, stay));
  };
  if (!(await owe())) return;
  const work = (async () => {
    const record = await getProRecord();
    if (!record || record.consentLost || !navigator.onLine) return;
    // With any made on another device since the last list.
    await refreshLinks();
    if (!(await owe())) return;
    for (const op of await getLinkOps()) {
      if (op.op === 'end-links' && op.scopeId === scopeId && (await endOwed(op))) await finishLinkOp(op);
    }
  })().catch(err => console.debug('[Links] Could not end a chat’s links yet:', err instanceof Error ? err.message : err));
  await Promise.race([work, new Promise(resolve => setTimeout(resolve, LEAVE_WAIT_MS))]);
}
