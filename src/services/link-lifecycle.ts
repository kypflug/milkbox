/**
 * Short links follow their drops (docs/SHORT_LINKS_SPEC.md, "Lifecycle"):
 *
 * - The user edits a linked drop here: its links get the new address or text
 *   once the edit is in OneDrive. Only their own edits do: one a sync pass
 *   brings was made on another device, which sends it, or by someone else.
 * - A drop is deleted, wherever that happened: its links are revoked.
 * - A chat is left, deleted, or lost: so are the user's links to drops in it.
 * - The user removes someone from a chat they host: that member's files lose
 *   their "anyone" links, which the member can't reach to remove any more.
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

import { hasHostedChat, hasJoinedPointer } from './chats';
import { getChat, getOutbox, getScopeDropIds, getScopeDrops } from './db';
import { appFolderCreatedAt, GraphHttpError, hasDropJson, isThrottleError, readDropJson, readFeedCTag } from './graph';
import { deferLinkOp, finishLinkOp, getLinkOps, queueLinkOp, type LinkOp } from './link-outbox';
import { removeAnyoneLinks } from './link-sharing';
import { changeLinkContent, getLinks, isLive, linksForDrop, listedSince, onLinksChange, refreshLinks, revokeLink, sameLink } from './links';
import { LinksHttpError, shortUrlLabel, type ShortLink } from './links-api';
import { getProRecord } from './pro';
import * as coordinator from './sync-coordinator';
import { validateDropMeta } from './validate-drop';
import { showToast } from '../components/toast';
import type { DropMeta } from '../types';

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
type MemberFilesOp = Extract<LinkOp, { op: 'member-files' }>;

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

/** The user's edit of a drop is queued (sync-coordinator's enqueueEdit): its links are to have what it says. */
export async function noteDropEdited(scopeId: string, meta: DropMeta): Promise<void> {
  const kind = meta.kind === 'link' ? 'url' : meta.kind;
  if (kind !== 'url' && kind !== 'text') return;
  const value = kind === 'url' ? meta.url : meta.text;
  if (!value || !(await getProRecord())?.status.pro) return;
  await queueLinkOp({ op: 'edit', scopeId, dropId: meta.id, kind, value });
  schedule();
}

/** The user removed someone from a chat they host. Never throws: they're removed, whatever becomes of this. */
export async function noteMemberRemoved(chatId: string, memberId: string): Promise<void> {
  try {
    await queueLinkOp({ op: 'member-files', chatId, memberId });
    schedule(0);
  } catch (err) {
    console.debug('[Links] Could not queue a removed member’s files:', err instanceof Error ? err.message : err);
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
      const done = op.op === 'edit' ? await sendEdit(op) : await clearMemberFiles(op);
      if (done) await finishLinkOp(op);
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
 * has been edited since, and whoever did that sends theirs. Resolves false
 * to wait: for the edit to be sent, for Pro to be reconnected, or for a list
 * newer than the edit to say whether the drop has links at all.
 */
async function sendEdit(op: EditOp): Promise<boolean> {
  const record = await getProRecord();
  // Frozen: after Pro ends, links stay as they are.
  if (!record?.status.pro) return true;
  if (record.consentLost) return false;
  if ((await getOutbox()).some(queued => queued.id === op.dropId)) return false;
  const links = (await linksForDrop(op.scopeId, op.dropId)).filter(link => isLive(link) && link.kind === op.kind);
  if (!links.length) return listedSince(op.enqueuedAt);
  const scope = await coordinator.resolveScope(op.scopeId);
  if (!scope) return true;
  const raw = await readDropJson(scope, op.dropId);
  const held = raw === null ? null : validateDropMeta(raw, { expectedId: op.dropId, requireAuthor: scope.kind === 'chat' });
  if (!held || (op.kind === 'url' ? held.url : held.text) !== op.value) return true;
  for (const link of links) await sendTo(link, op);
  return true;
}

async function sendTo(link: ShortLink, op: EditOp): Promise<void> {
  const content = op.kind === 'url' ? { url: op.value } : { text: op.value };
  try {
    try {
      await changeLinkContent(link, content);
    } catch (err) {
      if (!(err instanceof LinksHttpError && err.code === 'link-changed')) throw err;
      // Who can open it was changed on another device, say: on top of that, then.
      await refreshLinks();
      const now = (await linksForDrop(op.scopeId, op.dropId)).find(other => sameLink(other, link));
      if (now) await changeLinkContent(now, content);
    }
  } catch (err) {
    if (!(err instanceof LinksHttpError)) throw err;
    switch (err.code) {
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

/** Take the "anyone" links off a removed member's files. Starting over after a failure finds the ones done already bare. */
async function clearMemberFiles(op: MemberFilesOp): Promise<boolean> {
  const chat = await getChat(op.chatId);
  // Deleted since, and the files with it.
  if (!chat || chat.role !== 'host') return true;
  const scopeId = `chat:${op.chatId}`;
  for (const { meta } of await getScopeDrops(scopeId)) {
    if (meta.author?.id === op.memberId && meta.file) await removeAnyoneLinks(scopeId, meta.file.path);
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
 * it. Never throws, and stops waiting after a while: leaving mustn't depend
 * on it. What's left is found later, as links to a chat that's gone.
 */
export async function endLinksIn(scopeId: string): Promise<void> {
  const work = (async () => {
    const record = await getProRecord();
    if (!record || record.consentLost || !navigator.onLine) return;
    await refreshLinks();
    for (const link of await getLinks()) if (link.scopeId === scopeId) await revokeLink(link);
  })().catch(err => console.debug('[Links] Could not end a chat’s links yet:', err instanceof Error ? err.message : err));
  await Promise.race([work, new Promise(resolve => setTimeout(resolve, LEAVE_WAIT_MS))]);
}
