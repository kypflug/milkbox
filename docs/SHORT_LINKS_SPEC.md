# Spec: short links (Milkbox Pro)

Status: draft, not implemented. Decisions taken 2026-12-14; anything marked
**spike** is unverified Graph or Microsoft-account behaviour to settle before
the code that depends on it is written.

## Summary

A pro user can turn any drop they wrote into a short link on Milkbox's own
domain, `https://mb.direct/k7q2xm4p`, or with a name they choose,
`https://mb.direct/sam-wedding`:

- a **link drop** redirects to its URL;
- a **text drop** opens a Milkbox-styled page showing the text;
- a **file or photo drop** opens a Milkbox-styled landing page (name, size,
  preview where possible) that hands off to OneDrive to view or download.

Each link is **public** (anyone with it) or **private** (only people the owner
names, who sign in with their Microsoft account to open it). Links follow
their drop: editing the drop updates the link, deleting it kills the link.

Pro is granted by an allowlist or by **upgrade codes**: one-account codes the
admin mints in Settings, shares however they like, and can revoke.

## Decisions

| Question | Decision |
| --- | --- |
| Is there a server? | Yes: one Cloudflare Worker + D1 database, Milkbox's first. |
| What may it hold? | Pointers (code → URL or OneDrive sharing link), text-drop bodies and captions, file name/size/type, owner id, named emails, open counts. **Never file bytes, never a Graph token.** |
| What "private" means | Named people. The Worker checks the visitor's Microsoft sign-in against the list; for files, OneDrive also enforces it with a per-person invite. |
| Pro gating | Allowlist plus one-account upgrade codes, revocable. No billing. |
| Code admin | An Admin section in Settings, shown only to admin accounts. |
| Address | `mb.direct`, its own domain, kept off `stuntcamp.app` so abuse reports can't touch the other stunt apps. |
| Link names | Random 8-character codes, or a custom name the owner picks, in v1. |
| File links land on | A Milkbox landing page on the short domain, handing off to OneDrive. |
| Analytics | An open count and last-opened time per link. Milkbox keeps no IPs, referrers or visitor ids. |
| When pro ends | Links freeze: they keep working, and the owner can revoke but not edit or add. Admins can also disable every link an account made. |
| Who can be named | Personal Microsoft accounts only. |
| What non-pro users see | Only a Pro section in Settings, to enter a code. No Link action on cards. |

## Why this needs a server

Everything in Milkbox today is the browser talking to OneDrive with the
signed-in user's own token. A short link breaks that model in one place: the
person opening it may not be signed in to anything, and Graph's `/shares` API
answers nobody without a token. A visitor's browser therefore cannot read the
owner's OneDrive to find out what `k7q2xm4p` means. Something public has to
hold that mapping.

What OneDrive *can* do is the access control for files: a sharing link made
with `createLink` (`type: view, scope: anonymous`) opens for anyone in a
browser, and an invite with `requireSignIn` opens only for the named account.
Milkbox already mints sharing links for chat invites
(`createInviteLink` in `src/services/chats.ts`). So the server only translates
codes, and for files it just passes the visitor on to OneDrive.

## Architecture

```
 Milkbox PWA (milkbox.stuntcamp.app, unchanged static hosting)
   │  Graph, user's own token ─────────────► OneDrive (createLink / invite on the drop's file)
   │  links-tier token (JWT, aud = Milkbox)
   ▼
 Links Worker  (https://mb.direct, Cloudflare, same account as stuntcamp)
   ├─ /api/*          JSON API for Milkbox: me, redeem, links CRUD, admin
   ├─ /<code>         resolve: 302 to a URL, or render the text/file landing page
   ├─ /auth/*         visitor sign-in for private links (id_token, form_post)
   ├─ D1  DB          accounts, upgrade_codes, links
   └─ Cron (daily)    expire links
                              visitor ──► landing page ──► OneDrive viewer / download
```

The Worker never calls Graph. It cannot read or change anyone's OneDrive;
everything OneDrive-side is done by the owner's Milkbox client with the
owner's token, before or after it talks to the Worker.

## Identity and tokens

### Creators: a third consent tier, `links`

Today `src/services/auth.ts` has two tiers: `base` (`Files.ReadWrite.AppFolder`)
and `share` (`Files.ReadWrite`, for chats). Short links add a third:

