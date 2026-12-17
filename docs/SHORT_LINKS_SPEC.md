# Spec: short links (Milkbox Pro)

Status: in progress. Decisions taken 2026-12-14. All five spikes ran on
2026-12-14 and 2026-12-15, and their results are folded in below (summary in
"Spikes"). Phases 1 to 4 (upgrade codes; public URL and text links; public
file links; private links) and phase 5 (lifecycle) have shipped. A Pro user's
own domain for their links has its own
spec, [CUSTOM_DOMAINS_SPEC.md](CUSTOM_DOMAINS_SPEC.md).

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
| What may it hold? | Pointers (code → URL or OneDrive sharing link), text-drop bodies and captions, file name/size/type, the OneDrive ids of a file link's file and sharing links (kept after a revoke until the client has deleted them), owner id, the owner's own domain if their links use one, named emails, open counts. **Never file bytes, never a Graph token.** |
| What "private" means | Named people. The Worker checks the visitor's Microsoft sign-in against the list; for files, OneDrive also enforces it with a per-person invite. |
| Pro gating | Allowlist plus one-account upgrade codes, revocable. No billing. |
| Code admin | An Admin section in Settings, shown only to admin accounts. |
| Address | `mb.direct`, its own domain, kept off `stuntcamp.app` so abuse reports can't touch the other stunt apps. A link can also open on its owner's own domain, with the same code or name ([CUSTOM_DOMAINS_SPEC.md](CUSTOM_DOMAINS_SPEC.md)). |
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
   └─ Cron (daily)    retire expired links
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
- **Worker validation:** RS256 signature against the consumers JWKS
  (`https://login.microsoftonline.com/consumers/discovery/v2.0/keys`,
  cached), `iss` =
  `https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0`
  (the consumers tenant), `tid` = that tenant, `aud` = `CLIENT_ID` (the bare
  GUID, not the `api://` URI), `exp`/`nbf`, and `scp` containing `links`.
  The `scp` check matters because a Milkbox *ID* token carries the same
  `aud`; ID tokens have no `scp`. S1 confirmed every one of these on a real
  token. Unlike Graph tokens, these have no `nonce` header, so WebCrypto
  verifies the signature as is.
- **Account key:** the token's `oid`, which has the form
  `00000000-0000-0000-<Graph /me id>`: the Graph id Milkbox stamps on drops
  is its last 16 hex digits (S1). The token also carries `name`, used for
  the admin list, and `preferred_username`, but no `email`.
- **Consent screen** (seen in S1): "Create and manage your Milkbox short
  links", described as "Lets Milkbox create, list and revoke short links on
  mb.direct for you". Microsoft marks the app **unverified** and says "The
  publisher has not provided links to their terms". Before launch both
  registrations get `termsOfServiceUrl` and `privacyStatementUrl`
  (`mb.direct/terms`, `mb.direct/privacy`). "Unverified" stays: removing it
  takes Microsoft publisher verification, with a Partner Network id, which
  isn't worth it for an invite-only feature.

Graph tokens never leave the browser. This keeps the existing promise that
nothing else can read your OneDrive.

### Visitors: sign-in on the short domain

Private links need to know who the visitor is, and visitors usually aren't
Milkbox users. They sign in to a **second, minimal app registration**,
"Milkbox Links", which has no API permissions at all:

- Personal Microsoft accounts, Web platform, redirect
  `https://mb.direct/auth/callback`, ID tokens enabled, scopes
  `openid email`. S4 asked for `profile` too and the consent screen listed
  "View your basic profile (name, picture, user name)" as well as "View your
  email address". `email` still arrives without `profile`, so the Worker
  asks for less. A never-consented account then sees two lines: "Sign you
  in" and "View your email address".
- **Without `profile`, Microsoft leaves out `oid`.** Its claims reference
  says so, but S4 missed it: the account it used had already granted
  `profile`, and Microsoft kept sending every claim that covers. The Worker
  first shipped requiring `oid`, so it turned away first-time visitors. It's
  now optional for visitors, who are matched by address.
