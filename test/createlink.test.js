import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, Client, createCalendar, icsFeed, ORIGIN } from './helpers.js';

const FEED = 'https://feeds.teamapp.com/u12/schedule.ics';
const teamFeed = () => icsFeed([
  ['UID:g1@team', 'SUMMARY:Soccer vs Comets', 'DTSTART;TZID=America/New_York:20261213T100000', 'DTEND;TZID=America/New_York:20261213T113000'],
  ['UID:g2@team', 'SUMMARY:Team practice', 'DTSTART:20261215T220000Z', 'DTEND:20261215T230000Z'],
]).replace('X-WR-CALNAME:Team', 'X-WR-CALNAME:U12 Tigers');
const NEW = { name: 'Miller family', tz: 'America/New_York', password: 'go-tigers-2026' };
const calendars = async (env) => (await env.DB.prepare('SELECT COUNT(*) AS n FROM calendars').first()).n;

test('LINK-01: a pasted team link is previewed with its name and event count before anything is created', async () => {
  const env = makeEnv();
  env.feeds.set(FEED, { body: teamFeed() });
  const res = await new Client(env).post('/api/link-preview', { link: FEED.replace('https://', 'webcal://'), tz: 'America/New_York' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { kind: 'ical', name: 'U12 Tigers', events: 2 });
  assert.equal(await calendars(env), 0);
});

test('LINK-01: create with a link makes the calendar with the team feed already connected', async () => {
  const env = makeEnv();
  env.feeds.set(FEED, { body: teamFeed() });
  const client = new Client(env);
  const res = await client.post('/api/calendars', { ...NEW, link: FEED });
  assert.equal(res.status, 201);
  assert.deepEqual(res.json.connected, { kind: 'ical', name: 'U12 Tigers', imported: 2 });
  assert.match(res.json.recoveryCode, /^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/);
  const view = (await client.get(`/api/c/${res.json.key}`)).json;
  assert.equal(view.editing, true);
  assert.equal(view.events.length, 2);
  assert.equal(view.sources.length, 1);
  assert.equal(view.sources[0].name, 'U12 Tigers');
  assert.equal(view.sources[0].status, 'ok');
  // A feed with no name of its own takes the calendar's name.
  env.feeds.set('https://feeds.teamapp.com/plain.ics', { body: teamFeed().replace('X-WR-CALNAME:U12 Tigers\r\n', '') });
  const plain = await new Client(env).post('/api/calendars', { ...NEW, link: 'https://feeds.teamapp.com/plain.ics' });
  assert.equal(plain.json.connected.name, 'Miller family');
});

test('LINK-01: a bad link creates nothing, and the reason is clear', async () => {
  const env = makeEnv();
  env.feeds.set('https://feeds.teamapp.com/page', { body: '<html>Sign in</html>' });
  env.hosts.set('intranet.teamapp.com', ['10.0.0.8']);
  const client = new Client(env);
  const cases = [
    ['https://feeds.teamapp.com/page', /didn’t return a calendar/],
    ['https://intranet.teamapp.com/a.ics', /public calendar link/],
    ['http://feeds.teamapp.com/a.ics', /https:\/\/ or webcal:\/\//],
    ['https://feeds.teamapp.com/missing.ics', /wasn’t found/],
    ['not a link at all', /web link/],
  ];
  for (const [link, pattern] of cases) {
    for (const res of [await client.post('/api/link-preview', { link }), await client.post('/api/calendars', { ...NEW, link })]) {
      assert.ok(res.status >= 400, link);
      assert.match(res.json.error, pattern, link);
    }
  }
  assert.match((await client.post('/api/link-preview', { link: '' })).json.error, /Paste the calendar/);
  assert.equal(await calendars(env), 0);
  // A wrong password is caught before the link is fetched.
  env.feeds.set(FEED, { body: teamFeed() });
  env.fetchLog.length = 0;
  assert.equal((await client.post('/api/calendars', { ...NEW, password: 'short', link: FEED })).status, 400);
  assert.equal(env.fetchLog.length, 0);
});

test('LINK-01: a skcedule viewing link creates a combined calendar and is never fetched over the network', async () => {
  const env = makeEnv();
  const miller = await createCalendar(env);
  await miller.client.post(`${miller.api}/events`, { title: 'Game vs Tigers', type: 'basketball', date: '2026-12-15', start: '16:30' });
  const client = new Client(env);
  const link = `${ORIGIN}/c/${miller.key}`;
  assert.deepEqual((await client.post('/api/link-preview', { link })).json, { kind: 'family', name: 'Miller family' });
  const res = await client.post('/api/calendars', { ...NEW, name: 'Grandkids', link });
  assert.equal(res.status, 201);
  assert.deepEqual(res.json.connected, { kind: 'family', name: 'Miller family' });
  const view = (await client.get(`/api/c/${res.json.key}`)).json;
  assert.equal(view.calendar.combined, true);
  assert.equal(view.events[0].title, 'Game vs Tigers');
  assert.equal(env.fetchLog.length, 0);
  // A combined calendar can't be nested inside another one.
  const nested = await client.post('/api/calendars', { ...NEW, name: 'More', link: `${ORIGIN}/c/${res.json.key}` });
  assert.equal(nested.status, 400);
  assert.match(nested.json.error, /already a combined calendar/);
});

test('LINK-01: link checks are limited per connection', async () => {
  const env = makeEnv();
  env.feeds.set(FEED, { body: teamFeed() });
  const client = new Client(env);
  for (let i = 0; i < 20; i++) assert.equal((await client.post('/api/link-preview', { link: FEED })).status, 200);
  const blocked = await client.post('/api/link-preview', { link: FEED });
  assert.equal(blocked.status, 429);
  assert.equal((await new Client(env, { ip: '203.0.113.9' }).post('/api/link-preview', { link: FEED })).status, 200);
});
