/**
 * The link sheet (Milkbox Pro): a drop's short links, and making a new one.
 *
 * Each link shows its address with Copy, Share and a QR code, who can open
 * it, how often it was opened and when it expires, Edit and Revoke. A new
 * link is public ("Anyone with the link") or private ("Only people I name",
 * by address), with an optional custom name checked as it's typed and an
 * optional expiry; Edit changes who can open it and the expiry later. What
 * it opens is the drop's to change (link-lifecycle.ts). An account with its own domain picks where a new link's
 * address is: there (it opens at mb.direct too) or at mb.direct only. Making
 * or changing a link needs a connection; nothing is queued. Everything
 * mb.direct returns is escaped before it's drawn.
 *
 * A file or image drop's link also puts OneDrive permissions on the file
 * (a sharing link, or an invite per person), which needs the share tier:
 * the first time, the sheet hands over to the consent flow, and comes back
 * after it.
 */

import QRCode from 'qrcode';
import { showToast } from '../components/toast';
import { ConsentRequiredError, getUserEmail } from '../services/auth';
import { startLinkConsent } from '../services/chat-flows';
import { GraphHttpError } from '../services/graph';
import { FileGoneError, HostOnlyError, InviteProblemError, OneDriveAnswerError, ownsFiles } from '../services/link-sharing';
import {
  checkLinkName,
  EMAIL,
  LinksHttpError,
  MAX_EMAIL,
  MAX_NAMED,
  shortUrlFor,
  shortUrlLabel,
  type LinkAccess,
  type NameCheck,
  type ShortLink,
} from '../services/links-api';
import {
  changeLink,
  createFileLink,
  createLink,
  isLive,
  linkDomain,
  linksForDrop,
  onLinksChange,
  refreshLinks,
  revokeLink,
  sameLink,
  withChanged,
} from '../services/links';
import { getProRecord, onProChange, refreshPro } from '../services/pro';
import type { DropMeta } from '../types';
import { escapeAttr, escapeHtml } from '../utils/storage';
import { openModal } from './chat-sheets';

/** As the service: 3–32 of a–z, 0–9 and -, letter or digit at each end, no "--". */
const NAME_SHAPE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const NAME_CHECK_DELAY_MS = 350;
const DAY_MS = 86_400_000;
/** How long a link can be given, in days, besides for good. */
const EXPIRY_DAYS = [1, 7, 30];
/** What comes before a link's name at mb.direct. */
const MB_DIRECT_PREFIX = escapeHtml(shortUrlLabel({ code: '', host: null }));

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
        return 'This drop already points at a Milkbox short link.';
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
      case 'bad-emails':
        return `Check the addresses: at most ${MAX_NAMED}, each a whole email address.`;
      case 'link-changed':
        return 'This link changed on another device. Check it and try again.';
      case 'link-disabled':
        return 'This link has been disabled, so it can’t be changed.';
      case 'link-expired':
        return 'This link has expired, so it can’t be changed. Make a new one instead.';
      case 'bad-expiry':
        return 'mb.direct couldn’t use that expiry. Check this device’s date and time, then try again.';
      case 'link-frozen':
        return 'This account isn’t Pro any more, so it can’t change links.';
      case 'file-changed':
        return 'This drop’s file has changed since the link was made. Make a new link instead.';
      case 'attempt-cancelled':
        return 'That didn’t go through. Try again.';
      case 'domain-inactive':
        return 'Your own domain isn’t working with Milkbox right now. You can make this link at mb.direct instead.';
      default:
        return `mb.direct couldn’t do that (error ${err.status}). Try again.`;
    }
  }
  if (err instanceof FileGoneError) return 'This drop’s file isn’t in OneDrive any more, so it can’t be shared.';
  if (err instanceof HostOnlyError) return HOST_ONLY_TEXT;
  if (err instanceof InviteProblemError) {
    const [first = '', second = ''] = err.emails;
    switch (err.reason) {
      case 'no-account':
        return err.emails.length === 1
          ? `${first} has no Microsoft account, so OneDrive can’t share with it. Fix or remove it.`
          : `${err.emails.length} addresses have no Microsoft account, so OneDrive can’t share with them. Fix or remove them.`;
      case 'same-account':
        return `${first} and ${second} are the same Microsoft account. Keep one of them.`;
      case 'refused':
        return `OneDrive won’t share with ${first}. If it’s your own address, you don’t need to name it.`;
      case 'unremovable':
        return err.emails.length === 1
          ? `OneDrive couldn’t take access back from ${first} later, so Milkbox won’t share this file with it. Remove it.`
          : `OneDrive couldn’t take access back from ${err.emails.length} of these addresses later, so Milkbox won’t share this file with them. Remove them.`;
    }
  }
  if (err instanceof OneDriveAnswerError) return 'OneDrive sent an unexpected answer. Try again.';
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

