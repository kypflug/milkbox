/**
 * The link outbox — durable follow-ups a short link is owed, kept until they
 * land (link-lifecycle.ts does the work):
 *
 *   edit          the user edited a linked drop here: its links get the new
 *                 address or text
 *   member-files  the user removed someone from a chat they host: that
 *                 member's files lose their "anyone" links
 *
 * Nothing else needs to be queued. A link whose drop is gone is found by
 * comparing the two, whenever that happened, and a OneDrive permission a
 * revoke couldn't remove waits on mb.direct's own list (link-sharing.ts).
 *
 * As in registry-outbox.ts, each is a settings row of its own, so two tabs
 * can't lose each other's, and an edit replaces the one before it.
 */

import { getSettingsByPrefix, patchSetting, putSetting, updateSettings } from './db';
import { isValidUlid } from './validate-drop';

const PREFIX = 'milkbox:link-op:';
/** As validate-drop.ts. */
const MAX_TEXT = 65_536;
const MAX_ID = 64;

interface LinkOpBase {
  /** Names this queueing of it: an edit queued over it since is another one. */
  enqueuedAt: number;
  attempts: number;
  /** Earliest time to try again. */
  nextAt: number;
}

export type NewLinkOp =
  | { op: 'edit'; scopeId: string; dropId: string; kind: 'url' | 'text'; value: string }
  | { op: 'member-files'; chatId: string; memberId: string };

export type LinkOp = LinkOpBase & NewLinkOp;

function keyOf(op: NewLinkOp): string {
  return op.op === 'edit' ? `${PREFIX}edit:${op.scopeId}/${op.dropId}` : `${PREFIX}member-files:${op.chatId}/${op.memberId}`;
}

function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Strict, as every stored row is: a damaged one is dropped, not acted on. */
function validateLinkOp(raw: unknown): LinkOp | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { op, enqueuedAt, attempts, nextAt, ...rest } = raw as Record<string, unknown>;
  if (!counter(enqueuedAt) || !counter(attempts) || !counter(nextAt)) return null;
  const base = { enqueuedAt, attempts, nextAt };
  if (op === 'edit') {
    const { scopeId, dropId, kind, value } = rest;
    if (typeof scopeId !== 'string') return null;
    if (scopeId !== 'private' && !(scopeId.startsWith('chat:') && isValidUlid(scopeId.slice(5)))) return null;
    if (!isValidUlid(dropId) || (kind !== 'url' && kind !== 'text')) return null;
    if (typeof value !== 'string' || !value || value.length > MAX_TEXT) return null;
    return { ...base, op, scopeId, dropId, kind, value };
  }
  if (op === 'member-files') {
    const { chatId, memberId } = rest;
    if (!isValidUlid(chatId) || typeof memberId !== 'string' || !memberId || memberId.length > MAX_ID) return null;
    return { ...base, op, chatId, memberId };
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

export function queueLinkOp(op: NewLinkOp): Promise<void> {
  return putSetting(keyOf(op), { ...op, enqueuedAt: Date.now(), attempts: 0, nextAt: 0 });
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
