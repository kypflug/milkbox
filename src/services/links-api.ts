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

/** A personal domain's host, as it goes into addresses people copy: at least two labels, not an IP address. */
const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;

function optionalDomain(value: unknown, what: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !DOMAIN.test(value)) fail(what);
  return value;
}

const LAST4 = /^[0-9A-HJKMNP-TV-Z]{4}$/;
const CODE_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export interface ProStatus {
  pro: boolean;
  source: 'admin' | 'allowlist' | 'code' | null;
  admin: boolean;
  code: { last4: string; redeemedAt: number } | null;
  proEndedAt: number | null;
  /** The account's own domain for its links, if it has one. Only an active one takes new links. */
  domain: { host: string; state: 'active' | 'inactive' } | null;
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
  // A service from before personal domains sends none.
  let domain: ProStatus['domain'] = null;
  if (value.domain !== undefined && value.domain !== null) {
    const host = isRecord(value.domain) ? optionalDomain(value.domain.host, 'status') : null;
    if (!isRecord(value.domain) || host === null || typeof value.domain.state !== 'string') fail('status');
    // Any other state, from a later service, is one that takes no new links.
    domain = { host, state: value.domain.state === 'active' ? 'active' : 'inactive' };
  }
  return {
    pro: value.pro,
    source,
    admin: value.admin,
    code,
    proEndedAt: optionalTimestamp(value.proEndedAt, 'status'),
    domain,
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

/**
 * Connect a domain to this account, for its short links (admins only) → the
 * account's new status. Its route to the service has to be set up already.
 */
export async function putDomain(host: string): Promise<ProStatus> {
  return validateProStatus(await linksFetch('/api/domain', { method: 'PUT', body: { host } }));
}

/** Disconnect this domain, if it's still the account's → its new status. The links carry on at mb.direct. */
export async function deleteDomain(host: string): Promise<ProStatus> {
  return validateProStatus(await linksFetch('/api/domain', { method: 'DELETE', body: { host } }));
}

/**
 * Erase what mb.direct keeps for this account → the account's releases,
 * now every OneDrive permission Milkbox made for its links: they stay
 * listed until this app confirms each is gone (at most 30 days). `release=1`
 * says this client removes them: mb.direct refuses an app that wouldn't.
 */
export async function deleteMyData(): Promise<ReleasedPermission[]> {
  return validateReleases(await linksFetch('/api/me?release=1', { method: 'DELETE' }), 'erase');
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

/** Revoke a code: whoever redeemed it stops being Pro, and their links keep opening. */
export async function revokeCode(id: string): Promise<void> {
  if (!CODE_ID.test(id)) throw new LinksShapeError('Not a code id');
  await linksFetch(`/api/admin/codes/${id}/revoke`, { method: 'POST' });
}

/** The most a reason for a takedown can say. */
export const MAX_REASON = 200;

function disabledCount(value: unknown): number {
  if (!isRecord(value)) fail('takedown');
  const { disabled } = value;
  if (typeof disabled !== 'number' || !Number.isSafeInteger(disabled) || disabled < 0) fail('takedown');
  return disabled;
}

/** Revoke a code (if it isn't already) and disable every link its redeemer has, and their domain → how many links. */
export async function revokeCodeAndLinks(id: string, reason: string | null): Promise<number> {
  if (!CODE_ID.test(id)) throw new LinksShapeError('Not a code id');
  const body = { disableLinks: true, ...(reason ? { reason } : {}) };
  return disabledCount(await linksFetch(`/api/admin/codes/${id}/revoke`, { method: 'POST', body }));
}

/** A link as someone reports it: its code, and the personal domain it was on, if it was on one. */
export interface LinkAddress {
  code: string;
  host: string | null;
}

/** From a whole address, one without its scheme, or just the code; null if it's none of those. */
export function parseLinkAddress(input: string): LinkAddress | null {
  const typed = input.trim();
  if (LINK_CODE.test(typed.toLowerCase())) return { code: typed.toLowerCase(), host: null };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`);
  } catch {
    return null;
  }
  const code = url.pathname.replace(/^\/|\/$/g, '').toLowerCase();
  if (!LINK_CODE.test(code)) return null;
  const host = url.hostname.replace(/\.$/, '');
  return { code, host: host === 'mb.direct' || host === new URL(LINKS_ORIGIN).hostname ? null : host };
}

/** Take down a link, or with `all` every link its owner has and their domain → how many it disabled. */
export async function disableShortLink({ code, host }: LinkAddress, reason: string, all: boolean): Promise<number> {
  if (!LINK_CODE.test(code)) throw new LinksShapeError('Not a link code');
  const body = { reason, all, ...(host ? { host } : {}) };
  return disabledCount(await linksFetch(`/api/admin/links/${code}/disable`, { method: 'POST', body }));
}

// ─── short links ───

const LINK_CODE = /^[a-z0-9-]{3,32}$/;
const DROP_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const SCOPE_ID = /^(?:private|chat:[0-7][0-9A-HJKMNP-TV-Z]{25})$/;
const LINKS_CURSOR = /^(\d{1,16})\.([a-z0-9-]{3,32})$/;

/**
 * Whether cursor `next` comes after `before` in the list's order (newest
 * first by createdAt, then code), so paging always moves on and can't loop.
 */
function cursorMovesOn(next: string, before: string | null): boolean {
  const to = LINKS_CURSOR.exec(next);
  if (!to) return false;
  if (before === null) return true;
  const from = LINKS_CURSOR.exec(before)!;
  const [toAt, fromAt] = [Number(to[1]), Number(from[1])];
  return toAt < fromAt || (toAt === fromAt && to[2] < from[2]);
}

export type ShortLinkKind = 'url' | 'text' | 'file';

/** People a private link may name, as the service allows. */
export const MAX_NAMED = 25;
/** An address as the service takes it (lower-cased first): what a private link can name. */
export const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
export const MAX_EMAIL = 254;

/** Who can open a link: anyone with it, or the people it names (by address, lower-cased). */
export type LinkAccess = { visibility: 'public' } | { visibility: 'private'; emails: string[] };

/** A file link's file, as it was when the link was made. */
export interface ShortLinkFile {
  name: string;
  size: number | null;
  mime: string | null;
}

/** One of the account's short links, as mb.direct describes it to its owner. */
export interface ShortLink {
  code: string;
  /** The owner's domain, if the link opens there too and the domain works now; null for mb.direct only. */
  host: string | null;
  /** A name the owner chose, rather than a random code. */
  custom: boolean;
  dropId: string;
  scopeId: string;
  kind: ShortLinkKind;
  visibility: 'public' | 'private';
  /** A private link's people, by address; none for a public one. */
  allowedEmails: string[];
  /** URL links: where it goes. */
  url: string | null;
  /** Text links: the start of the text. */
  excerpt: string | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  /** Approximate: link-preview bots are left out where they're recognised. */
  opens: number;
  lastOpenedAt: number | null;
  disabledAt: number | null;
  disabledReason: string | null;
  /** File links: the file. */
  file: ShortLinkFile | null;
}

/** The address a link is shared as: on the owner's domain if it's there, otherwise at mb.direct. */
export function shortUrlFor(link: Pick<ShortLink, 'code' | 'host'>): string {
  return `${link.host === null ? LINKS_ORIGIN : `https://${link.host}`}/${link.code}`;
}

/** The same, without the scheme, for showing. */
export function shortUrlLabel(link: Pick<ShortLink, 'code' | 'host'>): string {
  return shortUrlFor(link).replace(/^https?:\/\//, '');
}

export function validateShortLink(value: unknown): ShortLink {
  if (!isRecord(value)) fail('link');
  const { code, dropId, scopeId, kind, visibility } = value;
  if (typeof code !== 'string' || !LINK_CODE.test(code)) fail('link');
  if (typeof dropId !== 'string' || !DROP_ID.test(dropId)) fail('link');
  if (typeof scopeId !== 'string' || !SCOPE_ID.test(scopeId)) fail('link');
  if (kind !== 'url' && kind !== 'text' && kind !== 'file') fail('link');
  if (visibility !== 'public' && visibility !== 'private') fail('link');
  if (typeof value.custom !== 'boolean') fail('link');
  const url = optionalText(value.url, 2_048, 'link');
  if (url !== null && !/^https?:\/\//i.test(url)) fail('link');
  const opens = value.opens;
  if (typeof opens !== 'number' || !Number.isInteger(opens) || opens < 0) fail('link');
  // A service from before private links sends none.
  const named = value.allowedEmails ?? [];
  if (!Array.isArray(named) || named.length > MAX_NAMED) fail('link');
  const allowedEmails = named.map(email =>
    typeof email === 'string' && email.length <= MAX_EMAIL && EMAIL.test(email) ? email : fail('link'),
  );
  return {
    code,
    // A service from before personal domains sends none.
    host: optionalDomain(value.host, 'link'),
    custom: value.custom,
    dropId,
    scopeId,
    kind,
    visibility,
    allowedEmails: visibility === 'private' ? allowedEmails : [],
    url,
    // 200 characters, which can be 400 UTF-16 units.
    excerpt: optionalText(value.excerpt, 400, 'link'),
    createdAt: timestamp(value.createdAt, 'link'),
    updatedAt: timestamp(value.updatedAt, 'link'),
    expiresAt: optionalTimestamp(value.expiresAt, 'link'),
    opens,
    lastOpenedAt: optionalTimestamp(value.lastOpenedAt, 'link'),
    disabledAt: optionalTimestamp(value.disabledAt, 'link'),
    disabledReason: optionalText(value.disabledReason, 500, 'link'),
    file: kind === 'file' ? validateLinkFile(value.file) : null,
  };
}

function validateLinkFile(value: unknown): ShortLinkFile {
  if (!isRecord(value)) fail('link');
  const size = value.size;
  if (size !== null && size !== undefined && (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)) fail('link');
  return {
    name: shortText(value.name, 255, 'link'),
    size: typeof size === 'number' ? size : null,
    mime: optionalText(value.mime, 128, 'link'),
  };
}

export interface LinkList {
  links: ShortLink[];
  /** How many OneDrive permissions wait on this app to remove them (GET /api/releases). */
  pendingReleases: number;
}

/** Every link the account has, newest first, fetched a page at a time. */
export async function listShortLinks(): Promise<LinkList> {
  const links: ShortLink[] = [];
  let pendingReleases = 0;
  let before: string | null = null;
  // No page limit: an account has no cap on how many links it keeps. Each
  // cursor must be older than the last, and a page must hold links, so a
  // service gone wrong can't keep this looping.
  for (;;) {
    const value = await linksFetch(`/api/links${before ? `?before=${encodeURIComponent(before)}` : ''}`);
    if (!isRecord(value) || !Array.isArray(value.links)) fail('link list');
    links.push(...value.links.map(validateShortLink));
    if (before === null) {
      const pending = value.pendingReleases ?? 0;
      if (typeof pending !== 'number' || !Number.isSafeInteger(pending) || pending < 0) fail('link list');
      pendingReleases = pending;
    }
    const next = value.next;
    if (next === null || next === undefined) return { links, pendingReleases };
    if (typeof next !== 'string' || value.links.length === 0 || !cursorMovesOn(next, before)) fail('link list');
    before = next;
  }
}

/** One OneDrive permission a file link uses. */
export interface LinkPermission {
  permissionId: string;
  /** A public link's view (and an image's embed) link, or a private link's invite for one person. */
  kind: 'view' | 'embed' | 'invite';
  /** An invite's person, as the link names them. */
  email?: string;
  /** Milkbox made it for this link (or had let it go and is using it again), rather than finding the owner's own. */
  created: boolean;
}

/** Where a file link sends visitors, and the OneDrive permissions behind it. */
export interface LinkFileShare {
  /** A chat file's drive (the host's); null for the user's own. */
  driveId: string | null;
  itemId: string;
  /** Public: OneDrive's view link. Private: the file's own address, which OneDrive opens only for the people invited. */
  viewUrl: string;
  /** Public images only: the preview. */
  embedUrl: string | null;
  permissions: LinkPermission[];
}

/** What a file link points at: the drop's file, and the OneDrive permissions made on it. */
export interface NewLinkFile extends LinkFileShare {
  name: string;
  size: number;
  mime: string;
}

export type NewShortLink = {
  dropId: string;
  scopeId: string;
  /** A custom name, or none for a random code. */
  name?: string;
  /** The account's own active domain, for a link that opens there too; none for mb.direct only. */
  host?: string;
  access: LinkAccess;
  /** When it stops working; null for never. */
  expiresAt: number | null;
} & (
  | { kind: 'url'; url: string }
  | { kind: 'text'; text: string }
  /** `text` is the caption; `attemptId` names the create, for a report to cancel. */
  | { kind: 'file'; file: NewLinkFile; attemptId: string; text?: string }
);

export async function createShortLink(input: NewShortLink): Promise<ShortLink> {
  const body: Json = {
    kind: input.kind,
    visibility: input.access.visibility,
    ...(input.access.visibility === 'private' ? { allowedEmails: input.access.emails } : {}),
    dropId: input.dropId,
    scopeId: input.scopeId,
    ...(input.name ? { name: input.name } : {}),
    ...(input.host ? { host: input.host } : {}),
    ...(input.expiresAt !== null ? { expiresAt: input.expiresAt } : {}),
    ...(input.kind === 'url'
      ? { url: input.url }
      : input.kind === 'text'
        ? { text: input.text }
        : { file: { ...input.file }, attemptId: input.attemptId, ...(input.text ? { text: input.text } : {}) }),
  };
  return validateShortLink(await linksFetch('/api/links', { method: 'POST', body }));
}

/** A OneDrive permission no live link uses any more, for the client to remove (file links). */
export interface ReleasedPermission {
  /** Where the file is: the private feed, or a chat. */
  scopeId: string;
  /** A chat file's drive (the host's); null for the user's own. */
  driveId: string | null;
  itemId: string;
  permissionId: string;
}

/**
 * As the service checks them: nothing that could steer a Graph URL, so no
 * slashes or percent signs, and never `.` or `..`, which encodeURIComponent
 * leaves alone and a URL resolves as a path step.
 */
export const ITEM_ID = /^(?!\.{1,2}$)[A-Za-z0-9!._-]{1,200}$/;
export const DRIVE_ID = /^(?!\.{1,2}$)[A-Za-z0-9!._-]{1,200}$/;
/** View and embed permission ids are GUIDs; an invite's is the base64 of the person's sign-in name, so longer. */
export const PERMISSION_ID = /^(?!\.{1,2}$)[A-Za-z0-9._=+-]{1,400}$/;

/** Checked like remote input; a list from a later service with something this app can't use fails whole. */
export function validateRelease(entry: unknown): ReleasedPermission | null {
  if (!isRecord(entry)) return null;
  const { scopeId, itemId, permissionId } = entry;
  const driveId = entry.driveId ?? null;
  if (typeof scopeId !== 'string' || !SCOPE_ID.test(scopeId)) return null;
  if (driveId !== null && (typeof driveId !== 'string' || !DRIVE_ID.test(driveId))) return null;
  if ((scopeId === 'private') !== (driveId === null)) return null;
  if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) return null;
  if (typeof permissionId !== 'string' || !PERMISSION_ID.test(permissionId)) return null;
  return { scopeId, driveId, itemId, permissionId };
}

function validateReleases(value: unknown, what: string): ReleasedPermission[] {
  if (!isRecord(value) || !Array.isArray(value.release)) fail(what);
  return value.release.map(entry => validateRelease(entry) ?? fail(what));
}

/** How many releases mb.direct sends at once, oldest first: a full page means there may be more. */
export const RELEASES_PAGE = 100;

/** The account's releases, a page of them: OneDrive permissions no live link uses, until this app confirms they're gone. */
export async function fetchReleases(): Promise<ReleasedPermission[]> {
  return validateReleases(await linksFetch('/api/releases'), 'releases');
}

/** These are gone from OneDrive: off the account's list. */
export async function confirmReleases(done: ReleasedPermission[]): Promise<void> {
  for (let i = 0; i < done.length; i += 100) {
    const release = done.slice(i, i + 100).map(({ itemId, permissionId }) => ({ itemId, permissionId }));
    await linksFetch('/api/releases/done', { method: 'POST', body: { release } });
  }
}

/** A create's OneDrive permissions, as this app made them, for mb.direct to settle if the create may not have landed. */
export interface PermissionReport {
  /** The create's attempt id: reporting cancels it, so a create still on its way is refused. */
  attemptId: string;
  scopeId: string;
  driveId: string | null;
  itemId: string;
  permissionIds: string[];
}

/**
 * Tell mb.direct about permissions this app made for a create it may not
 * have recorded (refused, or the answer was lost) → the account's releases,
 * with them on it unless a live link uses them.
 */
export async function reportPermissions(report: PermissionReport): Promise<ReleasedPermission[]> {
  const { attemptId, scopeId, driveId, itemId, permissionIds } = report;
  const value = await linksFetch('/api/releases', {
    method: 'POST',
    body: { attemptId, scopeId, driveId, itemId, permissionIds },
  });
  return validateReleases(value, 'releases');
}

/**
 * Revoke one link → the account's releases, with its OneDrive permissions on
 * it unless another link uses them, for the caller to remove (`release=1`
 * says it will). `createdAt` pins the link: a custom name revoked and made
 * again is a different link, which this leaves alone.
 */
export async function deleteShortLink(link: Pick<ShortLink, 'code' | 'createdAt'>): Promise<ReleasedPermission[]> {
  if (!LINK_CODE.test(link.code)) throw new LinksShapeError('Not a link code');
  if (!Number.isSafeInteger(link.createdAt) || link.createdAt < 0) throw new LinksShapeError('Not a link time');
  const value = await linksFetch(`/api/links/${link.code}?created=${link.createdAt}&release=1`, { method: 'DELETE' });
  return validateReleases(value, 'revoke');
}

/** What to change about a link; what's left out stays as it is. */
export interface LinkChange {
  access?: LinkAccess;
  /**
   * With `access` on a file link: every permission it's to use from now on,
   * under a new attempt id (for a report to cancel, as with a create).
   */
  file?: { share: LinkFileShare; attemptId: string };
  /** A URL link's address. */
  url?: string;
  /** A text link's text. */
  text?: string;
  /** null for never. */
  expiresAt?: number | null;
}

/**
 * Change a link → the link as it is now, and the account's releases.
 * `updatedAt` pins what this device last saw: changed since (on another
 * device), it's `409 link-changed`. A file link's old permissions join the
 * releases unless another link uses them, for the caller to remove.
 */
export async function changeShortLink(
  link: Pick<ShortLink, 'code' | 'createdAt' | 'updatedAt'>,
  change: LinkChange,
): Promise<{ link: ShortLink; release: ReleasedPermission[] }> {
  if (!LINK_CODE.test(link.code)) throw new LinksShapeError('Not a link code');
  if (!Number.isSafeInteger(link.createdAt) || link.createdAt < 0) throw new LinksShapeError('Not a link time');
  const { access, file, url, text, expiresAt } = change;
  const body: Json = {
    updatedAt: link.updatedAt,
    ...(access ? { visibility: access.visibility } : {}),
    ...(access?.visibility === 'private' ? { allowedEmails: access.emails } : {}),
    ...(file ? { file: { ...file.share }, attemptId: file.attemptId } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
  const value = await linksFetch(`/api/links/${link.code}?created=${link.createdAt}`, { method: 'PATCH', body });
  if (!isRecord(value)) fail('change');
  return { link: validateShortLink(value.link), release: validateReleases(value, 'change') };
}

export type NameUnavailable = 'malformed' | 'reserved' | 'taken' | 'held';

export interface NameCheck {
  available: boolean;
  reason: NameUnavailable | null;
}

export async function checkLinkName(name: string): Promise<NameCheck> {
  const value = await linksFetch(`/api/names/${encodeURIComponent(name)}`);
  if (!isRecord(value) || typeof value.available !== 'boolean') fail('name check');
  const reason = value.reason ?? null;
  if (reason !== null && reason !== 'malformed' && reason !== 'reserved' && reason !== 'taken' && reason !== 'held') {
    fail('name check');
  }
  return { available: value.available, reason };
}
