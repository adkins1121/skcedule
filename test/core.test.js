import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, Client, createCalendar, parseFeed, T0, ORIGIN } from './helpers.js';
import { zonedToUtc, localDate, localTime } from '../src/time.js';
import { expandRepeat } from '../src/repeat.js';

const game = (over = {}) => ({
  title: 'Game vs Tigers', child: 'Ava', type: 'basketball', date: '2026-12-12', start: '16:30', end: '17:30',
  venue: 'Lincoln Gym', address: '12 Main St, Springfield', notes: 'Wear the gold jersey', ...over,
});

test('time zones: wall-clock conversion handles DST on both sides', () => {
  const winter = zonedToUtc(2026, 12, 12, 16, 30, 'America/New_York');
  assert.equal(new Date(winter).toISOString(), '2026-12-12T21:30:00.000Z');
  const summer = zonedToUtc(2026, 7, 4, 9, 0, 'America/New_York');
  assert.equal(new Date(summer).toISOString(), '2026-07-04T13:00:00.000Z');
  assert.equal(localDate(winter, 'America/Los_Angeles'), '2026-12-12');
  assert.equal(localTime(winter, 'America/Los_Angeles'), '13:30');
});

test('CAL-01: create a calendar; the response has a viewing key and recovery code but no editing secret', async () => {
  const env = makeEnv();
  const { client, key, recoveryCode, api } = await createCalendar(env);
  assert.match(key, /^[A-Za-z0-9_-]{20,}$/);
  assert.match(recoveryCode, /^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/);
  const cookie = client.cookies[0];
  assert.match(cookie.raw, /HttpOnly/);
  assert.match(cookie.raw, /Secure/);
  assert.match(cookie.raw, /SameSite=Strict/);
  assert.match(cookie.raw, /Max-Age=2592000/);
  assert.equal(cookie.path, `/api/c/${key}`);
  const view = await client.get(api);
  assert.equal(view.json.editing, true);
  assert.equal(view.json.calendar.name, 'Miller family');
  assert.deepEqual(view.json.calendar.kids, ['Ava', 'Ben']);
});

test('CAL-01: renaming and changing kids/time zone keeps the viewing link and feed valid', async () => {
  const env = makeEnv();
  const { client, key, api } = await createCalendar(env);
  await client.post(`${api}/events`, game());
  const res = await client.patch(api, { name: 'The Millers', kids: 'Ava, Ben, Cy', tz: 'America/Chicago' });
  assert.equal(res.status, 200);
  const viewer = new Client(env);
  const view = await viewer.get(api);
  assert.equal(view.status, 200);
  assert.equal(view.json.calendar.name, 'The Millers');
  assert.deepEqual(view.json.calendar.kids, ['Ava', 'Ben', 'Cy']);
  // Manually entered events keep their entered clock time in the new zone.
  assert.equal(new Date(view.json.events[0].start).toISOString(), '2026-12-12T22:30:00.000Z');
  assert.equal((await viewer.get(`/feed/${key}.ics`)).status, 200);
});

test('SEC-01: viewers cannot change anything; every mutation is checked on the server', async () => {
  const env = makeEnv();
  const { client, api } = await createCalendar(env);
  const created = await client.post(`${api}/events`, game());
  const id = created.json.ids[0];
  const viewer = new Client(env);
  const attempts = [
    ['POST', `${api}/events`, game()],
    ['PUT', `${api}/events/${id}`, game({ title: 'Hacked' })],
    ['POST', `${api}/events/${id}/cancel`, {}],
    ['DELETE', `${api}/events/${id}`],
    ['PATCH', api, { name: 'Hacked', tz: 'UTC' }],
    ['POST', `${api}/sources`, { kind: 'ical', name: 'x', url: 'https://feeds.teamapp.com/a.ics' }],
    ['POST', `${api}/password`, { currentPassword: 'x', newPassword: 'whatever-123' }],
    ['POST', `${api}/recovery-code`, { password: 'x' }],
  ];
  for (const [method, path, body] of attempts) {
    const res = await viewer.request(method, path, body);
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.equal(res.json.needsUnlock, true);
  }
  const view = await viewer.get(api);
  assert.equal(view.json.editing, false);
  assert.equal(view.json.events[0].title, 'Game vs Tigers');
  assert.equal(view.json.hasRecoveryCode, undefined);
  // A session for one calendar does not unlock another.
  const other = await createCalendar(env, { name: 'Other' });
  const cross = await handleWithCookie(env, other.client.cookies[0], 'POST', `${api}/events`, game());
  assert.equal(cross.status, 401);
});

