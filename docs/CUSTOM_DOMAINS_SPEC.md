# Spec: your own domain for short links (Milkbox Pro)

Status: designed 2026-12-16; names and links already made were decided that
day (see "Decisions"). Stage 1 was built on phase 4 as it shipped, and has
been live since 2026-12-17. Connecting the domain in Settings, instead of by
hand in the database, was added right after.
Stage 2 is only a design. Builds on
[SHORT_LINKS_SPEC.md](SHORT_LINKS_SPEC.md), through its phase 4.
`example.link` stands for the personal domain everywhere in this file; the
real one never goes in this repository.

## Summary

Yes to both parts of the question.

- **Your own domain, for your account only:** a small change. The links
  Worker already runs on the Cloudflare account that holds the domain, so
  the domain can point straight at it. No new service, no Azure change, no
  extra cost.
- **Any Pro user's domain:** the same design plus Cloudflare for SaaS, which
  is available on the Free plan with 100 domains included. The user adds two
  DNS records and taps Check. One thing needs a trial first: whether bare
  domains (`example.link` rather than `go.example.link`) work for every DNS
  host (see "Not proven yet").

The recommended design in four rules:

1. **A link is one link with up to two addresses.** A link put on your
   domain opens at `example.link/<code>` and at `mb.direct/<code>`. Codes and
   names are one set, shared by both.
2. **Your domain opens only links made for it.** Not other people's, and
   not your own `mb.direct` links, including every link made before you had
   the domain.
3. **Sign-in only ever happens at `mb.direct`.** A private link on your
   domain forwards there. The personal domain has no API, no sign-in and no
   cookies.
4. **If the domain stops working, the links don't.** The app goes back to
   showing their `mb.direct` addresses.

## Decisions

The user decided the two rows marked **Decided** on 2026-12-16. The rest is
this design's recommendation.

| Question | Answer |
| --- | --- |
| Names | **Decided:** one set, shared between a personal domain and `mb.direct`. Names need at least 3 characters, and one taken on `mb.direct` isn't available. Separate names per domain stay a possible later addition. |
| Links already made | **Decided:** only new links open on the personal domain. Links already made stay on `mb.direct` only, with no backfill. |
| How does your domain reach the Worker? | A plain Worker **route** on its own zone, added in the dashboard. Not `wrangler.toml`, which is public. |
| How do other people's? | Cloudflare for SaaS custom hostnames on the `mb.direct` zone (stage 2). |
| Which links open on the domain | Those with `links.host` set to it when they're made: the default for new links, with `mb.direct` as the other choice. |
| Private links | `example.link/<code>` answers `302` to `https://mb.direct/<code>`, which asks for sign-in. |
| How many domains | One per account. |
| When Pro ends | Links on the domain keep opening, like other frozen links. The owner can remove the domain but not add or change one. |

## What a visitor gets

| Request | On `mb.direct` | On `example.link` |
| --- | --- | --- |
| `/<code>` on this domain, public | As today | The same: redirect, text page or file page, with the address staying on `example.link` |
| `/<code>` on this domain, private | Sign-in gate | `302` to `https://mb.direct/<code>` |
| `/<code>` of yours, not on this domain | As today | `404` |
| `/<code>` of anyone else's | As today | `404` |
| Revoked link that was on this domain | `410` | `410` |
| `/` | Home page | A short page: what this is, and how to report abuse |
| `/_/*` (styles, font, icon) | Served | Served |
| `/.well-known/security.txt`, `/privacy`, `/terms` | Served (the last two in phase 6) | `302` to the same path on `mb.direct` |
| `/api/*`, `/auth/*` | Served | `404` |

A host that is neither `mb.direct` nor an active domain gets `404` for
everything but `/_/*`, so that page has its styles. An unknown host is never
treated as `mb.direct`.

### Why a link has to be made for the domain

The simplest rule would be "all the owner's codes also open on their
domain". It has a privacy hole. `mb.direct` pages never show who made a
link, but anyone holding `mb.direct/k7q2xm4p` could try
`example.link/k7q2xm4p`. If it opens, the link belongs to whoever owns
`example.link`.

