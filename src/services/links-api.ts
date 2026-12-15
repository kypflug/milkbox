/**
 * The Milkbox Pro link service at mb.direct (links-worker/). Separate from
 * graphFetch: a different origin and a different token (the links tier, not
 * Graph). Graph tokens never go to this origin.
 *
 * Responses are validated like remote input, in validate-drop.ts style, even
 * though the server is ours.
 */

import { getAccessToken } from './auth';

export const LINKS_ORIGIN = import.meta.env.DEV ? 'http://localhost:8787' : 'https://mb.direct';

export class LinksHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`mb.direct ${status} ${code}`);
  }
}

/** The response didn't have the shape this client expects. */
export class LinksShapeError extends Error {}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function linksFetch(path: string, init: { method?: string; body?: Json } = {}): Promise<unknown> {
  const token = await getAccessToken('links');
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (init.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${LINKS_ORIGIN}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body ? JSON.stringify(init.body) : undefined,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
  });
  if (res.status === 204) return null;
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* not JSON: the status says enough */
  }
  if (!res.ok) {
    const code = isRecord(body) && typeof body.error === 'string' && /^[a-z-]{1,40}$/.test(body.error)
      ? body.error
      : 'http-error';
    throw new LinksHttpError(res.status, code);
  }
  return body;
}

// ─── shapes ───

function fail(what: string): never {
  throw new LinksShapeError(`Unexpected ${what} from mb.direct`);
}

function timestamp(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) fail(what);
  return value;
}

function optionalTimestamp(value: unknown, what: string): number | null {
  return value === null || value === undefined ? null : timestamp(value, what);
}

function shortText(value: unknown, max: number, what: string): string {
  if (typeof value !== 'string' || value.length > max) fail(what);
  return value;
}

function optionalText(value: unknown, max: number, what: string): string | null {
  return value === null || value === undefined ? null : shortText(value, max, what);
}

const LAST4 = /^[0-9A-HJKMNP-TV-Z]{4}$/;
const CODE_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export interface ProStatus {
  pro: boolean;
  source: 'admin' | 'allowlist' | 'code' | null;
  admin: boolean;
  code: { last4: string; redeemedAt: number } | null;
  proEndedAt: number | null;
}

export function validateProStatus(value: unknown): ProStatus {
  if (!isRecord(value) || typeof value.pro !== 'boolean' || typeof value.admin !== 'boolean') fail('status');
  const source = value.source;
  if (source !== null && source !== 'admin' && source !== 'allowlist' && source !== 'code') fail('status');
  let code: ProStatus['code'] = null;
  if (value.code !== undefined && value.code !== null) {
    if (!isRecord(value.code) || typeof value.code.last4 !== 'string' || !LAST4.test(value.code.last4)) fail('status');
    code = { last4: value.code.last4, redeemedAt: timestamp(value.code.redeemedAt, 'status') };
  }
  return {
    pro: value.pro,
    source,
    admin: value.admin,
    code,
    proEndedAt: optionalTimestamp(value.proEndedAt, 'status'),
  };
}

export type UpgradeCodeStatus = 'unredeemed' | 'redeemed' | 'revoked' | 'expired';

export interface UpgradeCode {
  id: string;
  last4: string;
  label: string | null;
  status: UpgradeCodeStatus;
  createdAt: number;
  expiresAt: number | null;
  redeemedAt: number | null;
  revokedAt: number | null;
  /** The redeemer's display name; null when unredeemed or erased. */
  redeemer: string | null;
}

function validateUpgradeCode(value: unknown): UpgradeCode {
  if (!isRecord(value)) fail('code');
  const status = value.status;
  if (status !== 'unredeemed' && status !== 'redeemed' && status !== 'revoked' && status !== 'expired') fail('code');
  if (typeof value.id !== 'string' || !CODE_ID.test(value.id)) fail('code');
  if (typeof value.last4 !== 'string' || !LAST4.test(value.last4)) fail('code');
  return {
    id: value.id,
    last4: value.last4,
    label: optionalText(value.label, 60, 'code'),
    status,
    createdAt: timestamp(value.createdAt, 'code'),
    expiresAt: optionalTimestamp(value.expiresAt, 'code'),
    redeemedAt: optionalTimestamp(value.redeemedAt, 'code'),
    revokedAt: optionalTimestamp(value.revokedAt, 'code'),
    redeemer: optionalText(value.redeemer, 100, 'code'),
  };
}

export interface MintedCode {
  id: string;
  /** The plaintext code: shown once, never retrievable again. */
  code: string;
  label: string | null;
  expiresAt: number | null;
}

// ─── calls ───

export async function fetchProStatus(): Promise<ProStatus> {
  return validateProStatus(await linksFetch('/api/me'));
}

export async function redeemCode(code: string): Promise<ProStatus> {
  return validateProStatus(await linksFetch('/api/redeem', { method: 'POST', body: { code } }));
}

export async function deleteMyData(): Promise<void> {
  await linksFetch('/api/me', { method: 'DELETE' });
}

export async function mintCode(label: string | null, expiresAt: number | null): Promise<MintedCode> {
  const value = await linksFetch('/api/admin/codes', { method: 'POST', body: { label, expiresAt } });
  if (!isRecord(value) || typeof value.id !== 'string' || !CODE_ID.test(value.id)) fail('minted code');
  if (typeof value.code !== 'string' || !/^MILK(-[0-9A-HJKMNP-TV-Z]{4}){3}$/.test(value.code)) fail('minted code');
  return {
    id: value.id,
    code: value.code,
    label: optionalText(value.label, 60, 'minted code'),
    expiresAt: optionalTimestamp(value.expiresAt, 'minted code'),
  };
}

export interface CodePage {
  codes: UpgradeCode[];
  /** Cursor for the next (older) page; null on the last. */
  next: string | null;
}

/** One page of codes, newest first; pass the previous page's `next` for the one after. */
export async function listCodes(before?: string): Promise<CodePage> {
  if (before !== undefined && !CODE_ID.test(before)) throw new LinksShapeError('Not a code id');
  const value = await linksFetch(`/api/admin/codes${before ? `?before=${before}` : ''}`);
  if (!isRecord(value) || !Array.isArray(value.codes)) fail('code list');
  const next = value.next;
  if (next !== null && next !== undefined && (typeof next !== 'string' || !CODE_ID.test(next))) fail('code list');
  return { codes: value.codes.map(validateUpgradeCode), next: next ?? null };
}

export async function revokeCode(id: string): Promise<void> {
  if (!CODE_ID.test(id)) throw new LinksShapeError('Not a code id');
  await linksFetch(`/api/admin/codes/${id}/revoke`, { method: 'POST' });
}
