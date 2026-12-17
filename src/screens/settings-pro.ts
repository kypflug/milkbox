/**
 * Settings › Pro (everyone) and Settings › Admin (admins only).
 *
 * Drawing Pro reads only the local records (services/pro.ts, and the link
 * mirror in services/links.ts): it makes no request and asks for no consent.
 * Only Redeem and "Turn it on" do, and only an account that has turned Pro
 * on refreshes from mb.direct when Settings opens. Everything mb.direct
 * returns is escaped before it's drawn.
 */

import { showToast } from '../components/toast';
import {
  listCodes,
  mintCode,
  revokeCode,
  shortUrlLabel,
  type MintedCode,
  type ShortLink,
  type UpgradeCode,
} from '../services/links-api';
import { canMakeLinks, deleteAllLinks, getLinks, onLinksChange, revokeLink } from '../services/links';
import {
  deleteProData,
  describeProError,
  getProRecord,
  onProChange,
  refreshPro,
  turnOnPro,
  type ProRecord,
} from '../services/pro';
import { escapeAttr, escapeHtml } from '../utils/storage';
import { describeLinkError, linkActivity, linkAudience, revokePrompt } from './link-sheet';

export const PRO_SECTIONS_HTML = `
        <section class="settings-section" data-pro-section>
          <h3 class="settings-label">Pro</h3>
          <div data-pro-body></div>
        </section>

        <section class="settings-section" data-admin-section hidden>
          <h3 class="settings-label">Admin</h3>
          <div data-admin-body></div>
        </section>`;

export const PRO_ABOUT_HTML = `
          <p class="settings-hint" data-pro-about hidden>
            Pro is the exception: Milkbox’s link service at <span class="settings-mono">mb.direct</span>
            keeps your account id and name, your own domain if your links use one and, for each short
            link, the address it goes to, the text it shows, or a file’s name, size and caption and the
            OneDrive address it opens, with the OneDrive ids of its sharing until that’s removed (the file
            itself stays in your OneDrive), and the email addresses of the people a private link names.
            Links keep working, even if you delete their drops or this folder, until you revoke them or
            delete them all in Settings › Pro; only a file link’s file can’t be opened once its drop is
            deleted. When you delete them all, the id stays only on the upgrade code you redeemed,
            because that’s what makes you Pro, and, for at most 30 days, on any file link’s OneDrive ids
            whose sharing this app hasn’t removed yet.
          </p>`;

const EXPIRY_CHOICES: Array<{ days: number | null; label: string }> = [
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: null, label: 'Never' },
];

