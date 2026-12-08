import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, Client, createCalendar, icsFeed, parseFeed } from './helpers.js';
import { parseIcs } from '../src/ics.js';
import { isPrivateAddress, normalizeFeedUrl, extractViewKey } from '../src/sources.js';
import { localDate } from '../src/time.js';

const FEED = 'https://feeds.teamapp.com/u12/schedule.ics';
const teamFeed = () => icsFeed([
  ['UID:g1@team', 'SUMMARY:Soccer vs Comets', 'DTSTART;TZID=America/New_York:20261213T100000', 'DTEND;TZID=America/New_York:20261213T113000', 'LOCATION:Field 4\\, Riverside Park'],
  ['UID:g2@team', 'SUMMARY:Team practice', 'DTSTART:20261215T220000Z', 'DTEND:20261215T230000Z'],
  ['UID:t1@team', 'SUMMARY:Holiday tournament', 'DTSTART;VALUE=DATE:20261219', 'DTEND;VALUE=DATE:20261221'],
  ['UID:late@team', 'SUMMARY:Late game', 'DTSTART;TZID=America/New_York:20261218T223000', 'DTEND;TZID=America/New_York:20261219T003000'],
]);

test('SRC-01: connect a team iCal feed (https or webcal); events persist for every device', async () => {
  const env = makeEnv();
  env.feeds.set(FEED, { body: teamFeed() });
  const { client, api } = await createCalendar(env);
  const res = await client.post(`${api}/sources`, { kind: 'ical', name: 'U12 soccer', child: 'Ben', url: FEED.replace('https://', 'webcal://') });
  assert.equal(res.status, 201);
  assert.equal(res.json.imported, 4);
  const view = (await new Client(env).get(api)).json;
  assert.equal(view.events.length, 4);
  const game = view.events.find((e) => e.title === 'Soccer vs Comets');
  assert.equal(new Date(game.start).toISOString(), '2026-12-13T15:00:00.000Z');
  assert.equal(game.child, 'Ben');
  assert.equal(game.type, 'soccer');
  assert.equal(game.venue, 'Field 4, Riverside Park');
  assert.equal(game.editable, false);
  const tournament = view.events.find((e) => e.title === 'Holiday tournament');
  assert.equal(tournament.allDay, true);
  assert.equal(tournament.date, '2026-12-19');
  assert.equal(tournament.endDate, '2026-12-20');
  // Imported overnight events are kept as-is.
  const late = view.events.find((e) => e.title === 'Late game');
  assert.equal(new Date(late.end).toISOString(), '2026-12-19T05:30:00.000Z');
  assert.equal(view.sources[0].status, 'ok');
  assert.equal(view.sources[0].savedEvents, 4);
  assert.equal(view.sources[0].host, undefined, 'viewers never see where a private feed lives');
  assert.ok(!JSON.stringify(view).includes('teamapp.com'));
  assert.equal((await client.get(api)).json.sources[0].host, 'feeds.teamapp.com');
});

test('SRC-01: bad links are refused with a clear reason and nothing is saved', async () => {
  const env = makeEnv();
  env.feeds.set('https://feeds.teamapp.com/page', { body: '<html>Sign in</html>' });
  env.feeds.set('https://feeds.teamapp.com/private.ics', { status: 401 });
  env.hosts.set('intranet.teamapp.com', ['10.0.0.8']);
  env.feeds.set('https://feeds.teamapp.com/redirect.ics', { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } });
  env.feeds.set('https://feeds.teamapp.com/insecure.ics', { status: 301, headers: { location: 'http://feeds.teamapp.com/x.ics' } });
  const { client, api } = await createCalendar(env);
  const add = (url, name = 'Team') => client.post(`${api}/sources`, { kind: 'ical', name, url });
  const cases = [
    ['http://feeds.teamapp.com/a.ics', /https:\/\/ or webcal:\/\//],
    ['https://localhost/a.ics', /public calendar link/],
    ['https://192.168.1.10/a.ics', /public calendar link/],
    ['https://intranet.teamapp.com/a.ics', /public calendar link/],
    ['https://feeds.teamapp.com/redirect.ics', /public calendar link/],
    ['https://feeds.teamapp.com/insecure.ics', /https:\/\/ or webcal:\/\//],
    ['https://feeds.teamapp.com/page', /didn’t return a calendar/],
    ['https://feeds.teamapp.com/private.ics', /needs a sign-in/],
    ['https://feeds.teamapp.com/missing.ics', /wasn’t found/],
    ['https://user:pw@feeds.teamapp.com/a.ics', /username or password/],
  ];
  for (const [url, pattern] of cases) {
    const res = await add(url);
    assert.ok(res.status >= 400, url);
    assert.match(res.json.error, pattern, url);
  }
  assert.equal((await add(FEED, '')).status, 400);
  assert.equal((await client.get(api)).json.sources.length, 0);
  assert.ok(!env.fetchLog.some((u) => u.includes('169.254')), 'never fetched the private redirect target');
});

test('private address detection', () => {
  for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.0.1', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700::1111']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
  assert.equal(normalizeFeedUrl('webcal://feeds.teamapp.com/a.ics').toString(), 'https://feeds.teamapp.com/a.ics');
  assert.equal(extractViewKey('https://skedule.test/c/abcdefghijklmnopqrstuv?x=1'), 'abcdefghijklmnopqrstuv');
  assert.equal(extractViewKey('webcal://skedule.test/feed/abcdefghijklmnopqrstuv.ics'), 'abcdefghijklmnopqrstuv');
  assert.equal(extractViewKey('https://feeds.teamapp.com/u12/schedule.ics'), null);
});

