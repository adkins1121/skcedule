// Issue #18: background feed refresh, broken-link emails, /healthz/deep and the Resend webhook.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, Client, createCalendar, icsFeed, ORIGIN } from './helpers.js';
import { refreshAllDue, REFRESH_MS } from '../src/sources.js';
import { runFeedNotices, FLAKY_NOTICE_MS, providerName } from '../src/mail.js';
import { deepHealth, ErrorWindow, FEED_TICK_LATE_MS } from '../src/health.js';
import { svixSignature } from '../src/mailevents.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const FEED = 'https://go.teamsnap.com/ical/u12.ics';
const withSender = (env) => Object.assign(env, { RESEND_API_KEY: 're_test', MAIL_FROM: 'skcedule <hello@example.org>' });
const game = (uid, day) => [`UID:${uid}`, 'SUMMARY:Soccer vs Comets', `DTSTART:202612${day}T150000Z`, `DTEND:202612${day}T163000Z`];
const goodFeed = () => icsFeed([game('g1', '13'), game('g2', '20')]);

async function confirmEmail(env, cal, email = 'mom@example.org') {
  assert.equal((await cal.client.put(`${cal.api}/link-email`, { email })).status, 200);
  const token = /\/email\/links\?t=([A-Za-z0-9_-]+)/.exec(env.mail.at(-1).text)[1];
  assert.equal((await new Client(env).post('/api/email/links', { token })).status, 200);
  env.mail.length = 0;
}

async function setup({ email = true } = {}) {
  const env = withSender(makeEnv());
  env.feeds.set(FEED, { body: goodFeed() });
  const cal = await createCalendar(env);
  const res = await cal.client.post(`${cal.api}/sources`, { kind: 'ical', name: 'U12 soccer', child: 'Emma', url: FEED });
  assert.equal(res.status, 201, res.text);
  if (email) await confirmEmail(env, cal);
  return { env, cal, sid: res.json.id };
}

// Moves the clock past the refresh interval and runs one background tick (refresh + notices).
async function tick(env, ms = REFRESH_MS) {
  env.clock += ms;
  const refreshed = await refreshAllDue(env.DB, env, env.clock);
  const notices = await runFeedNotices(env, env.clock, ORIGIN);
  return { refreshed, notices };
}

const health = (env, id) => env.DB.prepare('SELECT * FROM source_health WHERE source_id = ?').bind(id).first();

test('MON-01: failures are classified as dead (link wrong) or flaky (team app trouble)', async () => {
  const cases = [
    [{ status: 404 }, 'dead'], [{ status: 410 }, 'dead'], [{ status: 401 }, 'dead'], [{ status: 403 }, 'dead'],
    [{ status: 400 }, 'dead'], [{ body: '<html>Sign in</html>' }, 'dead'],
    [{ status: 302, headers: { location: 'https://10.0.0.1/x.ics' } }, 'dead'],
    [{ status: 500 }, 'flaky'], [{ status: 503 }, 'flaky'], [{ status: 429 }, 'flaky'], [{ status: 408 }, 'flaky'],
    [{ throws: true }, 'flaky'],
  ];
  for (const [response, kind] of cases) {
    const { env, sid } = await setup({ email: false });
    env.feeds.set(FEED, response);
    const { refreshed } = await tick(env);
    assert.equal(refreshed[kind], 1, `${JSON.stringify(response)} should be ${kind}`);
    assert.equal((await health(env, sid)).fail_kind, kind);
  }
  // A DNS failure is flaky too.
  const { env, sid } = await setup({ email: false });
  env.resolveHost = async () => { throw new Error('dns down'); };
  await tick(env);
  assert.equal((await health(env, sid)).fail_kind, 'flaky');
});