So each link records the domain it was made for, if any, and the domain
answers `404` for the rest. That's also why links already made stay off it.
Using the domain is a deliberate choice, made per link, with the domain as
the default. A link on your domain is publicly yours at both addresses.

### Why private links go to `mb.direct`

`example.link/<code>` is still the address to share, and it doesn't change
if the link goes from public to private or back. Opening it lands the
visitor on `mb.direct`, where sign-in works as it does now.

- **No open redirect.** The destination is always `SITE_ORIGIN` plus a code
  that passed `codeFromPath()`. `safeNext()` stays as it is.
- **Nothing secret in a URL.** There is no ticket to hand over.
- **Nothing new in Azure.** The one redirect URI stays.

The alternative, handing the visitor back to the personal domain with a
session, is unsafe as the code stands. `mb_s` holds an address and an
account id and isn't tied to a host. Whoever controls a personal domain can
point it at another server at any time, collect the cookies visitors' browsers
send, and replay them at `mb.direct` to open other people's private links.
Sessions tied to one host plus single-use tickets would fix that, but all
they buy is a nicer address bar on a page that needs a Microsoft sign-in
anyway.

## Data model

One migration, `0005_domains.sql`, all additive, so the Worker that's live
keeps working.

```sql
CREATE TABLE domains (
  host             TEXT NOT NULL      -- lower-case ASCII (punycode)
    CHECK (host GLOB '[a-z0-9]*.*[a-z0-9]' AND host NOT GLOB '*[^a-z0-9.-]*'),
  owner            TEXT NOT NULL,     -- oid
  created_at       INTEGER NOT NULL,
  verified_at      INTEGER,           -- null: claimed, not proven, serves nothing
  failing_since    INTEGER,           -- stage 2: stopped pointing here
  disabled_at      INTEGER,           -- admin takedown
  disabled_reason  TEXT,
  token            TEXT,              -- stage 2: the DNS proof; null if attached by hand
  cf_hostname_id   TEXT,              -- stage 2: Cloudflare's id; null if attached by hand
  checked_at       INTEGER,           -- stage 2
  PRIMARY KEY (host, owner)
);
-- Any account may claim a host, but only one can have proven it.
CREATE UNIQUE INDEX one_owner_per_domain ON domains(host) WHERE verified_at IS NOT NULL;
CREATE UNIQUE INDEX one_domain_per_account ON domains(owner);

ALTER TABLE links ADD COLUMN host TEXT;          -- null: mb.direct only, as for every link already made
ALTER TABLE retired_codes ADD COLUMN host TEXT;  -- so a revoked link answers 410 there too
```

Migration `0007_domain_takedowns.sql` keeps a takedown apart from the
connection, so that removing a domain doesn't lift it:

```sql
CREATE TABLE domain_takedowns (
  host             TEXT PRIMARY KEY,
  disabled_at      INTEGER NOT NULL
);
```

A disabled domain's row moves here when it's disconnected or its account is
erased, with nothing about whose it was. The reason is dropped, since it's
free text and may name them. Connecting the domain again, by anyone, moves it
back, still disabled. Only an admin lifts it: "Undoing a takedown" in
SHORT_LINKS_SPEC.md.

Like migration 0002, 0005 has the later stage's columns from the start, so
stage 2 adds behaviour. In stage 1 the row is typed by hand, so the `CHECK`
refuses a host that could never match a request: a capital, a scheme, a path,
a port or a trailing dot. (Settings now writes it, through `PUT /api/domain`,
which checks the same and more.)

**Lookup on a personal domain.** The isolation is part of the query: the link
must be on this host, and the host must be proven and belong to the link's
owner.

```sql
SELECT … FROM links
WHERE code = ?1 AND host = ?2
  AND EXISTS (SELECT 1 FROM domains
              WHERE domains.host = links.host AND domains.owner = links.owner
                AND domains.verified_at IS NOT NULL AND domains.disabled_at IS NULL)
```

