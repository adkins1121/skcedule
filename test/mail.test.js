import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, Client, createCalendar, ORIGIN } from './helpers.js';
import { runWeeklyEmail } from '../src/mail.js';

const withSender = (env) => Object.assign(env, { RESEND_API_KEY: 're_test', MAIL_FROM: 'skedule <plan@example.org>' });
const tokenFrom = (message) => /[?&]t=([A-Za-z0-9_-]+)/.exec(message.text)[1];

async function subscribe(env, api, email) {
  const c = new Client(env);
  const res = await c.post(`${api}/email`, { email, consent: true });
  assert.equal(res.status, 200, res.text);
  const token = tokenFrom(env.mail.at(-1));
  assert.equal((await c.post('/api/email/confirm', { token })).status, 200);
}

test('MAIL-01: weekly email is unavailable until a sender is configured', async () => {
  const env = makeEnv();
  const { api } = await createCalendar(env);
  assert.equal((await new Client(env).get(api)).json.emailEnabled, false);
  const res = await new Client(env).post(`${api}/email`, { email: 'gran@example.org', consent: true });
  assert.equal(res.status, 503);
  const run = await runWeeklyEmail(env, env.clock, ORIGIN);
  assert.equal(run.enabled, false);
  assert.equal(env.mail.length, 0);
});

test('MAIL-01: explicit opt-in and confirmed ownership are required before anything is delivered', async () => {
  const env = withSender(makeEnv());
  const { api } = await createCalendar(env);
  const c = new Client(env);
  env.clock = Date.UTC(2026, 11, 13, 22, 0); // Sunday, an hour before the plan is due
  assert.equal((await c.get(api)).json.emailEnabled, true);
  assert.equal((await c.post(`${api}/email`, { email: 'gran@example.org' })).status, 400, 'no consent box');
  assert.equal((await c.post(`${api}/email`, { email: 'not-an-email', consent: true })).status, 400);
  assert.equal((await c.post(`${api}/email`, { email: 'Gran@Example.org', consent: true })).status, 200);
  assert.equal(env.mail.length, 1);
  assert.deepEqual(env.mail[0].to, ['gran@example.org']);
  const token = tokenFrom(env.mail[0]);

  // Pending addresses get nothing, even when a plan is due.
  env.clock = Date.UTC(2026, 11, 13, 23, 5);
  assert.equal((await runWeeklyEmail(env, env.clock, ORIGIN)).sent, 0);

  const info = await c.get(`/api/email/confirm?t=${token}`);
  assert.equal(info.json.calendarName, 'Miller family');
  assert.match(info.json.email, /^gr•+@example\.org$/);
  assert.equal((await c.post('/api/email/confirm', { token })).status, 200);
  assert.equal((await c.post('/api/email/confirm', { token })).status, 410, 'link is single-use');
  const view = (await c.get(api)).text;
  assert.ok(!view.includes('example.org'), 'subscriber addresses never appear in calendar responses');
});

test('MAIL-01: confirmation links expire after 24 hours', async () => {
  const env = withSender(makeEnv());
  const { api } = await createCalendar(env);
  const c = new Client(env);
  await c.post(`${api}/email`, { email: 'gran@example.org', consent: true });
  const token = tokenFrom(env.mail[0]);
  env.clock += 24 * 3600 * 1000 + 1000;
  assert.equal((await c.post('/api/email/confirm', { token })).status, 410);
  // Asking again issues a fresh link without creating a second subscription.
  await c.post(`${api}/email`, { email: 'gran@example.org', consent: true });
  assert.equal((await c.post('/api/email/confirm', { token: tokenFrom(env.mail.at(-1)) })).status, 200);
  const rows = (await env.DB.prepare('SELECT * FROM email_subs').all()).results;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'active');
});

