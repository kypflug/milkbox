/**
 * The feed screen — the private "chat with yourself" and, with a chat scope,
 * a shared chat in someone's OneDrive. Newest drops at the bottom, composer
 * pinned underneath, day dividers between groups. Renders the newest
 * PAGE_SIZE drops; a sentinel at the top pages older ones in from IDB.
 */

import {
  PRIVATE_SCOPE,
  scopeIdOf,
  scopeRefOf,
  type DeviceProfile,
  type DropMeta,
  type DropRecord,
  type Scope,
  type SharePayload,
} from '../types';
import { ulid } from '../utils/ulid';
import { dayKey } from '../utils/format';
import { escapeAttr, escapeHtml } from '../utils/storage';
import { getDeviceId, getDeviceInfo } from '../services/device';
import { isBareUrl, domainOf } from '../services/link-meta';
import * as coordinator from '../services/sync-coordinator';
import * as db from '../services/db';
import { fetchThumbnail, downloadDropFile } from '../services/graph';
import { onBroadcast } from '../services/broadcast';
import { isNotifyEnabled } from '../services/notify';
import { renderDropCard, type DropCardPresentation } from '../components/drop-card';
import { renderDayDivider } from '../components/day-divider';
import { mountComposer, type ComposerApi } from '../components/composer';
import { mountSettingsFlyout, type SettingsFlyoutApi } from './settings';
import { startReconnectFlow } from '../services/chat-flows';
import { getAccountId } from '../services/auth';
import { showToast } from '../components/toast';
import { putShareInbox } from '../services/share-inbox';
import { iconArrowDown, iconBottle, iconChevronDown, iconClose } from '../components/icons';
import { noteDropEdited } from '../services/link-lifecycle';
import { dropKey, getLinkState, linksForDrop, isLive, onLinksChange } from '../services/links';
import { onProChange } from '../services/pro';
import { showLinkSheet } from './link-sheet';
import { createLimiter } from '../utils/limit';

const PAGE_SIZE = 100;

let teardownFns: Array<() => void> = [];
let composerApi: ComposerApi | null = null;
/** The scope the mounted composer sends to. */
let composerScope: Scope | null = null;
let settingsFlyoutApi: SettingsFlyoutApi | null = null;

/**
 * Object URLs for thumbnails — survive re-renders. Keyed, like the two maps
 * below, by the drop within the scope and, for a chat, within the stay the
 * screen was opened on (see `mkey` in renderFeed): these outlive the screen
 * that filled them, and a chat left and joined again is a later stay, whose
 * screen must not be handed what an earlier one fetched or is still fetching.
 * This one and thumbInFlight also name how many times the scope has been
 * re-synced from scratch on this page (`pkey`): that empties the scope's
 * stored media under a screen that stays up, and what the screen held or
 * was fetching is from before it.
 */
const thumbUrls = new Map<string, string>();
/** Preview downloads in flight, keyed like thumbUrls — a re-render mid-download
 *  waits on the same request instead of starting another. */
const thumbInFlight = new Map<string, Promise<Blob | undefined>>();
/** Previews compete with sync for the connection, so only a few at a time. */
const thumbLimiter = createLimiter(3);
/** Drops whose delete is pending the undo window, keyed like thumbUrls. */
const pendingDeletes = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * An unconfirmed share-target payload. Scope switches re-mount the composer,
 * so the payload is held here and re-applied — it follows the user to
 * whichever chat they pick, until they send (or it goes stale). A draft
 * carried across a reload is held only until the scope it was typed in is
 * on screen (see applySharePayload).
 */
let pendingSharePayload: SharePayload | null = null;

/** Closes the open lightbox, if any. */
let closeLightbox: (() => void) | null = null;

/**
 * How long the window has to have been back in view before the chat on
 * screen is taken as read. Coming back to the window is not yet looking at
 * that chat: a notification tap, or a link the OS hands to this window,
 * brings the window forward and routes it to another scope, and the page
 * has no way to know a route is on its way. The worker sends the route
 * ahead of the focus (notificationclick in sw.ts), but an older worker, and
 * a link, bring the window forward first. This is how long such a route is
 * given to arrive. A guess: one that takes longer finds the chat it leaves
 * already marked read.
 */
const RETURN_SETTLE_MS = 400;
/** When the window last came into view from hidden, on performance.now()'s clock. */
let returnedAt = -Infinity;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') returnedAt = performance.now();
});

/**
 * Something on this screen the user has not sent or saved yet: composer
 * text or attachments, a shared payload waiting in it, an open inline edit.
 * A reload would lose it.
 */
export function hasUnsentDraft(): boolean {
  return Boolean(composerApi?.hasDraft() || pendingSharePayload || document.querySelector('.drop-edit'));
}

/**
 * Reload, taking the composer's draft along. The text and the attachments
 * are left in the share inbox, which every start drains into the composer
 * (see share-inbox.ts). An open inline edit is not carried.
 *
 * With a draft to carry, the address bar is made to name this screen's
 * scope first. A screen opened by restoring the last scope has no hash, and
 * its reload would restore whichever scope a window opened last, which can
 * be another window's chat: the draft has to come back where it was typed.
 *
 * If the draft cannot be left there, the page is not reloaded. It still
 * holds the draft, and says so.
 */
export function reloadKeepingDraft(): void {
  const scope = composerScope;
  void stashDraftForReload().then(
    stashed => {
      if (stashed && scope) {
        const hash = scope.kind === 'chat' ? `#chat/${scope.chatId}` : '#private';
        history.replaceState(null, '', `${location.pathname}${location.search}${hash}`);
      }
      location.reload();
    },
    err => {
      console.warn('[Feed] Could not carry the draft across the reload:', err);
      showToast('Couldn’t keep your draft for the reload. Copy it, then reload.', 'error', {
        label: 'Reload anyway',
        onClick: () => location.reload(),
        duration: 10 * 60_000,
      });
    },
  );
}

/**
 * Put what is in the composer where the next start will find it, marked as
 * a draft of this account, typed in this scope. A carried draft still held
 * for another scope (see applySharePayload) goes back there with it. False
 * when the composer holds nothing.
 */
export async function stashDraftForReload(): Promise<boolean> {
  if (pendingSharePayload?.draft) await putShareInbox(pendingSharePayload);
  const draft = composerApi?.draft();
  if (!draft || !composerScope || (!draft.text && !draft.files.length)) return false;
  await putShareInbox({
    text: draft.text,
    files: draft.files,
    receivedAt: Date.now(),
    draft: { accountId: getAccountId(), scopeId: scopeIdOf(composerScope) },
  });
  return true;
}

/** showReloadPrompt has been shown: this page writes nothing until it reloads. */
let reloadAsked = false;

/**
 * Tell the user this page has to be reloaded, with a button that does it
 * and keeps the composer's draft. For a page whose store another window
 * has reset: it can write nothing until it starts again, and from here on
 * it does not route either (see route() in main.ts).
 */
export function showReloadPrompt(message: string): void {
  reloadAsked = true;
  showToast(message, 'info', { label: 'Reload', onClick: reloadKeepingDraft, duration: 10 * 60_000 });
}