test('SRC-02: renaming keeps imported identities; a replacement feed is validated before the old one is dropped', async () => {
  const env = makeEnv();
  env.feeds.set(FEED, { body: teamFeed() });
  const { client, key, api } = await createCalendar(env);
  const sid = (await client.post(`${api}/sources`, { kind: 'ical', name: 'U12 soccer', child: 'Ben', url: FEED })).json.id;
  const uids = async () => parseFeed((await client.get(`/feed/${key}.ics?plain=1`)).text).map((e) => e.UID).sort();
  const before = await uids();

  const renamed = await client.put(`${api}/sources/${sid}`, { name: 'Rapids U12', child: 'Benny' });
  assert.equal(renamed.json.replaced, false);
  assert.deepEqual(await uids(), before);
  let view = (await client.get(api)).json;
  assert.equal(view.sources[0].name, 'Rapids U12');
  assert.equal(view.events[0].child, 'Benny');

  // A broken replacement leaves the working source untouched.
  env.feeds.set('https://feeds.teamapp.com/broken.ics', { body: 'nope' });
  const bad = await client.put(`${api}/sources/${sid}`, { name: 'Rapids U12', url: 'https://feeds.teamapp.com/broken.ics' });
  assert.equal(bad.status, 400);
  view = (await client.get(api)).json;
  assert.equal(view.events.length, 4);
  assert.equal(view.sources[0].host, 'feeds.teamapp.com');
  assert.equal(view.sources[0].status, 'ok');
  assert.deepEqual(await uids(), before);

  env.feeds.set('https://feeds.newapp.com/new.ics', { body: icsFeed([['UID:n1', 'SUMMARY:New season opener', 'DTSTART:20261220T180000Z']]) });
  const good = await client.put(`${api}/sources/${sid}`, { name: 'Rapids U12', url: 'https://feeds.newapp.com/new.ics' });
  assert.equal(good.json.replaced, true);
  view = (await client.get(api)).json;
  assert.deepEqual(view.events.map((e) => e.title), ['New season opener']);
  assert.equal(view.sources[0].host, 'feeds.newapp.com');
});

test('SRC-03: feeds refresh at most every 15 minutes; an outage keeps saved events and shows a warning', async () => {
  const env = makeEnv();
  env.feeds.set(FEED, { body: teamFeed() });
  const { client, api } = await createCalendar(env);
  const sid = (await client.post(`${api}/sources`, { kind: 'ical', name: 'U12 soccer', url: FEED })).json.id;
  const fetches = () => env.fetchLog.filter((u) => u === FEED).length;
  assert.equal(fetches(), 1);
  await client.get(api);
  env.clock += 14 * 60 * 1000;
  await client.get(api);
  assert.equal(fetches(), 1, 'not refetched inside the window');

  // The team site goes down.
  env.feeds.set(FEED, { throws: true });
  env.clock += 2 * 60 * 1000;
  let view = (await new Client(env).get(api)).json;
  assert.equal(fetches(), 2);
  assert.equal(view.events.length, 4, 'cached events are still shown');
  assert.equal(view.sources[0].status, 'error');
  assert.match(view.sources[0].error, /didn’t respond/);
  assert.equal(view.sources[0].savedEvents, 4);
  assert.ok(view.sources[0].lastOkAt < view.sources[0].lastAttemptAt);

  // Manual refresh has a short retry interval.
  const tooSoon = await client.post(`${api}/sources/${sid}/refresh`);
  assert.equal(tooSoon.status, 429);
  env.clock += 31 * 1000;
  const stillDown = await client.post(`${api}/sources/${sid}/refresh`);
  assert.equal(stillDown.json.ok, false);
  assert.equal((await client.get(api)).json.events.length, 4);

  // It comes back with a changed schedule.
  env.feeds.set(FEED, { body: icsFeed([['UID:g1@team', 'SUMMARY:Soccer vs Comets', 'DTSTART:20261213T160000Z', 'STATUS:CANCELLED']]) });
  env.clock += 31 * 1000;
  assert.equal((await client.post(`${api}/sources/${sid}/refresh`)).json.ok, true);
  view = (await client.get(api)).json;
  assert.equal(view.sources[0].status, 'ok');
  assert.equal(view.events.length, 1);
  assert.equal(view.events[0].cancelled, true);
});