async function handleWithCookie(env, cookie, method, path, body) {
  const c = new Client(env);
  c.cookies = [{ ...cookie, path: '/' }];
  return c.request(method, path, body);
}

test('SEC-01: cross-site writes are rejected and public responses hold no secrets', async () => {
  const env = makeEnv();
  const { client, api } = await createCalendar(env);
  const res = await client.request('POST', `${api}/events`, game(), { origin: 'https://evil.example' });
  assert.equal(res.status, 403);
  const text = (await new Client(env).get(api)).text;
  for (const secret of ['pw_hash', 'pw_salt', 'recovery', 'view_key', 'url']) {
    assert.ok(!text.includes(`"${secret}`), `public response leaks ${secret}`);
  }
});

test('SEC-01: unlock with the password, lock again, and rate-limit wrong guesses per calendar and IP', async () => {
  const env = makeEnv();
  const { api } = await createCalendar(env);
  const device = new Client(env, { ip: '198.51.100.7' });
  assert.equal((await device.post(`${api}/unlock`, { password: 'wrong-password' })).status, 401);
  assert.equal((await device.post(`${api}/unlock`, { password: 'go-tigers-2026' })).status, 200);
  assert.equal((await device.post(`${api}/events`, game())).status, 201);
  assert.equal((await device.post(`${api}/lock`)).status, 200);
  assert.equal((await device.post(`${api}/events`, game())).status, 401);

  const attacker = new Client(env, { ip: '198.51.100.99' });
  for (let i = 0; i < 8; i++) assert.equal((await attacker.post(`${api}/unlock`, { password: 'guess-' + i })).status, 401);
  const blocked = await attacker.post(`${api}/unlock`, { password: 'go-tigers-2026' });
  assert.equal(blocked.status, 429);
  // Another device is unaffected, and the block lifts after the window.
  assert.equal((await new Client(env, { ip: '198.51.100.8' }).post(`${api}/unlock`, { password: 'go-tigers-2026' })).status, 200);
  env.clock += 16 * 60 * 1000;
  assert.equal((await attacker.post(`${api}/unlock`, { password: 'go-tigers-2026' })).status, 200);
});

test('SEC-02: recovery resets the password, consumes the code, revokes old sessions and keeps viewing links', async () => {
  const env = makeEnv();
  const { client: oldDevice, key, recoveryCode, api } = await createCalendar(env);
  await oldDevice.post(`${api}/events`, game());
  const stored = await env.DB.prepare('SELECT recovery_hash, pw_hash FROM calendars').first();
  assert.ok(!JSON.stringify(stored).includes(recoveryCode.replace(/-/g, '')), 'only a hash is stored');

  const phone = new Client(env);
  const bad = await phone.post(`${api}/recover`, { code: 'AAAAA-AAAAA-AAAAA-AAAAA', newPassword: 'new-password-1' });
  assert.equal(bad.status, 401);
  const ok = await phone.post(`${api}/recover`, { code: recoveryCode.toLowerCase(), newPassword: 'new-password-1' });
  assert.equal(ok.status, 200);
  assert.notEqual(ok.json.recoveryCode, recoveryCode);

  assert.equal((await oldDevice.post(`${api}/events`, game())).status, 401, 'old session revoked');
  assert.equal((await phone.post(`${api}/events`, game({ title: 'After reset' }))).status, 201);
  const reuse = await new Client(env).post(`${api}/recover`, { code: recoveryCode, newPassword: 'another-pass-2' });
  assert.equal(reuse.status, 401, 'used code no longer works');
  assert.equal((await new Client(env).post(`${api}/unlock`, { password: 'go-tigers-2026' })).status, 401);
  assert.equal((await new Client(env).post(`${api}/unlock`, { password: 'new-password-1' })).status, 200);
  assert.equal((await new Client(env).get(api)).status, 200);
  assert.equal((await new Client(env).get(`/feed/${key}.ics`)).status, 200);
});