test('MAIL-02: one recipient per message, once per week, idempotent, retried after provider failure', async () => {
  const env = withSender(makeEnv());
  const { client, api } = await createCalendar(env);
  await client.post(`${api}/events`, { title: 'Game vs Tigers', child: 'Ava', type: 'basketball', date: '2026-12-15', start: '16:30', end: '17:30', venue: 'Lincoln Gym' });
  await subscribe(env, api, 'gran@example.org');
  await subscribe(env, api, 'gramps@example.org');
  const sentBefore = env.mail.length;
  const again = await new Client(env).post(`${api}/email`, { email: 'gran@example.org', consent: true });
  assert.equal(again.status, 200, 'same answer whether or not the address is subscribed');
  assert.equal(env.mail.length, sentBefore, 'an active address is not emailed again');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM email_subs').first()).n, 2);
  env.mail.length = 0;

  // Sunday Dec 13 at 5:30 PM Eastern: this week's plan is not due yet, and last week's is too old.
  env.clock = Date.UTC(2026, 11, 13, 22, 30);
  assert.equal((await runWeeklyEmail(env, env.clock, ORIGIN)).sent, 0);

  // 6:05 PM: due. The provider is down — nothing is marked as delivered.
  env.clock = Date.UTC(2026, 11, 13, 23, 5);
  env.mailStatus = 500;
  let run = await runWeeklyEmail(env, env.clock, ORIGIN);
  assert.deepEqual([run.sent, run.failed], [0, 2]);

  // Next run succeeds.
  env.mailStatus = 200;
  env.clock += 3600 * 1000;
  run = await runWeeklyEmail(env, env.clock, ORIGIN);
  assert.equal(run.sent, 2);
  assert.equal(env.mail.length, 2);
  for (const m of env.mail) {
    assert.equal(m.to.length, 1);
    assert.match(m.subject, /Miller family — Weekly plan: Dec 14 – Dec 20/);
    assert.match(m.text, /4:30 PM – 5:30 PM 🏀 Game vs Tigers \(Ava\) — Lincoln Gym/);
    assert.match(m.text, /Unsubscribe: https:\/\/skedule\.test\/email\/unsubscribe\?t=/);
    assert.match(m.text, /Times are [A-Z][a-z]+ Time\./);
    assert.match(m.html, /Times are [A-Z][a-z]+ Time/);
    assert.match(m.html, /Directions/);
    assert.match(m.idempotencyKey, /^plan-sub_[a-z0-9]+-2026-12-13$/);
    assert.match(m.headers['List-Unsubscribe'], /unsubscribe/);
    assert.match(m.text, /Questions\? Easy answers: https:\/\/skedule\.test\/help/);
    assert.match(m.html, /href="https:\/\/skedule\.test\/help"/);
  }
  assert.equal(new Set(env.mail.map((m) => m.idempotencyKey)).size, 2);

  // Later runs in the same week send nothing more.
  env.clock += 3600 * 1000;
  assert.equal((await runWeeklyEmail(env, env.clock, ORIGIN)).sent, 0);
  assert.equal(env.mail.length, 2);
  // The following Sunday a new plan goes out.
  env.clock = Date.UTC(2026, 11, 20, 23, 5);
  assert.equal((await runWeeklyEmail(env, env.clock, ORIGIN)).sent, 2);
});

test('MAIL-02: unsubscribe asks for confirmation, removes only the email, and leaves the calendar feed alone', async () => {
  const env = withSender(makeEnv());
  const { key, api } = await createCalendar(env);
  await subscribe(env, api, 'gran@example.org');
  env.clock = Date.UTC(2026, 11, 13, 23, 5);
  await runWeeklyEmail(env, env.clock, ORIGIN);
  const token = /unsubscribe\?t=([A-Za-z0-9_-]+)/.exec(env.mail.at(-1).text)[1];
  const c = new Client(env);
  // Opening the link only describes it; nothing is removed until the person confirms.
  const info = await c.get(`/api/email/unsubscribe?t=${token}`);
  assert.equal(info.json.calendarName, 'Miller family');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM email_subs').first()).n, 1);
  assert.equal((await c.post('/api/email/unsubscribe', { token })).status, 200);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM email_subs').first()).n, 0);
  assert.equal((await c.post('/api/email/unsubscribe', { token })).status, 410);
  assert.equal((await c.get(`/feed/${key}.ics`)).status, 200);
  env.clock = Date.UTC(2026, 11, 20, 23, 5);
  assert.equal((await runWeeklyEmail(env, env.clock, ORIGIN)).sent, 0);
});