test('MON-02: the background refresh reaches feeds nobody opened, and only when due', async () => {
  const { env, sid } = await setup({ email: false });
  const fetches = () => env.fetchLog.filter((u) => u === FEED).length;
  const before = fetches();
  env.clock += 5 * MIN;
  assert.equal((await refreshAllDue(env.DB, env, env.clock)).checked, 0, 'not due yet');
  env.feeds.set(FEED, { body: icsFeed([game('g1', '13'), game('g2', '20'), game('g3', '27')]) });
  const { refreshed } = await tick(env);
  assert.deepEqual(refreshed, { checked: 1, ok: 1, dead: 0, flaky: 0 });
  assert.equal(fetches(), before + 1);
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM source_events WHERE source_id = ?').bind(sid).first();
  assert.equal(n.n, 3);
  assert.equal((await health(env, sid)).last_event_count, 3);
});

test('MON-03: the background refresh is bounded and runs a few feeds at a time', async () => {
  const env = makeEnv();
  const cal = await createCalendar(env);
  const urls = [];
  for (let i = 0; i < 6; i++) {
    const url = `https://feeds.example.org/t${i}.ics`;
    urls.push(url);
    env.feeds.set(url, { body: goodFeed() });
    assert.equal((await cal.client.post(`${cal.api}/sources`, { kind: 'ical', name: `Team ${i}`, url })).status, 201);
  }
  let inFlight = 0;
  let peak = 0;
  const inner = env.fetchImpl;
  env.fetchImpl = async (url, init) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    try { return await inner(url, init); } finally { inFlight--; }
  };
  env.clock += REFRESH_MS;
  assert.equal((await refreshAllDue(env.DB, env, env.clock, { limit: 4, concurrency: 2 })).checked, 4);
  assert.ok(peak <= 2, `at most 2 fetches at once, saw ${peak}`);
  assert.equal((await refreshAllDue(env.DB, env, env.clock, { limit: 4, concurrency: 2 })).checked, 2, 'the rest go next run');
});

test('MON-04: a dead link emails the owner once after 2 failed tries, then once when it works again', async () => {
  const { env, cal, sid } = await setup();
  env.feeds.set(FEED, { status: 404 });
  await tick(env);
  assert.equal(env.mail.length, 0, 'one failure is not enough');
  await tick(env);
  assert.equal(env.mail.length, 1);
  const broken = env.mail[0];
  assert.deepEqual(broken.to, ['mom@example.org']);
  assert.match(broken.text, /The TeamSnap link for Emma’s U12 soccer stopped working/);
  assert.match(broken.text, /paste the link again/);
  assert.ok(broken.text.includes(`${ORIGIN}/c/${cal.key}#manage`));
  assert.ok(!broken.text.includes(FEED) && !broken.html.includes(FEED), 'the private feed link is never emailed');
  await tick(env);
  await tick(env);
  assert.equal(env.mail.length, 1, 'only one email per broken feed');

  // The editor's Manage tab gets the red banner; viewers don't see the kind.
  const edit = (await cal.client.get(cal.api)).json.sources[0];
  assert.equal(edit.failKind, 'dead');
  assert.equal((await new Client(env).get(cal.api)).json.sources[0].failKind, undefined);

  env.feeds.set(FEED, { body: goodFeed() });
  await tick(env);
  assert.equal(env.mail.length, 2);
  assert.match(env.mail[1].subject, /working again/);
  assert.match(env.mail[1].text, /Good news/);
  await tick(env);
  assert.equal(env.mail.length, 2, 'one "working again" note');
  const h = await health(env, sid);
  assert.equal(h.notified_at, null);
  assert.equal(h.fixed_pending, 0);
});

test('MON-05: a flaky team app gets 6 hours before anyone is emailed', async () => {
  const { env } = await setup();
  env.feeds.set(FEED, { status: 503 });
  for (let elapsed = 0; elapsed < FLAKY_NOTICE_MS - REFRESH_MS; elapsed += REFRESH_MS) await tick(env);
  assert.equal(env.mail.length, 0);
  await tick(env, 2 * REFRESH_MS);
  assert.equal(env.mail.length, 1);
  assert.match(env.mail[0].text, /hasn’t answered for several hours/);
  assert.match(env.mail[0].text, /usually fixes itself/);
});