test('SEC-02: replacing the recovery code needs the current password; older calendars can create one', async () => {
  const env = makeEnv();
  const { client, recoveryCode, api } = await createCalendar(env);
  assert.equal((await client.post(`${api}/recovery-code`, { password: 'nope-nope-nope' })).status, 401);
  const replaced = await client.post(`${api}/recovery-code`, { password: 'go-tigers-2026' });
  assert.equal(replaced.status, 200);
  const old = await new Client(env).post(`${api}/recover`, { code: recoveryCode, newPassword: 'new-password-1' });
  assert.equal(old.status, 401);

  // A calendar from before recovery support has no code until one is created in Password settings.
  await env.DB.prepare('UPDATE calendars SET recovery_hash = NULL').run();
  assert.equal((await client.get(api)).json.hasRecoveryCode, false);
  const none = await new Client(env, { ip: '198.51.100.1' }).post(`${api}/recover`, { code: replaced.json.recoveryCode, newPassword: 'new-password-1' });
  assert.equal(none.status, 401);
  assert.match(none.json.error, /doesn’t have a recovery code yet/);
  const made = await client.post(`${api}/recovery-code`, { password: 'go-tigers-2026' });
  assert.equal((await client.get(api)).json.hasRecoveryCode, true);
  const works = await new Client(env, { ip: '198.51.100.2' }).post(`${api}/recover`, { code: made.json.recoveryCode, newPassword: 'new-password-1' });
  assert.equal(works.status, 200);
});

test('SEC: changing the password signs out other devices; weak passwords are refused', async () => {
  const env = makeEnv();
  const { client, api } = await createCalendar(env);
  const second = new Client(env);
  await second.post(`${api}/unlock`, { password: 'go-tigers-2026' });
  assert.equal((await client.post(`${api}/password`, { currentPassword: 'go-tigers-2026', newPassword: 'short' })).status, 400);
  assert.equal((await client.post(`${api}/password`, { currentPassword: 'go-tigers-2026', newPassword: 'gold-and-navy' })).status, 200);
  assert.equal((await second.post(`${api}/events`, game())).status, 401);
  assert.equal((await client.post(`${api}/events`, game())).status, 201);
  const weak = await new Client(env).post('/api/calendars', { name: 'X', tz: 'UTC', password: '123' });
  assert.equal(weak.status, 400);
});

test('EVT-01/02/03: events keep identity through edits; cancellations and directions reach the feed', async () => {
  const env = makeEnv();
  const { client, key, api } = await createCalendar(env);
  const id = (await client.post(`${api}/events`, game())).json.ids[0];
  let feed = parseFeed((await client.get(`/feed/${key}.ics`)).text).filter((e) => !e['X-SKEDULE-PLAN']);
  assert.equal(feed.length, 1);
  const uid = feed[0].UID;
  assert.equal(feed[0].SUMMARY, '🏀 Game vs Tigers (Ava)');
  assert.equal(feed[0].DTSTART, '20261212T213000Z');
  assert.equal(feed[0].DTEND, '20261212T223000Z');
  assert.equal(feed[0].LOCATION, 'Lincoln Gym\\, 12 Main St\\, Springfield');
  assert.match(feed[0].DESCRIPTION, /Directions: https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=Lincoln%20Gym/);
  assert.equal(feed[0].SEQUENCE, '0');

  assert.equal((await client.put(`${api}/events/${id}`, game({ title: 'Game vs Lions', type: 'lacrosse', start: '18:00', end: '19:00' }))).status, 200);
  feed = parseFeed((await client.get(`/feed/${key}.ics`)).text).filter((e) => !e['X-SKEDULE-PLAN']);
  assert.equal(feed[0].UID, uid, 'same identity after an edit');
  assert.equal(feed[0].SUMMARY, '🥍 Game vs Lions (Ava)');
  assert.equal(feed[0].SEQUENCE, '1');

  assert.equal((await client.post(`${api}/events/${id}/cancel`, {})).status, 200);
  feed = parseFeed((await client.get(`/feed/${key}.ics`)).text).filter((e) => !e['X-SKEDULE-PLAN']);
  assert.equal(feed[0].STATUS, 'CANCELLED');
  assert.match(feed[0].SUMMARY, /^CANCELLED: /);
  assert.equal(feed[0].alarms, 0);
  const view = await new Client(env).get(api);
  assert.equal(view.json.events[0].cancelled, true);

  for (const [type, emoji] of [['basketball', '🏀'], ['soccer', '⚽'], ['lacrosse', '🥍'], ['volleyball', '🏐']]) {
    await client.post(`${api}/events`, game({ title: `T-${type}`, type, date: '2026-12-20' }));
    const all = parseFeed((await client.get(`/feed/${key}.ics`)).text);
    assert.ok(all.some((e) => e.SUMMARY === `${emoji} T-${type} (Ava)`), type);
  }
});

