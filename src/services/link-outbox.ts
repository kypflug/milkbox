/**
 * The link outbox — durable follow-ups a short link is owed, kept until they
 * land (link-lifecycle.ts does the work):
 *
 *   edit          the user edited a linked drop here: its links get the new
 *                 address or text
 *   member-files  the user removed someone from a chat they host: that
 *                 member's files lose their "anyone" links
 *   reset-files   the user reset a chat's invite link: the same for the files
 *                 of everyone that left without access
 *   end-links     the user left or deleted a chat: the links they had in it
 *                 are revoked, even if they've joined it again by then
 *
 * Nothing else needs to be queued. A link whose drop is gone is found by
 * comparing the two, whenever that happened, and a OneDrive permission a
 * revoke couldn't remove waits on mb.direct's own list (link-sharing.ts).
 *
 * Each is stored before, or with, what makes it owed, so closing the app at
 * any point loses none. As in registry-outbox.ts, each is a settings row of
 * its own, so two tabs can't lose each other's, and an edit replaces the one
 * before it.
 */

import { getSettingsByPrefix, patchSetting, putSetting, updateScopeSetting, updateSettings } from './db';
import { isValidUlid } from './validate-drop';

const PREFIX = 'milkbox:link-op:';
/** As validate-drop.ts. */
const MAX_TEXT = 65_536;
const MAX_ID = 64;
/** A OneDrive permission's, as registry-outbox.ts has for its ids. */
const MAX_PERMISSION_ID = 256;
/** As links-api.ts. */
const LINK_CODE = /^[a-z0-9-]{3,32}$/;

interface LinkOpBase {
  /** Names this queueing of it: an edit queued over it since is another one. */
  enqueuedAt: number;
  attempts: number;
  /** Earliest time to try again. */
  nextAt: number;
}

/** Which link, for good: a custom name made again is a later one. */
export interface LinkKey {
  code: string;
  createdAt: number;
}

export type NewLinkOp =
  | { op: 'edit'; scopeId: string; dropId: string; kind: 'url' | 'text'; value: string }
  /** `removed`: whether they're known to be out of the chat. It's queued before that's asked of OneDrive. */
  | { op: 'member-files'; chatId: string; memberId: string; removed: boolean }
  /** `links`: the chat's link permissions before the reset. `reset`: whether they're known to be gone, as `removed`. */
  | { op: 'reset-files'; chatId: string; links: string[]; reset: boolean }
  | { op: 'end-links'; scopeId: string; links: LinkKey[] };

export type LinkOp = LinkOpBase & NewLinkOp;

function keyOf(op: NewLinkOp): string {
  switch (op.op) {
    case 'edit':
      return `${PREFIX}edit:${op.scopeId}/${op.dropId}`;
    case 'member-files':
      return `${PREFIX}member-files:${op.chatId}/${op.memberId}`;
    case 'reset-files':
      return `${PREFIX}reset-files:${op.chatId}`;
    case 'end-links':
      return `${PREFIX}end-links:${op.scopeId}`;
  }
}

function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isScopeId(value: unknown): value is string {
  return value === 'private' || (typeof value === 'string' && value.startsWith('chat:') && isValidUlid(value.slice(5)));
}

function isLinkKey(value: unknown): value is LinkKey {
  const { code, createdAt } = (value ?? {}) as Partial<Record<keyof LinkKey, unknown>>;
  return typeof code === 'string' && LINK_CODE.test(code) && counter(createdAt);
}

