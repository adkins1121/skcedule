# Monitoring

Goal: hear about trouble before a family does. Above all, notice a broken TeamSnap or GameChanger
link before someone misses a game. Everything here is free to start. Plan and acceptance criteria: issue #18.

## What the app does on its own

- **Background feed refresh.** Every 15 minutes the Node server refreshes each team feed that is due
  (at most 200 per run, 4 at a time, 8-second timeout each), whether or not anyone opened the calendar.
  The log shows `feed refresh {"checked":…,"ok":…,"dead":…,"flaky":…}` when anything ran.
- **Broken or just slow.** Each failure is recorded in `source_health` as:
  - `dead`: 400/401/403/404/410 and other 4xx, a page that isn't a calendar, a private address, or a redirect loop.
    The parent has to paste a new link.
  - `flaky`: a timeout, 5xx, 408, 429 or a DNS failure. Usually fixes itself.
  - A feed that drops from 5 or more upcoming events to none gets `empty_since`. It's tracked, never emailed.
- **The owner is emailed** at the calendar's confirmed address (the one saved in Manage) when a feed is
  `dead` on 2 refreshes in a row, or failing for 6 hours. One email per problem, then one
  "working again" note when it recovers. No email on first import, or after a parent pastes a new link.
  The private feed link is never in the email. Needs `RESEND_API_KEY`, `MAIL_FROM` and `PUBLIC_ORIGIN`.
- **Manage** shows a red "This link stopped working" banner for a dead link.
- **Viewers** (grandparents) see no error wording. After 24 hours without an update they see a quiet line:
  "Emma's U12 soccer schedule last updated Tuesday. Check with the coach for changes."
- **Bounces.** With `RESEND_WEBHOOK_SECRET` set, `POST /api/mail/events` takes Resend's signed webhook.
  A hard bounce or spam complaint adds the address to `mail_suppressions`, marks its weekly-plan and
  link-email rows `bounced`, and nothing is sent there again. Soft bounces are counted only.

## `/healthz/deep`

`GET /healthz/deep?token=<HEALTH_TOKEN>` answers `200` when everything is fine and `503` with short
`reasons` when not. Without the right token (or with `HEALTH_TOKEN` unset or under 16 characters) it answers
404. It never includes names, email addresses, viewing keys or feed links. It fails when:

| Check | Fails when |
| --- | --- |
| Server errors | 5 or more 500s in the last 15 minutes |
| Feed refresh | the background refresh hasn't finished in 45 minutes |
| Provider outage | at least 3 feeds, and 10% or more, from one host started failing in the last 6 hours |
| Weekly email | more than 5% of the last run's sends failed |
| Deliverability | 7-day bounce rate over 4%, or complaint rate over 0.1% (judged once there are 25+ emails) |

Counters for errors, the feed refresh and the weekly run live in memory, so a restart starts them fresh.

## One-time setup (about an hour, no code)

1. **Railway variables** on the `skedule` service:
   - `HEALTH_TOKEN`: a long random string, for example from `openssl rand -hex 24`.
   - `RESEND_WEBHOOK_SECRET`: from step 3.
2. **UptimeRobot** (free plan: 50 monitors, 5-minute checks). Create an account, add your email and
   phone (the mobile app gives free push alerts), then add three monitors:
   1. HTTP(s): `https://www.skcedule.com/healthz`. The server and database are up.
   2. Keyword: `https://www.skcedule.com/`, keyword `skcedule`, alert when *not* present.
   3. HTTP(s): `https://www.skcedule.com/healthz/deep?token=<HEALTH_TOKEN>`. Alerts on any status but 200.
   Better Stack's free plan works the same way. Both free plans are for personal use; move to the
   cheapest paid plan once Plus starts charging.
3. **Resend webhook.** Resend → Webhooks → Add endpoint `https://www.skcedule.com/api/mail/events`, events
   `email.delivered`, `email.bounced`, `email.complained`. Copy the signing secret (`whsec_…`) into
   `RESEND_WEBHOOK_SECRET`.
4. **Railway alerts.** Keep the email alerts for failed deploys and crashes on. In the service's
   Observability tab, add monitors for memory and volume disk use at 80%.
5. **DMARC.** Add a TXT record `_dmarc.skcedule.com` = `v=DMARC1; p=none; rua=mailto:dmarc@skcedule.com`.
   After 2–4 clean weeks of reports, change `p=none` to `p=quarantine`. Keep Resend's SPF and DKIM records verified.
6. **Google Postmaster Tools.** Add and verify `skcedule.com` to see Gmail's spam rate. Send a weekly-plan
   email through mail-tester.com before launch and after any template change.

## When an alert fires

| Alert | First thing to do |
| --- | --- |
| `/healthz` down | Railway → skedule → Deployments. Roll back to the last good deploy. |
| Deep check: server errors | Railway logs, filter on `request failed` or `skedule error`. |
| Deep check: feed refresh late | Railway logs, filter on `feed refresh failed`. A restart clears a stuck run. |
| Deep check: provider failing | Open one affected feed in a browser. If the provider changed its format, fix `src/ics.js`. If it's down, wait it out. |
| One family's feed dead 24 h+ | They already got the email. If it's someone you know, a quick text helps. |
| Deep check: bounce or complaint rate | Resend dashboard → recent sends. Unset `MAIL_FROM` to pause all email if needed. |
| Disk at 80% | Grow the Railway volume, and check that the weekly backups exist. |

## Not built yet

The daily digest email to the founder (issue #18, layer 4) is still to do.
