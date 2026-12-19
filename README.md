# skcedule

A simple family sports and events calendar (brand name **skcedule**, with the “kc” picked out in gold;
the code and internal identifiers still use the working name `skedule`). Organizers keep games in one place; parents,
grandparents and relatives open a view-only link — no account needed. Built from the
skedule product requirements document.

- **Runs on:** Railway (a Node server, `server.js`) or Cloudflare Workers (`src/worker.js`) — same request handler
- **Database:** SQLite: a file on a Railway volume, or Cloudflare D1
- **Front end:** plain HTML/CSS/JavaScript in `public/`, packed into the Worker by `npm run build`
- **Live:** https://www.skcedule.com (Railway; also https://skedule-production.up.railway.app)
- **Dependencies at runtime:** none

## Run it locally

```sh
npm install
npm run dev          # http://127.0.0.1:8787  (the local database sets itself up on first use)
```

## Check it

```sh
npm test                                              # 133 server tests (node:test, in-memory SQLite)
BASE=http://127.0.0.1:8787 node scripts/e2e.mjs       # 21 browser journeys (24 with MCP=1 against a server started with MCP_ENABLED=1) (needs Playwright + npm run dev)
BASE=http://127.0.0.1:8787 KEY=<calendar key> node scripts/a11y.mjs   # axe-core scan of 27 screens
```

## Deploy to Railway

The Railway project `skedule` has one service built from the `Dockerfile`, a volume mounted at
`/data` (the database is `/data/skedule.db`), a health check on `/healthz`, and the public
address https://skedule-production.up.railway.app.

Custom domain: `www.skcedule.com` is attached to the service. It goes live once these records exist
at the domain's DNS host (GoDaddy): `CNAME www → klzwa9d2.up.railway.app` and the `TXT
_railway-verify.www` record shown in Railway. GoDaddy cannot point the bare `skcedule.com` at
Railway, so forward it to `https://www.skcedule.com` (GoDaddy → Domain → Forwarding).
The service variable `PUBLIC_ORIGIN=https://www.skcedule.com` is set: the Railway address redirects
to it, and weekly-email links use it. Remove the variable to serve directly on the Railway address again.

```sh
npm i -g @railway/cli
railway login
railway up --project <project id> --environment production --service skedule
```