- Flow: `GET /<code>` (private, no session) → "This link is private. Sign in
  to open it." → `GET /auth/start?next=/<code>` sets a short-lived signed
  cookie holding `state` + `nonce` (`mb_a`: ten minutes, `Path=/auth/callback;
  SameSite=None`, since Microsoft's page posts it from another site) and
  redirects to the consumers authorize endpoint with
  `response_type=id_token&response_mode=form_post` →
  Microsoft POSTs the ID token to `/auth/callback` → the Worker validates it
  (signature, `iss`, `aud` = Links app, `exp`, `nonce`, `state`) and sets a
  session cookie → `303` back to `/<code>`.
- Identity is `email`, lower-cased. S4 confirmed that MSA ID tokens from
  this flow carry it, as the address the account signs in with and in the
  case it was typed at sign-up (`Name@live.com` where Graph says
  `name@live.com`), hence the lower-casing. An account without one (a
  phone-number-only Microsoft account) can't match a named email and gets
  the 403 page. The ID token's `oid` is the same as in Milkbox's own tokens
  (an MSA's `oid` doesn't vary by app) while `sub` differs. The `oid` lets
  the owner in: a session whose `oid` is the link's owner opens it whatever
  the list says, so owners never name themselves (the sheet refuses their
  own address, and OneDrive won't invite it). `sub` isn't used. An owner
  whose token has no `oid` gets the 403 page, so when the session has none
  that page offers everyone "Sign in as its owner"
  (`/auth/start?next=/<code>&owner=1`), which asks for `profile` too.
- A first-time visitor sees Microsoft's consent screen for "Milkbox Links"
  once. The gate page says so: "Microsoft will ask once whether Milkbox
  Links may see your email address."
- Microsoft can POST an `error` instead of a token. In S4 the first Accept
  came back as `error=server_error` with no description, most likely
  because a second consent screen was open in the same browser, and the
  retry worked. `/auth/callback` answers any `error` with "Microsoft
  couldn't finish signing you in" and Try again, which restarts
  `/auth/start` with the same `next` (and `owner`). Nothing is logged, so
  the page shows a short code for what failed (`microsoft-server_error`,
  `state`, `token`).
- Session cookie `mb_s`: HMAC-signed `{email, oid, exp}` (`oid` may be
  null), 12 hours,
  `HttpOnly; Secure; SameSite=Lax; Path=/`, scoped to the short domain only.
  Both cookies are signed with `SESSION_KEY`, each under its own purpose, so
  neither passes for the other. `next` is only ever `/<code>`. Nothing about
  a visitor is stored, and opens are counted only once they're let in.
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
- Redeeming is rate-limited: 5 attempts per 10 minutes per account (a D1
  counter, which outlives "Delete my data" until its window ends, so erasing
  can't reset it; a daily cron prunes expired ones), and 10 per minute per
  IP (the Workers rate-limiting binding, which stores nothing).

**When pro ends**, existing links keep resolving but are frozen: the owner
can revoke them but can't edit them or make new ones, and Settings › Pro says
"Your N links still work" and what can't be done. Recipients aren't affected.
Frozen isn't stored. It's what any link of an account that isn't Pro is, so
the Worker checks for Pro on each change, and a new code unfreezes the links
with nothing to undo. When a code is revoked because of abuse, the admin can
also tick "Disable all its links too", which sets `disabled_at` on every link
that account owns, and disables its domain. The same can be done later, from
the revoked code's row.

## Link kinds and what visitors see

| Kind | Public | Private |
| --- | --- | --- |
| **URL** | `302` to the URL. | Sign-in gate, then `302`. |
| **Text** | Landing page with the text (escaped, whitespace kept, URLs linkified `rel="noopener nofollow ugc"`) and Copy. | Sign-in gate, then the same page. |
| **File / photo** | Landing page: name, size, type, caption, an inline preview for images (and PDFs, if Verification 20 passes) via OneDrive's `embed` link, and "Open in OneDrive", whose viewer has the Download button. | Sign-in gate, then the page without an inline preview. "Open in OneDrive" goes to the invite link, and OneDrive checks the account again. |

Details:

- **OneDrive side of a public file link:** `createLink { type: "view", scope:
  "anonymous" }` on the drop's file item, plus `type: "embed"` for images
  and PDFs. What S2 found:
  - Both work on a file in `Apps/Milkbox` under `Files.ReadWrite`.
  - **The link belongs to the file, not to the call.** Asking again with
    the same type and scope returns the existing permission (`200`, same id
    and URL, where a new one is `201`). Passing `expirationDateTime` on that
    second call changed the expiry of the link already handed out. So every
    short link to one file shares one OneDrive permission (see "Shared
    permissions" below). Password links are the exception: each call makes
    a new one.
  - **Images:** the embed URL, fetched with no cookies, redirects to a
    `*.svc.ms/transform/thumbnail` URL that serves the image itself at full
    resolution (3000×2000 in the test; re-encoded, so not the original
    bytes). It sends no `Cross-Origin-Resource-Policy`, so it works as an
    `<img src>` on `mb.direct`. The host varies by account
    (`southcentralus1-medias.svc.ms`, `centralus1-mediap.svc.ms`). Once, in
    a browser signed in to Microsoft,
    OneDrive answered `503` and the retry worked, so the preview retries
    once and then falls back to a plain file tile. In phase 3's local test
    the image loaded in Edge 159 signed in to Microsoft, but never in the
    Claude desktop app's built-in browser (also signed in), where the
    request carrying cookies looped (`ERR_TOO_MANY_REDIRECTS`) and the page
    showed the tile. Verification 20 decides whether that's that browser
    alone.
  - **PDFs:** the embed URL ends at OneDrive's embed viewer. Its final
    response carries no `X-Frame-Options` or `frame-ancestors` (an
    intermediate redirect does), so an inline PDF preview in an iframe is
    likely. It ships only if Verification 20 passes.
  - **No direct download for visitors.** `onedrive.live.com/download?…&redeem=`
    sends an anonymous visitor to a Microsoft sign-in, and `api.onedrive.com`
    and Graph `/shares` answer `401`. So the landing page has no Download
    button: "Open in OneDrive" goes to OneDrive's viewer, which has one.
  - **Expiry and passwords need Microsoft 365.** With it,
    `expirationDateTime` is accepted and enforced (a 3-minute link showed
    OneDrive's expired-link page on time) and `password` works. On a free
    account both are refused with `403 accessDenied`, while plain view and
    embed links work. Milkbox uses neither (see below); expiry is the
    Worker's job.
  - **Revoking** (`DELETE …/permissions/{id}`) takes effect at once: a
    revoked embed URL fails with an error, and a revoked view link shows
    OneDrive's "removed" page.
- **Shared permissions.** Because OneDrive keeps one anonymous view link and
  one embed link per file:
  - Revoking, deleting or expiring a short link, or changing who can open
    it, removes a OneDrive permission only when no other live short link of
    the owner uses it.
    The Worker keeps a row per permission (`od_permissions`). In the same
    transaction as the revoke, it marks the ones no other live link lists
    as released. They stay on the account's list of releases until the
    owner's client has deleted them from OneDrive and confirmed it, so a
    lost answer, a reload or a failed delete loses nothing.
  - A `200` for a permission no row knows means the owner made that
    "anyone" link in OneDrive themselves. It's stored as `adopted` and
    never deleted by Milkbox. Any report that Milkbox made it (a `201`)
    clears that, whichever link is recorded first, so two links made at
    once to the same file agree.
  - OneDrive's `expirationDateTime` is never set, since it would change the
    expiry of every link to the file, and of the owner's own.
  - Private links share in the same way: an invite's permission id is fixed
    per person and file (S3), so two private links naming the same person
    on one file hold the same permission, and the same `release` rule
    covers them.
- **OneDrive side of a private file link:** `POST /items/{id}/invite` with the
  named emails, `roles: ["read"]`, `requireSignIn: true`,
  `sendInvitation: false`. The Worker stores the returned link and one
  permission id per email. What S3 found:
  - The call answers `200` with one permission per person. Its id is the
    base64, unpadded, of `i:0#.f|membership|<email>`, and
    `grantedToV2.user.id` is the person's Graph id. OneDrive refuses `requireSignIn` and
    `sendInvitation` both false, but takes this combination, and sends no
    email.
  - The returned `link.webUrl` is the file's ordinary `1drv.ms` address,
    the same one the owner sees, not a secret token. Forwarding it gives
    nothing away.
  - The named account opens it in OneDrive's viewer, which has Download. A
    signed-in account that wasn't named gets "This shared item isn't
    available". A logged-out visitor is sent to a Microsoft sign-in.
  - **An address with no Microsoft account fails:** `400 sharingFailed`
    ("There was a problem sharing, please try again later"). The link
    sheet invites before it creates anything, and an address that fails
    this way stays on the sheet, marked "No Microsoft account for this
    address", so the owner can fix or remove it. Text and URL private
    links have no OneDrive half, so they accept any address.
  - Built: the client invites one address at a time, so each permission is
    on the device's list as soon as it comes back, and it knows which
    address failed. Every address is tried, so the sheet marks all the
    failing ones at once; anything made before the failure is reported, as
    for any failed create. OneDrive answers `200` whether or not the invite
    is new, so the client lists the file's permissions first, and one
    already there counts as found (`created: false`), like a `200` from
    `createLink`. A list that isn't whole, or has an entry without an id,
    stops the create or change before anyone is invited: an invite missing
    from it would pass for one Milkbox made. An answer with any role but
    `read` is refused. Each permission is recorded before the rest of
    OneDrive's answer is looked at, so nothing in it can leave an unrecorded
    invite behind.
  - **An address whose invite couldn't be removed is refused** before anyone
    is invited, and the sheet says why. The base64 of a few addresses has a
    `/` (`zoë@example.com`, `ab?@example.com`), and Graph can't find a
    permission by such an id: it takes the `/`, encoded as `%2F` or not, for
    a path step. Permission ids with a `/` are refused everywhere. (OneDrive
    may use the URL-safe alphabet, with `_` for `/`, and then the rule isn't
    needed; that takes an account at such an address to find out.)
  - The link goes to the address the invite came with. Graph promises one
    only for sharing links, so without it the link goes to the file's own
    `webUrl`, which is on `onedrive.live.com` (not yet opened by an invited
    person).
  - **It limits the link, not the file.** Sharing the file already has (set
    up in OneDrive, through another link, or with a chat's members) is never
    touched, and a revoke or a change removes only permissions Milkbox made
    that no other live link uses. The sheet and the README say both, and
    never promise that only the named people can reach the file.
  - **Only where the file is in the owner's OneDrive:** the private feed, or
    a chat they host. Graph shows a guest only the permissions that apply to
    them, so a guest's app could take the host's own invite for one it made
    and remove it with the link. (S5 saw a guest list every sharing link on
    a file, but didn't try invites.) The sheet offers guests public links
    to their chat files and says why.
  - Deleting an invite that isn't there any more answers `400` or `403`, not
    `404`.
    The client then lists the file's permissions, if the file is in the
    owner's OneDrive, and one that isn't listed counts as gone. If the list
    can't be trusted, the permission stays listed, to try again.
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
  'none'`, the Worker's own styles and script, and `img-src`/`frame-src`
  limited to the hosts an embed URL passes through, since CSP checks every
  redirect hop: `1drv.ms`, `onedrive.live.com`, and for images
  `*.svc.ms` (S2 saw `southcentralus1-medias.svc.ms`).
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
  embed_url       TEXT,             -- file, public images and PDFs only
  text            TEXT,             -- text body, or file caption (≤ 65 536, as drops)
  file_name       TEXT, file_size INTEGER, file_mime TEXT,
  od_item_id      TEXT,             -- file: driveItem id
  od_permissions  TEXT,             -- file: JSON [{permissionId, kind: 'view'|'embed'|'invite', email?}]
  allowed_emails  TEXT,             -- private: JSON [email], lower-cased
  expires_at      INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  opens           INTEGER NOT NULL DEFAULT 0,
  last_opened_at  INTEGER,
  frozen_at       INTEGER,          -- unused: frozen is worked out from Pro
  disabled_at     INTEGER,          -- admin takedown
  disabled_reason TEXT,
  write_id        TEXT,             -- from migration 0004: the create or change that last wrote it
  host            TEXT              -- from migration 0005: the owner's domain it also opens on
);
CREATE INDEX links_by_owner ON links(owner, created_at);
CREATE INDEX links_by_drop  ON links(owner, drop_id);
CREATE INDEX links_by_item  ON links(owner, od_item_id);  -- shared permissions
CREATE INDEX links_by_expiry ON links(expires_at) WHERE expires_at IS NOT NULL;  -- from migration 0006

CREATE TABLE retired_codes (
  code            TEXT PRIMARY KEY,
  owner           TEXT NOT NULL,
  custom          INTEGER NOT NULL,
  retired_at      INTEGER NOT NULL,
  host            TEXT              -- from migration 0005: as the link's; blanked when owner is
);

-- From migration 0005: `domains`, the accounts' own domains; and from 0007,
-- `domain_takedowns`. See CUSTOM_DOMAINS_SPEC.md, "Data model".

-- From phase 3 (migration 0003): one row per OneDrive permission an
-- account's file links use, or used and the client hasn't deleted yet
-- ("Shared permissions"). Erasing the account releases every row Milkbox
-- made; the cron deletes an erased account's rows 30 days later, deleted
-- from OneDrive or not.
CREATE TABLE od_permissions (
  owner           TEXT NOT NULL,
  item_id         TEXT NOT NULL,
  permission_id   TEXT NOT NULL,
  scope_id        TEXT NOT NULL,
  drive_id        TEXT,             -- a chat file's drive (the host's); null for the owner's own
  adopted         INTEGER NOT NULL, -- made by the owner in OneDrive: never deleted by Milkbox
  released_at     INTEGER,          -- no live link uses it: on the list of releases
  PRIMARY KEY (owner, item_id, permission_id)
);

-- A file link create, by the attempt id the client gives it, kept a day. A
-- report (POST /api/releases) cancels the attempt, so a create still on its
-- way is refused when it lands rather than recorded after its permissions
-- were freed.
CREATE TABLE link_attempts (
  owner           TEXT NOT NULL,
  attempt_id      TEXT NOT NULL,
  state           TEXT NOT NULL,    -- 'made' | 'cancelled'
  at              INTEGER NOT NULL,
  PRIMARY KEY (owner, attempt_id)
);
```

A create or a change is one transaction: the write to `links`, then
its permissions, releases and attempt. Those later statements check that the
link carries this write's own random `write_id`, so a write that was refused
changes nothing. A timestamp can't tell them apart: two changes can land in
the same millisecond.

A new code is inserted only if it's in neither `links` nor `retired_codes`
(a custom name past its 30 days is removed from `retired_codes` first).
Random codes retry on collision. More than one link per drop is allowed, for
example one public and one private.

## Worker HTTP surface

Milkbox API: JSON, CORS allowing only `https://milkbox.stuntcamp.app` and
`http://localhost:5173`, `Authorization: Bearer <links-tier token>`.

| Method & path | Does |
| --- | --- |
| `GET /api/me` | `{ pro, source: 'allowlist'\|'code'\|'admin'\|null, admin, code?: { last4, redeemedAt }, proEndedAt?, domain?: { host, state } }`. Read-only: checking from another device never re-creates an erased account. The account row is written on a successful redeem or a mint (and, from phase 2, a link or a connected domain). |
| `POST /api/redeem` `{ code }` | Bind the code to the caller → the same body as `/api/me`. Errors: `invalid-code` (400 malformed, 404 unknown or revoked), `code-used` (409), `code-expired` (410), `already-pro` (409, code not spent), `rate-limited` (429). |
| `GET /api/links[?before=<cursor>]` | The caller's links, newest first, 500 a page → `{ links, next }`; the cursor is `<createdAt>.<code>`. Every field except `od_*`, with `host` only while that domain works, with the text cut to a 200-character `excerpt` (the client has the drop). The first page also has `pendingReleases`, how many permissions are on the list of releases; asking for it first retires the caller's expired links, so they aren't in it. Pro or not, so a frozen link can still be seen and revoked. |
| `GET /api/names/:name` | `{ available, reason? }` for a custom name: taken, reserved, held, or malformed. Pro only, 60 a minute per account. |
| `POST /api/links` | Create. Body: `kind, visibility, dropId, scopeId, name?, url \| text \| file{ name, size, mime, driveId?, itemId, viewUrl, embedUrl?, permissions: [{ permissionId, kind, created }] }, attemptId (file), allowedEmails?, expiresAt?, host?`, with a file's caption as `text` → `201` with the link as `GET /api/links` describes it. The client builds the address from the code and the link's `host`, or without one its own idea of the service's origin, so local development links point at `wrangler dev`. `host` is the caller's own active domain, or `409 domain-inactive`. Pro only. A taken `name` is a `409` (`name-taken`, or `name-held` within someone else's 30 days). `expiresAt` is a time after now, at most 366 days off (`400 bad-expiry`); left out or null, the link never expires. Private: `allowedEmails` is 1–25 addresses, lower-cased, no repeats (`400 bad-emails`); a private file link's permissions are one `invite` per address, `{ permissionId, kind: 'invite', email, created }`, with no embed URL. |
| `PATCH /api/links/:code?created=<createdAt>` | Change it: `{ updatedAt, visibility?, allowedEmails?, file?, attemptId?, url?, text?, expiresAt? }` → `{ link, release }`. What's left out stays; nothing to change is `400 no-change`. `updatedAt` is the link as the client last saw it; a different one is `409 link-changed` (another device changed it) and nothing changes. `url` is only for a URL link and `text` only for a text one (`400 bad-url`, `bad-text`), checked as for a create; `expiresAt: null` means never. To change who can open it, a file link sends `file` as for a create (every permission it's to use from now on) and an `attemptId`; its old permissions that no live link uses join the list of releases in the same transaction, and `release` is that list. Owner + Pro (otherwise it's frozen: `403 link-frozen`), and not disabled (`409 link-disabled`) or expired (`409 link-expired`: an expired link can't be revived); counts toward the daily creates. |
| `DELETE /api/links/:code[?created=<createdAt>]&release=1` | Delete. Owner, always allowed. Returns `{ release: [{ scopeId, driveId, itemId, permissionId }] }`: the account's list of releases, with this link's permissions on it unless another live link of the owner uses them or they were adopted, for the client to delete. A retry gets the list again. Without `release=1` (a client from before phase 3, which would drop the list), a file link answers `409 update-app` and stays. `created` pins the link: an owner can revoke a custom name and make it again, and a revoke aimed at the old link leaves the new one alone (the old one counts as already revoked). |
| `GET /api/releases` | `{ release }`: the account's list of releases, oldest first, 100 at a time (every answer that carries the list does the same); the client confirms a page and asks again. |
| `POST /api/releases/done` `{ release: [{ itemId, permissionId }] }` | The client deleted these from OneDrive (or found them gone): off the list. One a new link has taken back meanwhile stays. |
| `POST /api/releases` `{ attemptId, scopeId, driveId?, itemId, permissionIds }` | The client made these (0–25) for a create or a change of access that failed or went unanswered. In one transaction the create's attempt is cancelled (if it lands later, it's refused with `409 attempt-cancelled`), the permissions are marked Milkbox's (never adopted), and those no live link lists join the list → `{ release }`. Not Pro-only, but each report counts toward the daily 200 creates, and an account with 1,000 releases waiting gets `429 too-many-releases`. |
| `DELETE /api/me?release=1` | Erase the caller: every link (retired, not reissued), their own domain and the account row. (A domain an admin disabled leaves its name and the takedown, not whose it was.) A redeemed code stays bound, so erasing data doesn't end pro. Every permission Milkbox made for the account's links is released, not forgotten, so an erase whose answer is lost loses nothing; adopted ones are forgotten. Returns `{ release }`, for the client to delete and confirm as after a revoke. The cron deletes an erased account's rows 30 days on. Without `release=1`, an account with any permission Milkbox made gets `409 update-app` and nothing is erased; the check is in the erase's transaction. |
| `POST /api/admin/codes` | Mint `{ label?, expiresAt? }` → `{ id, code, label, expiresAt }` (plaintext only here). `expiresAt` defaults to 30 days, `null` means never, at most a year. |
| `GET /api/admin/codes[?before=<id>]` | Newest first, 100 a page, with status and redeemer name → `{ codes, next }`; `next` is the cursor for the page after, or null. Settings › Admin shows "Show older codes" while there's one. |
| `POST /api/admin/codes/:id/revoke` | Revoke, which freezes the redeemer's links. With `{ disableLinks: true, reason? }` it disables them all instead, and their domain → `{ disabled }`, how many links. Works on a code already revoked. |
| `POST /api/admin/links/:code/disable` | Takedown: `{ reason, host?, all? }` → `{ disabled }`. `reason` (at most 200 characters) is required and shown to the owner. `host` is the personal domain in the reported address: the link must be one made for it (`404` if not). `all` takes down every link its owner has, and their domain. It's reached from a link because that's what gets reported, so the admin never needs or sees an account id. |

Public: `GET /<code>`, `GET /auth/start`, `POST /auth/callback`,
`GET /auth/signout`, `GET /` (a one-line page linking to Milkbox),
`GET /.well-known/security.txt`. All of this is on `mb.direct` only. On any
other host the Worker serves just the links made for that domain, and no
`/api` or `/auth` (CUSTOM_DOMAINS_SPEC.md).

Input limits mirror `validate-drop.ts` (URL ≤ 2 048, text ≤ 65 536, name ≤ 255,
mime ≤ 128). URL targets must be `http:` or `https:` and must not point at the
short domain itself, or at anyone's proven domain. At most 25 named emails per
link. Creates are capped at 200 per account per day.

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
  - **An account turns Pro on once, not once a device.** A device that has
    no cached entitlement asks Microsoft for the `links` token silently, at
    launch and on focus. Microsoft remembers the consent for the account, so
    it succeeds only if Pro was turned on somewhere before; then the device
    asks `/api/me` and Pro is on, with nothing to tap. The question shows
    nothing, never redirects and opens no hidden iframe.
  - A no is kept for six hours, except that opening Settings asks again.
    Microsoft can refuse a session that has run out in the same words
    (`invalid_grant`), so a refusal counts as a no only if the session still
    renews. Not reaching Microsoft or `mb.direct` isn't a no either, and the
    next focus or reconnect tries again.
  - The first time still takes a tap, because Microsoft has to ask.
- `src/services/links.ts` (new): create/update/revoke orchestration.
  - **File create:** Graph `createLink`/`invite` first, then `POST
    /api/links`. If the Worker call fails, report the OneDrive permissions
    this attempt created (the `201`s, never a `200`) at `POST
    /api/releases`, which releases those no recorded link uses, so no
    orphaned sharing is left behind.
  - **Revoke:** `DELETE /api/links/:code`, then Graph `DELETE
    /items/{id}/permissions/{pid}` for each permission in the response's
    `release` list, and no others (see "Shared permissions"), then `POST
    /api/releases/done` for those that went.
  - **Change** (who can open it, and the expiry): a URL or text link, or any
    link's expiry alone, is one `PATCH`. A file link makes every permission the new access needs,
    under a new attempt (the same ids come back for ones it keeps), and
    sends them with the `PATCH`. Nothing at OneDrive changes for an expiry. In the same transaction the old ones no
    live link uses join the list of releases, which the client deletes and
    confirms as after a revoke.
  - A mirror of `GET /api/links` in IndexedDB settings (`milkbox:links`,
    wiped with the rest on sign-out) lets cards show their badge offline. It
    refreshes whenever the Pro record does: launch, focus and opening
    Settings.
- `src/services/link-outbox.ts` (new), modelled on `registry-outbox.ts`:
  the follow-ups that must not be lost to a reload or a dropped connection:
  "give this drop's links what the user's edit says", "take the anyone links
  off the files of whoever this removal, or this reset of the invite link,
  cut off", and "end the links I had in this chat". Each is stored before, or
  in the same transaction as, what makes it owed: an edit's with the edit, a
  removal's or a reset's before the grant or link is deleted, a leave's
  before the chat goes.
- `src/services/link-lifecycle.ts` (new): keeps links in step with their
  drops, once things settle after a sync, a chat change or a links refresh,
  in one tab at a time.
  - **Edits.** The user's own edit waits until it's in OneDrive, then its
    links are changed to match, going by a list from `mb.direct` newer than
    the edit, so that none made on another device is missed. A link changed
    elsewhere meanwhile (`409 link-changed`) has the edit start over from
    what OneDrive holds. If OneDrive holds something else by then (the
    edit was refused, or the drop edited again since), it's dropped. Edits
    brought by sync passes never change a link, so another member's edit
    can't rewrite yours.
  - **Deletions** aren't queued. The links `mb.direct` lists are compared
    with the drops on the device. A link whose drop is missing is revoked
    once OneDrive says the drop isn't there (`404`; any other failure leaves
    the link alone), and in a chat only if the chat itself still answers.
    For a link under ten minutes old, the device must also have held the drop
    itself, since OneDrive can say "not there" of something just made. This
    catches a drop deleted anywhere, at any time, and a revoke that failed is
    simply tried again.
  - **The whole folder.** If `Apps/Milkbox` was made after the link, the
    folder was deleted whole since, and the link stays.
  - **A chat the device doesn't have** counts as gone only if the account
    neither hosts it nor has it on its list of joined chats, and the link is
    over a day old (the chat may have just been joined elsewhere).

**UI**

- **Drop card:** Edit on link drops as well as text drops, for everyone, so a
  link drop's address can change (its title goes, having come with the old
  address); a "Link" action on drops you wrote, and a small link badge
  on drops with a live link. Both are for pro users only; non-pro users see
  nothing of the feature on cards. Every drop in the private feed is yours,
  whichever device sent it; in a chat, only those this account sent.
- **Link sheet** (`src/screens/link-sheet.ts`): "Anyone with the link" /
  "Only people I name" (email chips), an optional custom name (checked
  against `/api/names` as you type, with the guessability note when public),
  expiry (never · 1 day · 7 days · 30 days), Create. Afterwards it shows the short URL with Copy, a QR code (the
  `qrcode` dependency already exists) and native Share, plus the open count,
  last opened, expiry, Edit (who can open it, and the expiry) and Revoke.
  Creating a link needs a connection,
  and the sheet says so when offline; nothing is queued.
- **Settings › Pro** (shown to everyone, since it's where codes are
  entered): status ("Pro · code …4HWD since 14 Dec", "Pro · allowlisted",
  "Pro ended"), an "Enter an upgrade code" field with "Already have Pro?
  Turn it on" beneath it, and, for anyone who has links, "Your links"
  (every link with kind, visibility, opens, expiry, Revoke) and "Delete all my
  links", which revokes each one and then calls `DELETE /api/me`. Until an
  account has links (all of phase 1), the same place holds "Delete my data
  at mb.direct", which calls `DELETE /api/me`. Drawing the section makes no
  request and needs no consent; consent is asked when a code is submitted
  or Pro is turned on. Opening Settings then refreshes the status, as launch
  and focus do, or finds out that Pro is on elsewhere (see `pro.ts` above).
- **Settings › Admin** (admins only): Mint a code (label, expiry) → the code
  with Copy/Share; a code list (unredeemed · redeemed by *name* · revoked ·
  expired) with Revoke and, for one that was redeemed, a "Disable all its
  links too" option, also once it's revoked; "Disable a link" by code or
  address, on `mb.direct` or a personal domain, with a reason, and optionally
  everything else its owner has. "Your own domain" connects the admin's
  ([CUSTOM_DOMAINS_SPEC.md](CUSTOM_DOMAINS_SPEC.md)).

**Scope of v1:** links for drops you wrote, in the private feed or in any
chat. File links in chats work only where you're the host, since the file is
in your drive, and for guests too: S5 found that a guest who joined
through the chat's edit link can make view and embed links on the host's
file (`201`), that they work for strangers, and that the guest can delete
them again (`204`, effective at once). The guest can also see every
sharing permission on that file, as OneDrive already allows. So guests get
the Link action on their own chat file drops, with the leave and removal
rules under Lifecycle. Those links are public only (phase 4): naming people
on a file needs the file to be in your own OneDrive.

## Lifecycle

| Event | What happens |
| --- | --- |
| Drop edited (text, URL) | Link changed from the device that made the edit, once the edit is in OneDrive. That device needs Pro on, which it turns on by itself once the account has it: one without it makes no request to `mb.direct`, so the link keeps what it had until the next edit from one that has it. An address the Worker refuses (a short link, say) leaves the link on the old one, and Milkbox says so. Captions can't be edited in Milkbox, so a file link's doesn't change. |
| Drop deleted | Links deleted, however the drop went: in Milkbox, on another device, in OneDrive on the web, or by a chat host (the next sync pass on any of the owner's devices with Pro on notices). The delete's toast says so, and Undo keeps the link. The file folder's deletion takes its OneDrive permissions with it, so it's also a hard revoke of any OneDrive URL a visitor kept. |
| Whole `Apps/Milkbox` folder deleted | Milkbox can't tell this apart from a reset, so links survive it: the new folder is younger than they are. Settings › About says so, and "Delete all my links" is the way to erase them. |
| Link revoked | Worker row deleted and the OneDrive permissions it alone used removed, so the short link and, unless another of the owner's links shares it, the OneDrive URL stop working. The code moves to `retired_codes`. |
| Link expires | The Worker refuses it from `expires_at` on (page: "This link has expired"). It's then retired exactly as by a revoke, by the owner's next refresh or the daily cron, whichever is first; its OneDrive permissions join the list of releases for the owner's client to remove, and the code answers `410`. The Worker does this, not the client, so a device with a wrong clock can't end a link early. OneDrive's own expiry isn't used, because one OneDrive permission can serve several short links (S2). |
| Pro ends | Links frozen (see above), or all disabled if the admin chose that. They still end with their drops. |
| Admin takedown | `disabled_at` set; the page says "This link has been disabled". The owner sees it, with the reason, in Your links, and can still revoke it. There's no undo in Milkbox: "Undoing a takedown", below. |
| Chat left | The question says your links there will stop working. They're revoked, and a guest's client removes their OneDrive permissions, **before** giving up access, since afterwards it can't. Leaving doesn't wait more than 20 seconds for that, or fail with it: which links are owed is stored first, so the rest end later, even if the chat is joined again before then. Those are the links this device knew of when it left. It's only ever the stay the question was asked about: if another tab left and joined again meanwhile, nothing is revoked. |
| Guest removed by the host | The guest can no longer reach those files, so the host's client, when it removes a member, also deletes the anonymous `view` and `embed` permissions on that member's file drops (it knows their author), whoever made them. It finds those drops in OneDrive as well as on the device, since the member may have sent one after the last sync. If the app closes before hearing whether the member was removed, it asks OneDrive whether they still have their grant, and does this only if they don't. It leaves invites, and what a file inherits from the chat. This needs no Pro. The guest's client deletes the Worker rows when it next finds the chat gone. |
| Invite link reset by the host | That's how a member is removed when OneDrive has no grant for them alone. The host's client asks OneDrive who can still open the chat, and does the same as for a removal to the file drops of everyone else. Members with a grant of their own, and any who have joined with the new link by then, keep theirs. Someone who joins again later may have to make a file's link again: its `mb.direct` address can outlive the sharing behind it. The question before the reset says that these links stop. |
| Chat deleted | The folder's deletion takes every OneDrive permission inside it with it; the Worker rows go as for a drop delete. |

**Undoing a takedown** is done by hand, in D1 (with the setup token; see
"Deployment and operations"), from `links-worker/`:

```
npx wrangler d1 execute milkbox-links --remote --command "UPDATE links SET disabled_at = NULL, disabled_reason = NULL WHERE code = '<code>'"
```

For everything an account had, use `WHERE owner = (SELECT owner FROM links
WHERE code = '<code>')`, and the same on its `domains` row. If the domain has
been disconnected since, its takedown is in `domain_takedowns`: delete the row
there with `WHERE host = '<domain>'`.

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

**Done in phase 1**, which makes them false for accounts that turn Pro on:
the review rules; `README.md:15–18`, for what phase 1 stores (account id
and name; link contents join it in phase 2), plus a Pro bullet; the
deployment steps in the README and CONTRIBUTING; the About line, worded
for phase 1; `SECURITY.md`'s `mb.direct` (`abuse@` waits for phase 2,
when there's content to report); and the `auth.ts` comment, now three
tiers. Each of those is rewritten again by the phase that changes what
it says.

**Done in phase 2:** `README.md:15–18` now says link contents are stored,
and a second Pro bullet describes links; the About line says what a link
keeps and that it outlives its drop and the folder until revoked; README ›
Colours and the review rules list `landing.css`; and the review rules add
the landing-page rule (escape the owner's text, never show who made a
link, keep the CSP to the Worker's own files). `abuse@mb.direct` is a
Cloudflare Email Routing rule, turned on 2026-12-15; it's on the home page,
in every page's footer and in `SECURITY.md`. `security.txt` keeps GitHub's
private reporting as its only contact, since it's for vulnerabilities.

**Done in phase 3:** `README.md:15–18` and the Pro bullet now cover file
links (and that the file stays in OneDrive); `README.md:28–31`, the runbook
(both places), the `auth.ts` comment and the review rules say a first file
link asks for `Files.ReadWrite` too; the consent interstitial has its file
variant; and the About line says what a file link keeps.

**Done in phase 4:** `README.md:15–18`, the Pro bullets and the About line
say that a private link's named addresses are stored, and that a file gets
an invite for each person; the review rules allow `invite` beside
`createLink` and add a visitor sign-in rule; the consent interstitial's file
variant covers invites.

**Done with personal domains** (CUSTOM_DOMAINS_SPEC.md, stage 1): the README,
the About line and the review rules say the service keeps an account's own
domain, and that a link on one points back to its owner, who chose it;
`SECURITY.md` takes abuse reports for links there; and the README's
deployment steps say how such a domain reaches the Worker.

**Done in phase 5:** the README and the About line say a link follows its
drop and can expire, and that deleting the folder doesn't end links; the
review rules say which edits and deletions may change a link.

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
  Workers Scripts Edit and D1 Edit, plus Workers Routes Edit on `mb.direct`,
  because wrangler re-attaches the custom domain on every deploy (DNS Edit
  only if that turns out to be needed too). A leaked deploy token then
  can't change the zone's settings or its other records.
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
  itself. The Worker itself redirects plain HTTP (`308`, keeping the method)
  and sends HSTS without preload, so neither needs a zone setting. The
  zone's minimum TLS version is 1.2 (set 2026-12-15; Cloudflare's default
  is 1.0).
- **Cloudflare token:** setup needs Account › Workers Scripts Edit and D1
  Edit, and on `mb.direct` Workers Routes Edit, DNS Edit and Zone Settings
  Edit. That token stays on your machine, in the main checkout's `.env`,
  which git ignores; GitHub gets a narrower one (see Public repository).
- **Cloudflare** (done 2026-12-15): D1 `milkbox-links` in WNAM, migration
  0001 applied, the four secrets uploaded with the first deploy
  (`wrangler deploy --secrets-file`, from a file deleted straight after),
  `mb.direct` attached, and the daily cron at 04:17 UTC. Checked live:
  HTTPS and the security headers, `401` without a valid token, CORS only
  for Milkbox's origins, and a real links-tier token accepted as admin.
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
- **Config:** vars `CLIENT_ID`, `VISITOR_CLIENT_ID`, `SITE_ORIGIN` (where
  visitors come back to after signing in), `ALLOWED_ORIGINS`;
  secrets `SESSION_KEY`, `CODE_PEPPER`, `ADMIN_OIDS`, `PRO_OIDS`.
- **Azure** (done 2026-12-14, for the spikes): the Milkbox registration
  exposes `api://<CLIENT_ID>` with the `links` scope, and "Milkbox Links"
  (`55cd9c0a-adfd-41f7-9cdf-bcf8204555f7`: personal accounts, Web redirects
  `https://mb.direct/auth/callback` and `http://localhost:8787/auth/callback`
  for `wrangler dev`, ID tokens on) exists. Before launch: terms and privacy
  URLs on both, and `profile` dropped from Milkbox Links' API permissions.
  Add both to `docs/MULTIPLAYER_RUNBOOK.md` §1, or a new runbook.
- **Cost:** Workers and D1 free tiers (100k requests/day; D1 5M reads and
  100k writes/day) are far above expected use. The domain is already paid
  for, through 2027-12-14.

## Spikes

Run from a dev-only console harness in the Milkbox dev build (not
committed), with two personal accounts: A with Microsoft 365, B on the free
plan, as invitee and as chat guest. Probes used files under
`Apps/Milkbox/spikes/`, deleted afterwards. Every sharing link was
then fetched from a shell with no cookies, to see what a stranger gets.
Tokens were decoded in the page, and only their claims were recorded.

| # | Question | Blocks | Result |
| --- | --- | --- | --- |
| S1 | Custom-API token on an MSA: `iss`, `aud`, `scp`, `oid` present? `oid` ↔ Graph `/me` id? | Everything server-side | **Passed** 2026-12-14. See "Creators". |
| S2 | `createLink` on an approot file under `Files.ReadWrite`: `view/anonymous` OK; `embed` still offered; embed → image/direct download; `expirationDateTime` without M365 | Public file links | **Passed, with design changes** 2026-12-14: one OneDrive link per file ("Shared permissions"), no direct download; expiry and passwords need Microsoft 365 (unused). |
| S3 | `invite` on personal OneDrive with `requireSignIn` + `sendInvitation: false`: returned link, what un-invited and account-less visitors see, per-recipient permission ids | Private file links | **Passed** 2026-12-15, with one rule added: addresses without a Microsoft account are refused, and the sheet says so. |
| S4 | `id_token` via `form_post` from the consumers endpoint carries `email` | Private links | **Passed** 2026-12-14. See "Visitors". |
| S5 | Guest `createLink` on a host's chat file | Guest file links in chats | **Passed** 2026-12-15. Guests get file links, with leave and removal rules (Lifecycle). |

## Implementation phases

1. **Foundations.** First, the `copilot-instructions.md` rewrite and the
   `.gitignore` additions. Then the Worker skeleton, D1 migrations,
   creator-token validation, `/api/me`, codes and redeem, admin endpoints,
   and the manual deploy workflow. Client: `links` tier, `pro.ts`, Settings
   › Pro (enter code, turn on) and Settings › Admin (mint, list, revoke).
   Shippable on its own: codes work, nothing to link yet.
2. **URL and text links, public.** Create/list/revoke, resolve, custom
   names and `retired_codes`, text landing page, link sheet, card action and
   badge, Your links, open counts. Built.
   Settings › Pro's "Delete all my links" revokes them all and erases the
   account. The Worker serves the landing page's stylesheet, script, font
   and favicon from `links-worker/public/_/` (Workers static assets, behind
   the Worker so its headers apply); the font and favicon are copies of the
   app's.
3. **File links, public.** OneDrive `createLink` (+ embed), file landing
   page, compensation on failure. Built:
   - The client makes the view link (and, for an image, the embed link)
     first, with the share tier; the first time, the link sheet hands over
     to the consent interstitial's file variant, and the sheet opens again
     when Microsoft sends the user back (a `link` pending action). It sends
     each permission with `created` (OneDrive answered `201`, or the device
     had let it go and is using it again), and the Worker stores a `200`
     that no row knows as `adopted`. A chat file's link also keeps the
     chat's drive id, so its permissions can be deleted after leaving.
   - The client makes, revokes and deletes permissions under one Web Lock
     (`milkbox:link-sharing`), so in one browser a delete never lands
     between OneDrive handing out a permission and mb.direct recording the
     link that uses it.
   - The file shared is the one at the drop's path, under the drop's own
     folder (the private feed's, or the chat's), never the item id in the
     drop's JSON: anyone in a chat can write that JSON, but its path can't
     leave `files/<drop id>/`. A folder there is refused.
   - Compensation: each permission the create makes is written to a
     durable list on the device (`milkbox:link-releases`) as soon as
     OneDrive returns it, under the create's attempt id, so a closed tab
     doesn't lose it. If the create fails, refused or unanswered, they're
     reported (`POST /api/releases`). That cancels the attempt, so the
     create is refused if it's still on its way, and the Worker releases
     those that no link it has uses, in one transaction: a link that was
     recorded after all keeps them. A report that can't be sent stays on
     the device's list and is retried after every refresh. A later attempt
     that gets the same permissions takes them over from that list in the
     same write.
   - Revoke: the client deletes what the answer lists and confirms it.
     Whatever it couldn't delete stays on the Worker's list, and a refresh
     that sees `pendingReleases` reads the list again and retries.
   - "Delete all my links" revokes each file link, then erases. The erase
     releases whatever is left rather than forgetting it, and the client
     deletes and confirms it like any other release.
   - The landing page shows the name, type, size and caption, and "Open in
     OneDrive". Images get the inline preview, loaded straight from
     OneDrive; PDFs get none until Verification 20.
   - Tested locally end to end on the private feed.
   - Known gaps:
     - Two devices don't share the lock. If one is deleting a released
       permission while the other makes a new link to the same file, the
       new link can get that permission (OneDrive answers `200`) just before
       it goes, and its OneDrive URL stops working. Revoking it and making
       it again fixes it.
     - Sign-out empties the device's store. Only what's on the device's
       list is lost with it: a create's report that couldn't be sent. That
       "anyone" link stays on the file (OneDrive's Manage access shows it).
       The Worker's list of releases survives sign-out.
     - After an erase, the Worker keeps the account's released permissions
       for at most 30 days. One the client hasn't deleted by then stays on
       its file.
     - A guest who left a chat may no longer be able to reach its files. A
       permission they can't delete stays on the list, and is retried,
       until the host deletes the chat or the permission.
4. **Private links.** Visitor sign-in, allowed-email gate, OneDrive invites,
   Change access. Built:
   - The link sheet asks "Who can open it": "Anyone with the link" or "Only
     people I name", with the addresses as chips (at most 25). It refuses
     the owner's own address ("you can always open your own links") and
     marks addresses OneDrive won't invite. Each link has Access, which
     changes the same choice later; Settings › Pro shows "Private · N
     people".
   - Visitors sign in as "Visitors" describes, on the short domain
     (`SITE_ORIGIN` says where Microsoft sends them back: `npm run dev`
     uses `http://localhost:8787`, the app registration's other redirect).
     The gate, the 403 page and the sign-in error page say nothing about
     the link. A disabled or expired link answers as before, without the
     gate.
   - Private pages carry no description in their tags, so they unfurl as
     "Private link · Milkbox". A private file page has no preview, and says
     OneDrive will ask the visitor to sign in with the same account.
   - Tested locally: the gate, the 403 page, the owner's way in, sign-out
     and every `/auth/callback` failure, with session cookies made from the
     local key; a real Microsoft sign-in end to end; private URL and text
     links created and changed from the sheet, including two devices
     changing one link at once; a private file link naming an address with
     no Microsoft account. A successful invite, and the file page it leads
     to, still need a second account (Verification 6, 7).
5. **Lifecycle.** Edit and delete propagation, expiry and cron, freeze on pro
   end, takedown, chat leave and delete. Built 2026-12-17, as "Milkbox client
   changes" and "Lifecycle" now describe. Four things differ from the first
   design:
   - Frozen is worked out from Pro, not stored (`frozen_at` is unused).
   - The Worker retires expired links, not the client.
   - Deleted drops are found by comparison, not queued.
   - "Disable every link they have" starts from one of the account's links,
     not from its account id.

   Tested locally on 2026-12-17: the Worker in `workerd` (also the one it
   replaces, on the new schema), and the app in Edge against that Worker,
   with sign-in and OneDrive stood in for: edits on- and offline, deletion
   here and on a second device, OneDrive errors, expiry, a guest's links when
   they're removed and when they leave, Pro ending, takedown, and the whole
   folder deleted. Nothing there ran against the real OneDrive: verifications
   3, 8 to 11, 15, 17 and 24 still need it.

   **Deploy the Worker first.** An older Worker ignores `expiresAt` on a
   create, so the new client would show an expiry it never made. Links whose
   drops were deleted before this shipped are revoked when the owner next
   opens the new client.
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
    An edit made offline reaches the link too.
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
    sign-in, opening Settings › Pro, a full sync and a chat join. The silent
    question goes to `login.microsoftonline.com` only.
17. A deletes a linked drop in OneDrive on the web: the link is gone after
    A's next sync pass on any device.
18. A taps "Delete all my links": every link answers `410`, their OneDrive
    permissions are gone, `GET /api/links` is empty, and A is still pro.
19. Repo hygiene: `git grep` finds no token, oid or pepper; `wrangler dev`
    leaves nothing that `git status` shows.
20. Inline previews on a real `mb.direct` page in Edge, Chrome, Safari and
    Firefox, logged out and signed in to Microsoft: a photo's embed image
    renders under the page's CSP; a PDF's embed viewer renders in its
    iframe (if not, PDFs get no preview); an embed that errors falls back
    to the file tile.
21. Two public links to one file: revoking one leaves the other, and its
    OneDrive URL, working; revoking the second removes the permission. A
    file A already shared from OneDrive with an "anyone" link keeps that
    link after A revokes Milkbox's.
22. Visitor sign-in: a Microsoft `error` POST to `/auth/callback` shows the
    retry page; a first-time visitor's consent screen asks only to sign in
    and for the email address.
23. A names an address with no Microsoft account on a private file link:
    the sheet marks that address and creates nothing.
24. B, a guest in A's chat, links B's own file drop: it opens logged out.
    B leaves the chat: the link answers `410` and its OneDrive URL fails.
    Again with A removing B instead of B leaving.
25. A makes a public photo link private, naming B: the "anyone" link is
    gone from OneDrive's Manage access and B's invite is there; the old
    OneDrive URL fails logged out. Removing B removes the invite. Two of
    A's devices changing one link's access at once: the second is told it
    changed and shown the first's change.
26. A signs in on a device or browser that never had Pro: the link buttons
    are there within seconds, with nothing tapped and no Microsoft screen.
    (Only a real account shows whether Microsoft gives that token silently.
    If it doesn't, "Turn it on" is still in Settings › Pro.)

## Risks

- **Microsoft keeps changing consumer sharing.** Link formats, embed and
  invite on personal OneDrive have moved before. The spikes cover today; a
  later change could break file links without any Milkbox change. Public
  URL/text links don't depend on it. The image preview leans on where an
  embed URL happens to redirect (a thumbnail service), which is
  undocumented; the fallback tile keeps the page usable if that changes.
- **"Unverified" on both consent screens.** Creators and visitors see
  Microsoft's unverified-app badge. Terms and privacy links soften it; only
  publisher verification removes it.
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
The spikes are done, and phases 1 to 5 are live.