test('MON-06: a flaky feed that comes back before 6 hours sends nothing', async () => {
  const { env } = await setup();
  env.feeds.set(FEED, { status: 503 });
  await tick(env);
  await tick(env);
  await tick(env);
  env.feeds.set(FEED, { body: goodFeed() });
  await tick(env);
  assert.equal(env.mail.length, 0);
});

test('MON-07: pasting a new link clears the problem without a "working again" email', async () => {
  const { env, cal, sid } = await setup();
  env.feeds.set(FEED, { status: 404 });
  await tick(env);
  await tick(env);
  assert.equal(env.mail.length, 1);
  const NEW = 'https://go.teamsnap.com/ical/u12-new.ics';
  env.feeds.set(NEW, { body: goodFeed() });
  assert.equal((await cal.client.put(`${cal.api}/sources/${sid}`, { url: NEW })).status, 200);
  assert.equal(await health(env, sid), null);
  await tick(env);
  await tick(env);
  assert.equal(env.mail.length, 1, 'no email for the replaced link');
});

test('MON-08: no email without a confirmed address, none on first import, none when mail is off', async () => {
  const { env } = await setup({ email: false });
  assert.equal(env.mail.length, 0);
  env.feeds.set(FEED, { status: 404 });
  await tick(env);
  await tick(env);
  assert.equal(env.mail.length, 0);

  const off = await setup({ email: false });
  delete off.env.RESEND_API_KEY;
  off.env.feeds.set(FEED, { status: 404 });
  await tick(off.env);
  const { notices } = await tick(off.env);
  assert.equal(notices.enabled, false);
  assert.equal(off.env.mail.length, 0);
});

test('MON-09: a failed send is retried on the next run', async () => {
  const { env } = await setup();
  env.feeds.set(FEED, { status: 404 });
  await tick(env);
  env.mailStatus = 500;
  const { notices } = await tick(env);
  assert.equal(notices.failed, 1);
  env.mailStatus = 200;
  await tick(env);
  assert.equal(env.mail.length, 1);
});

test('MON-10: a feed that suddenly has no upcoming events is tracked, not emailed', async () => {
  const { env, sid } = await setup();
  env.feeds.set(FEED, { body: icsFeed(['13', '14', '15', '16', '17', '18'].map((d) => game(`g${d}`, d))) });
  await tick(env);
  assert.equal((await health(env, sid)).last_event_count, 6);
  env.feeds.set(FEED, { body: icsFeed([]) });
  await tick(env);
  const h = await health(env, sid);
  assert.equal(h.last_event_count, 0);
  assert.equal(h.empty_since, env.clock);
  assert.equal(env.mail.length, 0);
});

test('MON-11: viewers get a quiet "last updated" line only after 24 hours without an update', async () => {
  const { env, cal } = await setup({ email: false });
  env.feeds.set(FEED, { status: 503 });
  const viewer = new Client(env);
  await tick(env);
  assert.equal((await viewer.get(cal.api)).json.sources[0].stale, false);
  env.clock += 24 * HOUR;
  const src = (await viewer.get(cal.api)).json.sources[0];
  assert.equal(src.stale, true);
  assert.equal(src.host, undefined);
});

test('MON-12: provider names in the email come from the feed host', () => {
  assert.equal(providerName('https://go.teamsnap.com/x.ics'), 'TeamSnap');
  assert.equal(providerName('https://api.gc.com/ics/x'), 'GameChanger');
  assert.equal(providerName('https://www.sportsengine.com/x.ics'), 'SportsEngine');
  assert.equal(providerName('https://notteamsnap.com.evil.org/x.ics'), '');
  assert.equal(providerName('not a url'), '');
});

// ---- /healthz/deep ----

test('MON-20: deep health is green on a quiet, healthy server', async () => {
  const { env } = await setup({ email: false });
  const state = { startedAt: env.clock, errors: new ErrorWindow(), lastFeedTickAt: env.clock, lastWeeklyEmail: null };
  const report = await deepHealth(env.DB, state, env.clock + MIN);
  assert.equal(report.ok, true, report.reasons.join('; '));
  assert.ok(!JSON.stringify(report).includes('teamsnap.com/ical'), 'no feed links');
});