/** A date, with the time when it's less than two days off. */
function formatExpiry(ts: number): string {
  if (ts - Date.now() >= 2 * DAY_MS) return formatDate(ts);
  return new Date(ts).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

function opensText(link: ShortLink): string {
  if (link.opens === 0) return 'Not opened yet';
  const times = link.opens === 1 ? 'Opened once' : `Opened ${link.opens.toLocaleString()} times`;
  return link.lastOpenedAt ? `${times} · last ${formatDate(link.lastOpenedAt)}` : times;
}

/** "Opened 3 times · last 14 Dec 2026 · expires 21 Dec 2026", or why it doesn't open. */
export function linkActivity(link: ShortLink): string {
  if (link.disabledAt !== null) return `Disabled${link.disabledReason ? `: ${link.disabledReason}` : ''}`;
  if (!isLive(link)) return 'Expired';
  return link.expiresAt === null ? opensText(link) : `${opensText(link)} · expires ${formatExpiry(link.expiresAt)}`;
}

/** "Anyone with the link", or how many people a private link names. */
export function linkAudience(link: Pick<ShortLink, 'visibility' | 'allowedEmails'>): string {
  if (link.visibility === 'public') return 'Anyone with the link';
  const count = link.allowedEmails.length;
  return count === 1 ? 'Private · 1 person' : `Private · ${count} people`;
}

/** The confirm before a revoke: a random code is gone for good, a custom name is held for 30 days. */
export function revokePrompt(link: Pick<ShortLink, 'code' | 'host' | 'custom'>): string {
  const after = link.custom
    ? 'Its name stays yours for 30 days, then anyone can take it.'
    : 'Its address won’t be used again.';
  return `Revoke ${shortUrlLabel(link)}? It stops working at once. ${after}`;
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

/**
 * What a new link does, said before it's made. A private file link limits
 * the link, not the file: other sharing the file has stays, and a revoke
 * removes only what Milkbox added and no other link uses. Both are said.
 */
function createIntro(drop: DropMeta, named: boolean): string {
  if (drop.kind === 'file' || drop.kind === 'image') {
    const shown = drop.text?.trim() ? 'the file’s name and caption' : 'the file’s name';
    return named
      ? `Only the people you name can open this link. Milkbox shares the file with them in OneDrive, which doesn’t
        email them. Anyone it’s already shared with keeps their access. The link’s page shows ${shown}.
        When the link ends, the access Milkbox added goes too, unless another of your links uses it.
        Deleting the drop ends the link.`
      : `Anyone with the link can open this file in OneDrive and download it. The link’s page shows ${shown}.
        When the link ends, the OneDrive sharing link Milkbox added goes too, unless another of your links uses it.
        Deleting the drop ends the link.`;
  }
  const who = named
    ? 'Only the people you name can open it, once they sign in with a Microsoft account for their address.'
    : 'Anyone with the link can open it.';
  return `${who} It follows this drop: edit the drop and the link changes too, delete the drop and the link ends.`;
}

// ─── when it expires ───

/** The choices for a new link, or for one that expires at `current` (null: never), which keeps that unless another is picked. */
function expiryOptionsHtml(current?: number | null): string {
  const days = EXPIRY_DAYS.map(count => `<option value="${count}">In ${count === 1 ? '1 day' : `${count} days`}</option>`).join('');
  if (current === undefined) return `<option value="never">Never</option>${days}`;
  const keep = `<option value="keep">${current === null ? 'Never' : escapeHtml(formatExpiry(current))}</option>`;
  return `${keep}${days}${current === null ? '' : '<option value="never">Never</option>'}`;
}

/** The time picked, counted from now; null for never; undefined to leave it as it is. */
function chosenExpiry(select: HTMLSelectElement): number | null | undefined {
  if (select.value === 'keep') return undefined;
  return select.value === 'never' ? null : Date.now() + Number(select.value) * DAY_MS;
}

// ─── who can open it ───

/** A guest can't see who else a chat's file is shared with, so can't name people on it safely (link-sharing.ts). */
const HOST_ONLY_TEXT = 'Only this chat’s host can share its files with named people.';

const PROBLEM_TEXT: Record<InviteProblemError['reason'], string> = {
  'no-account': 'No Microsoft account for this address',
  'same-account': 'The same Microsoft account as another address here',
  refused: 'OneDrive won’t share with this address',
  unremovable: 'OneDrive couldn’t take access back from this address',
};

/** The choice between anyone and named people, and the people. `id` keeps two pickers' radios apart. */
function accessPickerHtml(id: string): string {
  return `
    <fieldset class="link-access">
      <legend class="chat-field-label" data-legend>Who can open it</legend>
      <label class="link-access-option"><input type="radio" name="${id}-access" value="public" checked> Anyone with the link</label>
      <label class="link-access-option"><input type="radio" name="${id}-access" value="private"> Only people I name</label>
      <p class="chat-modal-hint" data-host-only hidden>${HOST_ONLY_TEXT}</p>
    </fieldset>
    <div class="link-people" data-people hidden>
      <ul class="link-chips" data-chips aria-label="People who can open it" hidden></ul>
      <input class="chat-field-input" type="email" data-person maxlength="${MAX_EMAIL}" placeholder="Add an email address"
             autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="enter" aria-label="Email address to add">
      <p class="chat-modal-hint" data-people-status aria-live="polite"></p>
      <p class="chat-modal-hint">They sign in with a Microsoft account for that address to open it. You can always open your own links.</p>
    </div>`;
}

/** Whether a link is open to exactly these people already, in any order. */
function sameAccess(link: ShortLink, access: LinkAccess): boolean {
  if (link.visibility !== access.visibility) return false;
  if (access.visibility === 'public') return true;
  return access.emails.length === link.allowedEmails.length && access.emails.every(email => link.allowedEmails.includes(email));
}

interface AccessPicker {
  named(): boolean;
  /** The choice, or null for named people with nobody named yet. */
  value(): LinkAccess | null;
  /** Something is typed that isn't a person yet. */
  hasTyped(): boolean;
  /** Add what's typed; false, with why shown, if any of it can't be. */
  takeTyped(): boolean;
  set(access: LinkAccess): void;
  /** Mark the addresses OneDrive wouldn't invite, until they're removed. */
  markProblem(err: InviteProblemError): void;
  /** A file in a chat someone else hosts: it can't name people, and says why. */
  hostOnly(): void;
}

function bindAccessPicker(root: HTMLElement, id: string, onChange: () => void): AccessPicker {
  const radios = [...root.querySelectorAll<HTMLInputElement>(`input[name="${id}-access"]`)];
  const people = root.querySelector<HTMLElement>('[data-people]')!;
  const chips = root.querySelector<HTMLElement>('[data-chips]')!;
  const input = root.querySelector<HTMLInputElement>('[data-person]')!;
  const status = root.querySelector<HTMLElement>('[data-people-status]')!;
  let emails: string[] = [];
  const problems = new Map<string, string>();

  const named = () => radios.some(radio => radio.checked && radio.value === 'private');

  function draw(): void {
    people.hidden = !named();
    chips.hidden = emails.length === 0;
    chips.innerHTML = emails
      .map(email => {
        const problem = problems.get(email);
        return `
          <li class="link-chip${problem ? ' link-chip-bad' : ''}">
            <span class="link-chip-text">${escapeHtml(email)}</span>
            ${problem ? `<span class="link-chip-problem">${escapeHtml(problem)}</span>` : ''}
            <button class="link-chip-remove" type="button" data-remove="${escapeAttr(email)}"
                    aria-label="Remove ${escapeAttr(email)}">×</button>
          </li>`;
      })
      .join('');
    const full = emails.length >= MAX_NAMED;
    input.disabled = full;
    input.placeholder = full ? `That’s ${MAX_NAMED}, the most a link can name` : 'Add an email address';
  }

  /** Why it can't be added, or null once it is (or already was). */
  function add(raw: string): string | null {
    const email = raw.trim().replace(/^mailto:/i, '').toLowerCase();
    if (!email) return null;
    if (email.length > MAX_EMAIL || !EMAIL.test(email)) return `“${raw.trim()}” doesn’t look like an email address.`;
    // The owner opens their own links signed in as themselves, and OneDrive won't invite them.
    if (email === getUserEmail().trim().toLowerCase()) return 'That’s you: you can always open your own links.';
    if (emails.includes(email)) return null;
    if (emails.length >= MAX_NAMED) return `A link can name at most ${MAX_NAMED} people.`;
    emails = [...emails, email];
    return null;
  }

  function takeTyped(): boolean {
    // Left over from before switching back to anyone: it names nobody.
    if (!named()) return true;
    let problem: string | null = null;
    const kept: string[] = [];
    for (const part of input.value.split(/[\s,;]+/).filter(Boolean)) {
      const why = add(part);
      if (why) {
        problem ??= why;
        kept.push(part);
      }
    }
    input.value = kept.join(', ');
    status.textContent = problem ?? '';
    draw();
    onChange();
    return problem === null;
  }

  for (const radio of radios) {
    radio.addEventListener('change', () => {
      draw();
      onChange();
      if (named() && emails.length === 0) input.focus();
    });
  }
  input.addEventListener('keydown', event => {
    if ((event.key === 'Enter' || event.key === ',' || event.key === ';') && input.value.trim()) {
      event.preventDefault();
      takeTyped();
    }
  });
  input.addEventListener('input', () => {
    status.textContent = '';
    onChange();
  });
  chips.addEventListener('click', event => {
    const email = (event.target as HTMLElement).closest<HTMLElement>('[data-remove]')?.dataset.remove;
    if (!email) return;
    emails = emails.filter(other => other !== email);
    problems.delete(email);
    draw();
    onChange();
    input.focus();
  });

  return {
    named,
    value: () => (named() ? (emails.length ? { visibility: 'private', emails: [...emails] } : null) : { visibility: 'public' }),
    hasTyped: () => input.value.trim().length > 0,
    takeTyped,
    set(access) {
      for (const radio of radios) radio.checked = radio.value === access.visibility;
      emails = access.visibility === 'private' ? [...access.emails] : [];
      problems.clear();
      input.value = '';
      status.textContent = '';
      draw();
    },
    markProblem(err) {
      for (const email of err.emails) problems.set(email, PROBLEM_TEXT[err.reason]);
      draw();
    },
    hostOnly() {
      for (const radio of radios) radio.disabled = radio.value === 'private' && !radio.checked;
      root.querySelector<HTMLElement>('[data-host-only]')!.hidden = false;
    },
  };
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
    <form class="link-create" data-link-edit-form novalidate hidden>
      ${accessPickerHtml('edit')}
      <div class="link-expiry">
        <label class="chat-field-label" for="linkEditExpiry">Expires</label>
        <select class="chat-field-input" id="linkEditExpiry" name="expiry"></select>
      </div>
      <p class="chat-modal-hint" data-edit-file hidden>The OneDrive sharing Milkbox added for this link changes to match.
        Sharing you set up in OneDrive, or that your other links use, stays.</p>
      <p class="chat-modal-hint" data-edit-offline hidden>Changing a link needs a connection.</p>
      <div class="chat-modal-actions">
        <button class="chat-modal-secondary" type="button" data-action="cancel-edit">Cancel</button>
        <button class="chat-modal-primary" type="submit" data-action="save-edit">Save</button>
      </div>
    </form>
    <form class="link-create" data-link-create novalidate hidden>
      <p class="chat-modal-text" data-create-intro>${createIntro(drop, false)}</p>
      ${accessPickerHtml('new')}
      <label class="chat-field-label" for="linkNameInput">Custom name (optional)</label>
      <div class="link-name-row">
        <span class="link-name-prefix" data-name-prefix>${MB_DIRECT_PREFIX}</span>
        <select class="link-name-prefix link-name-host" name="host" aria-label="Address" hidden></select>
        <input class="chat-field-input link-name-input" id="linkNameInput" name="name" type="text" maxlength="32"
               autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="go" placeholder="random code">
      </div>
      <p class="chat-modal-hint" data-name-status aria-live="polite"></p>
      <div class="link-expiry">
        <label class="chat-field-label" for="linkNewExpiry">Expires</label>
        <select class="chat-field-input" id="linkNewExpiry" name="expiry">${expiryOptionsHtml()}</select>
      </div>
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
  const namePrefix = form.querySelector<HTMLElement>('[data-name-prefix]')!;
  const hostSelect = form.querySelector<HTMLSelectElement>('select[name="host"]')!;
  const nameStatus = form.querySelector<HTMLElement>('[data-name-status]')!;
  const expirySelect = form.querySelector<HTMLSelectElement>('select[name="expiry"]')!;
  const offline = form.querySelector<HTMLElement>('[data-offline]')!;
  const createButton = form.querySelector<HTMLButtonElement>('[data-action="create"]')!;
  const intro = form.querySelector<HTMLElement>('[data-create-intro]')!;
  const editForm = body.querySelector<HTMLFormElement>('[data-link-edit-form]')!;
  const editLegend = editForm.querySelector<HTMLElement>('[data-legend]')!;
  const editFile = editForm.querySelector<HTMLElement>('[data-edit-file]')!;
  const editExpiry = editForm.querySelector<HTMLSelectElement>('select[name="expiry"]')!;
  const editOffline = editForm.querySelector<HTMLElement>('[data-edit-offline]')!;
  const saveButton = editForm.querySelector<HTMLButtonElement>('[data-action="save-edit"]')!;

  let links: ShortLink[] = [];
  /** The link the QR code is for, by code, and the address in it. */
  let qrFor: string | null = null;
  let qrUrl: string | null = null;
  let creating = false;
  /** The link being changed, if any. */
  let editing: ShortLink | null = null;
  let saving = false;
  const picker = bindAccessPicker(form, 'new', () => {
    intro.textContent = createIntro(drop, picker.named());
    showNameStatus();
    updateCreate();
  });
  const editPicker = bindAccessPicker(editForm, 'edit', () => updateSave());
  /** The custom name as last checked: its check, or null while one is due or running. */
  let nameState: { name: string; check: NameCheck | null } = { name: '', check: null };
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  let checkSeq = 0;

  function cleanup(): void {
    clearTimeout(checkTimer);
    unsubscribeLinks();
    unsubscribePro();
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
  }

  function rowHtml(link: ShortLink): string {
    const code = escapeAttr(link.code);
    return `
      <li class="link-row" data-code="${code}">
        <div class="link-row-main">
          <span class="link-row-url">${escapeHtml(shortUrlLabel(link))}</span>
          <span class="link-row-meta">${escapeHtml(`${linkAudience(link)} · ${linkActivity(link)}`)}</span>
        </div>
        <div class="link-row-actions">
          <button class="chat-modal-secondary link-row-button" type="button" data-link-action="copy" data-code="${code}">Copy</button>
          ${'share' in navigator ? `<button class="chat-modal-secondary link-row-button" type="button" data-link-action="share" data-code="${code}">Share</button>` : ''}
          <button class="chat-modal-secondary link-row-button" type="button" data-link-action="qr" data-code="${code}"
                  aria-pressed="${qrFor === link.code}">QR</button>
          <button class="chat-modal-secondary link-row-button" type="button" data-link-action="edit" data-code="${code}"
                  data-created="${link.createdAt}" aria-pressed="${editing !== null && sameLink(editing, link)}"
                  ${creating || saving ? 'disabled' : ''}>Edit</button>
          <button class="chat-modal-danger link-row-button" type="button" data-link-action="revoke" data-code="${code}"
                  data-created="${link.createdAt}">Revoke</button>
        </div>
      </li>`;
  }

  async function showQr(link: ShortLink | null): Promise<void> {
    qrFor = link?.code ?? null;
    qrUrl = link && shortUrlFor(link);
    qr.hidden = link === null;
    for (const button of list.querySelectorAll<HTMLElement>('[data-link-action="qr"]')) {
      button.setAttribute('aria-pressed', String(button.dataset.code === qrFor));
    }
    if (!qrUrl) return;
    try {
      await QRCode.toCanvas(canvas, qrUrl, { width: 200, margin: 1 });
    } catch (err) {
      console.warn('[Links] QR render failed:', err);
      qr.hidden = true;
    }
  }

  function draw(opts: { showForm?: boolean } = {}): void {
    // Revoked meanwhile (here, in another tab or on another device): nothing left to change.
    if (editing && !links.some(link => sameLink(link, editing!))) editing = null;
    list.innerHTML = links.map(rowHtml).join('');
    list.hidden = links.length === 0;
    counts.hidden = links.length === 0;
    const showForm = !editing && (opts.showForm ?? links.length === 0);
    form.hidden = !showForm;
    editForm.hidden = !editing;
    another.hidden = showForm || editing !== null || links.length === 0;
    // The editor takes the QR code's place, so it's in view.
    if (editing) void showQr(null);
    else {
      // Drawn again if its address changed: the owner's domain came or went.
      const shown = links.find(link => link.code === qrFor) ?? links[0] ?? null;
      if (!shown || shown.code !== qrFor || shortUrlFor(shown) !== qrUrl) void showQr(shown);
    }
    updateCreate();
    updateSave();
  }

  // ─── where its address is ───

  /**
   * An account with its own domain gets a choice of address before the name,
   * its domain first. mb.direct alone is for a link that shouldn't point
   * back to them. Redrawn only when the domain comes or goes, so a refresh
   * doesn't undo a choice.
   */
  let domain: string | null = null;
  async function drawHosts(): Promise<void> {
    const now = linkDomain(await getProRecord());
    if (now === domain) return;
    domain = now;
    hostSelect.innerHTML = domain
      ? `<option value="${escapeAttr(domain)}" selected>${escapeHtml(domain)}/</option><option value="">${MB_DIRECT_PREFIX}</option>`
      : '';
    hostSelect.hidden = !domain;
    namePrefix.hidden = domain !== null;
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
    const accessReady = picker.value() !== null || picker.hasTyped();
    createButton.disabled = creating || !online || !nameReady() || !accessReady;
  }

  function updateSave(): void {
    const online = navigator.onLine;
    editOffline.hidden = online;
    const accessReady = editPicker.value() !== null || editPicker.hasTyped();
    saveButton.disabled = saving || !online || !accessReady;
  }

  /**
   * While a create or a change is on its way, its form and every link's
   * Edit button wait for it. There's one editor, and the answer closes it,
   * marks its addresses, or leaves for Microsoft's consent page: it has to be
   * the one that was sent, with nothing typed since.
   */
  function updateBusy(): void {
    form.inert = creating;
    editForm.inert = saving;
    createButton.textContent = creating ? 'Creating…' : 'Create link';
    saveButton.textContent = saving ? 'Saving…' : 'Save';
    for (const button of list.querySelectorAll<HTMLButtonElement>('[data-link-action="edit"]')) {
      button.disabled = creating || saving;
    }
    updateCreate();
    updateSave();
  }

  /** It failed, and the form is there to try again: focus, which waiting took away, goes back to it. */
  function refocus(button: HTMLButtonElement): void {
    if (document.activeElement === document.body && button.offsetParent !== null) button.focus();
  }

  function onOffline(): void {
    updateCreate();
    updateSave();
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
    updateSave();
  }

  /** A checked name's status; whether guessing it opens the link depends on who it's for. */
  function showNameStatus(): void {
    const check = nameState.check;
    if (!check || nameState.name !== typedName()) return;
    nameStatus.textContent = check.available
      ? picker.named()
        ? 'Available. Only the people you name can open it, even if someone guesses the name.'
        : 'Available. Anyone who guesses this name can open the link.'
      : nameProblemText(check);
  }

  async function checkName(name: string): Promise<void> {
    const seq = ++checkSeq;
    try {
      const check = await checkLinkName(name);
      if (seq !== checkSeq || typedName() !== name) return;
      nameState = { name, check };
      showNameStatus();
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

  /** Shared by create and Edit: the first file link (or invite) asks Microsoft, and this sheet opens again after. */
  function failed(err: unknown, picked: AccessPicker): void {
    if (err instanceof ConsentRequiredError && err.tier === 'share') {
      modal.close();
      startLinkConsent(scopeId, drop.id);
      return;
    }
    if (err instanceof InviteProblemError) picked.markProblem(err);
    showToast(describeLinkError(err), 'error');
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (createButton.disabled || !picker.takeTyped()) return;
    const access = picker.value();
    if (!access) return;
    creating = true;
    updateBusy();
    try {
      const name = typedName();
      const host = hostSelect.value;
      const expiresAt = chosenExpiry(expirySelect) ?? null;
      const opts = { access, expiresAt, ...(name ? { name } : {}), ...(host ? { host } : {}) };
      const base = { dropId: drop.id, scopeId, ...opts };
      const link = isFile
        ? await createFileLink(drop, scopeId, opts)
        : drop.kind === 'link'
          ? await createLink({ ...base, kind: 'url', url: drop.url ?? '' })
          : await createLink({ ...base, kind: 'text', text: drop.text ?? '' });
      links = [link, ...links.filter(other => other.code !== link.code)];
      nameInput.value = '';
      nameState = { name: '', check: null };
      nameStatus.textContent = '';
      picker.set({ visibility: 'public' });
      hostSelect.value = domain ?? '';
      expirySelect.value = 'never';
      intro.textContent = createIntro(drop, false);
      qrFor = null;
      draw({ showForm: false });
      showToast('Link created');
    } catch (err) {
      failed(err, picker);
      // The domain went since the last refresh: ask again, and the choice goes with it.
      if (err instanceof LinksHttpError && err.code === 'domain-inactive') void refreshPro();
    } finally {
      creating = false;
      updateBusy();
      refocus(createButton);
    }
  });

  another.querySelector('[data-action="another"]')!.addEventListener('click', () => {
    draw({ showForm: true });
    nameInput.focus();
  });

  // ─── change a link ───

  function openEditor(link: ShortLink): void {
    editing = link;
    editLegend.textContent = `Who can open ${shortUrlLabel(link)}?`;
    editFile.hidden = link.kind !== 'file';
    editPicker.set(link.visibility === 'private' ? { visibility: 'private', emails: link.allowedEmails } : { visibility: 'public' });
    editExpiry.innerHTML = expiryOptionsHtml(link.expiresAt);
    draw();
    editForm.scrollIntoView({ block: 'nearest' });
  }

  editForm.querySelector('[data-action="cancel-edit"]')!.addEventListener('click', () => {
    editing = null;
    draw();
  });

  editForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (saveButton.disabled || !editing || !editPicker.takeTyped()) return;
    const access = editPicker.value();
    if (!access) return;
    // As the editor showed it: a change on another device since is refused
    // (link-changed), not overwritten unseen.
    const link = editing;
    // Only what's different: a file link's people are asked of OneDrive again, its expiry isn't.
    const change = { access: sameAccess(link, access) ? undefined : access, expiresAt: chosenExpiry(editExpiry) };
    if (!change.access && change.expiresAt === undefined) {
      editing = null;
      draw();
      return;
    }
    saving = true;
    updateBusy();
    try {
      const changed = await changeLink(link, drop, change);
      links = withChanged(links, changed);
      editing = null;
      draw();
      showToast('Link changed');
    } catch (err) {
      failed(err, editPicker);
      if (err instanceof LinksHttpError && err.code === 'link-changed') {
        // Changed on another device first: show it as it is now, to check and save again.
        await refreshLinks();
        await reload();
        const now = links.find(other => sameLink(other, link));
        if (now && editing && sameLink(editing, now)) openEditor(now);
      }
    } finally {
      saving = false;
      updateBusy();
      refocus(saveButton);
    }
  });

  // ─── a link's actions ───

  list.addEventListener('click', async event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-link-action]');
    const code = button?.dataset.code;
    const row = links.find(other => other.code === code);
    if (!button || !row || button.disabled) return;
    const url = shortUrlFor(row);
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
        await showQr(qrFor === code ? null : row);
        break;
      case 'edit': {
        const link = links.find(other => other.code === code && String(other.createdAt) === button.dataset.created);
        if (!link) return;
        if (editing && sameLink(editing, link)) {
          editing = null;
          draw();
        } else {
          openEditor(link);
        }
        break;
      }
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
  window.addEventListener('offline', onOffline);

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
  const unsubscribePro = onProChange(() => void drawHosts());

  void (async () => {
    // Before the form is shown, so it opens with the right address in it.
    await drawHosts();
    if (isFile && !(await ownsFiles(scopeId))) {
      picker.hostOnly();
      editPicker.hostOnly();
    }
    const seq = ++reloadSeq;
    const fresh = await linksForDrop(scopeId, drop.id);
    if (seq !== reloadSeq) return;
    links = fresh;
    draw();
    if (!form.hidden) nameInput.focus();
  })();
}
