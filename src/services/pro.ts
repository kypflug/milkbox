/**
 * Milkbox Pro entitlement, cached in IndexedDB settings.
 *
 * An account turns Pro on once: it enters a code, or taps "Turn it on". Only
 * those two actions ask for consent for the links tier, through the same
 * pending-action → redirect → resume round-trip as shared chats (iOS
 * standalone: the in-app sheet, recovered on visibilitychange).
 *
 * Its other devices then turn Pro on by themselves. A device with no record
 * asks Microsoft, showing nothing, whether the account has given that
 * consent (findPro), and only if it has does it ask mb.direct. So an account
 * that never turned Pro on makes no request to mb.direct, ever, and drawing
 * Settings › Pro reads only this cache.
 */

import { ConsentRequiredError, findLinksConsent, hasLinksConsent, initAuth, requestLinksConsent } from './auth';
import { getSetting, putSetting } from './db';
import {
  deleteDomain,
  deleteMyData,
  fetchProStatus,
  LinksHttpError,
  putDomain,
  redeemCode,
  validateProStatus,
  type ProStatus,
} from './links-api';
import { eraseWithReleases } from './link-sharing';
import { signOutBegun } from './msal-cache-backup';
import { clearPendingAction, getPendingAction, setPendingAction, type PendingAction } from './pending-actions';
import { showToast } from '../components/toast';

const PRO_KEY = 'milkbox:pro';
/** When Microsoft last said this account hasn't given the links consent. */
const ASKED_KEY = 'milkbox:pro-asked';
/** Focus refreshes at most this often. */
const REFRESH_FLOOR_MS = 5 * 60_000;
/** A no from Microsoft holds this long, except in Settings: most accounts never turn Pro on. */
const ASK_FLOOR_MS = 6 * 60 * 60_000;

export interface ProRecord {
  status: ProStatus;
  checkedAt: number;
  /** The links-tier consent went away (revoked at microsoft.com/consent). */
  consentLost?: boolean;
}

type ProAction = Extract<PendingAction, { type: 'pro' }>;

const listeners = new Set<() => void>();

/** Called whenever the cached record changes. Returns an unsubscribe. */
export function onProChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

/** The cached record, or null when Pro isn't on here. */
export async function getProRecord(): Promise<ProRecord | null> {
  const raw = await getSetting<unknown>(PRO_KEY);
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Partial<ProRecord>;
  try {
    return {
      status: validateProStatus(value.status),
      checkedAt: typeof value.checkedAt === 'number' ? value.checkedAt : 0,
      ...(value.consentLost ? { consentLost: true } : {}),
    };
  } catch {
    // A record from an older client, or damaged: treat Pro as on, unknown.
    return { status: { pro: false, source: null, admin: false, code: null, proEndedAt: null, domain: null }, checkedAt: 0 };
  }
}

async function save(record: ProRecord): Promise<void> {
  await putSetting(PRO_KEY, record);
  notify();
}

/** When Microsoft or mb.direct last answered, or 0 if they couldn't be reached since: the next chance tries again. */
let lastRefresh = 0;
let refreshing: Promise<ProRecord | null> | null = null;
/** Whether the latest refresh left Microsoft alone, for a no it gave lately. */
let heldBack = false;
/**
 * Bumped as an activation starts and again once it has saved, with
 * `activating` counting those in progress. A refresh whose run overlapped
 * one, or that would write while one is still saving, may hold the status
 * from before it, so it keeps what the activation saved instead.
 */
let epoch = 0;
let activating = 0;

/** Whether a failed check was an answer all the same, not a failure to get one. */
function isAnswer(err: unknown): boolean {
  return err instanceof LinksHttpError || err instanceof ConsentRequiredError;
}

/** Whether a refresh that started at `started` may still write its result. */
function refreshMayWrite(started: number): boolean {
  return activating === 0 && epoch === started;
}

/**
 * No record on this device: turn Pro on if the account already has it on
 * elsewhere, with nothing to tap. Pro or not, what mb.direct says is kept,
 * so an account whose Pro ended can still revoke its links from here.
 */