test('limits: six connected calendars per hub; duplicates refused; removing one clears its events', async () => {
  const env = makeEnv();
  const { client, api } = await createCalendar(env);
  const ids = [];
  for (let i = 0; i < 6; i++) {
    const url = `https://feeds.teamapp.com/team${i}.ics`;
    env.feeds.set(url, { body: icsFeed([[`UID:e${i}`, `SUMMARY:Game ${i}`, 'DTSTART:20261220T180000Z']]) });
    const res = await client.post(`${api}/sources`, { kind: 'ical', name: `Team ${i}`, url });
    assert.equal(res.status, 201);
    ids.push(res.json.id);
  }
  env.feeds.set('https://feeds.teamapp.com/team7.ics', { body: teamFeed() });
  const seventh = await client.post(`${api}/sources`, { kind: 'ical', name: 'Team 7', url: 'https://feeds.teamapp.com/team7.ics' });
  assert.equal(seventh.status, 400);
  assert.match(seventh.json.error, /up to 6/);
  assert.equal((await client.del(`${api}/sources/${ids[0]}`)).status, 200);
  const view = (await client.get(api)).json;
  assert.equal(view.sources.length, 5);
  assert.ok(!view.events.some((e) => e.title === 'Game 0'));
  const dup = await client.post(`${api}/sources`, { kind: 'ical', name: 'Again', url: 'https://feeds.teamapp.com/team1.ics' });
  assert.match(dup.json.error, /already connected/);
});

test('import window: last 30 days through 18 months, capped at 500 events per source', () => {
  const now = Date.UTC(2026, 11, 9);
  const window = { defaultTz: 'America/New_York', windowStart: now - 30 * 86400000, windowEnd: Date.UTC(2028, 5, 9) };
  const many = [];
  for (let i = 0; i < 700; i++) {
    const d = new Date(now + i * 6 * 3600000).toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
    many.push([`UID:m${i}`, `SUMMARY:Slot ${i}`, `DTSTART:${d}`]);
  }
  many.push(['UID:old', 'SUMMARY:Long ago', 'DTSTART:20250101T100000Z']);
  many.push(['UID:far', 'SUMMARY:Far future', 'DTSTART:20290101T100000Z']);
  const out = parseIcs(icsFeed(many), window);
  assert.equal(out.events.length, 500);
  assert.ok(!out.events.some((e) => e.title === 'Long ago' || e.title === 'Far future'));
});

test('recurring feed events expand with exclusions, overrides and DST-stable local times', () => {
  const now = Date.UTC(2026, 9, 1);
  const window = { defaultTz: 'America/New_York', windowStart: now, windowEnd: Date.UTC(2027, 3, 1) };
  const feed = icsFeed([
    ['UID:prac', 'SUMMARY:Basketball practice', 'DTSTART;TZID=America/New_York:20261019T170000', 'DTEND;TZID=America/New_York:20261019T180000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261119T235959Z', 'EXDATE;TZID=America/New_York:20261028T170000'],
    ['UID:prac', 'RECURRENCE-ID;TZID=America/New_York:20261104T170000', 'SUMMARY:Basketball practice (moved)', 'DTSTART;TZID=America/New_York:20261104T183000'],
    ['UID:monthly', 'SUMMARY:Booster meeting', 'DTSTART;TZID=America/New_York:20261013T190000', 'RRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=3'],
    ['UID:plan', 'X-SKEDULE-PLAN:1', 'SUMMARY:Weekly plan', 'DTSTART:20261018T220000Z'],
    ['UID:skedule-plan-2026-10-25-cal_x@skedule', 'SUMMARY:Weekly plan', 'DTSTART:20261025T220000Z'],
  ]);
  const { events } = parseIcs(feed, window);
  const practice = events.filter((e) => e.title === 'Basketball practice');
  const iso = practice.map((e) => new Date(e.startMs).toISOString());
  assert.deepEqual(iso, [
    '2026-10-19T21:00:00.000Z', '2026-10-21T21:00:00.000Z', '2026-10-26T21:00:00.000Z',
    // Oct 28 excluded; clocks change Nov 1 — still 5 PM local.
    '2026-11-02T22:00:00.000Z', '2026-11-09T22:00:00.000Z', '2026-11-11T22:00:00.000Z',
    '2026-11-16T22:00:00.000Z', '2026-11-18T22:00:00.000Z',
  ]);
  const moved = events.find((e) => e.title === 'Basketball practice (moved)');
  assert.equal(new Date(moved.startMs).toISOString(), '2026-11-04T23:30:00.000Z');
  assert.equal(practice[0].type, 'basketball');
  const monthly = events.filter((e) => e.title === 'Booster meeting').map((e) => localDate(e.startMs, 'America/New_York'));
  assert.deepEqual(monthly, ['2026-10-13', '2026-11-10', '2026-12-08'], 'second Tuesday, three times');
  assert.ok(!events.some((e) => e.title === 'Weekly plan'), 'generated weekly plans are never imported');
  assert.equal(new Set(events.map((e) => e.uid)).size, events.length);
});
