/**
 * The link sheet (Milkbox Pro): a drop's short links, and making a new one.
 *
 * Each link shows its address with Copy, Share and a QR code, how often it
 * was opened, and Revoke. A new link is public ("Anyone with the link"), with
 * an optional custom name checked as it's typed. Making one needs a
 * connection; nothing is queued. Everything mb.direct returns is escaped
 * before it's drawn.
 *
 * A file or image drop's link also puts OneDrive sharing links on the file,
 * which needs the share tier: the first time, the sheet hands over to the
 * consent flow, and comes back after it.
 */

import QRCode from 'qrcode';
import { showToast } from '../components/toast';
import { ConsentRequiredError } from '../services/auth';
import { startLinkConsent } from '../services/chat-flows';
import { GraphHttpError } from '../services/graph';
import { FileGoneError } from '../services/link-sharing';
import { checkLinkName, LinksHttpError, shortUrlFor, shortUrlLabel, type NameCheck, type ShortLink } from '../services/links-api';
import { createFileLink, createLink, isLive, linksForDrop, onLinksChange, revokeLink, sameLink } from '../services/links';
import type { DropMeta } from '../types';
import { escapeAttr, escapeHtml } from '../utils/storage';
import { openModal } from './chat-sheets';

/** As the service: 3–32 of a–z, 0–9 and -, letter or digit at each end, no "--". */
const NAME_SHAPE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const NAME_CHECK_DELAY_MS = 350;

/** Plain-language copy for a failed link call. */
export function describeLinkError(err: unknown): string {
  if (err instanceof LinksHttpError) {
    switch (err.code) {
      case 'name-taken':
        return 'That name is taken. Try another.';
      case 'name-held':
        return 'That name was used recently and is kept for its owner for 30 days. Try another.';
      case 'name-reserved':
        return 'That name is reserved. Try another.';
      case 'bad-name':
        return 'Names use a–z, 0–9 and dashes, 3 to 32 characters.';
      case 'too-many-links':
        return 'That’s 200 links today, the daily limit. Try again tomorrow.';
      case 'not-pro':
        return 'This account isn’t Pro any more, so it can’t make links.';
      case 'self-link':
        return 'This drop already points at mb.direct.';
      case 'bad-url':
        return 'mb.direct can only link to http and https addresses without a username or password.';
      case 'rate-limited':
        return 'Too many tries. Wait a minute and try again.';
      case 'not-found':
        return 'That link no longer exists.';
      case 'bad-file':
        return 'mb.direct couldn’t use OneDrive’s link for this file. Try again.';
      case 'update-app':
        return 'This version of Milkbox can’t do that. Reload the app and try again.';
      default:
        return `mb.direct couldn’t do that (error ${err.status}). Try again.`;
    }
  }
  if (err instanceof FileGoneError) return 'This drop’s file isn’t in OneDrive any more, so it can’t be shared.';
  if (err instanceof GraphHttpError) return `OneDrive couldn’t share this file (error ${err.status}). Try again.`;
  if (err instanceof ConsentRequiredError) {
    return err.tier === 'links'
      ? 'Milkbox needs your permission to use mb.direct. Reconnect in Settings › Pro.'
      : 'Milkbox needs your permission to share files in OneDrive. Try again to give it.';
  }
  return 'Couldn’t reach mb.direct. Check your connection and try again.';
}