test('MON-21: deep health fails on 5 server errors in 15 minutes, and recovers', async () => {
  const env = makeEnv();
  const errors = new ErrorWindow();
  const state = { startedAt: env.clock, errors, lastFeedTickAt: env.clock };
  for (let i = 0; i < 4; i++) errors.add(env.clock);
  assert.equal((await deepHealth(env.DB, state, env.clock)).ok, true);
  errors.add(env.clock);
  const bad = await deepHealth(env.DB, state, env.clock);
  assert.equal(bad.ok, false);
  assert.match(bad.reasons[0], /5 server errors/);
  assert.equal((await deepHealth(env.DB, { ...state, lastFeedTickAt: env.clock + 16 * MIN }, env.clock + 16 * MIN)).ok, true);
});

test('MON-22: deep health fails when the feed refresh stops finishing', async () => {
  const env = makeEnv();
  const state = { startedAt: env.clock, errors: new ErrorWindow(), lastFeedTickAt: null };
  assert.equal((await deepHealth(env.DB, state, env.clock + 10 * MIN)).ok, true, 'grace period after start');
  const late = await deepHealth(env.DB, state, env.clock + FEED_TICK_LATE_MS + MIN);
  assert.equal(late.ok, false);
  assert.match(late.reasons[0], /team feed refresh/);
});

test('MON-23: deep health fails when many feeds from one provider break at once, not for one link', async () => {
  const env = makeEnv();
  const cal = await createCalendar(env);
  const state = () => ({ startedAt: env.clock, errors: new ErrorWindow(), lastFeedTickAt: env.clock });
  const urls = [0, 1, 2, 3].map((i) => `https://go.teamsnap.com/ical/t${i}.ics`);
  for (const [i, url] of urls.entries()) {
    env.feeds.set(url, { body: goodFeed() });
    assert.equal((await cal.client.post(`${cal.api}/sources`, { kind: 'ical', name: `T${i}`, url })).status, 201);
  }
  env.feeds.set(urls[0], { status: 404 });
  env.clock += REFRESH_MS;
  await refreshAllDue(env.DB, env, env.clock);
  assert.equal((await deepHealth(env.DB, state(), env.clock)).ok, true, 'one broken link is not an outage');
  for (const url of urls) env.feeds.set(url, { status: 502 });
  env.clock += REFRESH_MS;
  await refreshAllDue(env.DB, env, env.clock);
  const bad = await deepHealth(env.DB, state(), env.clock);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.checks.providersFailing, ['go.teamsnap.com']);
  assert.match(bad.reasons[0], /4 of 4 feeds from go\.teamsnap\.com/);
});

test('MON-24: deep health fails when over 5% of the last weekly email run failed', async () => {
  const env = makeEnv();
  const base = { startedAt: env.clock, errors: new ErrorWindow(), lastFeedTickAt: env.clock };
  assert.equal((await deepHealth(env.DB, { ...base, lastWeeklyEmail: { sent: 95, failed: 5 } }, env.clock)).ok, true);
  const bad = await deepHealth(env.DB, { ...base, lastWeeklyEmail: { sent: 90, failed: 10 } }, env.clock);
  assert.equal(bad.ok, false);
  assert.match(bad.reasons[0], /10 of 100 weekly emails/);
});

// ---- Resend webhook ----

const SECRET = 'whsec_' + Buffer.from('test-signing-secret-0123456789').toString('base64');

async function postEvent(env, event, { id = 'msg_' + Math.random().toString(36).slice(2), secret = SECRET, at = env.clock } = {}) {
  const body = JSON.stringify(event);
  const ts = String(Math.floor(at / 1000));
  const sig = await svixSignature(secret, id, ts, body);
  const { handleRequest } = await import('../src/app.js');
  const res = await handleRequest(new Request(`${ORIGIN}/api/mail/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` },
    body,
  }), env, {});
  return { status: res.status, json: await res.json() };
}

const bounce = (to, type = 'Permanent') => ({ type: 'email.bounced', data: { to: [to], bounce: { type } } });