That `EXISTS` is one function (`onOpenDomain()` in `domains.ts`), used for
retired codes and for the `host` the app is told, too, so what the app shows
can't disagree with what opens.

- **`mb.direct`'s own lookup doesn't change.**
- **`retired_codes`:** a revoke copies the link's `host`. On a personal
  domain only rows with that `host` answer `410`, and only its owner's,
  because answering for any retired code would reveal whose it was. Wherever
  the Worker blanks `owner` there (an erase, the 30-day prune), it blanks
  `host` too.
- **Names:** reserved names, the 3 to 32 character rule and the 30-day hold
  are unchanged, and apply once for both addresses.
- **Removing a domain** keeps `links.host`, so adding it back brings the
  same links back. If someone else proves the domain later, the owner check
  keeps the old links closed.

### Possible later additions

Neither is planned. Both are additive, so leaving them out closes nothing
off.

**Separate names per domain.** With one set, a name someone else took on
`mb.direct` isn't free on your domain, and names need at least 3 characters,
so `example.link/cv` can't be made. If that ever matters, add a table rather
than change the key of `links`:

```sql
CREATE TABLE domain_names (
  host TEXT NOT NULL, name TEXT NOT NULL, owner TEXT NOT NULL, code TEXT NOT NULL,
  PRIMARY KEY (host, name)
);
```

The link gets a random code on `mb.direct`, and the name exists only on the
domain, which looks here first. Names could then be 1 character long.

**Putting older links on the domain.** It only means setting their `host`.
Anyone holding one of those links could then tell it's yours.

## API

Stage 1:

| Call | Change |
| --- | --- |
| `GET /api/me`, `POST /api/redeem` | Add `domain: { host, state }` when the account has one. `state` is `active` or `inactive` (unproven or disabled); the app treats any other value, from a later Worker, as inactive. Older apps ignore it. |
| `POST /api/links` | Takes an optional `host`. It must be the caller's active domain, or `409 domain-inactive` (`400 bad-host` if it isn't text). Without it the link is on `mb.direct` only, so older apps behave as before. |
| `GET /api/links` and other link answers | Add `host`: the domain the link is on if that domain is working, otherwise `null`. The app shows `host ?? 'mb.direct'` and needs no logic of its own. |
| `DELETE /api/me` | Also deletes the account's `domains` row, in the same transaction. If the domain was disabled, its name and the takedown stay. |
| `PUT /api/domain` `{ host }` | Connect a domain to the caller's account → the same body as `/api/me`. Admins only (`403 forbidden`), so it asks for no proof. `400 bad-domain` for anything but the name of a domain of one's own: no scheme, port or path, no IP address, nothing at or under `mb.direct`, `stuntcamp.app`, `workers.dev` or `pages.dev`. `409 domain-exists` if the account has another one, `409 domain-taken` if another account has proven this one. The one that's already connected changes nothing, and one that was disabled is still disabled (`inactive`). The domain and the account row are written in one transaction, so an erase on another device can't land between them. |
| `DELETE /api/domain` `{ host }` | Disconnect that domain → the same body. Always allowed, Pro or not. `409 domain-changed` if the account has another one by now, which stays. Disconnecting a disabled one keeps the takedown. |

Stage 2:

| Call | Does |
| --- | --- |
| `PUT /api/domain` `{ host }` | For any Pro user: claim a domain → its state and the DNS records to add. Counts toward the daily creates. An admin's own is still connected at once. |
| `POST /api/domain/check` | Look at DNS and Cloudflare now → the state. Uses the names limiter. |
| `DELETE /api/domain` `{ host }` | Also removes Cloudflare's hostname. |
| `GET /api/admin/domains` | Every domain, its state and its owner's name. |
| `POST /api/admin/domains/:host/disable` `{ reason }` | Takedown: every path on the host shows the "disabled" page. |

The app calls the API only at `mb.direct`, so its tokens never go to a
personal domain.

## UX

**No domain:** nothing changes. The link sheet is the same, and Settings ›
Pro gains one line in stage 2, "Use your own domain".

**With a domain:**