- **Milkbox app registration → Expose an API.** Application ID URI
  `api://<CLIENT_ID>`, one delegated scope `links` ("Create and manage your
  Milkbox short links"), user-consentable. `accessTokenAcceptedVersion: 2`.
- **`links` tier** = `['api://<CLIENT_ID>/links']`. MSAL mints it as a
  separate token because it's a different resource from Graph. It's requested
  with the same incremental-consent pattern as the share tier, and only after
  an explicit action: entering an upgrade code, or opening the link sheet for
  the first time as an allowlisted user.
- File links also need the **share tier**, because `createLink` and `invite`
  need `Files.ReadWrite`. A user who has neither gets one Microsoft round-trip
  that consents to both (`extraScopesToConsent`, as invited sign-ins do now).
- **Worker validation:** RS256 signature against Microsoft's JWKS (cached),
  `iss` = `https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0`
  (the consumers tenant), `aud` = `CLIENT_ID`, `exp`/`nbf`, and `scp`
  containing `links`. The `scp` check matters because a Milkbox *ID* token
  carries the same `aud`; ID tokens have no `scp`.
- **Account key:** the token's `oid`. **Spike S1:** confirm MSA access tokens
  for a custom API carry `oid`, and how it relates to the Graph `/me` id
  Milkbox stamps on drops (expected: `00000000-0000-0000-<cid>`).

Graph tokens never leave the browser. This keeps the existing promise that
nothing else can read your OneDrive.

### Visitors: sign-in on the short domain

Private links need to know who the visitor is, and visitors usually aren't
Milkbox users. They sign in to a **second, minimal app registration**,
"Milkbox Links", which has no API permissions at all:

- Personal Microsoft accounts, Web platform, redirect
  `https://mb.direct/auth/callback`, ID tokens enabled, scopes
  `openid email profile`.
- Flow: `GET /<code>` (private, no session) → "This link is private. Sign in
  to open it." → `GET /auth/start?next=/<code>` sets a short-lived signed
  cookie holding `state` + `nonce` and redirects to the consumers authorize
  endpoint with `response_type=id_token&response_mode=form_post` →
  Microsoft POSTs the ID token to `/auth/callback` → the Worker validates it
  (signature, `iss`, `aud` = Links app, `exp`, `nonce`, `state`) and sets a
  session cookie → `303` back to `/<code>`.
- Identity is `email`, falling back to `preferred_username`, lower-cased.
  **Spike S4:** confirm MSA ID tokens carry `email` via this flow.
- Session cookie `mb_s`: HMAC-signed `{email, exp}`, 12 hours, `HttpOnly;
  Secure; SameSite=Lax; Path=/`, scoped to the short domain only.
- Signed in but not on the list → `403` page: "Signed in as a@b.com. This
  link wasn't shared with that account." plus "Use another account"
  (`prompt=select_account`). The page reveals nothing about the link.

Named people are identified by **email address**, since that's what owners
know. Anyone can create a Microsoft account for an email they control, so the
sheet says so: "They'll sign in with a Microsoft account for this address."
Only personal Microsoft accounts are accepted. Sign-in goes through the
`consumers` endpoint, the same account type Milkbox signs in with, so a work
or school account can't satisfy a private link.

### Admins

`ADMIN_OIDS` (a Worker secret) lists admin accounts. Admins are always pro
and see the Admin section in Settings.

## Pro and upgrade codes

**Pro** is true if the account's `oid` is in `PRO_OIDS` (Worker secret), is in
`ADMIN_OIDS`, or holds a redeemed upgrade code that isn't revoked. In v1, pro
unlocks one thing: creating and managing short links.

**Codes**

- Format `MILK-7G2K-QX9P-4HWD`: 12 Crockford-base32 symbols, 60 random bits.
  Entry is case-insensitive and ignores dashes and spaces.
- Stored only as HMAC-SHA-256 under a secret pepper (`CODE_PEPPER`), so a
  copy of the database alone can't be brute-forced back into working codes.
  The admin sees the plaintext once, at minting,
  with Copy and Share buttons. After that the list shows the label and the
  last four characters.
- Mint options: a label (e.g. "for Sam") and an optional expiry for
  unredeemed codes (default 30 days).
- **One account per code.** The first redeemer owns it. Re-entering it on
  the same account is a no-op; another account gets "This code has already
  been used". An account that is already pro is told so, and the code isn't
  spent.
- **Revoke** an unredeemed code and it can't be used. Revoke a redeemed code
  and that account stops being pro, unless it's allowlisted.
- Redeeming is rate-limited to 5 attempts per 10 minutes, per account and
  per IP.

**When pro ends**, existing links keep resolving but are frozen
(`frozen_at`). The owner can revoke them but can't edit them or make new
ones, and Milkbox shows "Pro ended: your N links still work" in Settings ›
Pro. Recipients aren't affected. When a code is revoked because of abuse,
the admin can also tick "Disable all their links", which sets `disabled_at`
on every link that account owns.

## Link kinds and what visitors see

| Kind | Public | Private |
| --- | --- | --- |
| **URL** | `302` to the URL. | Sign-in gate, then `302`. |
| **Text** | Landing page with the text (escaped, whitespace kept, URLs linkified `rel="noopener nofollow ugc"`) and Copy. | Sign-in gate, then the same page. |
| **File / photo** | Landing page: name, size, type, caption, inline preview for images via OneDrive's `embed` link, "Open in OneDrive" and "Download". | Sign-in gate, then the page without an inline preview. "Open in OneDrive" goes to the invite link, and OneDrive checks the account again. |

Details:

- **OneDrive side of a public file link:** `createLink { type: "view", scope:
  "anonymous" }` on the drop's file item, plus `type: "embed"` for images.
  **Spike S2:** embed links on personal OneDrive still work, whether an embed
  URL can render an image or be turned into a direct download, and whether
  `expirationDateTime` works without a Microsoft 365 subscription. If there's
  no reliable direct download, "Download" becomes "Open in OneDrive", whose
  viewer has its own Download button.
- **OneDrive side of a private file link:** `POST /items/{id}/invite` with the
  named emails, `roles: ["read"]`, `requireSignIn: true`,
  `sendInvitation: false`. The Worker stores the returned link and one
  permission id per email. **Spike S3:** personal-OneDrive behaviour of
  invite, and what an un-invited or account-less visitor sees.
- **Why invite and not an anonymous link behind our gate:** the visitor ends
  up holding the OneDrive URL. With an anonymous link they could forward it
  and bypass the named list; with an invite, OneDrive refuses anyone else.
- **Link previews (unfurls)** in Slack, iMessage and similar: URL links
  redirect, so the target unfurls. Public text and file pages carry
  `og:title`/`og:description` (first line and a short excerpt, or the file
  name). Private links always unfurl as "Private link · Milkbox" with nothing
  about the content.
- **No owner identity on visitor pages.** Landing pages, unfurls and error
  pages never show the owner's name or email.
- **Every response** is `Cache-Control: no-store`, so edits and revocations
  take effect immediately. Landing pages send a strict CSP: `default-src
  'none'`, the Worker's own styles and script, `img-src`/`frame-src` limited
  to OneDrive's embed hosts.
- **Open counts:** a resolved, authorized `GET /<code>` increments `opens`
  and sets `last_opened_at` (via `ctx.waitUntil`). `HEAD` requests and known
  unfurler user-agents (Slackbot, facebookexternalhit, Twitterbot,
  Discordbot, WhatsApp, TelegramBot, LinkedInBot, …) aren't counted. The
  count is approximate, and the UI says so.

## Codes and custom names

Random codes and custom names share one namespace, and **all of it is
lowercase**: the resolver lowercases the path before looking it up, so
`mb.direct/Sam-Wedding` works when it's read aloud or retyped.

- **Random codes:** 8 characters from `23456789abcdefghjkmnpqrstuvwxyz`
  (no `0 1 i l o`), from `crypto.getRandomValues`. 31⁸ ≈ 8.5 × 10¹¹.
- **Custom names** (optional, on the link sheet): 3–32 characters, `a–z`,
  `0–9` and `-`, starting and ending with a letter or digit, no `--`. First
  come, first served. Set when the link is created; to change a name, make a
  new link.
- **Reserved:** `api`, `auth`, `admin`, `app`, `www`, `help`, `about`,
  `abuse`, `security`, `privacy`, `terms`, `login`, `signin`, `signout`,
  `static`, `assets`, `milkbox`, `pro`. The Worker's own files live under
  `/_/`, a path no code or name can take.
- **No silent reuse:** a deleted link's code moves to `retired_codes`.
  Random codes are never issued again. A custom name stays held for 30 days,
  and only its previous owner can take it back in that time, so an old
  `sam-wedding` link someone saved can't quietly start pointing at a
  stranger's drop. A retired code resolves to `410` "This link no longer
  exists".
- **Guessability:** a custom name is easy to guess. With "Anyone with the
  link" selected, the sheet says: "Anyone who guesses this name can open it."
  Private links are still protected by sign-in.

## Data model (D1)

```sql
CREATE TABLE accounts (
  oid          TEXT PRIMARY KEY,
  name         TEXT,              -- display name, for the admin list
  created_at   INTEGER NOT NULL
);

CREATE TABLE upgrade_codes (
  id            TEXT PRIMARY KEY, -- ulid
  code_hash     TEXT NOT NULL UNIQUE,
  code_last4    TEXT NOT NULL,
  label         TEXT,
  created_by    TEXT NOT NULL,    -- admin oid
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER,          -- unredeemed expiry
  redeemed_by   TEXT,             -- oid
  redeemed_at   INTEGER,
  revoked_at    INTEGER
);
CREATE UNIQUE INDEX one_code_per_account ON upgrade_codes(redeemed_by)
  WHERE redeemed_by IS NOT NULL AND revoked_at IS NULL;

CREATE TABLE links (
  code            TEXT PRIMARY KEY, -- lowercase: random 8 chars, or a custom name
  custom          INTEGER NOT NULL DEFAULT 0,
  owner           TEXT NOT NULL,    -- oid
  drop_id         TEXT NOT NULL,
  scope_id        TEXT NOT NULL,    -- 'private' | 'chat:<id>', so the client can find the drop
  kind            TEXT NOT NULL CHECK (kind IN ('url','text','file')),
  visibility      TEXT NOT NULL CHECK (visibility IN ('public','private')),
  target_url      TEXT,             -- url: destination; file: OneDrive link
  embed_url       TEXT,             -- file, public images only
  text            TEXT,             -- text body, or file caption (≤ 65 536, as drops)
  file_name       TEXT, file_size INTEGER, file_mime TEXT,
  od_item_id      TEXT,             -- file: driveItem id
  od_permissions  TEXT,             -- file: JSON [{permissionId, email?}]
  allowed_emails  TEXT,             -- private: JSON [email], lower-cased
  expires_at      INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  opens           INTEGER NOT NULL DEFAULT 0,
  last_opened_at  INTEGER,
  frozen_at       INTEGER,          -- pro ended
  disabled_at     INTEGER,          -- admin takedown
  disabled_reason TEXT
);
CREATE INDEX links_by_owner ON links(owner, created_at);
CREATE INDEX links_by_drop  ON links(owner, drop_id);

CREATE TABLE retired_codes (
  code        TEXT PRIMARY KEY,
  owner       TEXT NOT NULL,
  custom      INTEGER NOT NULL,
  retired_at  INTEGER NOT NULL
);
```

A new code is inserted only if it's in neither `links` nor `retired_codes`
(a custom name past its 30 days is removed from `retired_codes` first).
Random codes retry on collision. More than one link per drop is allowed, for
example one public and one private.

## Worker HTTP surface

Milkbox API: JSON, CORS allowing only `https://milkbox.stuntcamp.app` and
`http://localhost:5173`, `Authorization: Bearer <links-tier token>`.

| Method & path | Does |
| --- | --- |
| `GET /api/me` | `{ pro, source: 'allowlist'\|'code'\|'admin'\|null, admin, proEndedAt? }` |
| `POST /api/redeem` `{ code }` | Bind the code to the caller. |
| `GET /api/links` | The caller's links (all fields except `od_*`). |
| `GET /api/names/:name` | `{ available, reason? }` for a custom name: taken, reserved, held, or malformed. Pro only, rate-limited. |
| `POST /api/links` | Create. Body: `kind, visibility, dropId, scopeId, name?, url \| text \| file{…, targetUrl, embedUrl?, itemId, permissions}, allowedEmails?, expiresAt?` → `{ code, shortUrl }`. Pro only. A taken `name` is a `409`. |
| `PATCH /api/links/:code` | Update text/url/caption, visibility, emails, expiry. Owner + pro, not frozen. |
| `DELETE /api/links/:code` | Delete. Owner, always allowed. |
| `DELETE /api/me` | Erase the caller: every link (retired, not reissued), the account row. A redeemed code stays bound, so erasing data doesn't end pro. |
| `POST /api/admin/codes` | Mint `{ label, expiresAt? }` → `{ id, code }` (plaintext only here). |
| `GET /api/admin/codes` | List with status and redeemer name. |
| `POST /api/admin/codes/:id/revoke` | Revoke `{ disableLinks? }`; freezes the redeemer's links, or disables them all. |
| `POST /api/admin/links/:code/disable` | Takedown `{ reason }`. |
| `POST /api/admin/accounts/:oid/disable-links` | Takedown of every link the account owns `{ reason }`. |

Public: `GET /<code>`, `GET /auth/start`, `POST /auth/callback`,
`GET /auth/signout`, `GET /` (a one-line page linking to Milkbox),
`GET /.well-known/security.txt`.

Input limits mirror `validate-drop.ts` (URL ≤ 2 048, text ≤ 65 536, name ≤
255, mime ≤ 128). URL targets must be `http:` or `https:` and must not point
at the short domain itself. At most 25 named emails per link. Creates are
capped at 200 per account per day.

## Milkbox client changes

**Services**

- `src/services/auth.ts`: the `links` tier, with the same consent-required
  error and redirect flow as the share tier.
- `src/services/links-api.ts` (new): `linksFetch` for the Worker, separate
  from `graphFetch` because the token and origin differ. Responses are
  validated like remote input, in `validate-drop.ts` style, even though the
  server is ours.
- `src/services/pro.ts` (new): reads `/api/me` into a cached entitlement
  (IDB setting, refreshed on launch and focus), and handles redeem. It runs
  only for an account that has turned Pro on (entered a code, or tapped
  "Turn on Pro" as an allowlisted user) and so holds a `links`-tier
  consent. **An account that never does makes no request to `mb.direct`,
  ever.**
- `src/services/links.ts` (new): create/update/revoke orchestration.
  - **File create:** Graph `createLink`/`invite` first, then `POST
    /api/links`. If the Worker call fails, delete the OneDrive permissions
    just made, so no orphaned sharing is left behind.
  - **Revoke:** `DELETE /api/links/:code`, then Graph `DELETE
    /items/{id}/permissions/{pid}` for each permission.
  - **Change named people:** invite added emails, delete removed emails'
    permissions, `PATCH` the list.
  - A local `links` IDB store (keyed by code, indexed by drop id) mirrors
    `GET /api/links` so cards can show their badge offline.
- `src/services/link-outbox.ts` (new), modelled on `registry-outbox.ts`:
  durable follow-ups that must not be lost to a reload or a dropped
  connection, such as "delete links for drop X" after a drop delete,
  "patch link text" after an edit, and "delete OneDrive permission" when a
  revoke's Graph half failed.
- `src/services/sync-coordinator.ts`: when the user deletes a drop that has
  links, queue the link deletes right away. **A deletion a sync pass
  brings** (the drop deleted on another device, in OneDrive on the web, or
  by a chat host) does the same, so a drop gone from OneDrive never leaves a
  live link behind. When the user's own edit to a linked drop lands, queue
  the patch. Edits brought by sync passes don't patch, so another member's
  edit never rewrites your link.

**UI**

- **Drop card:** a "Link" action on drops you wrote, and a small link badge
  on drops with a live link. Both are for pro users only; non-pro users see
  nothing of the feature on cards.
- **Link sheet** (`src/screens/link-sheet.ts`): "Anyone with the link" /
  "Only people I name" (email chips), an optional custom name (checked
  against `/api/names` as you type, with the guessability note when public),
  expiry (never · 1 day · 7 days · 30 days), Create. Afterwards it shows the short URL with Copy, a QR code (the
  `qrcode` dependency already exists) and native Share, plus the open count,
  last opened, Change access and Revoke. Creating a link needs a connection,
  and the sheet says so when offline; nothing is queued.
- **Settings › Pro** (shown to everyone, since it's where codes are
  entered): status ("Pro · code …4HWD since 14 Dec", "Pro · allowlisted",
  "Pro ended"), an "Enter an upgrade code" field with "Already have Pro?
  Turn it on" beneath it, and, for anyone who has links, "Your links"
  (every link with kind, visibility, opens, Revoke) and "Delete all my
  links", which revokes each one and then calls `DELETE /api/me`. Drawing
  the section makes no request and needs no consent; consent is asked when
  a code is submitted or Pro is turned on.
- **Settings › Admin** (admins only): Mint a code (label, expiry) → the code
  with Copy/Share; a code list (unredeemed · redeemed by *name* · revoked ·
  expired) with Revoke and a "Disable all their links" option; "Disable a
  link" by code or URL, with a reason.

**Scope of v1:** links for drops you wrote, in the private feed or in any
chat. File links in chats work only where you're the host, since the file is
in your drive. **Spike S5:** whether a guest can `createLink` on a host's
item; until then, guests get no Link action on their own chat *file* drops.

## Lifecycle

| Event | What happens |
| --- | --- |
| Drop edited (text, URL, caption) | Link patched from the device that made the edit. |
| Drop deleted | Links deleted, however the drop went: in Milkbox, on another device, in OneDrive on the web, or by a chat host (the next sync pass on any of the owner's devices notices). The file folder's deletion takes its OneDrive permissions with it, so it's also a hard revoke of any OneDrive URL a visitor kept. |
| Whole `Apps/Milkbox` folder deleted | Milkbox can't tell this apart from a reset, so links survive it. Settings › About says so, and "Delete all my links" is the way to erase them. |
| Link revoked | Worker row deleted and OneDrive permissions removed, so both the short link and the OneDrive URL stop working. The code moves to `retired_codes`. |
| Link expires | The Worker refuses it from `expires_at` on (page: "This link has expired"); the daily cron marks it. The owner's client removes its OneDrive permissions on its next refresh. Where OneDrive accepts `expirationDateTime`, it's set too. |
| Pro ends | Links frozen (see above), or all disabled if the admin chose that when revoking. |
| Admin takedown | `disabled_at` set; the page says "This link has been disabled". The owner sees it in Your links. |
| Chat left or deleted | Your links to that chat's drops are deleted by the same path as a drop delete. |

## Abuse and safety

A public redirector on a domain you own is a phishing tool if anyone can use
it. Defences in v1:

- Only pro accounts can create links, and pro is invite-only, so every link
  traces to an account the admin let in.
- `http(s)` targets only, no self-redirects, per-account create caps.
- Admin takedown from the phone, of one link or of everything an account
  made. That includes custom names chosen to look like someone else, such as
  `bank-login`.
- `security.txt` and `abuse@mb.direct` on the home page. The address is a
  Cloudflare Email Routing alias that forwards to you, so your own address
  never appears in this public repo or on the site. People reporting a
  phishing link won't have GitHub, so GitHub's private reporting can't be
  the only channel.
- The short domain is separate from `stuntcamp.app`, so a reputation hit
  lands on Milkbox links alone.

Later, if pro opens to strangers: a Google Web Risk check on URL targets at
create time, and a click-through interstitial for new accounts.

## Claims this changes

Milkbox makes promises in the README, in its own screens and in the review
rules. Some of them become false for anyone who makes a short link. Each is
rewritten in the release that makes it false, and the review rules go first,
because the reviewer would otherwise flag every feature pull request as a
boundary breach.

| Where | Says today | Why it breaks | Change |
| --- | --- | --- | --- |
| `README.md:15–18` | "There is no server — the app is static files; your data never transits anything else." | A short link's target, text, caption, file name and named emails are stored at `mb.direct`. | "There is no server for your feed. The one exception is short links (Pro): what a link points to, and a text drop's text, is stored by Milkbox's link service at `mb.direct`, run on Cloudflare. Nothing reaches it unless you turn Pro on." |
| `README.md:28–31` | `Files.ReadWrite` is asked "once, and only then" (on a first chat); "users who never touch shared chats never see that prompt". | A first file short link asks too. | "…the first time you create or join a chat, or share a file with a short link…" |
| `README.md:62–63`, `CONTRIBUTING.md:29–31` | Production comes from the stuntcamp pin, "so nothing ships until that pin moves". | The Worker deploys from this repo. | Kept true by making the Worker deploy a manual, approved step (see Deployment). Both files describe the two release steps. |
| `src/screens/settings.ts:173–176` (About) | "Delete the folder there and everything is gone — this app keeps no other copy." | Linked text, URLs and the rest stay at `mb.direct`, and text and URL links keep working after the folder is gone. | Add: "Short links are the exception: what they hold stays at mb.direct until you delete them in Settings › Pro." Shown only to accounts that turned Pro on. |
| `src/screens/chat-sheets.ts:94–99` (consent interstitial) | Explains the broader permission in terms of shared chats. | Wrong reason when it's asked for a file link. | A link variant: "To share a file, Milkbox puts a OneDrive sharing link on it, which needs broader OneDrive permission…" The line "Milkbox still only ever touches Milkbox folders" stays: `createLink` and `invite` only ever touch items in `Apps/Milkbox`. |
| `.github/copilot-instructions.md:3–9` | "a static client with no server"; `Files.ReadWrite` "never for solo users"; "never any other scope or credential". | All three. | Name `mb.direct` and exactly what it may hold; allow `Files.ReadWrite` for file links after an explicit action; allow the `links` tier as the one other scope; the Worker never receives a Graph token; Worker responses are untrusted input. |
| `docs/MULTIPLAYER_RUNBOOK.md:49` | "Solo account … is **never** shown the broad consent." | As above. | "…unless it shares a file with a short link." |
| `src/services/auth.ts:25–30` (comment) | "solo users never see the broader prompt". | As above. | Same. |
| `SECURITY.md` | Supports `main` and `milkbox.stuntcamp.app`. | A second deployed service. | Add `mb.direct`, and `abuse@mb.direct` for abuse reports. |
| README › Colours | Lists every copy of the palette. | The landing pages add one. | Add the Worker's landing-page CSS. |

**Still true, unchanged:** the sign-in fine print (drops live in your own
OneDrive; a link holds a copy, not the drop), "Backed by your OneDrive" on the
social card, the page and manifest descriptions, "Milkbox still only ever
touches Milkbox folders", "Notifications without a server", and shared chats
being "still no server".

**Rewrite timing:** none of these change before the feature ships. Today
they're true, and rewriting them early would describe a service that doesn't
exist. (The README's stack line, which was already wrong in leaving out
`qrcode`, was fixed alongside this spec.)

## Public repository

The Worker's source, config and migrations will be public. That's fine as long
as nothing depends on being secret except the secrets themselves.

- **Secrets stay out of git.** `SESSION_KEY`, `CODE_PEPPER`, `ADMIN_OIDS` and
  `PRO_OIDS` are `wrangler secret`s, never `[vars]`. The account ids count as
  secret: they single out your and your friends' Microsoft accounts, and for
  personal accounts they contain the OneDrive id. `.gitignore` gains
  `.dev.vars` (wrangler's local secrets file) and `.wrangler/` (local D1,
  holding test data).
- **Fine to publish:** the Cloudflare account id in `wrangler.toml`
  (stuntcamp's already does), the D1 database id, both app-registration
  client ids (public clients by design), the CORS list, reserved names, rate
  limits and the unfurler list. None of them grants anything.
- **Nothing relies on obscurity.** Codes are 60 random bits, so knowing how
  they're made doesn't help, and they're stored under a secret pepper.
  Random link codes are 31⁸; a Cloudflare rate-limiting rule on `404`s per
  IP stops anyone scanning for them. Custom names are guessable, and the
  sheet already says so.
- **The deploy workflow** holds a Cloudflare token. It runs only on
  `workflow_dispatch` from `main`, in a GitHub environment that needs your
  approval, and never on `pull_request` or `pull_request_target`, so a
  fork's pull request can't reach the secret. Actions stay pinned by SHA,
  as `ci.yml` does now.
- **Two tokens.** The broad setup token (DNS, zone settings, D1, Workers)
  stays on your machine for the one-time setup. GitHub gets a narrower one:
  Workers Scripts Edit and D1 Edit, plus whatever wrangler turns out to need
  to keep the custom domain attached. A leaked deploy token then can't
  repoint `mb.direct`.
- **What Cloudflare and logs see.** "No IPs" describes what Milkbox keeps.
  Cloudflare still sees every request, as it already does for stuntcamp. The
  Worker logs nothing personal (no tokens, emails, codes paired with
  accounts, or IPs). Workers Logs and Logpush stay off. Per-IP rate limits
  use the Workers rate-limiting binding, which stores nothing.
- **Other people's data.** Named emails are your contacts' addresses, held on
  a server. They're deleted with the link. Visitors' emails are never
  stored: they live only in the visitor's own signed cookie.
  `mb.direct/privacy` says all of this in plain words.

## Deployment and operations

- **Domain:** `mb.direct`, registered 2026-12-14 through Cloudflare
  Registrar and already an active zone in the same Cloudflare account as
  stuntcamp's router. It has no DNS records yet. The Worker attaches as a
  Workers **Custom Domain** (`[[routes]] pattern = "mb.direct",
  custom_domain = true`), which creates the DNS record and certificate
  itself. Zone settings: Always Use HTTPS on, minimum TLS 1.2, HSTS without
  preload at first.
- **Cloudflare token:** the `CLOUDFLARE_API_TOKEN` in the local environment
  (stuntcamp's) can list zones, but Cloudflare refuses it DNS, Worker
  routes, zone settings and D1 on `mb.direct`. A new token, "milkbox-links
  deploy", needs: Account › Workers Scripts Edit and D1 Edit; Zone
  `mb.direct` › Workers Routes Edit, DNS Edit and Zone Settings Edit. It
  stays on your machine for setup; GitHub gets a narrower one (see Public
  repository).
- **Code location:** `links-worker/` in this repo: `wrangler.toml`,
  `src/`, `migrations/`, and static assets (landing CSS, fonts, favicon)
  served with Workers Static Assets. It has its own `package.json` with
  `wrangler` as its only dev dependency, and no runtime dependencies: token
  checks use WebCrypto. It has its own `tsc` check in CI.
- **Deploy:** a manual workflow (`workflow_dispatch` from `main`, approved
  through a GitHub environment) deploys the Worker and applies D1
  migrations. Merging alone never ships anything, which keeps the README's
  promise. It holds the narrow token described under Public repository.
- **Ordering:** the client ships later, through the stuntcamp pin. Worker
  changes must stay backward compatible with the pinned client: deploy the
  Worker first, then move the pin.
- **Config:** vars `CLIENT_ID`, `VISITOR_CLIENT_ID`, `ALLOWED_ORIGINS`;
  secrets `SESSION_KEY`, `CODE_PEPPER`, `ADMIN_OIDS`, `PRO_OIDS`.
- **Azure:** Milkbox registration gains Expose an API (`links`); the new
  "Milkbox Links" registration is created for visitor sign-in. Add both to
  `docs/MULTIPLAYER_RUNBOOK.md` §1, or a new runbook.
- **Cost:** Workers and D1 free tiers (100k requests/day; D1 5M reads and
  100k writes/day) are far above expected use. The domain is already paid
  for, through 2027-12-14.

## Spikes to run first

Each is an hour or so with two personal Microsoft accounts and Graph Explorer
or a scratch page.

| # | Question | Blocks |
| --- | --- | --- |
| S1 | Custom-API token on an MSA: `iss`, `aud`, `scp`, `oid` present? `oid` ↔ Graph `/me` id? | Everything server-side |
| S2 | `createLink` on an approot file under `Files.ReadWrite`: `view/anonymous` OK; `embed` still offered; embed → image/direct download; `expirationDateTime` without M365 | Public file links |
| S3 | `invite` on personal OneDrive with `requireSignIn` + `sendInvitation: false`: returned link, what un-invited and account-less visitors see, per-recipient permission ids | Private file links |
| S4 | `id_token` via `form_post` from the consumers endpoint carries `email` | Private links |
| S5 | Guest `createLink` on a host's chat file | Guest file links in chats |

## Implementation phases

1. **Foundations.** First, the `copilot-instructions.md` rewrite and the
   `.gitignore` additions. Then the Worker skeleton, D1 migrations,
   creator-token validation, `/api/me`, codes and redeem, admin endpoints,
   and the manual deploy workflow. Client: `links` tier, `pro.ts`, Settings
   › Pro (enter code, turn on) and Settings › Admin (mint, list, revoke).
   Shippable on its own: codes work, nothing to link yet.
2. **URL and text links, public.** Create/list/revoke, resolve, custom
   names and `retired_codes`, text landing page, link sheet, card action and
   badge, Your links, open counts.
3. **File links, public.** OneDrive `createLink` (+ embed), file landing
   page, compensation on failure.
4. **Private links.** Visitor sign-in, allowed-email gate, OneDrive invites,
   Change access.
5. **Lifecycle.** Edit and delete propagation through `link-outbox`,
   expiry and cron, freeze on pro end, takedown, chat leave and delete.
6. **Docs and copy.** Every other row of "Claims this changes" (README,
   CONTRIBUTING, Settings › About, the consent variant, SECURITY.md, the
   runbook, the auth comment), plus `mb.direct/privacy`. Each row can also
   ship with the phase that makes it false; it must not ship any later.

## Verification

Two personal accounts A (pro) and B, plus a logged-out browser:

1. A redeems a code; a second redeem by B is refused; A's Settings shows Pro.
2. A links a URL drop publicly; the logged-out browser lands on the URL; the
   count goes up by one; pasting it in Slack doesn't count.
3. A edits the URL; the same short link now goes to the new URL.
4. Public text link: page renders escaped text and Copy works; `<script>` in
   the text shows as text.
5. Public photo link: landing page with preview; Open in OneDrive works
   logged out; Revoke makes both the short link and the OneDrive URL fail.
6. Private file link naming B: logged out → sign-in gate; signed in as a
   third account → 403 with no content; as B → page and OneDrive open.
7. B forwards the OneDrive URL to the third account → OneDrive refuses.
8. A deletes the drop → short link says gone, OneDrive URL fails, card and
   Your links update on A's other device.
9. Admin revokes A's code → A's links still resolve; A can't create or edit,
   can revoke; Settings says "Pro ended".
10. Admin disables a link → page says disabled; A sees it in Your links.
11. Offline: the Link action says it needs a connection; deleting a linked
    drop offline then reconnecting removes the link.
12. Token checks: a Milkbox ID token, an expired token and a token from
    another app are all refused by `/api/*`.
13. Custom names: A takes `sam-wedding`; B is told it's taken; `api` and
    `a--b` are refused; `mb.direct/Sam-Wedding` resolves.
14. A revokes `sam-wedding`: it answers `410`; B can't claim it for 30 days;
    A can.
15. Admin revokes A's code with "Disable all their links": every A link
    shows disabled; B, never pro, sees no Link action and only Settings ›
    Pro.
16. B, never pro: the network panel shows no request to `mb.direct` through
    sign-in, opening Settings › Pro, a full sync and a chat join.
17. A deletes a linked drop in OneDrive on the web: the link is gone after
    A's next sync pass on any device.
18. A taps "Delete all my links": every link answers `410`, their OneDrive
    permissions are gone, `GET /api/links` is empty, and A is still pro.
19. Repo hygiene: `git grep` finds no token, oid or pepper; `wrangler dev`
    leaves nothing that `git status` shows.

## Risks

- **Microsoft keeps changing consumer sharing.** Link formats, embed and
  invite on personal OneDrive have moved before. The spikes cover today; a
  later change could break file links without any Milkbox change. Public
  URL/text links don't depend on it.
- **Visitors keep the OneDrive URL.** After "Open in OneDrive", the visitor
  holds the raw OneDrive link. Disabling just the short link doesn't cut
  them off, which is why revoke, expiry and delete also remove the OneDrive
  permission. Frozen and taken-down links do *not* (the Worker can't), so
  their file permissions stay until the owner revokes.
- **Two deploy trains.** The Worker deploys from this repo; the client
  deploys through the stuntcamp pin. A breaking Worker change strands the
  live client.
- **Privacy story gets more complex.** "No server" becomes "no server unless
  you make a short link". The README has to say so plainly.
- **Open counts are approximate.** Unfurlers not on the list inflate them.

## Open questions

No product questions are open; every decision is in the table at the top.
What remains is the spikes, which can still change how file and private
links are built, though not what they do.