test('MON-30: the webhook is off without a secret and refuses bad or old signatures', async () => {
  const env = makeEnv();
  assert.equal((await postEvent(env, bounce('a@example.org'))).status, 404);
  env.RESEND_WEBHOOK_SECRET = SECRET;
  const otherSecret = 'whsec_' + Buffer.from('another-secret-entirely-000000').toString('base64');
  assert.equal((await postEvent(env, bounce('a@example.org'), { secret: otherSecret })).status, 401);
  assert.equal((await postEvent(env, bounce('a@example.org'), { at: env.clock - 10 * MIN })).status, 401);
  assert.equal((await postEvent(env, bounce('a@example.org'))).status, 200);
});

test('MON-31: a hard bounce or complaint stops all mail to that address', async () => {
  const { env, cal } = await setup();
  env.RESEND_WEBHOOK_SECRET = SECRET;
  await env.DB.prepare(
    "INSERT INTO email_subs (id, cal_id, email, status, unsub_token, created_at) VALUES ('sub_x', (SELECT id FROM calendars LIMIT 1), 'mom@example.org', 'active', 'tok_tok_tok_tok_tok', 0)",
  ).run();
  assert.equal((await postEvent(env, bounce('Mom@Example.org'))).status, 200);
  assert.equal((await env.DB.prepare('SELECT status FROM link_emails').first()).status, 'bounced');
  assert.equal((await env.DB.prepare('SELECT status FROM email_subs').first()).status, 'bounced');
  assert.ok(await env.DB.prepare("SELECT 1 FROM mail_suppressions WHERE email = 'mom@example.org'").first());
  // Nothing more is sent there, not even a new confirmation.
  const res = await cal.client.put(`${cal.api}/link-email`, { email: 'mom@example.org' });
  assert.equal(res.status, 502);
  assert.equal(env.mail.length, 0);

  assert.equal((await postEvent(env, { type: 'email.complained', data: { to: ['dad@example.org'] } })).status, 200);
  assert.equal((await env.DB.prepare("SELECT reason FROM mail_suppressions WHERE email = 'dad@example.org'").first()).reason, 'complained');
});

test('MON-32: a soft bounce is counted apart and stops nothing; retries count once', async () => {
  const env = makeEnv({ RESEND_WEBHOOK_SECRET: SECRET });
  await postEvent(env, bounce('a@example.org', 'Temporary'));
  assert.equal(await env.DB.prepare('SELECT 1 FROM mail_suppressions').first(), null);
  await postEvent(env, { type: 'email.delivered', data: { to: ['b@example.org'] } }, { id: 'msg_same' });
  const dup = await postEvent(env, { type: 'email.delivered', data: { to: ['b@example.org'] } }, { id: 'msg_same' });
  assert.equal(dup.json.duplicate, true);
  const rows = (await env.DB.prepare('SELECT kind, COUNT(*) AS n FROM mail_events GROUP BY kind ORDER BY kind').all()).results;
  assert.deepEqual(rows.map((r) => [r.kind, r.n]), [['delivered', 1], ['soft_bounced', 1]]);
  assert.equal((await postEvent(env, { type: 'email.opened', data: {} })).json.ignored, true);
});

test('MON-33: deep health fails on a 7-day bounce rate over 4% once there is enough mail to judge', async () => {
  const env = makeEnv({ RESEND_WEBHOOK_SECRET: SECRET });
  const state = { startedAt: env.clock, errors: new ErrorWindow(), lastFeedTickAt: env.clock };
  for (let i = 0; i < 2; i++) await postEvent(env, bounce(`x${i}@example.org`));
  assert.equal((await deepHealth(env.DB, state, env.clock)).ok, true, 'too few emails to judge');
  for (let i = 0; i < 30; i++) await postEvent(env, { type: 'email.delivered', data: { to: [`ok${i}@example.org`] } });
  const bad = await deepHealth(env.DB, state, env.clock);
  assert.equal(bad.ok, false);
  assert.match(bad.reasons.join(' '), /bounce rate 6\.3%/);
  assert.ok(!JSON.stringify(bad).includes('@'), 'no addresses in the report');
});