- **Link sheet:** the fixed `mb.direct/` in front of the custom name becomes
  a small menu: `example.link/` (selected) or `mb.direct/`. Nothing else is
  added. Choosing `mb.direct/` is how to make a link that doesn't point back
  to you.
- **Copy, Share, QR and labels** use the address the link was made with.
- **Settings › Pro**, stage 1, read-only: "Your domain: example.link. New
  links use it, and they work at mb.direct too." If it's unproven or
  disabled: "Your domain, example.link, isn't working with Milkbox right
  now. Your links still work at mb.direct."
- **Settings › Admin › Your own domain** (admins): a field and Connect, or
  the domain and Disconnect. It takes the account from the sign-in, so no
  link has to exist first.
- **Delete all my links** (or my data) says the domain goes too, "until it's
  added again". An admin connects theirs again in Settings › Admin.

**Stage 2 setup**, in the same place:

1. "Use your own domain" opens one field and Continue.
2. Two records with Copy buttons: a `CNAME` (or `ALIAS`) to
   `domains.mb.direct`, and a `TXT` at `_milkbox.<domain>`. Then Check.
3. One status line: "Waiting for DNS", "Getting a certificate", "On", or
   "example.link isn't pointing at Milkbox any more. Your links still work
   at mb.direct."
4. Remove, with: "Addresses on example.link stop working. The same links
   keep working at mb.direct."

**Links already made** stay on `mb.direct` only and don't open on the
domain. Printed QR codes and sent messages aren't affected. To have a drop's
link on the domain, make it another one.

## Ownership and lifecycle

**Stage 1:** the proof is that you attached the domain in your own
Cloudflare account, which is also the Worker's. Only an admin can connect one.

**Stage 2:**

- **Claim.** The host is checked: at least two labels, no IP addresses,
  nothing under `mb.direct`, `stuntcamp.app`, `workers.dev` or `pages.dev`.
  A claim reserves nothing, so nobody can block a domain by typing it in.
- **Proof.** A `TXT` record at `_milkbox.<host>` holding a random token made
  for this claim, which the Worker reads over DNS-over-HTTPS. The `CNAME`
  alone isn't enough: Cloudflare accepts it as proof that a domain points
  here, but not of *which Milkbox account* it belongs to. A domain left
  pointing here after its owner removed it could be claimed by anyone.
- **Only then** does the Worker ask Cloudflare for the custom hostname, so an
  unproven claim never uses up a hostname or a certificate.
- **The newest proof wins.** If another account proves the domain, the
  previous row goes in the same transaction. That's the right answer when a
  domain is sold, and the old owner's links stay closed on it.

| Event | What happens |
| --- | --- |
| Domain lapses or points elsewhere | Visitors stop reaching Milkbox at once. The daily cron checks Cloudflare's status for the hostname and the `TXT` record; if either is wrong it sets `failing_since`, and the app shows `mb.direct` addresses. After 30 days the cron removes the domain. (Cloudflare also drops a hostname 7 days after it's Moved, but its docs describe that only for domains on Cloudflare.) In stage 1 you delete the row by hand. |
| Pro ends | The domain keeps serving the frozen links. No changes except removing it. |
| Owner removes it | Row deleted, Cloudflare hostname deleted. |
| Account erased | As above, and every link is retired. |
| Admin disables the domain | Every path there shows "disabled". The links still open at `mb.direct` unless they're disabled too. Removing the domain and adding it again doesn't enable it. |
| Admin disables all an account's links | Its domain is disabled as well (built in phase 5). |