function formatDate(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function statusLine(record: ProRecord): string {
  const { status } = record;
  if (status.source === 'admin') return 'Pro · admin';
  if (status.source === 'allowlist') return 'Pro · allowlisted';
  if (status.source === 'code' && status.code) {
    return `Pro · code …${status.code.last4} since ${formatDate(status.code.redeemedAt)}`;
  }
  if (status.proEndedAt) return `Pro ended ${formatDate(status.proEndedAt)}`;
  return 'Not Pro';
}

function redeemFormHtml(firstTime: boolean): string {
  return `
    <form class="settings-inline-form" data-pro-redeem>
      <input class="settings-input settings-code-input" name="code" type="text" maxlength="32"
             autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="go"
             placeholder="MILK-XXXX-XXXX-XXXX" aria-label="Upgrade code">
      <button class="settings-button" type="submit">Redeem</button>
    </form>
    ${
      firstTime
        ? `<p class="settings-hint settings-fine">
            Turning Pro on connects this account to <span class="settings-mono">mb.direct</span>,
            Milkbox’s link service, and Microsoft asks once to allow it.
            <button class="settings-link-button" type="button" data-pro-action="turn-on">Already have Pro? Turn it on</button>
          </p>`
        : ''
    }`;
}

function linkWhat(link: ShortLink): string {
  if (link.kind === 'url' && link.url) {
    try {
      return `Link to ${new URL(link.url).hostname.replace(/^www\./, '')}`;
    } catch {
      return 'Link';
    }
  }
  if (link.kind === 'text') {
    const words = (link.excerpt ?? '').replace(/\s+/g, ' ').trim();
    return words ? `Text: “${words.length > 48 ? `${words.slice(0, 47).trimEnd()}…` : words}”` : 'Text';
  }
  const name = link.file?.name;
  return name ? `File: ${name.length > 48 ? `${name.slice(0, 47).trimEnd()}…` : name}` : 'File';
}

function linkRowHtml(link: ShortLink): string {
  const visibility = link.visibility === 'public' ? 'Public' : linkAudience(link);
  return `
    <li class="settings-code-row" data-link-code="${escapeAttr(link.code)}">
      <div class="settings-code-main">
        <span class="settings-code-label settings-mono">${escapeHtml(shortUrlLabel(link))}</span>
        <span class="settings-code-status">${escapeHtml(`${linkWhat(link)} · ${visibility}`)}</span>
        <span class="settings-code-status">${escapeHtml(linkActivity(link))}</span>
      </div>
      <button class="settings-button settings-button-danger settings-button-small" type="button"
              data-link-revoke="${escapeAttr(link.code)}" data-link-created="${link.createdAt}"
              data-link-host="${escapeAttr(link.host ?? '')}"${link.custom ? ' data-link-custom' : ''}>Revoke</button>
    </li>`;
}

/** The account's own domain for its links, if it has one. Read-only: it's added by hand (docs/CUSTOM_DOMAINS_SPEC.md). */
function domainHtml(record: ProRecord): string {
  const { domain } = record.status;
  if (!domain) return '';
  const host = `<span class="settings-mono">${escapeHtml(domain.host)}</span>`;
  const text =
    domain.state === 'active'
      ? `Your domain: ${host}. New links use it, and they work at mb.direct too.`
      : `Your domain, ${host}, isn’t working with Milkbox right now. Your links still work at mb.direct.`;
  return `<p class="settings-hint" data-pro-domain>${text}</p>`;
}

/** Your links, and the button that erases what mb.direct keeps. */
function linksHtml(record: ProRecord, links: ShortLink[]): string {
  if (!links.length) {
    return `
      ${
        canMakeLinks(record)
          ? '<p class="settings-hint">To make a short link, use the link button on one of your drops.</p>'
          : ''
      }
      <div class="settings-actions">
        <button class="settings-button settings-button-danger" type="button" data-pro-action="delete">Delete my data at mb.direct</button>
      </div>`;
  }
  return `
    <h4 class="settings-sublabel">Your links</h4>
    <ul class="settings-code-list" data-pro-links>${links.map(linkRowHtml).join('')}</ul>
    <p class="settings-hint settings-fine">Open counts are approximate: link previews in chat apps are left out where they’re recognised.</p>
    <div class="settings-actions">
      <button class="settings-button settings-button-danger" type="button" data-pro-action="delete-links">Delete all my links</button>
    </div>`;
}

function proBodyHtml(record: ProRecord | null, links: ShortLink[]): string {
  if (!record) {
    return `
      <p class="settings-hint">
        Pro adds short links for drops you choose, on <span class="settings-mono">mb.direct</span>.
        It’s invite-only: enter an upgrade code to turn it on.
      </p>
      ${redeemFormHtml(true)}`;
  }
  if (record.consentLost) {
    return `
      <p class="settings-pro-status">${escapeHtml(statusLine(record))}</p>
      <p class="settings-hint">Milkbox no longer has your permission to use mb.direct.</p>
      <div class="settings-actions">
        <button class="settings-button" type="button" data-pro-action="turn-on">Reconnect</button>
      </div>`;
  }
  if (!record.status.pro) {
    return `
      <p class="settings-pro-status">${escapeHtml(statusLine(record))}</p>
      <p class="settings-hint">Enter an upgrade code to turn Pro on.${
        links.length ? ' Your links keep working, and you can still revoke them.' : ''
      }</p>
      ${redeemFormHtml(false)}
      ${linksHtml(record, links)}`;
  }
  return `
    <p class="settings-pro-status">${escapeHtml(statusLine(record))}</p>
    ${domainHtml(record)}
    ${linksHtml(record, links)}`;
}

function codeStatusText(code: UpgradeCode): string {
  switch (code.status) {
    case 'unredeemed':
      return code.expiresAt ? `Unredeemed · expires ${formatDate(code.expiresAt)}` : 'Unredeemed · never expires';
    case 'redeemed':
      return `Redeemed by ${code.redeemer ?? 'an erased account'}${code.redeemedAt ? ` · ${formatDate(code.redeemedAt)}` : ''}`;
    case 'revoked':
      return `Revoked${code.revokedAt ? ` ${formatDate(code.revokedAt)}` : ''}`;
    case 'expired':
      return `Expired${code.expiresAt ? ` ${formatDate(code.expiresAt)}` : ''}`;
  }
}

function codeRowHtml(code: UpgradeCode): string {
  const revokable = code.status === 'unredeemed' || code.status === 'redeemed';
  return `
    <li class="settings-code-row" data-code-id="${escapeAttr(code.id)}">
      <div class="settings-code-main">
        <span class="settings-code-label">${escapeHtml(code.label ?? 'No label')}
          <span class="settings-mono">…${escapeHtml(code.last4)}</span></span>
        <span class="settings-code-status">${escapeHtml(codeStatusText(code))}</span>
      </div>
      ${
        revokable
          ? `<button class="settings-button settings-button-danger settings-button-small" type="button"
                     data-revoke="${escapeAttr(code.id)}">Revoke</button>`
          : ''
      }
    </li>`;
}

const ADMIN_BODY_HTML = `
  <form class="settings-admin-mint" data-admin-mint>
    <input class="settings-input" name="label" type="text" maxlength="60" autocomplete="off"
           placeholder="Label, e.g. for Sam" aria-label="Code label">
    <p class="settings-hint settings-fine">Expires if unused after</p>
    <div class="settings-segment" role="radiogroup" aria-label="Expires if unused after">
      ${EXPIRY_CHOICES.map(
        choice => `
        <button class="settings-segment-option${choice.days === 30 ? ' selected' : ''}" type="button"
                role="radio" aria-checked="${choice.days === 30}" data-expiry="${choice.days ?? 'never'}">${choice.label}</button>`,
      ).join('')}
    </div>
    <div class="settings-actions">
      <button class="settings-button" type="submit">Mint a code</button>
    </div>
  </form>
  <div data-admin-minted></div>
  <h4 class="settings-sublabel">Codes</h4>
  <ul class="settings-code-list" data-admin-codes></ul>
  <div class="settings-actions" data-admin-more hidden>
    <button class="settings-button" type="button" data-codes-more>Show older codes</button>
  </div>`;

function mintedHtml(minted: MintedCode): string {
  return `
    <div class="settings-minted">
      <p class="settings-hint settings-fine">Shown only now. Copy or share it before you close Settings.</p>
      <p class="settings-minted-code">${escapeHtml(minted.code)}</p>
      <div class="settings-actions">
        <button class="settings-button" type="button" data-minted="copy">Copy</button>
        ${'share' in navigator ? '<button class="settings-button" type="button" data-minted="share">Share</button>' : ''}
      </div>
    </div>`;
}

export interface ProSettingsApi {
  /** Settings opened: draw from the cache, then refresh if Pro is on. */
  onOpen(): void;
  teardown(): void;
}

export function mountProSettings(panel: HTMLElement): ProSettingsApi {
  const proBody = panel.querySelector<HTMLElement>('[data-pro-body]')!;
  const adminSection = panel.querySelector<HTMLElement>('[data-admin-section]')!;
  const adminBody = panel.querySelector<HTMLElement>('[data-admin-body]')!;
  const about = panel.querySelector<HTMLElement>('[data-pro-about]');

  let drawnKey = '';
  /** The account's own domain as last drawn: erasing the account takes it too. */
  let domain: string | null = null;
  let busy = false;
  let minted: MintedCode | null = null;
  /** The codes on screen, by id, and the cursor for the page after them. */
  let shown = new Map<string, UpgradeCode>();
  let nextCursor: string | null = null;
  /** Bumped by every reset of the list; a page load from before one is dropped. */
  let listGeneration = 0;
  /**
   * Codes revoked from this panel, with when. A list response read before
   * the revoke committed still shows them revoked; once the service agrees,
   * the entry goes.
   */
  const revokedHere = new Map<string, number>();

  function withLocalRevokes(code: UpgradeCode): UpgradeCode {
    const at = revokedHere.get(code.id);
    if (at === undefined) return code;
    if (code.status === 'revoked') {
      revokedHere.delete(code.id);
      return code;
    }
    return { ...code, status: 'revoked', revokedAt: at };
  }

  function codeRow(id: string): HTMLElement | null {
    return adminBody.querySelector<HTMLElement>(`.settings-code-row[data-code-id="${CSS.escape(id)}"]`);
  }

  /** Redraw the Pro section, keeping a code being typed and its focus. */
  function drawProBody(record: ProRecord | null, links: ShortLink[]): void {
    const before = proBody.querySelector<HTMLInputElement>('input[name="code"]');
    const typed = before?.value ?? '';
    const focused = before !== null && document.activeElement === before;
    proBody.innerHTML = proBodyHtml(record, links);
    const after = proBody.querySelector<HTMLInputElement>('input[name="code"]');
    if (after && typed) after.value = typed;
    if (after && focused) after.focus();
  }

  async function paint(): Promise<void> {
    const [record, links] = await Promise.all([getProRecord(), getLinks()]);
    // Only what's drawn: a refresh that changes nothing but checkedAt
    // mustn't redraw (and so reset) the section.
    const key = JSON.stringify(
      record
        ? {
            status: record.status,
            consentLost: Boolean(record.consentLost),
            // Everything a row draws or its Revoke button carries: a custom
            // name remade elsewhere differs only in createdAt.
            links: links.map(link => [
              link.code,
              link.host,
              link.createdAt,
              link.custom,
              link.kind,
              link.visibility,
              link.allowedEmails.length,
              link.url,
              link.excerpt,
              link.opens,
              link.lastOpenedAt,
              link.disabledAt,
              link.disabledReason,
              link.expiresAt,
              link.file?.name ?? null,
            ]),
          }
        : null,
    );
    if (key !== drawnKey && !busy) {
      drawnKey = key;
      drawProBody(record, links);
    }
    domain = record?.status.domain?.host ?? null;
    if (about) about.hidden = !record;
    const admin = Boolean(record?.status.admin && !record.consentLost);
    if (admin && adminSection.hidden) {
      adminSection.hidden = false;
      adminBody.innerHTML = ADMIN_BODY_HTML;
      void loadCodes();
    } else if (!admin && !adminSection.hidden) {
      adminSection.hidden = true;
      adminBody.innerHTML = '';
      minted = null;
      shown = new Map();
      nextCursor = null;
      listGeneration++;
      revokedHere.clear();
    }
  }

  function showMore(cursor: string | null): void {
    nextCursor = cursor;
    const more = adminBody.querySelector<HTMLElement>('[data-admin-more]');
    if (more) more.hidden = cursor === null;
  }

  /**
   * The newest page again, from the top. Hiding "Show older codes" and
   * bumping the generation first means no older page can start meanwhile,
   * and one already in flight is dropped when it lands.
   */
  async function loadCodes(): Promise<void> {
    const list = adminBody.querySelector<HTMLElement>('[data-admin-codes]');
    if (!list) return;
    const generation = ++listGeneration;
    showMore(null);
    try {
      const page = await listCodes();
      if (generation !== listGeneration) return;
      const codes = page.codes.map(withLocalRevokes);
      shown = new Map(codes.map(code => [code.id, code]));
      list.innerHTML = codes.length
        ? codes.map(codeRowHtml).join('')
        : '<li class="settings-hint">No codes yet.</li>';
      showMore(page.next);
    } catch (err) {
      if (generation !== listGeneration) return;
      console.debug('[Settings] Code list unavailable:', err);
      list.innerHTML = `<li class="settings-hint">${escapeHtml(describeProError(err))}</li>`;
      showMore(null);
    }
  }

  /** The page after the ones on screen, appended. */
  async function loadOlderCodes(): Promise<void> {
    const list = adminBody.querySelector<HTMLElement>('[data-admin-codes]');
    if (!list || !nextCursor) return;
    const generation = listGeneration;
    const page = await listCodes(nextCursor);
    // The list was reset while this page was loading: it belongs to the old one.
    if (generation !== listGeneration || !list.isConnected) return;
    const fresh = page.codes.filter(code => !shown.has(code.id)).map(withLocalRevokes);
    for (const code of fresh) shown.set(code.id, code);
    list.insertAdjacentHTML('beforeend', fresh.map(codeRowHtml).join(''));
    showMore(page.next);
  }

  async function run(button: HTMLButtonElement | null, task: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    if (button) button.disabled = true;
    try {
      await task();
    } catch (err) {
      showToast(describeProError(err), 'error');
    } finally {
      busy = false;
      if (button?.isConnected) button.disabled = false;
      void paint();
    }
  }

  async function startTurnOn(button: HTMLButtonElement | null, code?: string): Promise<void> {
    await run(button, async () => {
      const outcome = await turnOnPro(code);
      if (outcome === 'redirecting') {
        showToast('Opening Microsoft…');
        return;
      }
      const record = await getProRecord();
      showToast(record?.status.pro ? 'Pro is on' : 'Connected to mb.direct, but this account isn’t Pro');
    });
  }

  const onSubmit = (event: SubmitEvent) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.matches('[data-pro-redeem]')) {
      event.preventDefault();
      const input = form.querySelector<HTMLInputElement>('input[name="code"]')!;
      const code = input.value.trim();
      if (!code) {
        input.focus();
        return;
      }
      void startTurnOn(form.querySelector<HTMLButtonElement>('button[type="submit"]'), code);
    } else if (form.matches('[data-admin-mint]')) {
      event.preventDefault();
      const label = form.querySelector<HTMLInputElement>('input[name="label"]')!.value.trim() || null;
      const choice = form.querySelector<HTMLElement>('[data-expiry].selected')?.dataset.expiry ?? '30';
      const expiresAt = choice === 'never' ? null : Date.now() + Number(choice) * 86_400_000;
      void run(form.querySelector<HTMLButtonElement>('button[type="submit"]'), async () => {
        minted = await mintCode(label, expiresAt);
        form.reset();
        const slot = adminBody.querySelector<HTMLElement>('[data-admin-minted]');
        if (slot) slot.innerHTML = mintedHtml(minted);
        await loadCodes();
      });
    }
  };

  const onClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest<HTMLButtonElement>('button');
    if (!button || !panel.contains(button)) return;

    const action = button.dataset.proAction;
    const domainToo = domain ? ` ${domain} stops working with Milkbox too, until it’s added again.` : '';
    if (action === 'turn-on') {
      void startTurnOn(button);
      return;
    }
    if (action === 'delete') {
      if (!confirm(`Delete what mb.direct keeps for this account?${domainToo} A code you redeemed stays yours, so Pro stays on.`)) return;
      void run(button, async () => {
        await deleteProData();
        showToast('Deleted your data at mb.direct');
      });
      return;
    }
    if (action === 'delete-links') {
      const count = proBody.querySelectorAll('[data-link-revoke]').length;
      const what = count === 1 ? 'your link' : `all ${count} of your links`;
      if (!confirm(`Delete ${what} and what mb.direct keeps for this account? They stop working at once.${domainToo} A code you redeemed stays yours, so Pro stays on.`)) return;
      void run(button, async () => {
        try {
          await deleteAllLinks();
        } catch (err) {
          showToast(describeLinkError(err), 'error');
          return;
        }
        showToast('Deleted your links and data at mb.direct');
      });
      return;
    }

    const linkCode = button.dataset.linkRevoke;
    if (linkCode) {
      // The row's own link, by name and when it was made: a custom name can be made again.
      const link = { code: linkCode, createdAt: Number(button.dataset.linkCreated) };
      const shown = { code: linkCode, host: button.dataset.linkHost || null, custom: button.dataset.linkCustom !== undefined };
      if (!confirm(revokePrompt(shown))) return;
      void run(button, async () => {
        try {
          await revokeLink(link);
        } catch (err) {
          showToast(describeLinkError(err), 'error');
          return;
        }
        showToast('Link revoked');
      });
      return;
    }

    const expiry = button.dataset.expiry;
    if (expiry) {
      for (const option of button.parentElement?.querySelectorAll<HTMLButtonElement>('[data-expiry]') ?? []) {
        const selected = option === button;
        option.classList.toggle('selected', selected);
        option.setAttribute('aria-checked', String(selected));
      }
      return;
    }

    const mintedAction = button.dataset.minted;
    if (mintedAction && minted) {
      const code = minted.code;
      if (mintedAction === 'copy') {
        // Inside the tap itself: Safari refuses clipboard writes after an await.
        navigator.clipboard.writeText(code).then(
          () => showToast('Code copied'),
          () => showToast('Copy failed', 'error'),
        );
      } else {
        navigator
          .share({ text: `Your Milkbox Pro upgrade code: ${code}\nIn Milkbox, open Settings › Pro and enter it.` })
          .catch(() => { /* dismissed */ });
      }
      return;
    }

    if (button.dataset.codesMore !== undefined) {
      void run(button, loadOlderCodes);
      return;
    }

    const revokeId = button.dataset.revoke;
    if (revokeId) {
      const row = button.closest('.settings-code-row');
      const what = row?.querySelector('.settings-code-label')?.textContent?.replace(/\s+/g, ' ').trim() ?? 'this code';
      if (!confirm(`Revoke ${what}? If it was redeemed, that account stops being Pro unless it’s allowlisted.`)) return;
      void run(button, async () => {
        await revokeCode(revokeId);
        showToast('Code revoked');
        revokedHere.set(revokeId, Date.now());
        // Update the row where it is now, so an older page stays open. The
        // list may have been redrawn meanwhile, so find it again by id; any
        // later redraw applies the revoke through withLocalRevokes.
        const code = shown.get(revokeId);
        const current = codeRow(revokeId);
        if (code && current) {
          const revoked = withLocalRevokes(code);
          shown.set(revokeId, revoked);
          current.outerHTML = codeRowHtml(revoked);
        }
      });
    }
  };

  const unsubscribe = onProChange(() => void paint());
  const unsubscribeLinks = onLinksChange(() => void paint());
  panel.addEventListener('submit', onSubmit);
  panel.addEventListener('click', onClick);

  return {
    onOpen() {
      void (async () => {
        // Reload a list left from an earlier open now, alongside the status
        // check rather than after it: a reload supersedes any older page,
        // so it must come before "Show older codes" can be used, not after.
        // A list paint() reveals is loaded there.
        const listShown = !adminSection.hidden;
        await paint();
        if (listShown && !adminSection.hidden) void loadCodes();
        if (await getProRecord()) await refreshPro();
      })();
    },
    teardown() {
      unsubscribe();
      unsubscribeLinks();
      panel.removeEventListener('submit', onSubmit);
      panel.removeEventListener('click', onClick);
    },
  };
}