/** Strict, as every stored row is: a damaged one is dropped, not acted on. */
function validateLinkOp(raw: unknown): LinkOp | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { op, enqueuedAt, attempts, nextAt, ...rest } = raw as Record<string, unknown>;
  if (!counter(enqueuedAt) || !counter(attempts) || !counter(nextAt)) return null;
  const base = { enqueuedAt, attempts, nextAt };
  if (op === 'edit') {
    const { scopeId, dropId, kind, value } = rest;
    if (!isScopeId(scopeId) || !isValidUlid(dropId) || (kind !== 'url' && kind !== 'text')) return null;
    if (typeof value !== 'string' || !value || value.length > MAX_TEXT) return null;
    return { ...base, op, scopeId, dropId, kind, value };
  }
  if (op === 'member-files') {
    const { chatId, memberId, removed } = rest;
    if (!isValidUlid(chatId) || typeof memberId !== 'string' || !memberId || memberId.length > MAX_ID) return null;
    if (typeof removed !== 'boolean') return null;
    return { ...base, op, chatId, memberId, removed };
  }
  if (op === 'reset-files') {
    const { chatId, links, reset } = rest;
    if (!isValidUlid(chatId) || typeof reset !== 'boolean' || !Array.isArray(links)) return null;
    if (!links.every((id): id is string => typeof id === 'string' && !!id && id.length <= MAX_PERMISSION_ID)) return null;
    return { ...base, op, chatId, links, reset };
  }
  if (op === 'end-links') {
    const { scopeId, links } = rest;
    if (!isScopeId(scopeId) || !Array.isArray(links) || !links.every(isLinkKey)) return null;
    return { ...base, op, scopeId, links: links.map(({ code, createdAt }) => ({ code, createdAt })) };
  }
  return null;
}

/** Everything queued, oldest first. */
export async function getLinkOps(): Promise<LinkOp[]> {
  const ops: LinkOp[] = [];
  const junk: string[] = [];
  for (const { key, value } of await getSettingsByPrefix<unknown>(PREFIX)) {
    const op = validateLinkOp(value);
    if (op && keyOf(op) === key) ops.push(op);
    else junk.push(key);
  }
  if (junk.length) await updateSettings([], junk).catch(() => undefined);
  return ops.sort((a, b) => a.enqueuedAt - b.enqueuedAt);
}

/** An op as the settings row that queues it, for a transaction that also writes what makes it owed. */
export function linkOpRow(op: NewLinkOp, nextAt = 0): [string, unknown] {
  return [keyOf(op), { ...op, enqueuedAt: Date.now(), attempts: 0, nextAt }];
}

/** Queue an op, to be left alone until `nextAt` if that's given. */
export function queueLinkOp(op: NewLinkOp, nextAt = 0): Promise<void> {
  return putSetting(...linkOpRow(op, nextAt));
}

/**
 * Queue the end of `links`, the user's in a chat, with any still queued from
 * an earlier stay. With `stay`, only while the chat here is still in it,
 * checked in the same transaction: `links` was read before that, so none of
 * them can be from a later stay. Resolves false, queuing nothing, if not.
 */
export async function queueEndLinks(
  scopeId: string,
  links: LinkKey[],
  nextAt: number,
  stay?: { generation: string | undefined },
): Promise<boolean> {
  const [key] = linkOpRow({ op: 'end-links', scopeId, links });
  let queued = false;
  const add = (raw: unknown): unknown => {
    const current = validateLinkOp(raw);
    const all = new Map<string, LinkKey>();
    for (const { code, createdAt } of [...(current?.op === 'end-links' ? current.links : []), ...links]) {
      all.set(`${code}/${createdAt}`, { code, createdAt });
    }
    queued = true;
    return linkOpRow({ op: 'end-links', scopeId, links: [...all.values()] }, nextAt)[1];
  };
  if (stay) await updateScopeSetting<unknown>({ scopeId, generation: stay.generation }, key, add);
  else await patchSetting<unknown>(key, add);
  return queued;
}

/** Change the row an op was read from, unless it's been queued over since. */
function change(op: LinkOp, to: (current: LinkOp) => LinkOp | undefined): Promise<void> {
  return patchSetting<unknown>(keyOf(op), raw => {
    const current = validateLinkOp(raw);
    if (!current) return undefined;
    return current.enqueuedAt === op.enqueuedAt ? to(current) : current;
  });
}

/** It landed, or there's nothing left to do. */
export function finishLinkOp(op: LinkOp): Promise<void> {
  return change(op, () => undefined);
}

/** It failed: leave it alone until `nextAt`. */
export function deferLinkOp(op: LinkOp, nextAt: number): Promise<void> {
  return change(op, current => ({ ...current, attempts: current.attempts + 1, nextAt: Math.ceil(nextAt) }));
}