D1 and Cloudflare can't share a transaction, so removals go through a small
table (`domain_removals`: Cloudflare's hostname id and a time, no account)
that the cron retries until Cloudflare confirms. Nothing can leave a domain
serving by accident: without a `domains` row, the Worker answers `404`.

## Security

- **Host first, path second.** `index.ts` decides which site a request is for
  before it looks at the path, so `/api` and `/auth` can't be reached on a
  personal domain.
- **No cookies on personal domains**, set or read. See "Why private links go
  to `mb.direct`".
- **HSTS:** `mb.direct` sends a year. Personal domains get one day, so
  someone who later moves their domain to a plain-HTTP site isn't locked out
  of it for a year.
- **URL targets:** `checkTarget()` also refuses any *proven* personal domain,
  for the same reason it refuses `mb.direct`: a chain of short links hides
  where it goes. It must ignore unproven claims, or claiming `example.com`
  would stop everyone linking to it. It matches the exact host, since the
  rest of someone's domain is ordinary web pages.
- **Lookalike domains** are the new abuse risk in stage 2: `bank-example.link`
  showing a Milkbox page. Pro is invite-only, every page keeps the abuse
  address, and admins see every domain and can disable one. Those domains are
  served through your Cloudflare account, so complaints about them come to
  you.
- **The Cloudflare token** in stage 2 is a Worker secret limited to "SSL and
  Certificates Write" on the `mb.direct` zone. It can't change DNS, the
  Worker or the database.
- **New outside calls** in stage 2: the Worker asks Cloudflare's API and its
  DNS-over-HTTPS service about the domain, and sends nothing else. It still
  never calls Graph.
- **The host from the app's side** is validated like everything else the
  service returns, since it goes into addresses people copy.

## Everything else that assumes one domain

| Where | Change |
| --- | --- |
| `shortUrlFor(code)`, `shortUrlLabel(code)` | Take the link. Six uses in `link-sheet.ts` (rows, QR, copy and share, revoke prompt, access legend, name prefix) and one in `settings-pro.ts`. |
| `SITE_ORIGIN` | Stays a single value: the service's own address. The Worker derives "is this mb.direct?" from it, plus `mb.direct` itself, which is the host `wrangler dev` passes. |
| Page footer | "mb.direct" links to `/`, which would be the personal domain's home. Make it absolute. |
| Page titles ending "· mb.direct", and `HOME_PAGE` | Built per host. |
| Abuse contact | `abuse@mb.direct` everywhere. Milkbox runs the service whatever the domain. |
| `security.txt` | Redirects to `mb.direct`'s, whose `Canonical` line is then right. |
| Link previews | Unchanged for public pages. A private link's preview comes from `mb.direct`'s gate page, so it still says only "Private link · Milkbox". |
| Open counts | One count per link, both addresses together. A forwarded private link counts once it opens, as now. |
| Rate limits | The Worker's limits are per account or per IP, not per host. Unchanged. `SHORT_LINKS_SPEC.md` also counts on a zone rule that limits `404`s per IP; Cloudflare counts by response status only from the Business plan up, so don't rely on it for either address. Random codes (31⁸) don't need it. |
| Admin takedown by address | Built in phase 5: accepts `https://example.link/<code>` and checks that the link was made for that host. |
| "Never show who made a link" | Still true of the pages. The README and review rules should add that a personal domain is itself a hint, chosen by the owner. |
| What the service may hold | `SHORT_LINKS_SPEC.md`, the review rules, the README and Settings › About add "your domain". |

## Stages

### Stage 1: your domain

Built 2026-12-17.

Worker:

- The migration, and `domains.ts`: which hosts are the service's own, the SQL
  condition above, the account's domain, and the checks on a new link's
  `host` and target.
- `index.ts`: split by host, then by path. The personal site is a short
  function: home, `/_/`, redirects for the service's own pages, codes.
- `resolve.ts`: the lookup above, and `302` for private links.
- `links.ts`: accept and store `host`, return the effective one, copy it to
  `retired_codes`, extend `checkTarget()`.
- `api.ts`: `domain` in `/api/me`; delete the row on erase.
- `pages.ts`: titles and home page per host, and a footer that always links
  to `mb.direct`.

App:

- `links-api.ts`: `host` on links, `domain` on the Pro status, both
  validated; `shortUrlFor(link)`.
- `link-sheet.ts`: the menu. `settings-pro.ts`: the status line.

At first there was no setup screen: the row was added by hand, through a
link of the account's, so there had to be one. `PUT` and `DELETE /api/domain`
and Settings › Admin replaced that.

**Compatibility.** The app that's live ignores the new fields, makes links
without `host`, and shows every link's `mb.direct` address, which works. A
new app on the old Worker sees no `domain` and shows nothing. The old Worker
also runs on the new schema, as it does for a moment in each deploy.

### Stage 2: any Pro user

Adds the stage 2 API, the setup screen, the DNS check, the Cloudflare calls,
the cron check and the admin list. It uses the same table, lookup, pages and
app code. Your own domain stays as it is (`cf_hostname_id` is null, so the
cron leaves it alone).

In between, a friend's domain can be added by hand, once Cloudflare for SaaS
is on (stage 2's manual steps 1 to 3): one custom hostname in the dashboard
and one row. That's also the cheapest way to run the trial below. The code
they redeemed finds their account, so they need no link either. Two codes can
end in the same four characters, so look theirs up first, and check the label
and the name:

```sql
SELECT upgrade_codes.id, label, accounts.name
FROM upgrade_codes LEFT JOIN accounts ON accounts.oid = redeemed_by
WHERE code_last4 = '4HWD' AND redeemed_by IS NOT NULL AND revoked_at IS NULL;
```

Then use its whole id:

```sql
INSERT INTO domains (host, owner, created_at, verified_at)
SELECT 'example.link', redeemed_by, unixepoch() * 1000, unixepoch() * 1000
FROM upgrade_codes WHERE id = '<id>' AND redeemed_by IS NOT NULL AND revoked_at IS NULL;
```

Look for the domain in `domain_takedowns` first: this doesn't check it.

### With phases 4 and 5

- **Phase 4 shipped first.** Stage 1 changes the private-link gate's code and
  relies on `SITE_ORIGIN`. Visitors without an account id, which phase 4 came
  to allow, make no difference here: they sign in at `mb.direct`.
- **Stage 1 fits before or after phase 5.** They touch different things, so
  before is fine and gets your domain sooner. Phase 5's edit propagation
  gets the new target rule free, since it goes through `checkTarget()`.
- **Stage 2 comes after phase 5**, because it needs freezing and admin
  takedown to exist before strangers' domains do.

## Manual steps

### Stage 1

Order matters. **Deploy the Worker before adding the route (step 3).** The
Worker from before stage 1 doesn't look at the host, so if the domain reached
it first, every Milkbox user's links would open on it.

1. Deploy the stage 1 Worker with the usual workflow. It applies the
   migration. Check that it finished, and that one of your links still opens
   at `mb.direct`.
2. In the Cloudflare dashboard, on the `example.link` zone:
   - **DNS › Records:** delete any `A`, `AAAA` or `CNAME` on the root, then
     add `AAAA`, name `@`, address `100::`, proxied. It's a placeholder; no
     server is behind it.
   - **SSL/TLS › Edge Certificates:** check that the certificate is active,
     and set the minimum TLS version to 1.2, as on `mb.direct`.
3. **Workers & Pages › milkbox-links › Settings › Domains & Routes › Add ›
   Route:** zone `example.link`, pattern `example.link/*`. The domain now
   answers "Nothing here", with the domain's name in the tab. If one of your
   `mb.direct` codes opens there instead, the old Worker is still running:
   delete the route and go back to step 1.
4. **Milkbox › Settings › Admin › Your own domain:** type `example.link` and
   tap Connect. You need no link first, and every link already made stays on
   `mb.direct` only. Settings › Pro shows the domain, and
   `https://example.link/` now shows its home page.

Azure: nothing. GitHub's deploy token: nothing, because the deploy never
touches the second zone.

**Rolling back** to a Worker from before stage 1 means deleting the route
first, for the same reason as the order above.

**Taking the domain away** is Disconnect, in the same place, then deleting
the route. The links keep working at `mb.direct`, and open on the domain
again if it's put back.

### Stage 2, once

On the `mb.direct` zone:

1. **SSL/TLS › Custom Hostnames:** enable Cloudflare for SaaS. It may ask for
   a payment method; the docs don't say.
2. **DNS:** add `AAAA`, name `domains`, address `100::`, proxied, and set
   `domains.mb.direct` as the fallback origin.
3. **Workers route:** zone `mb.direct`, pattern `*/*`, Worker
   `milkbox-links`. In the dashboard, not in `wrangler.toml`. It also matches
   `mb.direct` itself, where routes run before Custom Domains; it's the same
   Worker, so nothing changes.
4. Create an API token with SSL and Certificates Write on `mb.direct` only,
   and store it with `wrangler secret put CF_HOSTNAMES_TOKEN`.
5. Deploy.

Azure: nothing.

### Why the routes stay out of `wrangler.toml`

- The file is public, and would publish the domain.
- A deploy sends Cloudflare the full list of custom domains in the config.
  Reports differ on whether one added only in the dashboard survives that,
  so a dashboard Custom Domain isn't safe here.
- Wrangler 4.173.1 sends plain routes only if the config has some. It has
  none, so a route added in the dashboard is left alone. **So don't add a
  plain route to `wrangler.toml`**: the next deploy would send that list as
  the Worker's routes, and `example.link` could stop working.

Cloudflare recommends Custom Domains over routes for a Worker with no origin
behind it. A route is the better fit here only because of the points above.

## Cost

| | Stage 1 | Stage 2 |
| --- | --- | --- |
| Cloudflare | Nothing new: a Free zone and a route | 100 hostnames included on the Free plan, then $0.10 each (the docs don't give the period; assume monthly), up to 50,000 |
| Requests | Share the Worker's 100,000 a day on the Free plan | The same. Workers Paid is $5 a month if that's ever reached |
| Certificates | Included | Included: 90 days, renewed automatically while the domain points here |
| Azure | Nothing | Nothing |
| The user | The domain's yearly renewal | The same |

## Alternatives rejected

| Alternative | Why not |
| --- | --- |
| **A redirect rule** from `example.link/*` to `mb.direct/*`, with no Worker change | Works today and costs nothing, but anyone's `mb.direct` code would open under your domain, so a stranger's link could wear your name. The app would still show `mb.direct`. |
| **Pro users front it themselves** with a redirect at their registrar | The same problem unless the path names the domain (`mb.direct/~example.link/<code>`), visitors end up on `mb.direct`, and not every registrar's forwarding keeps paths or supports HTTPS. Worth keeping as the fallback for bare domains that Cloudflare for SaaS can't take. |
| **A Workers Custom Domain** for your domain | Needs the domain in the public config, or a secret passed to every deploy plus a wider deploy token. One local `npm run deploy` without it might detach the domain. |
| **Workers Custom Domains** for other people | Need their zone in your Cloudflare account. |
| **Separate names per domain from the start** | Changing the key of `links` means rebuilding the table, and the live app identifies links by code alone. The table under "Possible later additions" would get the same result additively. |
| **All the owner's codes open on their domain** | Lets anyone test whose `mb.direct` link they're holding. |
| **A redirect URI per domain in Azure** | At most 100 for apps that take personal accounts, no wildcards, and a manual step per user. |
| **Sign-in handed back to the personal domain** | Session theft by whoever controls the domain, as described above. |
| **One Worker per domain** | Two deploys and two copies of the secrets for the same behaviour. |

## Not proven yet

For stage 2, to try with one spare domain before building the setup screen:

1. **Bare domains.** Cloudflare's supported setup is a `CNAME`, which many
   DNS hosts don't allow on a bare domain. Cloudflare's "apex proxying",
   which fixes that, is an Enterprise add-on. DNS hosts that flatten a root
   `CNAME` or offer `ALIAS` should work, and Cloudflare's own DNS flattens,
   but the docs don't promise it. Try a bare domain on Cloudflare DNS in
   another account, and one on another DNS host.
2. **Staying active.** Whether a flattened bare domain stays Active, or is
   later marked Moved because no `CNAME` is visible. Check after a week, and
   at the first certificate renewal.
3. **Certificate checks over plain HTTP** aren't broken by the Worker's
   redirect to HTTPS.

If bare domains turn out unreliable, stage 2 offers subdomains
(`go.example.link`) plus the redirect fallback, and says so in the first
step of setup. Stage 1 isn't affected: your domain is a zone in your own
account.

## Verification

Stage 1. Run locally on 2026-12-17 against the real Worker in `workerd`, with
all five migrations in a local D1 and only Microsoft's signing keys stubbed:
1 to 8, 10, 11 and 12 passed, 8 with the live app's own API client. The link
sheet and Settings ran in a browser against the same Worker, with sign-in
stubbed. What only production can show: 9 for real (locally, a restart), that
the DNS record, certificate and route bring `example.link` to the Worker, a
real Microsoft sign-in after the forward in 3, a file link with a real file,
and Share on a phone.

1. A new link made with the domain selected opens at both addresses; Copy,
   Share and the QR code give `example.link`.
2. A link of yours from before stage 1, one made with `mb.direct/` selected,
   and one made by another account all answer `404` on `example.link` and
   still open at `mb.direct`.
3. A private link on the domain forwards to `mb.direct`, signs in there and
   opens. No `Set-Cookie` ever comes from `example.link`.
4. Changing that link to public makes `example.link/<code>` open in place.
5. `example.link/api/me`, `/auth/start` and `/auth/callback` answer `404`
   or `405`, with no CORS headers.
6. A revoked link on the domain answers `410` at both addresses. Any other
   retired code answers `404` on `example.link`.
7. A URL drop pointing at `example.link/…` is refused.
8. The app that's live now still lists, makes and revokes links against the
   new Worker.
9. Deploy the Worker again: `example.link` still answers. (It does: checked
   in production on 2026-12-17.)
10. Disconnecting the domain makes `example.link` answer `404`, and the app
    shows `mb.direct` addresses after its next refresh.
11. Names are one set: one taken on `mb.direct` is refused with either
    address selected, and so is a 2-character name.
12. `git grep` finds the real domain nowhere.

Connecting in Settings was run the same day in Edge, against the same Worker
with all seven migrations: an account with no links connects a domain, its
next link is on it, and it can be disconnected, erased with everything else and
connected again, still with no link. A disabled one stays disabled through
both. The refusals in "API" were checked too.

To see the personal site locally without any DNS, add a `domains` row to the
local D1 (`npx wrangler d1 execute milkbox-links --local --command "…"`) and
run `npm run dev -- --host example.link`: `http://localhost:8787` is then that
domain. Without `--host` it's `mb.direct`.

Stage 2 adds:

13. A claim without the `TXT` record never becomes active, even with the
    `CNAME` in place.
14. A second account can claim the same domain but not take it without its own
    `TXT`. With it, the domain moves and the first account's links don't open
    there.
15. Pointing the domain elsewhere: the app says so within a day.
16. Admin disable, Pro ending and erase behave as in the lifecycle table.

## Sources

Cloudflare and Microsoft pages read on 2026-12-16:

- [Cloudflare for SaaS plans](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/):
  availability, 100 included, $0.10, apex proxying.
- [Worker as origin](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/advanced-settings/worker-as-origin/):
  `*/*` route and the `100::` placeholder.
- [Apex proxying](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/advanced-settings/apex-proxying/)
  and [CNAME flattening](https://developers.cloudflare.com/dns/cname-flattening/).
- [Hostname statuses](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/hostname-validation/validation-status/)
  and [removing hostnames](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/remove-custom-hostnames/):
  Moved, then deleted after 7 days.
- [Certificate renewal](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/security/certificate-management/issue-and-validate/renew-certificates/):
  90 days.
- [Create a custom hostname](https://developers.cloudflare.com/api/resources/custom_hostnames/methods/create/):
  token permission.
- [Workers Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/),
  [routes](https://developers.cloudflare.com/workers/configuration/routing/routes/)
  and [pricing](https://developers.cloudflare.com/workers/platform/pricing/).
- [Redirect URI limits](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url)
  (Microsoft).
- Wrangler 4.173.1's source, for what a deploy does to routes and domains.