function formatDate(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** "Opened 3 times · last 14 Dec 2026", or why it doesn't open. */
export function linkActivity(link: ShortLink): string {
  if (link.disabledAt !== null) return `Disabled${link.disabledReason ? `: ${link.disabledReason}` : ''}`;
  if (!isLive(link)) return 'Expired';
  if (link.opens === 0) return 'Not opened yet';
  const times = link.opens === 1 ? 'Opened once' : `Opened ${link.opens.toLocaleString()} times`;
  return link.lastOpenedAt ? `${times} · last ${formatDate(link.lastOpenedAt)}` : times;
}

/** The confirm before a revoke: a random code is gone for good, a custom name is held for 30 days. */
export function revokePrompt(link: Pick<ShortLink, 'code' | 'custom'>): string {
  const after = link.custom
    ? 'Its name stays yours for 30 days, then anyone can take it.'
    : 'Its address won’t be used again.';
  return `Revoke ${shortUrlLabel(link.code)}? It stops working at once. ${after}`;
}

function nameProblemText(check: NameCheck): string {
  switch (check.reason) {
    case 'taken':
      return 'That name is taken.';
    case 'held':
      return 'That name was used recently and is kept for its owner for 30 days.';
    case 'reserved':
      return 'That name is reserved.';
    default:
      return 'Names use a–z, 0–9 and dashes, 3 to 32 characters, with a letter or digit at each end.';
  }
}

/** What a new link does, said before it's made. */
function createIntro(drop: DropMeta): string {
  if (drop.kind === 'file' || drop.kind === 'image') {
    const kept = drop.text?.trim() ? 'the file’s name and caption as they are' : 'the file’s name as it is';
    return `Anyone with the link can open this file in OneDrive and download it. The link’s page keeps
      ${kept} now. Revoking the link also removes its OneDrive sharing link.`;
  }
  return `Anyone with the link can open it. It keeps a copy of this drop as it is now,
      so editing or deleting the drop won’t change it: revoke it here instead.`;
}

export function showLinkSheet(drop: DropMeta, scopeId: string): void {
  const isFile = drop.kind === 'file' || drop.kind === 'image';
  const modal = openModal(
    'Short link',
    `
    <ul class="link-list" data-link-list></ul>
    <div class="chat-invite-qr" data-link-qr hidden>
      <canvas class="chat-invite-canvas" width="200" height="200" aria-label="QR code"></canvas>
    </div>
    <p class="chat-modal-hint" data-link-counts hidden>Open counts are approximate: link previews in chat apps are left out where they’re recognised.</p>
    <div class="chat-modal-actions" data-link-another hidden>
      <button class="chat-modal-secondary" type="button" data-action="another">Make another link</button>
    </div>
    <form class="link-create" data-link-create hidden>
      <p class="chat-modal-text">${createIntro(drop)}</p>
      <label class="chat-field-label" for="linkNameInput">Custom name (optional)</label>
      <div class="link-name-row">
        <span class="link-name-prefix">${escapeHtml(shortUrlLabel(''))}</span>
        <input class="chat-field-input link-name-input" id="linkNameInput" name="name" type="text" maxlength="32"
               autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="go" placeholder="random code">
      </div>
      <p class="chat-modal-hint" data-name-status aria-live="polite"></p>
      <p class="chat-modal-hint" data-offline hidden>Making a link needs a connection.</p>
      <div class="chat-modal-actions">
        <button class="chat-modal-primary" type="submit" data-action="create">Create link</button>
      </div>
    </form>`,
    { onClose: () => cleanup() },
  );

  const body = modal.body;
  const list = body.querySelector<HTMLElement>('[data-link-list]')!;
  const qr = body.querySelector<HTMLElement>('[data-link-qr]')!;
  const canvas = qr.querySelector<HTMLCanvasElement>('canvas')!;
  const counts = body.querySelector<HTMLElement>('[data-link-counts]')!;
  const another = body.querySelector<HTMLElement>('[data-link-another]')!;
  const form = body.querySelector<HTMLFormElement>('[data-link-create]')!;
  const nameInput = form.querySelector<HTMLInputElement>('input[name="name"]')!;
  const nameStatus = form.querySelector<HTMLElement>('[data-name-status]')!;
  const offline = form.querySelector<HTMLElement>('[data-offline]')!;
  const createButton = form.querySelector<HTMLButtonElement>('[data-action="create"]')!;

  let links: ShortLink[] = [];
  let qrFor: string | null = null;
  let creating = false;
  /** The custom name as last checked: its check, or null while one is due or running. */
  let nameState: { name: string; check: NameCheck | null } = { name: '', check: null };
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  let checkSeq = 0;

  function cleanup(): void {
    clearTimeout(checkTimer);
    unsubscribeLinks();
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', updateCreate);
  }

  function rowHtml(link: ShortLink): string {
    const code = escapeAttr(link.code);
    return `
      <li class="link-row" data-code="${code}">
        <div class="link-row-main">
          <span class="link-row-url">${escapeHtml(shortUrlLabel(link.code))}</span>
          <span class="link-row-meta">${escapeHtml(linkActivity(link))}</span>
        </div>
        <div class="link-row-actions">
          <button class="chat-modal-secondary link-row-button" type="button" data-link-action="copy" data-code="${code}">Copy</button>
          ${'share' in navigator ? `<button class="chat-modal-secondary link-row-button" type="button" data-link-action="share" data-code="${code}">Share</button>` : ''}
          <button class="chat-modal-secondary link-row-button" type="button" data-link-action="qr" data-code="${code}"
                  aria-pressed="${qrFor === link.code}">QR</button>
          <button class="chat-modal-danger link-row-button" type="button" data-link-action="revoke" data-code="${code}"
                  data-created="${link.createdAt}">Revoke</button>
        </div>
      </li>`;
  }

  async function showQr(code: string | null): Promise<void> {
    qrFor = code;
    qr.hidden = code === null;
    for (const button of list.querySelectorAll<HTMLElement>('[data-link-action="qr"]')) {
      button.setAttribute('aria-pressed', String(button.dataset.code === code));
    }
    if (!code) return;
    try {
      await QRCode.toCanvas(canvas, shortUrlFor(code), { width: 200, margin: 1 });
    } catch (err) {
      console.warn('[Links] QR render failed:', err);
      qr.hidden = true;
    }
  }

  function draw(opts: { showForm?: boolean } = {}): void {
    list.innerHTML = links.map(rowHtml).join('');
    list.hidden = links.length === 0;
    counts.hidden = links.length === 0;
    const showForm = opts.showForm ?? links.length === 0;
    form.hidden = !showForm;
    another.hidden = showForm || links.length === 0;
    if (!links.some(link => link.code === qrFor)) void showQr(links[0]?.code ?? null);
    updateCreate();
  }

  // ─── the custom name ───

  function typedName(): string {
    return nameInput.value.trim().toLowerCase();
  }

  function nameReady(): boolean {
    const name = typedName();
    if (!name) return true;
    return nameState.name === name && nameState.check?.available === true;
  }

  function updateCreate(): void {
    const online = navigator.onLine;
    offline.hidden = online;
    createButton.disabled = creating || !online || !nameReady();
  }

  function nameWellFormed(name: string): boolean {
    return NAME_SHAPE.test(name) && !name.includes('--');
  }

  /** Back online: a name whose check failed (or never ran) offline is checked now. */
  function onOnline(): void {
    const name = typedName();
    if (name && nameWellFormed(name) && nameState.name === name && nameState.check === null) {
      clearTimeout(checkTimer);
      nameStatus.textContent = 'Checking…';
      void checkName(name);
    }
    updateCreate();
  }

  async function checkName(name: string): Promise<void> {
    const seq = ++checkSeq;
    try {
      const check = await checkLinkName(name);
      if (seq !== checkSeq || typedName() !== name) return;
      nameState = { name, check };
      nameStatus.textContent = check.available
        ? 'Available. Anyone who guesses this name can open the link.'
        : nameProblemText(check);
    } catch (err) {
      if (seq !== checkSeq) return;
      nameStatus.textContent = describeLinkError(err);
    }
    updateCreate();
  }

  nameInput.addEventListener('input', () => {
    // The namespace is lowercase: show what will be made.
    const lower = nameInput.value.toLowerCase();
    if (lower !== nameInput.value) {
      const { selectionStart, selectionEnd } = nameInput;
      nameInput.value = lower;
      nameInput.setSelectionRange(selectionStart, selectionEnd);
    }
    clearTimeout(checkTimer);
    checkSeq++;
    const name = typedName();
    nameState = { name, check: null };
    if (!name) {
      nameStatus.textContent = '';
    } else if (!nameWellFormed(name)) {
      nameStatus.textContent = nameProblemText({ available: false, reason: 'malformed' });
    } else {
      nameStatus.textContent = 'Checking…';
      checkTimer = setTimeout(() => void checkName(name), NAME_CHECK_DELAY_MS);
    }
    updateCreate();
  });

  // ─── create ───

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (createButton.disabled) return;
    creating = true;
    updateCreate();
    try {
      const name = typedName();
      const base = { dropId: drop.id, scopeId, ...(name ? { name } : {}) };
      const link = isFile
        ? await createFileLink(drop, scopeId, name || undefined)
        : drop.kind === 'link'
          ? await createLink({ ...base, kind: 'url', url: drop.url ?? '' })
          : await createLink({ ...base, kind: 'text', text: drop.text ?? '' });
      links = [link, ...links.filter(other => other.code !== link.code)];
      nameInput.value = '';
      nameState = { name: '', check: null };
      nameStatus.textContent = '';
      qrFor = null;
      draw({ showForm: false });
      showToast('Link created');
    } catch (err) {
      if (err instanceof ConsentRequiredError && err.tier === 'share') {
        // The first file link: Microsoft asks, and this sheet opens again after.
        modal.close();
        startLinkConsent(scopeId, drop.id);
        return;
      }
      showToast(describeLinkError(err), 'error');
    } finally {
      creating = false;
      updateCreate();
    }
  });

  another.querySelector('[data-action="another"]')!.addEventListener('click', () => {
    draw({ showForm: true });
    nameInput.focus();
  });

  // ─── a link's actions ───

  list.addEventListener('click', async event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-link-action]');
    const code = button?.dataset.code;
    if (!button || !code || button.disabled) return;
    const url = shortUrlFor(code);
    switch (button.dataset.linkAction) {
      case 'copy':
        try {
          await navigator.clipboard.writeText(url);
          showToast('Link copied');
        } catch {
          showToast('Copy failed', 'error');
        }
        break;
      case 'share':
        try {
          await navigator.share({ url });
        } catch (err) {
          if (!(err instanceof DOMException && err.name === 'AbortError')) showToast('Couldn’t share the link', 'error');
        }
        break;
      case 'qr':
        await showQr(qrFor === code ? null : code);
        break;
      case 'revoke': {
        // The row's own link: a custom name revoked and made again is a different one.
        const link = links.find(other => other.code === code && String(other.createdAt) === button.dataset.created);
        if (!link || !confirm(revokePrompt(link))) return;
        button.disabled = true;
        try {
          await revokeLink(link);
          links = links.filter(other => !sameLink(other, link));
          draw();
          showToast('Link revoked');
        } catch (err) {
          button.disabled = false;
          showToast(describeLinkError(err), 'error');
        }
        break;
      }
    }
  });

  window.addEventListener('online', onOnline);
  window.addEventListener('offline', updateCreate);

  /**
   * The mirror changed (a refresh landed, or another tab made or revoked a
   * link): redraw the list. The form keeps its state and what's typed in it;
   * only a list left empty brings the form back.
   */
  let reloadSeq = 0;
  async function reload(): Promise<void> {
    const seq = ++reloadSeq;
    const fresh = await linksForDrop(scopeId, drop.id);
    if (seq !== reloadSeq) return;
    links = fresh;
    draw({ showForm: !form.hidden || links.length === 0 });
  }
  const unsubscribeLinks = onLinksChange(() => void reload());

  void (async () => {
    const seq = ++reloadSeq;
    const fresh = await linksForDrop(scopeId, drop.id);
    if (seq !== reloadSeq) return;
    links = fresh;
    draw();
    if (!form.hidden) nameInput.focus();
  })();
}