/** The user has been asked to reload this page, and it has not reloaded yet. */
export function isReloadAsked(): boolean {
  return reloadAsked;
}

export function teardownScreenListeners(): void {
  closeLightbox?.();
  for (const fn of teardownFns) fn();
  teardownFns = [];
  composerApi?.teardown();
  composerApi = null;
  composerScope = null;
  settingsFlyoutApi?.teardown();
  settingsFlyoutApi = null;
}

export async function renderFeed(
  app: HTMLElement,
  options: { openSettings?: boolean; scope?: Scope } = {},
): Promise<void> {
  const scope: Scope = options.scope ?? PRIVATE_SCOPE;
  const scopeId = scopeIdOf(scope);
  // What this screen's cache writes are made for: the chat as it was held
  // when the screen was drawn.
  const scopeRef = scopeRefOf(scope);
  const isChat = scope.kind === 'chat';
  const title = isChat ? scope.name : 'Milkbox';
  const logLabel = isChat ? `Drops in ${scope.name}` : 'Your drops';

  // A gone or paused chat renders read-only with a banner.
  const chatRecord = isChat ? await db.getChat(scope.chatId) : undefined;
  const chatState = chatRecord?.state ?? 'active';

  // The OS window title (taskbar, window switcher) follows the scope too.
  document.title = title;

  app.innerHTML = `
    <div class="feed-screen">
      <header class="feed-header">
        <div class="feed-header-row">
          <span class="feed-mark">${iconBottle('1.15em')}</span>
          <button class="feed-title-btn" title="Switch chat">
            <span class="feed-wordmark">${escapeHtml(title)}</span><span class="visually-hidden">, switch chat</span>
            <span class="feed-title-chevron">${iconChevronDown('1em')}</span>
            <span class="feed-title-badge" hidden></span>
          </button>
        </div>
      </header>
      <div class="chat-menu-mount"></div>
      <div class="chat-banner" id="chatBanner" hidden></div>
      <div class="feed-scroll" id="feedScroll">
        <div class="feed-sentinel" id="feedSentinel"></div>
        <div class="feed-list" id="feedList" role="log" aria-label="${escapeAttr(logLabel)}"></div>
      </div>
      <div class="composer-region" id="composerRegion">
        <button class="feed-jump" id="feedJump" hidden>${iconArrowDown('1.15em')}</button>
        <div class="settings-flyout-mount"></div>
        <div class="composer-mount" id="composerMount"></div>
      </div>
    </div>
  `;

  const scrollEl = document.getElementById('feedScroll')!;
  const listEl = document.getElementById('feedList')!;

  let visibleCount = PAGE_SIZE;
  let feed: DropRecord[] = [];
  /** The last pass failed — the first-sync copy says so while it retries. */
  let syncFailed = false;
  /** How far the running pass has got fetching drops. */
  let syncProgress: { received: number; total: number } | null = null;
  /** The list markup on screen. A refresh that would rebuild the same list
   *  (older drops landing below the visible window) leaves it alone. */
  let renderedHtml = '';
  // The key of a drop in the maps that outlive this screen (thumbUrls and
  // the two beside it). For a chat it names the stay as well as the scope:
  // a preview request still running for an earlier stay was made with that
  // stay's scope and its cache write is refused, so the screen of a later
  // one asks for its own instead of waiting on it.
  const stayKey = `${scopeId}@${scope.kind === 'chat' ? scope.generation ?? '' : ''}`;
  const mkey = (id: string) => `${stayKey}/${id}`;
  // A preview's key also names how many times this scope has been re-synced
  // from scratch on this page, read as the key is used: "Re-sync from
  // scratch" empties the scope's stored media and leaves this screen up.
  // Previews loaded before it are not shown after it, and one still
  // downloading across it is neither shown nor stored (its cache write
  // carries the count it was asked for under). Another scope's re-sync
  // leaves this one's media, and this count, as they are.
  const previewPrefix = () => `${stayKey}#${db.mediaResetCount(scopeId)}/`;
  const pkey = (id: string) => `${previewPrefix()}${id}`;
  /** The prefix the list on screen was drawn under; none before the first draw. */
  let previewsDrawnFor = '';
  /**
   * Let go of this scope's previews held under any other stay or re-sync
   * than `current`. Only when nothing on screen can still be using them:
   * as this screen opens (the one that drew them is gone), and as the list
   * is replaced after a re-sync.
   */
  const releasePreviewsExcept = (current: string): void => {
    for (const [key, url] of thumbUrls) {
      if (key.startsWith(`${scopeId}@`) && !key.startsWith(current)) {
        URL.revokeObjectURL(url);
        thumbUrls.delete(key);
      }
    }
  };
  releasePreviewsExcept(previewPrefix());

  // Author identity for chat attribution. Resolved from IDB after the first
  // ever fetch; for the private feed it's never awaited on the render path.
  const mePromise = isChat ? coordinator.ensureMe() : Promise.resolve(null);

  /** Informational toasts yield to a pending delete-undo toast (a new toast
   *  would destroy the undo affordance while its timer keeps running). */
  const infoToast = (message: string) => {
    if (pendingDeletes.size === 0) showToast(message);
  };

  /** Within this much of the end, the feed counts as at its newest drop. */
  const BOTTOM_SLACK = 120;

  function distanceFromBottom(): number {
    return scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
  }

  /**
   * The feed is following its newest drop: the user left it at the bottom,
   * and has not scrolled away since. Kept as a fact about where they put
   * it, not measured when the next drop arrives, because what is drawn goes
   * on changing height after it is drawn: an image card grows when its
   * preview loads, the composer grows a line, the window is resized. A feed
   * drawn at the bottom was a screen or more above it by the next arrival,
   * which then left it there, and every arrival after that left it further
   * behind.
   */
  let following = true;
  /** Drops were drawn below the newest one seen, while the feed was not following. */
  let arrivedBelow = false;
  /** The drops in the list as last drawn. */
  let drawnIds = new Set<string>();

  /**
   * While the feed follows, where it is scrolled to is kept here (the
   * observer below), and the browser's own scroll anchoring is switched off.
   * Anchoring holds the view still by moving the scroll position when what
   * is above the view changes height, up as well as down. An image above
   * loses its placeholder text as its preview is set, the position moves up
   * a line, and with a preview in view growing in the same layout that reads
   * exactly like the user scrolling away. With anchoring off, the position
   * of a following feed only goes up when the user moves it, or when the
   * list gets shorter and it is held at the end. Scrolled away, anchoring is
   * what keeps the card being read in place, so there it stays on.
   */
  function setFollowing(value: boolean): void {
    following = value;
    scrollEl.style.overflowAnchor = value ? 'none' : '';
  }
  setFollowing(true);

  /** Following, or near enough to the end to be taken up again. */
  function atBottom(): boolean {
    return following || distanceFromBottom() < BOTTOM_SLACK;
  }

  /** Where the feed was scrolled to when last looked at, to tell which way it moves. */
  let lastScrollTop = 0;

  function scrollToBottom(): void {
    scrollEl.scrollTop = scrollEl.scrollHeight;
    lastScrollTop = scrollEl.scrollTop;
    setFollowing(true);
    arrivedBelow = false;
    updateJump();
  }

  /** A card in view, and how far its top is below the top of the feed's viewport. */
  type ReadingPlace = Array<{ id: string; top: number }>;

  /**
   * Where the user is reading: the first few cards in view, top one first.
   * A few, because the first may not be in the list that is drawn next.
   */
  function readingPlace(): ReadingPlace {
    const edge = scrollEl.getBoundingClientRect().top;
    const place: ReadingPlace = [];
    for (const card of listEl.querySelectorAll<HTMLElement>('.drop-card')) {
      const box = card.getBoundingClientRect();
      if (box.bottom <= edge) continue;
      place.push({ id: card.dataset.dropId ?? '', top: box.top - edge });
      if (place.length === 4) break;
    }
    return place;
  }

  /** Scroll the list as now drawn so that the card the user was on is back where it was. */
  function returnTo(place: ReadingPlace): void {
    const edge = scrollEl.getBoundingClientRect().top;
    for (const { id, top } of place) {
      const card = listEl.querySelector<HTMLElement>(`[data-drop-id="${CSS.escape(id)}"]`);
      if (!card) continue;
      scrollEl.scrollTop += card.getBoundingClientRect().top - edge - top;
      lastScrollTop = scrollEl.scrollTop;
      return;
    }
  }

  // The way back to the newest drop, offered once the feed is more than a
  // screen above it, or sooner when drops have arrived down there unseen.
  const jumpEl = document.getElementById('feedJump') as HTMLButtonElement;
  let jumpShown = '';
  function updateJump(): void {
    const show = !atBottom() && (arrivedBelow || distanceFromBottom() > scrollEl.clientHeight);
    // Scroll events come many to the second: touch the button only on a change.
    const state = show ? (arrivedBelow ? 'new' : 'far') : '';
    if (state === jumpShown) return;
    jumpShown = state;
    const label = arrivedBelow ? 'New drops below. Jump to latest' : 'Jump to latest';
    jumpEl.hidden = !show;
    jumpEl.classList.toggle('feed-jump--new', show && arrivedBelow);
    jumpEl.title = label;
    jumpEl.setAttribute('aria-label', label);
  }
  jumpEl.addEventListener('click', scrollToBottom);

  // Where the user leaves the feed decides whether it follows. A feed that
  // is following stops only by being scrolled up and away: the event for a
  // scroll to the bottom made here can arrive after the list has grown again
  // (previews load in bursts), and the distance it would measure then is the
  // list's doing, not the user's.
  scrollEl.addEventListener(
    'scroll',
    () => {
      const movedUp = scrollEl.scrollTop < lastScrollTop - 1;
      lastScrollTop = scrollEl.scrollTop;
      if (!following || movedUp) setFollowing(distanceFromBottom() < BOTTOM_SLACK);
      if (following) arrivedBelow = false;
      updateJump();
    },
    { passive: true },
  );

  // A feed that is following stays on its newest drop when the list changes
  // height under it, or the room it is shown in does. Neither is a scroll,
  // so neither is heard above. The observer runs after layout and before
  // the frame is painted: the list is not seen out of place in between.
  const sizes = new ResizeObserver(() => {
    if (atBottom()) scrollToBottom();
    else updateJump();
  });
  sizes.observe(scrollEl);
  sizes.observe(listEl);
  teardownFns.push(() => sizes.disconnect());

  function permsFor(own: boolean): { canEdit: boolean; canDelete: boolean } {
    if (!isChat) return { canEdit: true, canDelete: true };
    return { canEdit: own, canDelete: own || scope.role === 'host' };
  }

  /**
   * Short links (Pro): drops you wrote, once they're sent. A file or image
   * drop also needs its file in OneDrive (its item id), where the link's
   * sharing links go.
   */
  function canShortLink(record: DropRecord, wrote: boolean): boolean {
    const { kind, file } = record.meta;
    if (!wrote || record.state) return false;
    return kind === 'link' || kind === 'text' || ((kind === 'file' || kind === 'image') && Boolean(file?.itemId));
  }

  /** This screen has been taken down. A refresh can still be under way. */
  let left = false;
  /**
   * The user is looking at this chat, so what the feed draws is read: the
   * window is in view, with this screen up, and has been for a moment (see
   * RETURN_SETTLE_MS). Never set for the private feed, which has no unread
   * count.
   */
  let looking = false;
  let lookTimer: ReturnType<typeof setTimeout> | undefined;
  teardownFns.push(() => {
    left = true;
    clearTimeout(lookTimer);
  });

  /** Re-render deferred while an inline editor is open — any member posting
   *  would otherwise destroy in-progress typing (full-innerHTML pipeline). */
  let pendingRefresh: { stick?: boolean } | null = null;

  async function refresh(opts: { stick?: boolean } = {}): Promise<void> {
    if (listEl.querySelector('.drop-edit')) {
      pendingRefresh = { ...(pendingRefresh ?? {}), ...opts };
      return;
    }
    const [loadedFeed, profiles, me, links] = await Promise.all([
      coordinator.loadFeed(scopeId),
      isChat ? Promise.resolve([] as DeviceProfile[]) : coordinator.loadDeviceProfiles(),
      mePromise,
      getLinkState(),
    ]);
    feed = loadedFeed;
    const deviceLabels = buildDeviceLabels(profiles);
    const currentDeviceId = getDeviceId();
    const visible = feed.slice(-visibleCount).filter(r => !pendingDeletes.has(mkey(r.meta.id)));

    let html = '';
    if (visible.length === 0) {
      // Before the first pass lands, empty means "not here yet", not "nothing".
      const fetching = chatState === 'active' && (await coordinator.isFirstSyncPending(scopeId));
      let emptyTitle = isChat ? 'Say hello' : 'The milkbox is empty';
      let emptyDek = isChat
        ? `Drops shared here appear for everyone in ${escapeHtml(scope.name)}.`
        : 'Drop a note, a link, or a file below. It shows up on every device you sign in on.';
      if (fetching) {
        emptyTitle = isChat ? `Fetching ${escapeHtml(scope.name)}` : 'Fetching your drops';
        emptyDek = syncFailed
          ? 'Couldn’t reach OneDrive yet — retrying.'
          : syncProgress?.total
            ? `${syncProgress.received} of ${syncProgress.total} — keep Milkbox open until it finishes.`
            : 'First sync on this device — keep Milkbox open until it finishes.';
      }
      html = `
        <div class="feed-empty">
          <div class="feed-empty-glyph">${iconBottle('40px')}</div>
          <p class="feed-empty-title">${emptyTitle}</p>
          <p class="feed-empty-dek">${emptyDek}</p>
        </div>`;
    } else {
      let lastDay = '';
      for (const record of visible) {
        const day = dayKey(record.meta.createdAt);
        if (day !== lastDay) {
          html += renderDayDivider(record.meta.createdAt);
          lastDay = day;
        }
        let own: boolean;
        let attributionLabel: string;
        if (isChat) {
          own = !!me && record.meta.author?.id === me.id;
          attributionLabel = record.meta.author?.name ?? scope.host.name;
        } else {
          const profileId = record.meta.device.id;
          own = profileId === currentDeviceId;
          attributionLabel = (profileId && deviceLabels.get(profileId)) || record.meta.device.name;
        }
        const presentation: DropCardPresentation = {
          side: own ? 'sent' : 'received',
          attributionLabel,
          ...permsFor(own),
          // `own` is this device's drops in the private feed; all of them are yours.
          canLink: links.canLink && canShortLink(record, isChat ? own : true),
          // Pro only, like the action: after Pro ends, links stay in Settings › Pro.
          linked: links.canLink && links.liveByDrop.has(dropKey(scopeId, record.meta.id)),
        };
        html += renderDropCard(record, presentation);
      }
    }
    // An editor opened while the feed was loading: don't rebuild under it.
    if (listEl.querySelector('.drop-edit')) {
      pendingRefresh = { ...(pendingRefresh ?? {}), ...opts };
      return;
    }
    // Read now, not before the awaits above — the user may have started
    // scrolling up in the meantime.
    const stick = opts.stick ?? atBottom();
    // The same list is drawn again all the same after a re-sync from
    // scratch: a quick one has every drop back before this runs, and the
    // previews on screen would be the ones from before it.
    const prefix = previewPrefix();
    const rebuilt = html !== renderedHtml || prefix !== previewsDrawnFor;
    // An older page is coming in at the top (the caller asks for the list
    // not to move): every card in view is about to be a page further down.
    // The list is replaced whole, so the browser has no node left to hold
    // the view by, and the scroll position, kept as the number it was, is
    // the top of the new page: a hundred cards above the one being read.
    // The cards in view are noted, to scroll back to.
    const place = rebuilt && opts.stick === false ? readingPlace() : null;
    if (rebuilt) {
      listEl.innerHTML = html;
      renderedHtml = html;
      // The list now ends on a drop it did not hold before, and the user is
      // somewhere else in the feed: something new is down there, unseen. (A
      // delete of the last drop ends the list on one it did hold, and an
      // older page arriving at the top does not change its end.)
      const newest = visible.length ? visible[visible.length - 1].meta.id : undefined;
      if (!stick && newest && drawnIds.size > 0 && !drawnIds.has(newest)) arrivedBelow = true;
      drawnIds = new Set(visible.map(record => record.meta.id));
      if (prefix !== previewsDrawnFor) {
        // The list just replaced was the last to use the earlier previews.
        // They go, and each preview has its one retry again.
        previewsDrawnFor = prefix;
        releasePreviewsExcept(prefix);
        thumbRetried.clear();
      }
      hydrateImages();
      hydrateFavicons();
      if (place) returnTo(place);
    }
    // A list left untouched stays where the user has it, unless the caller
    // asked for the bottom (a send, the first paint).
    if (rebuilt ? stick : opts.stick === true) scrollToBottom();
    else updateJump();

    // Read only while the user is looking at the chat (see `looking`), and
    // not by a screen they have already left: this refresh was under way
    // when they went to another feed, and nothing it drew was shown. The
    // list is no sign of that: it stays in the document until the route to
    // the next feed has drawn it, several reads of the store later.
    if (looking && !left && document.visibilityState === 'visible' && listEl.isConnected) {
      const lastId = feed.length ? feed[feed.length - 1].meta.id : undefined;
      // What was drawn: the page of the feed that is in the list, not all of it.
      void coordinator
        .markScopeRead(scope, lastId, new Set(visible.map(record => record.meta.id)))
        .catch(err => console.debug('[Chats] Mark read failed:', err));
    }
  }

  function flushPendingRefresh(): void {
    const queued = pendingRefresh;
    pendingRefresh = null;
    if (queued) void refresh(queued);
  }

  /**
   * Coalesced refresh for sync events. A first sync commits a batch every
   * few hundred milliseconds and each refresh re-reads the feed from IDB,
   * so one runs at a time, at most every REFRESH_MIN_MS, and requests that
   * arrive meanwhile fold into a single trailing run.
   */
  const REFRESH_MIN_MS = 300;
  let refreshWanted = false;
  let refreshRunning = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let lastRefreshAt = 0;
  teardownFns.push(() => clearTimeout(refreshTimer));

  function scheduleRefresh(): void {
    refreshWanted = true;
    if (refreshRunning || refreshTimer) return;
    const wait = Math.max(0, lastRefreshAt + REFRESH_MIN_MS - performance.now());
    refreshTimer = setTimeout(() => void runScheduledRefresh(), wait);
  }

  async function runScheduledRefresh(): Promise<void> {
    refreshTimer = undefined;
    if (!refreshWanted || !listEl.isConnected) return;
    refreshWanted = false;
    refreshRunning = true;
    try {
      await refresh();
    } catch (err) {
      console.debug('[Feed] Refresh failed:', err);
    } finally {
      refreshRunning = false;
      lastRefreshAt = performance.now();
      if (refreshWanted) scheduleRefresh();
    }
  }

  /**
   * Take the chat as looked at once the window has stayed in view, with this
   * screen up, for `wait` more milliseconds, and refresh then, which marks
   * read what the feed drew before that: while the window was hidden, or in
   * those first moments. Nothing else would. A window the user comes back
   * to syncs only what moved, so a feed that already shows everything is
   * not drawn again, and the unread count its arrivals were given while the
   * window was hidden would stand until something else refreshed the feed.
   */
  function startLooking(wait: number): void {
    stopLooking();
    if (!isChat) return;
    lookTimer = setTimeout(() => {
      looking = true;
      scheduleRefresh();
    }, wait);
  }

  /** Nothing drawn from here on is read: the window is hidden, or only just back. */
  function stopLooking(): void {
    clearTimeout(lookTimer);
    looking = false;
  }

  /**
   * Load preview bytes for image drops: memory → IDB → Graph thumbnail →
   * (fallback) the full image itself. Graph may not have generated a
   * thumbnail yet for a fresh upload, so a miss earns one retry rather
   * than leaving the card blank forever.
   */
  const FULL_IMAGE_PREVIEW_LIMIT = 10 * 1024 * 1024;
  /** A full image standing in for a preview gets this long, then gives its slot back. */
  const FULL_IMAGE_PREVIEW_TIMEOUT_MS = 120_000;
  const thumbRetried = new Set<string>();
  let thumbRetryTimer: ReturnType<typeof setTimeout> | undefined;
  teardownFns.push(() => clearTimeout(thumbRetryTimer));
  // Previews still waiting for a slot are dropped when this screen goes, so
  // the next scope's previews don't queue behind this one's.
  const previewsAbort = new AbortController();
  teardownFns.push(() => previewsAbort.abort());

  /** One retry sweep for every preview that missed, not one per image. */
  function scheduleThumbRetry(delayMs = 4000): void {
    if (thumbRetryTimer) return;
    thumbRetryTimer = setTimeout(() => {
      thumbRetryTimer = undefined;
      if (listEl.isConnected) hydrateImages();
    }, delayMs);
  }

  function loadPreview(id: string): Promise<Blob | undefined> {
    const key = pkey(id);
    let pending = thumbInFlight.get(key);
    if (!pending) {
      pending = fetchPreview(id, db.mediaResetCount(scopeId)).finally(() => thumbInFlight.delete(key));
      thumbInFlight.set(key, pending);
    }
    return pending;
  }

  /** `asOf` is the scope's re-sync count as the preview is asked for: what comes back is cached only while it stands. */
  async function fetchPreview(id: string, asOf: number): Promise<Blob | undefined> {
    const file = feed.find(r => r.meta.id === id)?.meta.file;
    const itemId = file?.itemId;
    if (!file || !itemId || coordinator.isThrottled()) return undefined;
    try {
      return await thumbLimiter(async () => {
        // Checked again now that this preview has a slot: it may have been
        // queued before another one's 429 raised the gate. Reported as a
        // miss, the caller sweeps again once the gate lifts.
        if (coordinator.isThrottled()) return undefined;
        const fetched = await fetchThumbnail(scope, itemId);
        if (fetched) {
          await db.putThumb(scopeRef, id, fetched, asOf).catch(() => {});
          return fetched;
        }
        // No thumbnail (not generated yet, or unsupported format) — the
        // image itself is small enough to be its own preview.
        if (file.size > FULL_IMAGE_PREVIEW_LIMIT) return undefined;
        const blob = await downloadDropFile(scope, itemId, { timeoutMs: FULL_IMAGE_PREVIEW_TIMEOUT_MS });
        await db.putCachedBlob(scopeRef, id, blob, asOf).catch(() => {});
        return blob;
      }, previewsAbort.signal);
    } catch (err) {
      // Offline or transient; a throttle also pauses sync and polling.
      coordinator.noteThrottle(err);
      return undefined;
    }
  }

  function hydrateImages(): void {
    // Newest first: the list is pinned to the bottom, so the last cards are
    // the ones on screen, and previews queue for a few slots in this order.
    const pending = [...listEl.querySelectorAll<HTMLImageElement>('img[data-thumb-id]:not(.loaded)')].reverse();
    pending.forEach(async img => {
      const id = img.dataset.thumbId!;
      const key = pkey(id);
      const cached = thumbUrls.get(key);
      if (cached) {
        img.src = cached;
        img.classList.add('loaded');
        return;
      }
      let blob = (await db.getThumb(scopeId, id).catch(() => undefined))
        || (await db.getCachedBlob(scopeId, id).catch(() => undefined));
      if (!blob) {
        blob = await loadPreview(id);
        if (!blob && coordinator.isThrottled()) {
          // Throttled — this miss, or the gate that kept the request from
          // being made at all. That isn't the image's one retry: sweep
          // again once the gate lifts.
          scheduleThumbRetry(coordinator.throttledForMs() + 1000);
        } else if (!blob && !thumbRetried.has(id)) {
          thumbRetried.add(id);
          scheduleThumbRetry();
        }
      }
      // Not for a screen that has gone meanwhile: nothing would show the
      // URL, and it would sit in the map under this screen's key. Nor when
      // this scope was re-synced from scratch meanwhile: these bytes were
      // read or asked for before it, and the list drawn after it (refresh
      // draws one, whatever the list holds) asks again.
      if (blob && listEl.isConnected && pkey(id) === key) {
        // Two cards waiting on one download share one object URL.
        let url = thumbUrls.get(key);
        if (!url) {
          url = URL.createObjectURL(blob);
          thumbUrls.set(key, url);
        }
        img.src = url;
        img.classList.add('loaded');
      }
    });
  }

  function hydrateFavicons(): void {
    listEl.querySelectorAll<HTMLImageElement>('.drop-link-favicon').forEach(img => {
      if (img.complete && img.naturalWidth > 0) img.classList.add('loaded');
      else img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
    });
  }

  // ── sending ──

  function buildDrops(text: string, files: File[]): Array<{ meta: DropMeta; blob?: Blob }> {
    const device = getDeviceInfo();
    const out: Array<{ meta: DropMeta; blob?: Blob }> = [];
    const caption = files.length > 0 ? text : '';

    for (const file of files) {
      const isImage = file.type.startsWith('image/');
      const id = ulid();
      out.push({
        meta: {
          v: 1,
          id,
          kind: isImage ? 'image' : 'file',
          createdAt: Date.now(),
          device,
          ...(caption ? { text: caption } : {}),
          file: {
            name: file.name,
            size: file.size,
            mime: file.type || 'application/octet-stream',
            path: `files/${id}/${sanitizeName(file.name)}`,
          },
        },
        blob: file,
      });
    }

    const trimmed = text.trim();
    if (trimmed && files.length === 0) {
      const id = ulid();
      if (isBareUrl(trimmed)) {
        out.push({
          meta: {
            v: 1, id, kind: 'link', createdAt: Date.now(), device,
            url: trimmed,
            link: { domain: domainOf(trimmed) },
          },
        });
      } else {
        out.push({
          meta: { v: 1, id, kind: 'text', createdAt: Date.now(), device, text: trimmed },
        });
      }
    }
    return out;
  }

  async function measureImage(blob: Blob): Promise<{ width: number; height: number } | null> {
    try {
      const bitmap = await createImageBitmap(blob);
      const dims = { width: bitmap.width, height: bitmap.height };
      bitmap.close();
      return dims;
    } catch {
      return null;
    }
  }

  async function send(text: string, files: File[]): Promise<void> {
    // Whatever was shared has found its home. A carried draft still held is
    // waiting for another scope's composer, and goes on waiting.
    const shared = pendingSharePayload?.draft ? null : pendingSharePayload;
    if (shared) pendingSharePayload = null;
    const drops = buildDrops(text, files);
    let queued = 0;
    try {
      for (const drop of drops) {
        if (drop.meta.kind === 'image' && drop.blob) {
          const dims = await measureImage(drop.blob);
          if (dims && drop.meta.file) {
            drop.meta.file.width = dims.width;
            drop.meta.file.height = dims.height;
          }
        }
        await coordinator.enqueueCreate(scope, drop.meta, drop.blob);
        queued++;
      }
    } catch (err) {
      // The composer emptied itself when it handed this over, and what was
      // not queued is going nowhere. It goes back into the composer. With
      // attachments there is a drop per file, in order, so the files from
      // the failed one on.
      if (listEl.isConnected) {
        composerApi?.restore(text, files.slice(queued));
        if (!queued && shared) pendingSharePayload = shared;
      }
      if (err instanceof db.StaleStoreError) {
        // Another window has reset the store: this page is refused every
        // write until it reloads. The prompt stays up, and its reload takes
        // the draft along.
        showReloadPrompt('This window is out of date and can’t send. Reload it; your draft comes along.');
      } else {
        showToast(err instanceof Error ? err.message : 'Could not send', 'error');
      }
      if (queued) await refresh({ stick: true });
      return;
    }
    await refresh({ stick: true });
  }

  composerApi = mountComposer(
    document.getElementById('composerMount')!,
    (text, files) => void send(text, files),
    name => showToast(`"${name}" is over 250 MB — too big for the milkbox`, 'error'),
    () => coordinator.requestSync(scope, { force: true }),
    { placeholder: isChat ? `Message ${scope.name}` : undefined },
  );
  composerScope = scope;

  /**
   * Draw this chat's screen again, on the record that is held now. The URL
   * is made to name the chat first: a screen opened by restoring the last
   * scope (a bare launch) has no hash, and routing on that a second time
   * draws the private feed. The query string is kept as it is.
   */
  const redrawThisChat = (): void => {
    if (scope.kind !== 'chat') return;
    history.replaceState(null, '', `${location.pathname}${location.search}#chat/${scope.chatId}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  };

  // Gone / paused chat: banner + composer greyed out. Read-only otherwise.
  const banner = document.getElementById('chatBanner')!;
  if (isChat && chatState !== 'active') {
    banner.hidden = false;
    if (chatState === 'gone') {
      banner.innerHTML = `
        <span class="chat-banner-text">You no longer have access to this chat. Showing what was last synced.</span>
        <button class="chat-banner-action" data-banner="remove">Remove from list</button>`;
      composerApi.setDisabled(true, 'No access');
    } else {
      banner.innerHTML = `
        <span class="chat-banner-text">This chat is paused — Milkbox lost its OneDrive access.</span>
        <button class="chat-banner-action" data-banner="reconnect">Reconnect</button>`;
      composerApi.setDisabled(true, 'Paused');
    }
    banner.addEventListener('click', async e => {
      const action = (e.target as HTMLElement).closest<HTMLElement>('[data-banner]')?.dataset.banner;
      if (action === 'remove') {
        let removed: boolean;
        try {
          removed = await coordinator.removeChatLocally(scope.chatId, { generation: scope.generation });
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'Could not remove the chat', 'error');
          return;
        }
        if (!removed) {
          // Joined again in another tab since this screen was drawn. That
          // later stay is not the gone chat this button is for: it stays,
          // and this screen is drawn again, on it.
          showToast(`${scope.name} was joined again in another tab, so it is still here.`, 'error');
          redrawThisChat();
          return;
        }
        history.replaceState(null, '', '/');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      } else if (action === 'reconnect') {
        startReconnectFlow(scope.chatId);
      }
    });
  }

  const settingsTrigger = app.querySelector<HTMLButtonElement>('.composer-settings')!;
  settingsFlyoutApi = mountSettingsFlyout(
    app.querySelector<HTMLElement>('.settings-flyout-mount')!,
    settingsTrigger,
    app.querySelector<HTMLElement>('.feed-header-row')!,
  );
  if (options.openSettings) settingsFlyoutApi.open();

  // ── card actions (event delegation) ──

  listEl.addEventListener('click', async e => {
    const target = e.target as HTMLElement;
    const actionEl = target.closest<HTMLElement>('[data-action]');
    if (!actionEl) return;
    const card = actionEl.closest<HTMLElement>('[data-drop-id]');
    if (!card) return;
    const id = card.dataset.dropId!;
    const record = feed.find(r => r.meta.id === id);
    if (!record) return;
    const action = actionEl.dataset.action!;

    // Re-check moderation on dispatch — the DOM is user-editable, the rules
    // aren't (soft-enforced, but not bypassable by editing a button in).
    const me = await mePromise;
    const own = isChat ? !!me && record.meta.author?.id === me.id : true;
    const perms = permsFor(own);

    switch (action) {
      case 'copy': {
        const value = record.meta.kind === 'link' ? record.meta.url || '' : record.meta.text || '';
        try {
          await navigator.clipboard.writeText(value);
          infoToast('Copied');
        } catch {
          showToast('Copy failed', 'error');
        }
        break;
      }
      case 'download':
        await downloadFile(record);
        break;
      case 'lightbox':
        await openLightbox(record);
        break;
      case 'edit':
        if (perms.canEdit) startInlineEdit(card, record);
        break;
      case 'delete':
        if (perms.canDelete) scheduleDelete(record);
        break;
      case 'short-link':
        if (canShortLink(record, own) && (await getLinkState()).canLink) showLinkSheet(record.meta, scopeId);
        break;
      case 'retry':
      case 'discard':
        // A refused or failed write leaves the row and its card as they were.
        try {
          // For the send this card was drawn from, not whatever is queued
          // under the drop by now (see DropRecord.sendToken). Read off the
          // card, not from `feed`: a refresh that finds the inline editor
          // open keeps the cards in place, and by then `feed` can describe
          // a newer row than the one this card shows.
          const token = card.dataset.sendToken;
          if (action === 'retry') await coordinator.retryOutboxRecord(id, token);
          else await coordinator.discardOutboxRecord(id, token);
        } catch (err) {
          showToast(err instanceof Error ? err.message : `Could not ${action} the drop`, 'error');
        }
        break;
    }
  });

  function scheduleDelete(record: DropRecord): void {
    const id = record.meta.id;
    const timer = setTimeout(() => {
      pendingDeletes.delete(mkey(id));
      coordinator.enqueueDelete(scope, id).catch(err => {
        // Nothing was queued: say so, and have whichever screen shows this
        // scope now draw the drop again (this one may be long gone).
        showToast(err instanceof Error ? err.message : 'Could not delete the drop', 'error');
        coordinator.refreshFromCache(scopeId);
      });
    }, 5000);
    pendingDeletes.set(mkey(id), timer);
    void refresh();
    void announceDelete(id, timer);
  }

  /** The delete has started counting down: say so, with its way back, and that the drop's short links go with it. */
  async function announceDelete(id: string, timer: ReturnType<typeof setTimeout>): Promise<void> {
    const links = await linksForDrop(scopeId, id).catch(() => []);
    const live = links.filter(link => isLive(link)).length;
    const ending = live === 0 ? '' : live === 1 ? '. Its short link stops working' : `. Its ${live} short links stop working`;
    showToast(`Drop deleted${ending}`, 'info', {
      label: 'Undo',
      duration: 5000,
      onClick: () => {
        clearTimeout(timer);
        pendingDeletes.delete(mkey(id));
        // The toast outlives this screen: if the scope has been drawn again
        // since, that screen is the one hiding the drop, and is told.
        if (listEl.isConnected) void refresh();
        else coordinator.refreshFromCache(scopeId);
      },
    });
  }

  async function downloadFile(record: DropRecord): Promise<void> {
    const f = record.meta.file;
    if (!f) return;
    const asOf = db.mediaResetCount(scopeId);
    try {
      let blob = await db.getCachedBlob(scopeId, record.meta.id).catch(() => undefined);
      if (!blob) {
        if (!f.itemId) {
          infoToast('Still uploading…');
          return;
        }
        infoToast('Downloading…');
        blob = await downloadDropFile(scope, f.itemId);
        if (record.meta.kind === 'image') {
          await db.putCachedBlob(scopeRef, record.meta.id, blob, asOf).catch(() => {});
        }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = f.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (err) {
      console.warn('Download failed:', err);
      showToast('Download failed — are you offline?', 'error');
    }
  }

  async function openLightbox(record: DropRecord): Promise<void> {
    const f = record.meta.file;
    if (!f) return;
    const overlay = document.createElement('div');
    overlay.className = 'lightbox';
    overlay.innerHTML = `
      <button class="lightbox-close" aria-label="Close">${iconClose('1.3em')}</button>
      <img class="lightbox-img" alt="${escapeAttr(f.name)}">
      <div class="lightbox-caption">${escapeHtml(f.name)}</div>
    `;
    const close = () => {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
      if (closeLightbox === close) closeLightbox = null;
    };
    overlay.addEventListener('click', e => {
      if (e.target === overlay || (e.target as HTMLElement).closest('.lightbox-close')) close();
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    // It hangs off <body>, not the feed: closed with the screen, or it
    // would outlive it (a scope switch, another tab signing out).
    closeLightbox?.();
    closeLightbox = close;

    const img = overlay.querySelector<HTMLImageElement>('.lightbox-img')!;
    // Show the thumb instantly, then swap in the full-res image
    const thumbUrl = thumbUrls.get(pkey(record.meta.id));
    if (thumbUrl) img.src = thumbUrl;
    const asOf = db.mediaResetCount(scopeId);
    try {
      let blob = await db.getCachedBlob(scopeId, record.meta.id).catch(() => undefined);
      if (!blob && f.itemId) {
        blob = await downloadDropFile(scope, f.itemId);
        await db.putCachedBlob(scopeRef, record.meta.id, blob, asOf).catch(() => {});
      }
      if (blob) img.src = URL.createObjectURL(blob);
    } catch { /* keep the thumb */ }
  }

  function startInlineEdit(card: HTMLElement, record: DropRecord): void {
    const isLink = record.meta.kind === 'link';
    const contentEl = card.querySelector<HTMLElement>(isLink ? '.drop-link' : '.drop-text');
    if (!contentEl || card.querySelector('.drop-edit')) return;
    const editor = document.createElement('div');
    editor.className = 'drop-edit';
    editor.innerHTML = `
      ${
        isLink
          ? '<input class="drop-edit-input" type="url" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="done" aria-label="Edit address">'
          : '<textarea class="drop-edit-input" aria-label="Edit drop"></textarea>'
      }
      <div class="drop-edit-row">
        <button class="drop-edit-cancel">Cancel</button>
        <button class="drop-edit-save">Save</button>
      </div>
    `;
    const input = editor.querySelector<HTMLTextAreaElement | HTMLInputElement>('.drop-edit-input')!;
    const before = (isLink ? record.meta.url : record.meta.text) || '';
    input.value = before;
    contentEl.replaceWith(editor);
    // The list no longer matches its markup — the next refresh must rebuild.
    renderedHtml = '';
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);

    // Remove the editor before re-rendering so the deferred-refresh guard
    // can't wedge on our own editor node.
    const closeEditor = () => {
      editor.remove();
      flushPendingRefresh();
    };
    editor.querySelector('.drop-edit-cancel')!.addEventListener('click', () => {
      closeEditor();
      void refresh();
    });
    const saveBtn = editor.querySelector<HTMLButtonElement>('.drop-edit-save')!;
    if (isLink) {
      input.addEventListener('keydown', e => {
        if ((e as KeyboardEvent).key === 'Enter') saveBtn.click();
      });
    }
    saveBtn.addEventListener('click', async () => {
      const typed = input.value.trim();
      if (!typed || typed === before) {
        closeEditor();
        void refresh();
        return;
      }
      if (isLink && !isBareUrl(typed)) {
        showToast('Enter a web address that starts with http:// or https://', 'error');
        input.focus();
        return;
      }
      // A title came with the old address.
      const content = isLink ? { url: typed, link: { domain: domainOf(typed) } } : { text: typed };
      const meta: DropMeta = { ...record.meta, ...content, editedAt: Date.now() };
      // The editor stays until the edit is queued. If it is refused, what
      // was typed is still there, to copy or to try again; Cancel draws the
      // card as stored.
      saveBtn.disabled = true;
      try {
        await coordinator.enqueueEdit(scope, meta);
      } catch (err) {
        saveBtn.disabled = false;
        if (err instanceof db.StaleStoreError) {
          // As for a send. An open edit is not carried across the reload.
          showReloadPrompt('This window is out of date and can’t save. Copy your edit, then reload.');
        } else {
          showToast(err instanceof Error ? err.message : 'Could not save the edit', 'error');
        }
        return;
      }
      // Its short links follow, once it's in OneDrive.
      void noteDropEdited(scopeId, meta).catch(err => console.debug('[Links] Could not queue an edit for its links:', err));
      closeEditor();
      void refresh();
    });
  }

  // ── pagination sentinel ──

  const sentinel = document.getElementById('feedSentinel')!;
  const observer = new IntersectionObserver(entries => {
    if (entries.some(e => e.isIntersecting) && visibleCount < feed.length) {
      visibleCount += PAGE_SIZE;
      // Not to the bottom, and not left at the top either: the card being
      // read stays where it is (see refresh). That also takes the sentinel
      // out of view, so the page after this one waits for the user to
      // scroll up to it.
      void refresh({ stick: false });
    }
  });
  observer.observe(sentinel);
  teardownFns.push(() => observer.disconnect());

  // ── sync wiring ──

  // The chat we are showing left the registry (left or deleted on another
  // device, or in another tab): say so and fall back to the private feed.
  const leaveRemovedChat = (chatId: string, name: string | undefined) => {
    if (!isChat || chatId !== scope.chatId) return;
    showToast(`${name ?? scope.name} is no longer on this account`);
    history.replaceState(null, '', '/');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  };

  // The chat was renamed (here, on another device, or in another tab):
  // retitle in place rather than re-rendering the feed.
  const applyRename = async () => {
    if (scope.kind !== 'chat') return;
    const record = await db.getChat(scope.chatId);
    if (!record) return;
    // Access ended, was paused or came back since this screen was drawn:
    // draw it again, so the banner, the composer and the empty-feed copy all
    // follow (an empty chat would otherwise keep saying it is retrying).
    //
    // The same when the chat held is no longer the stay this screen opened
    // on: left and joined again in another tab, with the removal's own
    // broadcast missed (it can arrive before this screen is listening). The
    // screen would go on drawing the later stay's drops, which are stored
    // under the same scope, while its sends and its mark-read are refused
    // as an earlier stay's. Drawn again, it opens on the stay that is held.
    if (((record.state ?? 'active') !== chatState || record.generation !== scope.generation) && listEl.isConnected) {
      redrawThisChat();
      return;
    }
    if (record.name === scope.name) return;
    scope.name = record.name;
    const wordmark = app.querySelector<HTMLElement>('.feed-wordmark');
    if (wordmark) wordmark.textContent = record.name;
    document.title = record.name;
    listEl.setAttribute('aria-label', `Drops in ${record.name}`);
    if (chatState === 'active') composerApi?.setPlaceholder(`Message ${record.name}`);
    if (feed.length === 0) void refresh();
  };
  const onChatsChanged = () => void applyRename().catch(err => console.debug('[Chats] Retitle failed:', err));

  const offCoordinator = coordinator.onCoordinatorEvent(event => {
    if (event.type === 'chats-changed') {
      onChatsChanged(); // the list itself is the switcher's concern
      return;
    }
    if (event.type === 'chat-removed') {
      leaveRemovedChat(event.chatId, event.name);
      return;
    }
    if (event.scopeId !== scopeId) return;
    switch (event.type) {
      case 'sync-start':
        composerApi?.setSyncState('syncing');
        // A pass that was stopped (a re-sync from scratch) ends without a
        // word, its count still standing. The pass starting now has none
        // yet, and an empty first-sync screen must not show the old one.
        syncProgress = null;
        if (feed.length === 0) scheduleRefresh();
        break;
      case 'sync-progress':
        syncProgress = { received: event.received, total: event.total };
        composerApi?.setSyncState('syncing', syncProgress);
        if (feed.length === 0) scheduleRefresh();
        break;
      case 'sync-complete':
        composerApi?.setSyncState('synced');
        syncProgress = null;
        syncFailed = false;
        // An empty feed may have been saying "fetching": a pass that found
        // nothing emits no feed-updated, so re-read the copy here.
        if (feed.length === 0) scheduleRefresh();
        // Previews that missed (offline, throttled, thumbnail not generated
        // yet) get another try once a pass has got through.
        if (listEl.querySelector('img[data-thumb-id]:not(.loaded)')) {
          thumbRetried.clear();
          hydrateImages();
        }
        break;
      case 'sync-error':
        composerApi?.setSyncState('error');
        syncProgress = null;
        syncFailed = true;
        // An empty first-sync screen says it is retrying.
        if (feed.length === 0) scheduleRefresh();
        break;
      case 'feed-updated':
        scheduleRefresh();
        break;
      case 'drop-conflict':
        showToast('A drop you changed was edited or removed by someone else', 'error');
        break;
      case 'drop-gone':
        showToast('A drop you edited was deleted on another device', 'error');
        break;
      case 'drop-progress': {
        const bar = listEl.querySelector<HTMLElement>(
          `[data-drop-id="${CSS.escape(event.dropId)}"] .drop-image-progress`,
        );
        if (bar) {
          bar.hidden = false;
          const fill = bar.querySelector<HTMLElement>('.drop-image-progress-fill');
          if (fill) fill.style.width = `${Math.round(event.fraction * 100)}%`;
        }
        break;
      }
    }
  });
  teardownFns.push(offCoordinator);

  // Pro turned on or off, or a link made or revoked (here, in Settings, or
  // by a refresh): the Link action and the LINKED tags follow.
  teardownFns.push(onLinksChange(scheduleRefresh), onProChange(scheduleRefresh));

  const offBroadcast = onBroadcast(event => {
    if (event.type === 'sync-complete' || event.type === 'drop-mutated') {
      // Old builds broadcast without a scopeId — treat those as ours.
      coordinator.refreshFromCache(event.scopeId ?? scopeId);
    } else if (event.type === 'chats-changed') {
      if (event.removedChatId) leaveRemovedChat(event.removedChatId, undefined);
      else onChatsChanged();
    }
  });
  teardownFns.push(offBroadcast);

  // Poll while visible — gated by the folder cTag check, so the steady-state
  // cost is a few tiny GETs per tick (active scope + one background scope).
  // With notifications on we keep ticking while hidden too, since that poll
  // is the only thing that can spot an arrival to announce; browsers clamp
  // hidden-tab timers to about a minute, the gentler cadence we want there.
  const poll = setInterval(() => {
    if (document.visibilityState === 'visible' || isNotifyEnabled()) {
      void coordinator.pollAll(scopeId);
    }
  }, 45_000);
  teardownFns.push(() => clearInterval(poll));

  // Back from the background: a cTag probe decides whether a pass is needed.
  // The chat is not read yet (see RETURN_SETTLE_MS): a route that follows
  // the return takes this screen down, and its timer with it.
  const onVisible = () => {
    if (document.visibilityState === 'visible') {
      startLooking(RETURN_SETTLE_MS);
      void coordinator.syncIfDirty(scope);
    } else {
      stopLooking();
    }
  };
  document.addEventListener('visibilitychange', onVisible);
  teardownFns.push(() => document.removeEventListener('visibilitychange', onVisible));
  // A screen drawn in a window that is in view is looked at from the start,
  // unless the window has only just come back: then it waits out the rest of
  // that moment, like the screen it replaced.
  if (isChat && document.visibilityState === 'visible') {
    const wait = returnedAt + RETURN_SETTLE_MS - performance.now();
    if (wait > 0) startLooking(wait);
    else looking = true;
  }

  // A share payload that arrived before this scope was picked follows the
  // user across switches until they send it. A carried draft waits for the
  // scope it was typed in, and is put back there once.
  if (pendingSharePayload && chatState === 'active') {
    if (!pendingSharePayload.draft) {
      fillComposerFromShare(pendingSharePayload);
    } else if (pendingSharePayload.draft.scopeId === scopeId) {
      fillComposerFromShare(pendingSharePayload);
      pendingSharePayload = null;
    }
  }

  // ── first paint: IDB-first render, then network ──

  await refresh({ stick: true });
  void coordinator.requestSync(scope, { force: true });
}

function fillComposerFromShare(payload: SharePayload): void {
  if (!composerApi) return;
  const text = payload.url || payload.text || payload.title || '';
  if (text) composerApi.setText(text);
  if (payload.files.length) composerApi.addFiles(payload.files);
  composerApi.focus();
}

/**
 * Handle a share-target payload: pre-fill the composer, never auto-send.
 * A share follows the user from chat to chat until it is sent. A draft
 * carried across a reload does not: it goes, once, into the composer of
 * the scope it was typed in. The reload comes back to that scope (see
 * reloadKeepingDraft), but the page can have moved on by the time the
 * draft arrives, to a chat that a join resumed at start-up has just
 * opened, for one. Then the draft is held until its own scope is on screen.
 */
export function applySharePayload(payload: SharePayload): void {
  if (payload.draft) {
    if (composerApi && composerScope && scopeIdOf(composerScope) === payload.draft.scopeId) {
      fillComposerFromShare(payload);
    } else {
      pendingSharePayload = payload;
    }
    return;
  }
  pendingSharePayload = payload;
  fillComposerFromShare(payload);
}

function sanitizeName(name: string): string {
  // OneDrive disallows a handful of characters in item names
  return name.replace(/[\\/:*?"<>|#%]/g, '_').slice(0, 180) || 'file';
}

function buildDeviceLabels(profiles: DeviceProfile[]): Map<string, string> {
  const byName = new Map<string, DeviceProfile[]>();
  for (const profile of profiles) {
    const key = profile.name.trim().toLocaleLowerCase();
    const group = byName.get(key) || [];
    group.push(profile);
    byName.set(key, group);
  }

  const labels = new Map<string, string>();
  for (const group of byName.values()) {
    group.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    group.forEach((profile, index) => {
      labels.set(profile.id, index === 0 ? profile.name : `${profile.name} #${index + 1}`);
    });
  }
  return labels;
}