test('EVT-01: validation gives actionable errors', async () => {
  const env = makeEnv();
  const { client, api } = await createCalendar(env);
  const cases = [
    [game({ title: '  ' }), /title/],
    [game({ date: '2026-02-30' }), /date/],
    [game({ start: '' }), /start time/],
    [game({ end: '16:00' }), /later than the start time/],
  ];
  for (const [body, pattern] of cases) {
    const res = await client.post(`${api}/events`, body);
    assert.equal(res.status, 400);
    assert.match(res.json.error, pattern);
  }
  assert.equal((await client.get(api)).json.events.length, 0);
});

test('REP-01: weekly count up to 52', async () => {
  const env = makeEnv();
  const { client, api } = await createCalendar(env);
  const res = await client.post(`${api}/events`, game({ repeat: { mode: 'weekly', count: 4 } }));
  assert.equal(res.json.created, 4);
  const dates = (await client.get(api)).json.events.map((e) => e.date);
  assert.deepEqual(dates, ['2026-12-12', '2026-12-19', '2026-12-26', '2027-01-02']);
  assert.equal(expandRepeat('2026-12-12', { mode: 'weekly', count: 52 }).length, 52);
  const over = await client.post(`${api}/events`, game({ repeat: { mode: 'weekly', count: 53 } }));
  assert.equal(over.status, 400);
  assert.match(over.json.error, /52/);
});

test('REP-01: selected weekdays through an end date, with limits and clear errors', async () => {
  const env = makeEnv();
  const { client, api } = await createCalendar(env);
  // Mondays and Wednesdays from Mon Dec 14 through Wed Dec 30.
  const res = await client.post(`${api}/events`, game({
    title: 'Practice', type: 'practice', date: '2026-12-14', repeat: { mode: 'days', weekdays: [1, 3], until: '2026-12-30' },
  }));
  assert.equal(res.json.created, 6);
  const dates = (await client.get(api)).json.events.map((e) => e.date);
  assert.deepEqual(dates, ['2026-12-14', '2026-12-16', '2026-12-21', '2026-12-23', '2026-12-28', '2026-12-30']);

  const err = (repeat) => {
    try { expandRepeat('2026-12-14', repeat); } catch (e) { return e.message; }
    return null;
  };
  assert.match(err({ mode: 'days', weekdays: [], until: '2026-12-30' }), /at least one day/);
  assert.match(err({ mode: 'days', weekdays: [1], until: '2026-12-01' }), /before the first event/);
  assert.match(err({ mode: 'days', weekdays: [1], until: '2028-01-15' }), /within one year/);
  assert.match(err({ mode: 'days', weekdays: [6], until: '2026-12-18' }), /None of the chosen days/);
  assert.match(err({ mode: 'days', weekdays: [1, 2, 3, 4, 5], until: '2027-06-30' }), /limit is 96/);
  assert.equal(expandRepeat('2026-12-14', { mode: 'days', weekdays: [1, 3], until: '2027-11-10' }).length, 96);
  const tooMany = await client.post(`${api}/events`, game({ date: '2026-12-14', repeat: { mode: 'days', weekdays: [0, 1, 2, 3, 4, 5, 6], until: '2027-06-01' } }));
  assert.equal(tooMany.status, 400);
  assert.equal((await client.get(api)).json.events.length, 6, 'nothing saved from the rejected request');
});