To try the same server on your own machine: `npm run serve` (http://localhost:8080, data in `./data`).

Email on Railway needs only two service variables, `RESEND_API_KEY` and `MAIL_FROM` (a sender
on a domain verified with [Resend](https://resend.com)). Setting them turns on two things:

- **Weekly email.** The server checks hourly and uses the Railway domain (or `PUBLIC_ORIGIN`) in email links.
- **Email me my calendar links.** An editor saves one address when creating the calendar (optional
  field) or later in Manage → "If you lose the link or password", and confirms it from their inbox. After that, typing the address into "Lost your link?" on the home page
  emails the viewing link of every calendar it is saved on. Links only go to the saved inbox, the page
  answers the same way for known and unknown addresses, and requests are limited per address and per
  connection. Until the two variables are set, these screens stay hidden.
- **Email me a sign-in link.** Once that address is confirmed, Unlock editing offers "Email me a sign-in
  link". It goes only to the confirmed address, works once for 15 minutes, carries its token in the URL
  fragment (so it never reaches server logs), and unlocks editing on the device where it is opened. Changing
  the address or the password cancels links already sent. At most 6 are sent per calendar per hour.

## Google and Apple sign-in for editors (off by default)

Unlock editing can also offer "Continue with Google" and "Continue with Apple". These are not accounts:
the provider only proves an email address, and editing unlocks when it is the calendar's confirmed
address (Manage → "If you lose the link or password"). So it needs email turned on and an address
confirmed, and Apple's "Hide My Email" addresses won't match. Viewers never sign in.

- **Google:** in Google Cloud Console, create an OAuth client (Web application) with the redirect URI
  `https://www.skcedule.com/auth/google/callback` and the `openid` and `email` scopes, then set
  `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` on the service.
- **Apple:** needs an Apple Developer account. Create a Services ID with Sign in with Apple, the domain
  `www.skcedule.com` and return URL `https://www.skcedule.com/auth/apple/callback`, plus a Sign in with
  Apple key. Set `APPLE_CLIENT_ID` (the Services ID), `APPLE_TEAM_ID`, `APPLE_KEY_ID` and
  `APPLE_PRIVATE_KEY` (the .p8 file's contents; `\n` for line breaks is fine).

Each provider appears only once its variables are set. The flow uses PKCE, a single-use state that
expires in 10 minutes, and a nonce. The ID token comes straight from the provider's token endpoint, and
its issuer, audience, expiry, nonce and `email_verified` are checked. A match hands the page a one-time
token in the URL fragment, the same way email sign-in links do.

## Making a new viewing link

Manage → "Viewing link" → **Make a new link** replaces the calendar's viewing key, for when a link
reached someone it shouldn't. The old link, its subscription feeds and editing sessions stop working at
once; the editor who asked stays signed in on the new link, and the share sheet opens with it. Families
that combined this calendar keep seeing it (they store its id, not its key). Limited to 5 a day per calendar.

## Help page

`/help` is a short questions-and-answers page in plain words, written for grandparents and other
relatives as much as for parents. Its text lives in `public/faq.js`; each question has an id, so any
screen can link straight to an answer (for example `/help#phone-calendar`). It is linked from the
home page, the calendar header and footer, the "Add to my calendar" sheet, error pages and the
weekly email.

Set the `SUPPORT_EMAIL` service variable (for example `help@your-domain`) to add an "Email skcedule
help" button to the page. Without it, the page tells people to ask the parent who shared the calendar.
## Analytics (off by default)

skcedule can count signups, links shared, team apps connected, visits to shared links and weekly use
in Google Analytics 4. It is off until two service variables are set:

- `GA_MEASUREMENT_ID`: the web stream's Measurement ID (`G-…`).
- `GA_API_SECRET`: a Measurement Protocol API secret for that stream.

**How it works.** No Google script runs in the browser and no cookies are set. The page posts a
small event to `POST /api/hit`; `src/analytics.js` checks it against a fixed list of events and
values and forwards what passes to GA4 with the Measurement Protocol. Pages are reported by type
(`/calendar/month`), never by their real address, so viewing keys, calendar and children's names,
event titles, places, email addresses and the visitor's IP never reach Google. A browser keeps a
random ID in localStorage so return visits count as the same user. Browsers sending Global Privacy
Control or Do Not Track are not counted, and anyone can turn counting off on `/privacy`.

| Event | When | Values |
| --- | --- | --- |
| `page_view` | each page, and each calendar tab | `page`, `tab`, `role` (`viewer`/`editor`) |
| `sign_up` | a calendar is created | `method` (`blank`, `team_link`, `family_link`), `audience` |
| `share` | the viewing link is copied or sent | `method` (`copy_link`, `share_sheet`) |
| `feed_added` | a team app or family is connected | `kind` (`team_app`, `family`), `app` (`teamsnap`, `gamechanger`, …) |
| `shared_link_view` | someone who can't edit opens a calendar (mostly relatives) | `tab` |

Weekly use is GA4's own 7-day active users. Setup in Google Analytics: create a property and a
Web data stream for `https://www.skcedule.com`; copy the Measurement ID; in the stream open
Measurement Protocol API secrets → Create; then set both variables on the Railway service. Also
recommended: Admin → Data retention → 2 months, leave Google signals off, mark `sign_up` as a key
event, and register `role`, `method`, `kind` and `app` as event-scoped custom dimensions to split
reports by them. Location reports stay empty by design.
## Database backups

The Node server backs up its own database once a week (Railway's backup schedules need the Pro plan).
Every hour it checks the newest copy; when that copy is a week old it writes a fresh one with SQLite's
`VACUUM INTO`, a clean, complete database file, to `/data/backups/skedule-<date>.db`, and keeps the newest 4.
The log shows `database backup {...}` or `database backup failed`.

Copies on the volume do not survive losing the volume, so also send each copy off Railway. With these
service variables set, every weekly copy is gzipped and uploaded to S3-compatible storage:

| Variable | Example |
| --- | --- |
| `BACKUP_S3_ENDPOINT` | `https://<account id>.r2.cloudflarestorage.com` |
| `BACKUP_S3_BUCKET` | `skcedule-backups` |
| `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | an R2 API token with Object Read & Write on that bucket only |
| `BACKUP_S3_REGION` | optional, defaults to `auto` (right for R2) |

Cloudflare R2 setup: R2 → Create bucket `skcedule-backups` (keep it private) → Manage R2 API tokens →
Create token with *Object Read & Write* scoped to that bucket → copy the endpoint, key id and secret into the
Railway service variables. To keep storage small, add a lifecycle rule on the bucket that deletes objects
after 90 days. The database holds families' calendars and private team-feed links, so the bucket must stay private.

To restore: put the copy you want at `/data/restore.db` and restart the service. At startup the server
moves it into place as the database before opening it, and logs `database restored`. From your machine:
`railway ssh --service skedule`, then `cp /data/backups/skedule-<date>.db /data/restore.db`, then restart the
service in Railway. (For an off-site copy, download it from the bucket and `gunzip` it first.)
To check a copy first on your own machine: `sqlite3 skedule-<date>.db "SELECT count(*) FROM calendars"`.

## Monitoring

Team feeds refresh in the background every 15 minutes. When one stops working, the calendar's confirmed
email address gets one email, and one more when it works again. `HEALTH_TOKEN` turns on `/healthz/deep`
for an uptime monitor, and `RESEND_WEBHOOK_SECRET` turns on the bounce webhook at `/api/mail/events`.
Setup steps, thresholds and what to do when an alert fires: [docs/monitoring.md](docs/monitoring.md).

## Claude / ChatGPT connection (off by default)

Setting the service variable `MCP_ENABLED=1` turns on a connector address, `https://<your site>/mcp`,
that people can add in Claude or ChatGPT as a custom connector. Without the variable every path
below answers 404.

- **Sign-in.** The assistant opens `/oauth/authorize`, a skcedule page where the person picks a
  calendar (or pastes its viewing link) and taps Allow. Only Claude's and ChatGPT's own return
  addresses (and apps on the same computer) can register.
- **What a connection reaches.** One calendar. *View only* (needs just the viewing link) reads
  calendar details, events by date and child, and the weekly plan. *View and edit* (needs the
  editing password on the approve screen) can also add, change, cancel and restore events the
  family added itself; nothing is ever deleted, and changes are limited to 60 an hour.
  Never passwords, recovery codes, feed addresses or email addresses.
- **Stopping one.** Manage → "Claude and ChatGPT" lists every connection with a Remove button.
  Changing the editing password, or using the recovery code, ends every connection that can edit.
- **Tokens.** Stored hashed. Access lasts 1 hour; the refresh token lasts 90 days and is replaced on
  every use. An already-replaced refresh token ends the connection.
- **Protocol.** Stateless MCP over one `POST /mcp` endpoint. It answers both older clients
  (`initialize`, 2024-11-05 to 2025-11-25) and handshake-free ones (2026-07-28).

## Deploy to Cloudflare

You need a free Cloudflare account.

```sh
npx wrangler login       # or set CLOUDFLARE_API_TOKEN (Workers Scripts: Edit, D1: Edit)
npm run deploy           # packs public/ into the Worker, then publishes it
```

The app runs on Railway; this Cloudflare path is kept as an alternative and nothing is deployed
there now. Before deploying, run `npx wrangler d1 create skedule` and add the printed
`database_id` to the `d1_databases` entry in `wrangler.jsonc`. The schema is created
automatically on the first request; `npm run db:remote` applies it explicitly.

To use your own domain, add it to Cloudflare (nameservers moved to Cloudflare), then add
`"routes": [{ "pattern": "skedule.<your-domain>", "custom_domain": true }]` and deploy again.

Workers Free allows 10 ms of CPU per request with some headroom for occasional spikes.
Password checks (PBKDF2, 100,000 rounds) are the heaviest thing this app does; if unlocks ever
fail with a "resource limits" error, the Workers Paid plan removes the limit.

### Weekly email on Cloudflare (off by default)

Email stays unavailable until a verified sender is connected:

1. Verify a sending domain with [Resend](https://resend.com) and create an API key.
2. `npx wrangler secret put RESEND_API_KEY` and `npx wrangler secret put MAIL_FROM`
   (for example `skedule <plan@yourdomain.com>`).
3. In `wrangler.jsonc` add `"vars": { "PUBLIC_ORIGIN": "https://<your site>" }` and
   `"triggers": { "crons": ["7 * * * *"] }`, then deploy again.
4. Request the email from a calendar's Weekly plan tab, confirm it, and check one Sunday delivery
   and the unsubscribe link before telling relatives.

The hourly job sends each calendar's plan once, after Sunday 6 PM in that calendar's time zone.

## Where things are

| Path | What it does |
| --- | --- |
| `server.js`, `src/sqlite-d1.js` | Node server and SQLite adapter used on Railway |
| `src/worker.js` | Cloudflare Worker entry point |
| `src/app.js` | Routes and handlers (calendars, events, sources, access, feeds) |
| `src/auth.js` | Passwords, recovery codes, editing sessions, rate limits |
| `src/resolve.js` | Builds a calendar's event list, including combined families |
| `src/sources.js` | Team iCal feeds: URL safety checks, fetch, cache, refresh |
| `src/ics.js` | iCal import (with repeats) and subscription-feed output |
| `src/plan.js` | Sunday weekly plan, grouped by family |
| `src/repeat.js` | Weekly / chosen-weekday repeats and their limits |
| `src/mcp.js` | Claude / ChatGPT connection: sign-in (OAuth 2.1) and the MCP tools |
| `src/events.js` | Event validation and writes, shared by the web app and the connection's edit tools |
| `src/mail.js` | Opt-in weekly email (confirm, deliver once per week, unsubscribe), "email me my calendar links", and broken-feed emails |
| `src/health.js`, `src/mailevents.js` | `/healthz/deep` checks, and the Resend bounce and complaint webhook (see `docs/monitoring.md`) |
| `public/` | The web app, service worker, icons and offline page |
| `src/static.js` | Serves the packed copy of `public/` (`src/assets.gen.js`, generated by `npm run build`) |
| `media/`, `src/media.js` | The home-page explainer video, poster and captions, streamed from disk by the Node server at `/media/*` (with byte ranges for iOS Safari). Kept out of `public/` so they are never packed into the bundle |
| `migrations/*.sql` | Database schema. Every file is idempotent and runs at each start |

## URLs

| URL | Purpose |
| --- | --- |
| `/c/<key>` | View-only calendar page (the link people share) |
| `/privacy`, `/terms` | Privacy policy and terms of use (`public/privacy.html`, `public/terms.html`; plain pages that work without JavaScript) |
| `/new?with=link` | “Create with Link”: paste a team iCal link (or a skcedule viewing link) and create a calendar with it already connected |
| `/feed/<key>.ics` | Subscription feed with 1-hour alarms and Sunday 6 PM weekly plans |
| `/feed/plain/<key>.ics` | Subscription feed without alarms or plans |
| `/feed/<key>.ics?download=1` | One-time snapshot download |

Editing needs the calendar password; the browser then holds a 30-day `HttpOnly` session cookie
scoped to that calendar's API path. There is no reusable editing link.

## Not verified yet

- A real iPhone: Safari viewing, Add to Home Screen, VoiceOver, larger text sizes.
- Real Apple / Google / Outlook subscriptions: update timing, cancellations, event and plan alarms.
- Real email delivery (tested with a stubbed provider only).

The font used for headings is Alfa Slab One (SIL Open Font License 1.1).
