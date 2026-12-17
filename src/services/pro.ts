/**
 * Milkbox Pro entitlement, cached in IndexedDB settings.
 *
 * The record exists only once the user has turned Pro on in this account on
 * this device (entered a code, or tapped "Turn it on"). An account without it
 * makes no request to mb.direct, ever: refreshPro() returns at once, and
 * drawing Settings › Pro reads only this cache.
 *
 * Consent for the links tier is asked only from those two actions, through
 * the same pending-action → redirect → resume round-trip as shared chats
 * (iOS standalone: the in-app sheet, recovered on visibilitychange).
 */

import { ConsentRequiredError, hasLinksConsent, initAuth, requestLinksConsent } from './auth';
import { getSetting, putSetting } from './db';
import {
  deleteMyData,
  fetchProStatus,
  LinksHttpError,
  redeemCode,
  validateProStatus,
  type ProStatus,
} from './links-api';
import { eraseWithReleases } from './link-sharing';
import { clearPendingAction, getPendingAction, setPendingAction, type PendingAction } from './pending-actions';
import { showToast } from '../components/toast';

const PRO_KEY = 'milkbox:pro';
/** Focus refreshes at most this often. */
const REFRESH_FLOOR_MS = 5 * 60_000;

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

/** The cached record, or null when Pro was never turned on here. */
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

let lastRefresh = 0;
let refreshing: Promise<ProRecord | null> | null = null;
/**
 * Bumped as an activation starts and again once it has saved, with
 * `activating` counting those in progress. A refresh whose run overlapped
 * one, or that would write while one is still saving, may hold the status
 * from before it, so it keeps what the activation saved instead.
 */
let epoch = 0;
let activating = 0;

/** Whether a refresh that started at `started` may still write its result. */
function refreshMayWrite(started: number): boolean {
  return activating === 0 && epoch === started;
}

/**
 * Re-read the entitlement from mb.direct — only for an account that turned
 * Pro on. Network failures keep the cached record.
 */
export function refreshPro(): Promise<ProRecord | null> {
  refreshing ??= (async () => {
    try {
      const started = epoch;
      const current = await getProRecord();
      if (!current) return null;
      lastRefresh = Date.now();
      try {
        const status = await fetchProStatus();
        if (!refreshMayWrite(started)) return getProRecord();
        const next: ProRecord = { status, checkedAt: Date.now() };
        await save(next);
        return next;
      } catch (err) {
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

/** refreshPro(), at most once per REFRESH_FLOOR_MS — for focus and resume. */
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
      default:
        return `mb.direct couldn’t do that (error ${err.status}). Try again.`;
    }
  }
  if (err instanceof ConsentRequiredError) return 'Milkbox needs your permission to use mb.direct.';
  return 'Couldn’t reach mb.direct. Check your connection and try again.';
}

async function activate(code?: string): Promise<ProRecord> {
  epoch++;
  activating++;
  try {
    const status = code ? await redeemCode(code) : await fetchProStatus();
    const record: ProRecord = { status, checkedAt: Date.now() };
    await save(record);
    return record;
  } finally {
    activating--;
    epoch++;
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
