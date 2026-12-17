# Milkbox

[![CI](https://github.com/kypflug/milkbox/actions/workflows/ci.yml/badge.svg)](https://github.com/kypflug/milkbox/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A chat with yourself — and, when you want company, shared chats with other
people. Drop text, links, files, and photos; they land on every device you
sign in on — like leaving something in the milkbox on a neighbor's stoop.

A lightweight replacement for the deprecated Microsoft Edge "Drop" feature,
built as an installable PWA. Live at [milkbox.stuntcamp.app](https://milkbox.stuntcamp.app).

## How it works

- **Sign in with your Microsoft account.** Milkbox stores your private feed
  in a private app folder in *your* OneDrive (`Apps/Milkbox`) via Microsoft
  Graph with the minimal `Files.ReadWrite.AppFolder` scope. There is no
  server for your feed or your chats — the app is static files, and your
  drops go only between your browser and OneDrive. The one exception is
  Milkbox Pro's short links, below: what a link points to, a text drop's
  text, a file's name, size and caption, and the addresses of anyone a link
  names are stored by Milkbox's link service at `mb.direct`. Nothing reaches
  it unless you turn Pro on.
- **Each drop is a tiny JSON** (`drops/<ulid>.json`) tracked by the Graph
  delta API; file payloads live beside them (`files/<ulid>/…`), uploaded
  resumably in 10 MiB chunks when large. Device profiles live separately in
  `devices/<id>.json`, so renames update historical attribution without
  rewriting drops. Folder-cTag checks keep steady-state polling small.
- **Shared chats are the same model, shared.** A chat is a folder in the
  *host's* OneDrive (`Apps/Milkbox/chats/<id>`) with the same drops/files
  layout plus a member registry; the host invites people with a OneDrive
  sharing link (shown as a QR code), and everyone syncs the folder directly —
  still no server. Because sharing reaches outside the app folder, the first
  time you create or join a chat, or share a file with a Pro short link,
  Milkbox asks — once, and only then — for the broader delegated
  `Files.ReadWrite` permission; users who do neither never see that prompt. OneDrive permissions are folder-wide,
  so the own-drops-only editing rules are enforced by the app's UI, not by
  OneDrive — invite people you trust.
- **Offline-first.** The feed renders from IndexedDB instantly; sends queue
  in a persistent outbox that survives reloads and drains on reconnect.
- **Notifications without a server.** Opt in from Settings and a
  backgrounded Milkbox announces drops from your other devices. That is
  polling, not Web Push: a push needs an application server holding a VAPID
  key, and the page cannot stand in for one — Google, Apple and Microsoft
  all answer a cross-origin preflight to their push endpoints with no CORS
  headers, so a browser can't POST to one. The service worker raises the
  notification, because only it can see every window at once and keep quiet
  when one is focused.
- **Installable PWA** with Web Share Target support — share text, links, or
  photos into Milkbox from any app's share sheet.
- **Milkbox Pro is invite-only and opt-in.** You turn it on with an upgrade
  code in Settings › Pro. It's the one part of Milkbox with a server: a
  Cloudflare Worker at `mb.direct` ([`links-worker/`](links-worker)). Turning
  it on asks Microsoft, once, for a token that works only with that service
  and can't read your OneDrive. Your other devices then turn it on by
  themselves: they ask Microsoft, never `mb.direct`, whether you've allowed
  that.
- **Pro makes short links** for your link, text, file and photo drops:
  `mb.direct/k7q2xm4p`, or a name you choose. A link drop's goes straight to
  its address, a text drop's shows the text on a page at `mb.direct`, and a
  file's shows its name, size and caption (and, when it's public, a photo's
  preview) with an "Open in OneDrive" button.
- **A short link is public or private.** Public: anyone with the link can
  open it. Private: only the people you name can, by email address, once
  they sign in with a Microsoft account for that address (and you, always).
  You can change that later, and give a link an expiry. For a file, your browser adds OneDrive's own
  sharing to match: an "anyone with the link" sharing link, or an invite for
  each person you name (OneDrive doesn't email them). Private means the
  link, not the file: sharing the file already has in OneDrive, or through
  another of your links, stays as it is. The file stays in your OneDrive.
  In a shared chat, only the host can name people on a file, since that's
  whose OneDrive it's in.
- **A Pro account can have its own domain** for its links, such as
  `example.link/k7q2xm4p`. For now whoever runs the service sets it up by
  hand. New links then open there and at `mb.direct`, under the same code or
  name; you can pick `mb.direct` alone for a link that shouldn't point back
  to you, since anyone can tell whose domain it's on. Private links still ask
  people to sign in at `mb.direct`.
- **What `mb.direct` keeps** for all this: your Microsoft account id and
  display name, your own domain if your links use one and, for each link, the
  address, text or file details it shows, the addresses of the people it
  names, the OneDrive address it opens (with the OneDrive ids of the file and
  its sharing, kept after a revoke until your browser has removed that
  sharing), and how often it was opened.
  It keeps nothing about who opens a link (a visitor's sign-in stays in a
  cookie in their browser), and it never receives your files or a OneDrive
  token. A link follows its drop: edit the drop and the link changes, delete
  the drop or leave its chat and the link ends. An edit reaches the link only
  from a device with Pro on, since one without it never contacts
  `mb.direct`. You can also revoke a link from its drop or in Settings › Pro. When a link
  ends, the OneDrive sharing Milkbox added to a file goes too, unless another
  of your links uses it. If you delete the whole `Apps/Milkbox` folder, your
  links stay. Settings › Pro can also delete every link and the rest
  of what `mb.direct` keeps. The id stays only on the code you redeemed,
  because that is what makes you Pro, and, for at most 30 days, on any file
  link's OneDrive ids whose sharing your browser hasn't removed yet. If an
  admin disabled your domain for abuse, its name stays too, without your id.

## Development

```bash
npm ci
npm run dev        # http://localhost:5173
npm run build      # typecheck + production build to dist/
npm run preview    # serve the built app (service worker active)
```

Auth requires an Azure app registration (SPA platform, personal Microsoft
accounts, redirect URIs `http://localhost:5173/` and the production origin);
its client ID goes in `src/services/auth-config.ts`. Pro also needs that
registration to expose a `links` scope.

The Pro service in `links-worker/` has its own install. In development the
client talks to it at `http://localhost:8787`:

```bash
cd links-worker
npm ci
npm run migrate:local  # create the local D1 database under .wrangler/
npm run dev            # http://localhost:8787
```

It reads its secrets from `links-worker/.dev.vars`, which git ignores:
`CODE_PEPPER` and `SESSION_KEY` (each 32 or more random characters),
`ADMIN_OIDS` and `PRO_OIDS` (Microsoft account ids, as they appear in a
token's `oid` claim, separated by spaces). `npm run check:worker` at the
root typechecks it, as CI does.

## Deployment

Production is built by [`kypflug/stuntcamp`](https://github.com/kypflug/stuntcamp)
from a pinned Milkbox commit, so nothing ships until that pin moves.

1. Merge the release here and take the **full** commit SHA of `main`.
2. If the release changed the look, regenerate the brand assets first — see
   below. They are committed, not built, so they do not follow automatically.
3. Open a stuntcamp pull request updating `registry/apps/milkbox.json`:
   - `build.ref` — the full SHA. Not a branch or short SHA; pinning keeps the
     published source explicit and reproducible.
   - `accent` — the light-theme `--accent`, if the palette moved.
   - `thumbnail` — the refreshed hub card, if the look changed.
4. stuntcamp's `validate` workflow clones and builds the pinned ref. Merging
   `main` there deploys.

### The Pro service (`mb.direct`)

`links-worker/` deploys on its own, from this repository rather than
stuntcamp, so merging still ships nothing:

1. Run the **links-worker-deploy** workflow (Actions, from `main`). It waits
   for approval in the `links-worker` environment, applies any new D1
   migrations, then deploys.
2. When a release changes both the Worker and the client, deploy the Worker
   first. Every Worker change keeps working with the client that's live.

An account's own domain reaches the Worker by a route added in the Cloudflare
dashboard, not in `wrangler.toml`. Add the route only once a Worker that
checks the host is deployed, and delete it before rolling back to one that
doesn't: [`docs/CUSTOM_DOMAINS_SPEC.md`](docs/CUSTOM_DOMAINS_SPEC.md) has the
steps.

Secrets live only in Cloudflare (set with `wrangler secret put`) and are
never committed; a deploy keeps them. The workflow's token is a secret of
the `links-worker` environment, not of the repository, so only an
approved run can use it.

### Regenerating brand assets

```bash
npm run img:generate   # app icons + favicon-32, from art/icon-master.svg
```

The two captures come from `art/social-card.html`, which reads `?theme=dark`
and `?size=og`. Any headless Chromium works. Load it over `file://` so its
relative font paths resolve. The sizes matter — they are declared in metadata
and in the hub's responsive ladder:

| Output | Query | Viewport | Result |
| --- | --- | --- | --- |
| `public/og.png` | `?size=og` | 1200x630 @2x | 2400x1260, matching `og:image:width`/`height` in `index.html` |
| hub card, light | *(none)* | 1280x800 @2x | 2560x1600 |
| hub card, dark | `?theme=dark` | 1280x800 @2x | 2560x1600 |

The hub card is a **curated override**, pinned by `thumbnail` in the registry,
and must be refreshed in the deployment pull request. stuntcamp's post-deploy
autocapture cannot stand in for it: that job screenshots the live site signed
out, so it only ever reaches the sign-in screen.

### Colours live in more than one place

`src/styles/global.css` is the source of truth. These copies are not built
from it and drift silently, so a palette change has to update all of them:

- `index.html` — `<meta name="theme-color">` and the pre-CSS theme stamp
  (`--ground`, per theme)
- `vite.config.ts` — manifest `theme_color` (`--ground`) and
  `background_color` (`--surface`)
- `src/styles/feed.css` — the lightbox scrim and caption, which stay dark in
  both themes
- `art/icon-master.svg`, `art/social-card.html` — inlined so they render
  standalone
- `scripts/generate-images.ts` — the icon background
- `links-worker/public/_/landing.css` — the pages at `mb.direct`, per theme
- stuntcamp's `registry/apps/milkbox.json` — `accent`

Ink and accent steps are held to WCAG 4.5:1 against `--surface`,
`--surface-sunk`, `--ground`, and `--accent-soft` in both themes; recompute
the ratios noted in `global.css` rather than carrying them over.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and pull request
guidance. Report vulnerabilities privately as described in
[SECURITY.md](SECURITY.md).

## Stack

Vanilla TypeScript + Vite + vite-plugin-pwa. The runtime dependencies are
`@azure/msal-browser` and `qrcode` (for invite and short-link QR codes).
Fonts are self-hosted Schibsted Grotesk and Commit
Mono (both SIL OFL — license texts ship in `public/fonts/`); the pages at
`mb.direct` carry their own copy of Schibsted Grotesk, with its license, in
`links-worker/public/_/fonts/`.
