# Milkbox review guidance

- Preserve the privacy boundary. The client is static files, and the private
  feed and shared chats have no server: sign-in and all private-feed traffic
  use only the signed-in user's OneDrive App Folder through
  `Files.ReadWrite.AppFolder`, and chats sync through OneDrive directly. The
  client may ask for exactly two broader grants, each only through the
  incremental-consent flows in `src/services/auth.ts` after an explicit user
  action, never at sign-in, and never any other scope or credential:
  - delegated `Files.ReadWrite` (share tier), for shared chats and for a
    Pro user sharing a file with a short link (OneDrive `createLink` and
    `invite`, and removing those permissions again);
  - the `links` tier (`api://<CLIENT_ID>/links`), only after the user enters
    an upgrade code or turns Pro on in Settings. Once the account has granted
    it, its other devices may use it without another action: a background
    check asks Microsoft silently (`findLinksConsent`), never redirects or
    prompts, and contacts `mb.direct` only if the grant is there.
- The one server is the Milkbox Pro link service in `links-worker/`
  (`mb.direct`). It may hold only what `docs/SHORT_LINKS_SPEC.md` lists:
  account ids and names, upgrade codes as hashes, an account's own domain, and
  for short links their target, text-drop text and captions, file
  name/size/type, named emails and open counts. Never file bytes and never a
  Graph token: Graph tokens stay in the browser, and the Worker never calls
  Graph. An account that never turns Pro on makes no request to `mb.direct`.
- A short link follows its drop, through `src/services/link-lifecycle.ts`. Two
  rules protect links there. Only the user's own edit changes a link, sent by
  the device that made it: an edit a sync pass brings never does, since other
  chat members can write drop JSON. And a link is revoked for a missing drop
  only once OneDrive has answered `404` for it (in a chat, with the chat
  itself still answering): a revoke can't be undone, and any other failure
  says nothing about the drop.
- Treat Worker responses as untrusted input, validated like OneDrive JSON.
  In the Worker, treat every request as hostile: every `/api/*` call checks
  the links-tier token (signature, `iss`, `tid`, `aud`, `exp`, `scp`);
  secrets live in `wrangler secret`, never in `[vars]` or git; and nothing
  personal is logged (no tokens, emails, codes, account ids or IPs). Pages
  at `mb.direct` show text a link's owner wrote: escape all of it, never
  show who made a link, and keep their CSP to the Worker's own files.
- The Worker also answers on accounts' own domains
  (`docs/CUSTOM_DOMAINS_SPEC.md`). It decides by host before path: any host
  but `mb.direct` (or `SITE_ORIGIN`'s) gets no `/api`, no `/auth`, no CORS
  and no cookies, set or read, and opens only links made for that domain by
  the account it belongs to. Any other code there is a plain `404`, since any
  difference would tell someone holding an `mb.direct` link whose it is. A
  private link forwards to `mb.direct`. Being on a personal domain does hint
  at who made a link; that's the owner's choice, per link. Never commit a
  real personal domain (use `example.link`), and never add a plain route to
  `wrangler.toml`.
- People opening a private link sign in to a separate app registration,
  "Milkbox Links" (`openid email`, no API permissions; `profile` too, only
  for "Sign in as its owner"). The Worker checks the ID token (signature,
  `iss`, `tid`, `aud`, `exp`, `nonce`, `state`), and must accept one with no
  `oid`, since Microsoft sends that only with `profile`. It keeps the address
  and any account id only in a signed session cookie, stores
  nothing about visitors, and shows nothing about a link to someone it
  isn't shared with.
- Treat everything parsed from OneDrive as untrusted input: shared-chat JSON
  is written by other members' clients. New remote-parsed shapes go through
  `src/services/validate-drop.ts`-style validators, and every HTML attribute
  interpolation uses `escapeAttr`.
- Keep drop JSON backward compatible. Existing records may not have a device
  ID, an `author`, file metadata, or fields introduced by newer clients.
- Preserve offline-first behavior. Mutations must survive reloads in the
  persistent outbox, and optional metadata/profile sync must not block drop
  delivery.
- Keep sync passes serialized. A mutation queued during a pass must trigger a
  follow-up drain rather than waiting for the polling interval.
- Use strict TypeScript without `any` casts or swallowed errors. Follow the
  repository's targeted error handling and existing IndexedDB/Graph helpers.
- The app is full-bleed at every size: there is no floating-pane layout, so
  check a narrow and a wide window rather than a breakpoint. In Window
  Controls Overlay mode, keep window dragging isolated to the empty
  `.window-drag-region`; do not compose nested drag/no-drag regions. The full
  visible titlebar must stay draggable, interactive content must remain
  outside that overlay, and chrome colors must match the active background.
- Keep service-worker changes compatible with the custom `injectManifest`
  build and Web Share Target flow.
- Treat `src/styles/global.css` as the only source of truth for colour, and
  mirror any change into the copies that are not built from it: the
  `theme-color` meta and pre-CSS theme stamp in `index.html`, the manifest
  `theme_color`/`background_color` in `vite.config.ts`, the always-dark
  lightbox scrim in `feed.css`, the inlined tokens in `art/`, the icon
  background in `scripts/generate-images.ts`, the `mb.direct` pages'
  `links-worker/public/_/landing.css`, and `accent` in stuntcamp's registry
  entry. Recompute the WCAG 4.5:1 ratios recorded in `global.css`
  instead of carrying the old numbers over.
- Regenerate brand assets in the same release as a visual change:
  `npm run img:generate` for icons, and re-render `public/og.png` plus the
  stuntcamp hub card from `art/social-card.html`. The hub card is a curated
  override, not an autocapture — stuntcamp screenshots the live site signed
  out, so it can only reach the sign-in screen. See the README for sizes.
- Deployment pins a full commit SHA in stuntcamp's
  `registry/apps/milkbox.json`; never a branch or short SHA. The links
  Worker deploys only through the manual `links-worker-deploy` workflow from
  `main`, and must stay compatible with the client that's pinned: deploy the
  Worker first, then move the pin.
- Validate changes with `npm run build`, and Worker changes with
  `npm run check:worker`. Do not add dependencies or tooling without a
  concrete need; the Worker has no runtime dependencies.