test('SUB-02: default feed has one-hour alarms and Sunday 6 PM plans; the plain feed has neither', async () => {
  const env = makeEnv();
  const { client, key, api } = await createCalendar(env);
  await client.post(`${api}/events`, game());
  const full = parseFeed((await client.get(`/feed/${key}.ics`)).text);
  const event = full.find((e) => !e['X-SKEDULE-PLAN']);
  assert.equal(event.alarms, 1);
  assert.ok(event._lines.includes('TRIGGER:-PT1H'));
  const plans = full.filter((e) => e['X-SKEDULE-PLAN']);
  assert.equal(plans.length, 14);
  // Sunday Dec 6 2026, 6:00 PM Eastern = 23:00 UTC; then one per successive week.
  assert.equal(plans[0].DTSTART, '20261206T230000Z');
  assert.equal(plans[1].DTSTART, '20261213T230000Z');
  assert.equal(new Set(plans.map((p) => p.UID)).size, 14);
  for (const p of plans) {
    assert.equal(new Date(Date.UTC(+p.DTSTART.slice(0, 4), +p.DTSTART.slice(4, 6) - 1, +p.DTSTART.slice(6, 8))).getUTCDay(), 0);
    assert.equal(p.alarms, 1);
  }
  assert.match(plans[0].DESCRIPTION, /4:30 PM – 5:30 PM 🏀 Game vs Tigers \(Ava\) — Lincoln Gym/);
  assert.match(plans[0].DESCRIPTION, /Directions: https:/);

  const plainRes = await client.get(`/feed/${key}.ics?plain=1`);
  const plain = parseFeed(plainRes.text);
  assert.equal(plain.length, 1);
  assert.equal(plain[0].alarms, 0);
  assert.match(plainRes.headers.get('content-type'), /text\/calendar/);
  const dl = await client.get(`/feed/${key}.ics?download=1`);
  assert.match(dl.headers.get('content-disposition'), /attachment; filename="Miller-family\.ics"/);
  assert.equal((await client.get('/feed/not-a-real-key-000000000.ics')).status, 404);
});

test('SUB-02: plan time follows the calendar time zone', async () => {
  const env = makeEnv();
  const { client, key } = await createCalendar(env, { tz: 'America/Los_Angeles' });
  const plans = parseFeed((await client.get(`/feed/${key}.ics`)).text).filter((e) => e['X-SKEDULE-PLAN']);
  assert.equal(plans[0].DTSTART, '20261207T020000Z'); // Sun Dec 6, 6 PM Pacific
});

test('feed lines are folded to 75 octets and long unicode text survives', async () => {
  const env = makeEnv();
  const { client, key, api } = await createCalendar(env);
  const notes = 'Bring snacks 🍊 and water. '.repeat(20).trim();
  await client.post(`${api}/events`, game({ notes }));
  const text = (await client.get(`/feed/${key}.ics`)).text;
  for (const line of text.split('\r\n')) assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `line too long: ${line}`);
  const event = parseFeed(text).find((e) => !e['X-SKEDULE-PLAN']);
  assert.ok(event.DESCRIPTION.replace(/\\n/g, '\n').replace(/\\,/g, ',').includes(notes));
});

test('PWA-01: calendar pages get a calendar-specific manifest that launches with only the viewing key', async () => {
  const env = makeEnv();
  const { client, key, api } = await createCalendar(env);
  const page = await client.get(`/c/${key}`);
  assert.match(page.text, new RegExp(`href="/api/c/${key}/manifest.webmanifest"`));
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  const manifest = JSON.parse((await new Client(env).get(`${api}/manifest.webmanifest`)).text);
  assert.equal(manifest.start_url, `/c/${key}`);
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.short_name, 'skcedule');
  assert.ok(manifest.icons.some((i) => i.sizes === '192x192'));
  assert.ok(manifest.icons.some((i) => i.sizes === '512x512'));
  assert.ok(!JSON.stringify(manifest).includes('sk_edit'));
});

test('unknown calendars and routes fail clearly', async () => {
  const env = makeEnv();
  const c = new Client(env);
  const missing = await c.get('/api/c/AAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(missing.status, 404);
  assert.match(missing.json.error, /isn’t valid/);
  assert.equal((await c.get('/api/nope')).status, 404);
  assert.equal((await c.request('POST', '/api/calendars', undefined)).status, 415);
  assert.ok(T0 && ORIGIN);
});
