# Shared chats — operator runbook

Manual steps for shipping and validating the multiplayer ("shared chats")
feature. Code alone is not enough: the Azure app registration needs a new
delegated permission, and several Graph behaviors on *consumer* OneDrive are
documented loosely enough that they must be validated live with two real
Microsoft accounts before (and after) rollout.

## 1. Azure app registration (do this first)

The app requests `Files.ReadWrite` incrementally — only when a user first
creates or joins a shared chat, or (Milkbox Pro) first shares a file with a
short link. Register the permission:

1. [portal.azure.com](https://portal.azure.com) → **Microsoft Entra ID** →
   **App registrations** → **Milkbox** (client id `2746e456-8b09-4d41-94df-564b79d791ed`,
   see `src/services/auth-config.ts`).
2. **API permissions** → **Add a permission** → **Microsoft Graph** →
   **Delegated permissions** → check **`Files.ReadWrite`** → **Add permissions**.
3. Verify `Files.ReadWrite.AppFolder`, `User.Read`, and `offline_access`
   are still listed. Do **not** remove `Files.ReadWrite.AppFolder` — solo
   users stay on it.
4. No admin consent (consumer app — each user consents individually at the
   incremental prompt).
5. Redirect URIs are unchanged: `http://localhost:5173/` and
   `https://milkbox.stuntcamp.app/` (SPA platform).

## 2. Graph behavior validation (two consumer accounts)

Several consumer-OneDrive behaviors are assumed with fallbacks; validate
them live and record the answers here. Use the DEV console harness: run
`npm run dev`, sign in, and use `window.__milkboxChatDev` (usage notes at the
top of `src/dev/chat-dev.ts`), or Graph Explorer.

| # | Question | Why it matters | Result |
|---|---|---|---|
| a | Does `GET /drives/{hostDrive}/items/{dropsFolder}/delta` work for a **guest** on a redeemed share? | Primary sync path. If refused, the app silently falls back to a `children` listing per chat (`syncStrategy: 'listing'` — watch for the `[Sync] Delta unsupported` console.debug). | ☐ |
| b | Does a path-form PUT (`…/items/{chatFolder}:/drops/x.json:/content`) by a guest auto-create intermediate folders? | Guest sends. Folders are pre-created at chat creation, so only `files/<ulid>/` nesting depends on it. | ☐ |
| c | Does `createLink` work with an AppFolder-only token on an approot child? | If yes, hosts could avoid the broad consent entirely (future optimization; the shipped flow consents hosts at create time). | ☐ |
| d | After guests redeem the link, does `GET …/permissions` show them as **individual grants** or only as grantees of the one link permission? | Decides whether per-member **Remove** works. The app already degrades honestly: if no individual grant exists it tells the host to reset the link instead. | ☐ |
| e | Does deleting the link permission (**Reset link**) revoke members who joined through it? | Sets the truthful copy for Reset link (the app's confirm copy already warns members may need the new link). | ☐ |

## 3. Two-account end-to-end test matrix

Accounts: HOST and GUEST (both personal Microsoft accounts). Test the
switcher/header where noted with window-controls-overlay on and off, in a
narrow and a wide window, on Windows, plus a phone.

Setup & consent
- [ ] Solo account that never touches chats or file short links is **never** shown the broad consent.
- [ ] HOST creates a chat → consent interstitial → Microsoft prompt appears **exactly once**; invite sheet opens with QR + link.
- [ ] The header title ("Milkbox" or the chat's name, with a chevron) sits centred with the bottle, opens the chat menu centred under it, and is clickable with window-controls-overlay on and off, narrow and wide; in window-controls-overlay the rest of the strip still drags the window, and a long chat name truncates rather than running under the window controls or the bottle (check an installed app on Windows and macOS, since real control insets only exist there). Centred everywhere, in a browser tab, an installed app and on a phone, with one exception: an installed app with the overlay on and the window controls on the right (Windows, Linux, ChromeOS) keeps the bottle and title at the left of the title strip, and the menu hangs from the title's left edge; switching the overlay off (the chevron in the title bar) centres them. With the controls on the left (macOS, or a right-to-left install) the title strip centres them too, clear of the controls. Choosing a chat retitles the header and the OS window title; the unread badge shows beside the chevron.
- [ ] iOS: tapping the composer (or the inline edit, the device name in Settings, a chat's name or the invite link) does not zoom the page in.
- [ ] iOS 27, installed to the Home Screen: the header is sharp, with no frosted band across the top of the screen, and the status bar sits on the page's own colour, in light and dark. If the band is there, close the app fully and open it again so it has the current build; if it is still there, Settings → Copy report gives `topOfPage` (the status bar inset and the height of the strip that should keep the blur off, in CSS pixels).
- [ ] Consent denial (cancel at Microsoft) lands the "You can try again anytime" toast — no redirect loop.
- [ ] iOS standalone PWA: consent opens the in-app sheet; closing it resumes the create/join without a reload.

Join
- [ ] GUEST scans the QR with the iOS camera → Milkbox opens → signs in (invited sign-in copy) → joins → lands in the chat.
- [ ] GUEST on desktop opens the link signed-out → **one** Microsoft screen (sign-in with the OneDrive consent folded in via extraScopesToConsent, disclosed on the invited sign-in sheet first) → join resumes automatically with no interstitial afterwards. Cancelling that screen returns to the invited sign-in sheet. (The silent auto-redirect recovery path deliberately stays base-tier — it never shows the disclosure — and uses the interstitial as before.)
- [ ] Join while offline shows the offline copy and completes on next launch.
- [ ] A rotated/dead link shows "This invite link doesn't work anymore."
- [ ] Resetting the invite link takes the "anyone" view links off files sent by a guest who lost access with it, and leaves them on files from a guest who still has access, and on HOST's own.
- [ ] HOST opens their **own** invite link on a second device → registers as host (no self-member file, host affordances present).
- [ ] GUEST's **second device** shows the joined chat without re-joining (roaming pointer), after sign-in + one sync.
- [ ] A chat created or joined while the **other device's app was already running** appears there without a restart: on the next foreground resume, or within one poll tick (~45 s) if it stays foregrounded (registry cTag probe each tick) — and it already has drops and a member roster, not an empty row.
- [ ] GUEST joins with the network cut right after the join completes locally (DevTools offline as the progress sheet closes); reconnect; the laptop shows the chat within a tick without a manual re-join (registry outbox retried the roaming pointer).

Messaging
- [ ] Text, link, image, file (>4 MB for the upload session) in both directions.
- [ ] Attribution shows author names; own drops right-aligned for each side.
- [ ] GUEST can edit/delete only their own drops; HOST additionally sees delete on GUEST drops; GUEST sees no delete on HOST drops.
- [ ] Moderation race: GUEST queues an edit offline, HOST deletes that drop, GUEST reconnects → edit is discarded with the conflict toast; the drop stays deleted (no resurrection).
- [ ] Moderation race, editor open: GUEST opens the inline editor on their own drop, HOST deletes that drop, GUEST waits one poll tick (~45 s) with the editor still open, then presses Save → the editor stays, with "This drop has been removed — your edit was not saved."; Cancel removes the card; the drop stays deleted for HOST (no resurrection).
- [ ] Following the newest drop: with a chat open at the bottom, send several drops from the other account, images among them. The feed stays on the newest drop while they arrive and while their previews load, and also while a long message is typed and the window is resized. Scroll up a few cards and send another: the card being read does not move, and an arrow button in the accent colour appears above the composer; it brings the feed back to the newest drop and goes. Scrolled up more than a screen, the same button shows in plain ink with nothing new below.
- [ ] Older drops: in a feed of more than 100 drops, scroll up to the top of what is shown. The next 100 are drawn above, the card that was at the top stays where it was, and scrolling on carries up into them; at the top of those, the next page comes in the same way.
- [ ] Image previews: on a slow connection (or a first sync), an image drop sent from this app shows as an empty tinted box of its final size until its preview fades in, and nothing around it moves when it does.
- [ ] Offline queue in a chat: SENDING/FAILED overlays, retry, discard.
- [ ] Delete offline (a chat drop, and one in the private feed): cut the network, delete, let the undo toast pass and stay offline well past ten seconds. The drop stays hidden, also after a reload (a delete has no FAILED state). Reconnect: within moments it is gone from OneDrive and from the other device, with nothing tapped.
- [ ] Unread badge increments on the other account (including from an author whose clock is skewed hours behind) and clears on opening the chat.
- [ ] Unread on the chat that is on screen (desktop, notify on): with a chat open, minimise the window and send a drop from the other account. The notification fires and the badge counts it. Bring the window back and touch nothing: the badge clears within a second.
- [ ] Notifications (iOS standalone, notify on): "<chat> · <author>" fires for a backgrounded app; tapping opens the right chat; joining a chat with history does **not** replay the backlog.
- [ ] Notification tap for another chat (desktop, notify on, two chats): with the first chat open and the window minimised, send a drop to each chat from the other account. Tap the **second** chat's notification: the window opens on the second chat and its count clears within a second; the first chat still shows its unread count in the chat menu. Repeat with the window as a background tab rather than minimised.

Lifecycle
- [ ] Rename (host, Chat options → Rename chat): the header, composer placeholder and switcher row retitle at once on that device; the host's other device and GUEST retitle within one poll tick (chat-folder cTag moves → sync pass re-reads `chat.json`); the invite sheet and manage sheet open with the new name. GUEST has no Rename button.
- [ ] Rename while GUEST is offline: GUEST retitles on the first sync after reconnect. A chat idle for over five minutes re-reads the descriptor on its next pass regardless.
- [ ] Leave (guest): chat disappears locally at once and from the guest's other devices within one tick / on resume; a tab showing that chat on another device gets the "no longer on this account" toast and lands on the private feed; member file removed. Five minutes later the chat has **not** come back on the device that left.
- [ ] Leave, then join again (guest): leave with the network cut, reconnect, and join again from the invite link straight away, before the leave's cleanup has been retried. GUEST is in the member list on HOST, and still there half an hour later (`members/<guest id>.json` is in the chat folder).
- [ ] Leave on one device, join again on another (guest, two devices): on device 1 block the member-file removal (DevTools → Network request blocking → `*/members/*`), leave, check that `chats-joined/<chat id>.json` is gone from GUEST's app folder, and close the tab. On device 2 wait for the chat to go, then join again from the invite link. Open device 1 again with nothing blocked: the chat comes back there without re-joining, GUEST is in the member list on HOST, and is still there half an hour later.
- [ ] Remove from list (guest, on a gone chat): removed on the other device too, and it never resurrects as active.
- [ ] Delete chat (host) on one device: the host's **other** device removes the row outright (not "Access ended"); the guest still flips to "Access ended" (next row).
- [ ] A throttled registry pass (429) leaves every local chat intact; the next pass reconciles.
- [ ] Remove member (host): per matrix 2d — either removes access, or shows the reset-link guidance.
- [ ] Reset link: old link dead for new joins; record 2e's member effect.
- [ ] Delete chat (host): guest flips to "Access ended" read-only within ~3 poll cycles; Remove from list clears it.
- [ ] Sign-out wipes chats, drops, and per-scope state; sign-in restores exactly the remote list: hosted chats + joined pointers from OneDrive.

Migration & upgrade
- [ ] An install with existing v2 data upgrades: private feed intact, thumbnails re-fetch, queued outbox drops still send.
- [ ] Upgrade from the additive-hydration build: the first registry pass removes a guest chat whose roaming pointer never landed under the old fire-and-forget write (it was only ever on that one device). Expected — OneDrive is the truth — and recoverable by re-joining from the invite link. Every other chat survives.
- [ ] Two-tab upgrade: the new-build tab upgrades cleanly; the old-build tab degrades without corrupting and recovers on reload.

## 4. Deployment (stuntcamp)

1. `npm run build` green; merge to `main`; take the **full** SHA.
2. stuntcamp PR updating `registry/apps/milkbox.json` → `build.ref` = the SHA
   (see README "Deployment"). No palette/manifest/icon changes in this feature
   → no asset regeneration, `accent`/`thumbnail` unchanged.
3. Smoke on the production origin (the consent redirect URI must match).

## 5. Copy & governance already updated in this change (verify on review)

- `README.md` — scope story now describes the incremental `Files.ReadWrite` consent.
- `.github/copilot-instructions.md` — the "never broader scopes" rule now names
  the sanctioned share tier and its consent gate.
- `src/screens/sign-in.ts` fine print, settings **About** section.

## 6. Rollback

Revert the stuntcamp `build.ref` pin. Notes:

- Drop JSON is forward-safe: old clients ignore the optional `author` field
  and never look inside `chats/` / `chats-joined/`.
- The registry outbox rows (`milkbox:registry-op:*`), registry cTags and
  `ChatRecord.registeredAt` are local-only settings/fields; a rolled-back
  build ignores them and the on-disk pointer/descriptor JSON is unchanged.
  A pending pointer write is lost on rollback (the old build never retried
  it either).
- IndexedDB **v3 does not downgrade**. A client that ran the new build fails
  `openDb` on a pre-v3 build. Do not roll back to a pre-migration SHA once
  this has shipped; if forced to, users recover by sign-out/sign-in (OneDrive
  is the source of truth — a cleared local DB fully resyncs).
- Consent already granted to `Files.ReadWrite` is harmless to old builds
  (they only request the AppFolder scope).