async function findPro(started: number, now: boolean): Promise<ProRecord | null> {
  const asked = await getSetting<unknown>(ASKED_KEY);
  const age = typeof asked === 'number' ? Date.now() - asked : Infinity;
  if (!now && age >= 0 && age < ASK_FLOOR_MS) {
    heldBack = true;
    return null;
  }
  try {
    const allowed = await findLinksConsent();
    if (!allowed) {
      lastRefresh = Date.now();
      // Null isn't a no: the session has run out, and Pro can wait for the next.
      if (allowed === false) await putSetting(ASKED_KEY, Date.now());
      return null;
    }
    // An earlier no is out of date, and mustn't hold back a retry of what follows.
    if (asked) await putSetting(ASKED_KEY, null);
    const status = await fetchProStatus();
    lastRefresh = Date.now();
    if (!refreshMayWrite(started)) return getProRecord();
    const record: ProRecord = { status, checkedAt: Date.now() };
    await save(record);
    return record;
  } catch (err) {
    // Not a no: the next launch, focus or reconnect asks again.
    lastRefresh = isAnswer(err) ? Date.now() : 0;
    console.debug('[Pro] Check failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Re-read the entitlement from mb.direct, only for an account that turned
 * Pro on; on a device that doesn't know of it yet, find out (`now`: even if
 * it asked lately). Network failures keep the cached record. Does nothing
 * once a sign-out has begun, here or in another tab: its tokens are about to
 * be cleared, and new ones could outlive that.
 */
export function refreshPro({ now = false } = {}): Promise<ProRecord | null> {
  if (signOutBegun()) return Promise.resolve(null);
  if (refreshing && now) {
    // One that's under way may be held back by a recent no; this one isn't.
    return refreshing.then((record) => (heldBack ? refreshPro({ now }) : record));
  }
  refreshing ??= (async () => {
    heldBack = false;
    try {
      const started = epoch;
      const current = await getProRecord();
      if (!current) return await findPro(started, now);
      try {
        const status = await fetchProStatus();
        lastRefresh = Date.now();
        if (!refreshMayWrite(started)) return getProRecord();
        const next: ProRecord = { status, checkedAt: Date.now() };
        await save(next);
        return next;
      } catch (err) {
        lastRefresh = isAnswer(err) ? Date.now() : 0;
        if (err instanceof ConsentRequiredError) {
          if (!refreshMayWrite(started)) return getProRecord();
          const next: ProRecord = { ...current, consentLost: true };
          await save(next);
          return next;
        }
        console.debug('[Pro] Refresh failed:', err instanceof Error ? err.message : err);
        return current;
      }
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/** refreshPro(), at most once per REFRESH_FLOOR_MS after an answer — for focus, resume and reconnect. */
export function refreshProIfDue(): void {
  if (Date.now() - lastRefresh < REFRESH_FLOOR_MS) return;
  void refreshPro();
}

// ─── turning it on ───

/** Plain-language copy for a failed Pro call. */
export function describeProError(err: unknown): string {
  if (err instanceof LinksHttpError) {
    switch (err.code) {
      case 'invalid-code':
        return 'That code isn’t valid. Check it and try again.';
      case 'code-used':
        return 'This code has already been used.';
      case 'code-expired':
        return 'This code has expired. Ask for a new one.';
      case 'already-pro':
        return 'This account already has Pro, so the code wasn’t used.';
      case 'rate-limited':
        return 'Too many tries. Wait a few minutes and try again.';
      case 'forbidden':
        return 'This account can’t do that.';
      case 'not-found':
        return 'There’s nothing there. Check it and try again.';
      case 'bad-domain':
        return 'Milkbox can’t use that domain. Enter just its name, like example.link.';
      case 'domain-exists':
        return 'This account already has a domain. Disconnect that one first.';
      case 'domain-taken':
        return 'Another account is using that domain.';
      case 'domain-changed':
        return 'This account has a different domain now, so nothing was disconnected.';
      default:
        return `mb.direct couldn’t do that (error ${err.status}). Try again.`;
    }
  }
  if (err instanceof ConsentRequiredError) return 'Milkbox needs your permission to use mb.direct.';
  return 'Couldn’t reach mb.direct. Check your connection and try again.';
}

/** Save the status a call brings back, over any refresh that's under way. */
async function saveFrom(call: () => Promise<ProStatus>): Promise<ProRecord> {
  epoch++;
  activating++;
  try {
    const status = await call();
    const record: ProRecord = { status, checkedAt: Date.now() };
    await save(record);
    return record;
  } finally {
    activating--;
    epoch++;
  }
}

function activate(code?: string): Promise<ProRecord> {
  return saveFrom(() => (code ? redeemCode(code) : fetchProStatus()));
}

/** Connect a domain to this account, for its short links (admins only) → whether it works: one that was taken down doesn't. */
export async function connectDomain(host: string): Promise<boolean> {
  const record = await saveFrom(() => putDomain(host));
  return record.status.domain?.state === 'active';
}

/** Disconnect this domain from the account. Its links carry on at mb.direct. */
export async function disconnectDomain(host: string): Promise<void> {
  try {
    await saveFrom(() => deleteDomain(host));
  } catch (err) {
    // It was changed on another device: show the one it has, over any check
    // under way, which may have read the old one.
    if (err instanceof LinksHttpError && err.code === 'domain-changed') await activate().catch(() => {});
    throw err;
  }
}

async function beginLinksConsent(action: ProAction): Promise<void> {
  await setPendingAction({ ...action, consentRequested: true });
  // iOS in-app sheet: the page stays, so pick up when it's visible again.
  // On desktop the redirect fires first and this listener never runs.
  const onVisible = async () => {
    if (document.visibilityState !== 'visible') return;
    document.removeEventListener('visibilitychange', onVisible);
    try {
      await initAuth(true);
    } catch { /* resume probes consent below either way */ }
    const pending = await getPendingAction();
    if (pending?.type === 'pro') await resumeProAction(pending);
  };
  document.addEventListener('visibilitychange', onVisible);
  try {
    await requestLinksConsent();
  } catch (err) {
    document.removeEventListener('visibilitychange', onVisible);
    console.warn('[Pro] Consent redirect failed:', err);
    await clearPendingAction();
    showToast('Couldn’t open Microsoft sign-in. Try again.', 'error');
  }
}

/**
 * "Turn it on" or Redeem, from a click. Resolves 'redirecting' when the
 * consent round-trip has started (the page may navigate away); throws the
 * service's error otherwise, for the caller to show.
 */
export async function turnOnPro(code?: string): Promise<'done' | 'redirecting'> {
  if (await hasLinksConsent()) {
    await activate(code);
    return 'done';
  }
  await beginLinksConsent({ type: 'pro', ...(code ? { code } : {}), createdAt: Date.now() });
  return 'redirecting';
}

/** Finish a Pro action a consent redirect interrupted (chat-flows dispatches here). */
export async function resumeProAction(action: ProAction): Promise<void> {
  await clearPendingAction();
  if (!(await hasLinksConsent())) {
    if (action.consentRequested) {
      showToast('Pro needs your permission to use mb.direct. You can try again in Settings.', 'error');
    }
    return;
  }
  try {
    const record = await activate(action.code);
    showToast(record.status.pro ? 'Pro is on' : 'Connected to mb.direct, but this account isn’t Pro');
  } catch (err) {
    showToast(describeProError(err), 'error');
  }
}

/**
 * Erase what mb.direct keeps for this account. A redeemed code stays bound,
 * so Pro itself stays on.
 */
export async function deleteProData(): Promise<void> {
  // Offered only to an account with no links, so there's nothing to remove
  // unless a link was made on another device meanwhile.
  await eraseWithReleases(deleteMyData);
  await refreshPro();
}
