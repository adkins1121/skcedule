import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, Client, createCalendar, icsFeed, parseFeed, ORIGIN } from './helpers.js';

const ev = (over = {}) => ({ title: 'Game vs Tigers', child: 'Ava', type: 'basketball', date: '2026-12-15', start: '16:30', end: '17:30', venue: 'Lincoln Gym', ...over });

async function hubWithTwoFamilies(env) {
  const miller = await createCalendar(env, { name: 'Miller family', tz: 'America/New_York' });
  const adkins = await createCalendar(env, { name: 'Adkins family', tz: 'America/Chicago', kids: ['Cole'] });
  const hub = await createCalendar(env, { name: 'Grandkids', kids: [], tz: 'America/New_York' });
  await miller.client.post(`${miller.api}/events`, ev());
  await adkins.client.post(`${adkins.api}/events`, ev({ title: 'Volleyball match', child: 'Cole', type: 'volleyball', date: '2026-12-16', start: '18:00', end: '19:00', venue: 'West High' }));
  const a = await hub.client.post(`${hub.api}/sources`, { kind: 'family', link: `${ORIGIN}/c/${miller.key}` });
  const b = await hub.client.post(`${hub.api}/sources`, { kind: 'family', link: `${ORIGIN}/c/${adkins.key}` });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  return { miller, adkins, hub, millerSource: a.json.id, adkinsSource: b.json.id };
}

test('FAM-01: a combined calendar shows each family’s events with children, types, locations and true times', async () => {
  const env = makeEnv();
  const { hub } = await hubWithTwoFamilies(env);
  const view = (await new Client(env).get(hub.api)).json;
  assert.equal(view.calendar.combined, true);
  assert.deepEqual(view.families.map((f) => f.name), ['Miller family', 'Adkins family']);
  const [game, match] = view.events;
  assert.equal(game.familyName, 'Miller family');
  assert.equal(game.child, 'Ava');
  assert.equal(game.type, 'basketball');
  assert.equal(game.venue, 'Lincoln Gym');
  assert.equal(game.editable, false, 'a hub cannot edit another family’s events');
  // 6:00 PM Central is 7:00 PM for a hub in Eastern time — the actual instant is preserved.
  assert.equal(new Date(match.start).toISOString(), '2026-12-17T00:00:00.000Z');
  assert.equal(match.date, '2026-12-16');
  assert.equal(match.familyName, 'Adkins family');
});

test('FAM-01: edits and cancellations in a family flow straight into the combined calendar and feed', async () => {
  const env = makeEnv();
  const { hub, miller } = await hubWithTwoFamilies(env);
  const id = (await miller.client.get(miller.api)).json.events[0].id;
  const uidBefore = parseFeed((await hub.client.get(`/feed/${hub.key}.ics?plain=1`)).text).find((e) => e.SUMMARY.includes('Tigers')).UID;
  await miller.client.put(`${miller.api}/events/${id}`, ev({ start: '17:00', end: '18:00' }));
  await miller.client.post(`${miller.api}/events/${id}/cancel`, {});
  const feed = parseFeed((await hub.client.get(`/feed/${hub.key}.ics?plain=1`)).text);
  const game = feed.find((e) => e.SUMMARY.includes('Tigers'));
  assert.equal(game.UID, uidBefore);
  assert.equal(game.DTSTART, '20261215T220000Z');
  assert.equal(game.STATUS, 'CANCELLED');
  assert.match(game.DESCRIPTION, /Family: Miller family/);
});

test('FAM-01: self-reference, duplicates, invalid links and already-combined sources are rejected', async () => {
  const env = makeEnv();
  const { hub, miller, adkins } = await hubWithTwoFamilies(env);
  const add = (cal, link) => cal.client.post(`${cal.api}/sources`, { kind: 'family', link });
  assert.match((await add(hub, `${ORIGIN}/c/${hub.key}`)).json.error, /can’t include itself/);
  assert.match((await add(hub, `${ORIGIN}/c/${miller.key}`)).json.error, /already connected/);
  assert.match((await add(hub, `${ORIGIN}/c/AAAAAAAAAAAAAAAAAAAAAA`)).json.error, /isn’t a valid skcedule viewing link/);
  assert.match((await add(hub, 'not a link')).json.error, /isn’t a valid skcedule viewing link/);
  const second = await createCalendar(env, { name: 'Second hub' });
  assert.match((await add(second, `${ORIGIN}/c/${hub.key}`)).json.error, /already a combined calendar/);
  // A viewing link pasted into the team-feed box is read from the database, not fetched.
  const before = env.fetchLog.length;
  const viaFeedBox = await second.client.post(`${second.api}/sources`, { kind: 'ical', name: 'Adkins', url: `webcal://skedule.test/feed/${adkins.key}.ics` });
  assert.equal(viaFeedBox.json.kind, 'family');
  assert.equal(env.fetchLog.length, before);
  // One level only: a hub that includes "second" does not pull in second's own families.
  const third = await createCalendar(env, { name: 'Third' });
  await second.client.del(`${second.api}/sources/${viaFeedBox.json.id}`);
  await add(third, `${ORIGIN}/c/${second.key}`);
  await add(second, `${ORIGIN}/c/${adkins.key}`);
  const view = (await third.client.get(third.api)).json;
  assert.equal(view.events.length, 0);
});

test('FAM-02: a valid viewing link suggests the family name; nothing is disclosed without it', async () => {
  const env = makeEnv();
  const miller = await createCalendar(env, { name: 'Miller family' });
  const c = new Client(env);
  const ok = await c.get(`/api/family-preview?link=${encodeURIComponent(`${ORIGIN}/c/${miller.key}`)}`);
  assert.deepEqual(ok.json, { name: 'Miller family' });
  const bad = await c.get(`/api/family-preview?link=${encodeURIComponent(`${ORIGIN}/c/AAAAAAAAAAAAAAAAAAAAAA`)}`);
  assert.equal(bad.status, 404);
  assert.ok(!bad.text.includes('Miller'));
  // Organizers can override the suggestion.
  const hub = await createCalendar(env, { name: 'Grandkids' });
  await hub.client.post(`${hub.api}/sources`, { kind: 'family', link: miller.key, name: 'Sarah’s crew' });
  assert.equal((await hub.client.get(hub.api)).json.families[0].name, 'Sarah’s crew');
});

test('PLAN-01: one Sunday plan per week, a section per family, and no imported copies of source plans', async () => {
  const env = makeEnv();
  const { hub, miller } = await hubWithTwoFamilies(env);
  const third = await createCalendar(env, { name: 'Quiet family' });
  await hub.client.post(`${hub.api}/sources`, { kind: 'family', link: third.key });
  const feed = parseFeed((await hub.client.get(`/feed/${hub.key}.ics`)).text);
  const plans = feed.filter((e) => e['X-SKEDULE-PLAN']);
  assert.equal(plans.length, 14, 'one per week — not 14 per source');
  assert.equal(new Set(plans.map((p) => p.DTSTART)).size, 14);
  assert.equal(feed.filter((e) => /Weekly plan/.test(e.SUMMARY)).length, 14);
  // Plan for Sunday Dec 13 covers Mon Dec 14 – Sun Dec 20.
  const plan = plans.find((p) => p.DTSTART === '20261213T230000Z');
  const text = plan.DESCRIPTION.replace(/\\n/g, '\n').replace(/\\,/g, ',');
  assert.match(plan.SUMMARY, /Weekly plan: Dec 14 – Dec 20/);
  const order = ['MILLER FAMILY', 'ADKINS FAMILY', 'QUIET FAMILY'].map((h) => text.indexOf(h));
  assert.ok(order.every((i) => i >= 0) && order[0] < order[1] && order[1] < order[2], text);
  assert.match(text, /MILLER FAMILY\nTue Dec 15\n• 4:30 PM – 5:30 PM 🏀 Game vs Tigers \(Ava\) — Lincoln Gym/);
  assert.match(text, /ADKINS FAMILY\nWed Dec 16\n• 7:00 PM – 8:00 PM 🏐 Volleyball match \(Cole\) — West High/);
  assert.match(text, /QUIET FAMILY\nNo events this week/);
  // The source family's own feed still has its own plan; the hub never re-imports it.
  const own = parseFeed((await miller.client.get(`/feed/${miller.key}.ics`)).text).filter((e) => e['X-SKEDULE-PLAN']);
  assert.equal(own.length, 14);
});

test('PLAN-01: families with the same label stay separate sections', async () => {
  const env = makeEnv();
  const a = await createCalendar(env, { name: 'Smith family' });
  const b = await createCalendar(env, { name: 'Smith family' });
  const hub = await createCalendar(env, { name: 'All Smiths' });
  await a.client.post(`${a.api}/events`, ev({ title: 'A game' }));
  await b.client.post(`${b.api}/events`, ev({ title: 'B game' }));
  await hub.client.post(`${hub.api}/sources`, { kind: 'family', link: a.key });
  await hub.client.post(`${hub.api}/sources`, { kind: 'family', link: b.key });
  const view = (await hub.client.get(hub.api)).json;
  assert.equal(view.families.length, 2);
  assert.notEqual(view.families[0].id, view.families[1].id);
  const plan = view.plans.find((p) => p.sunday === '2026-12-13');
  assert.equal(plan.families.length, 2);
  assert.deepEqual(plan.families.map((f) => f.days[0].events[0].title), ['A game', 'B game']);
});

test('PLAN-02: the preview offers the next scheduled Sunday plan with AM/PM times and directions', async () => {
  const env = makeEnv();
  const { hub } = await hubWithTwoFamilies(env);
  const view = (await new Client(env).get(hub.api)).json;
  // "Now" is Wed Dec 9; the next plan goes out Sun Dec 13 at 6 PM Eastern.
  assert.equal(view.nextPlanSunday, '2026-12-13');
  assert.deepEqual(view.plans.map((p) => p.sunday), ['2026-12-06', '2026-12-13', '2026-12-20']);
  const next = view.plans.find((p) => p.sunday === view.nextPlanSunday);
  assert.equal(new Date(next.sendAt).toISOString(), '2026-12-13T23:00:00.000Z');
  assert.equal(next.weekStart, '2026-12-14');
  assert.equal(next.weekEnd, '2026-12-20');
  const item = next.families[0].days[0].events[0];
  assert.equal(item.time, '4:30 PM – 5:30 PM');
  assert.match(item.directions, /^https:\/\/www\.google\.com\/maps\/dir\//);
  assert.equal(next.families[1].days[0].label, 'Wed Dec 16');
  // After Sunday 6 PM the next plan is the following Sunday's.
  env.clock = Date.UTC(2026, 11, 13, 23, 30);
  assert.equal((await new Client(env).get(hub.api)).json.nextPlanSunday, '2026-12-20');
});

test('SRC-03: a failing team feed inside a connected family is flagged on the combined calendar', async () => {
  const env = makeEnv();
  const { hub, miller } = await hubWithTwoFamilies(env);
  const url = 'https://feeds.teamapp.com/miller.ics';
  env.feeds.set(url, { body: icsFeed([['UID:x1', 'SUMMARY:Lacrosse scrimmage', 'DTSTART:20261217T220000Z', 'LOCATION:Turf field']]) });
  await miller.client.post(`${miller.api}/sources`, { kind: 'ical', name: 'Lax club', child: 'Ava', url });
  let view = (await new Client(env).get(hub.api)).json;
  const scrimmage = view.events.find((e) => e.title === 'Lacrosse scrimmage');
  assert.equal(scrimmage.familyName, 'Miller family');
  assert.equal(scrimmage.child, 'Ava');
  assert.equal(scrimmage.type, 'lacrosse');
  assert.equal(view.sources[0].status, 'ok');

  env.feeds.set(url, { status: 500 });
  env.clock += 16 * 60 * 1000;
  view = (await new Client(env).get(hub.api)).json;
  assert.ok(view.events.some((e) => e.title === 'Lacrosse scrimmage'), 'saved events stay visible');
  const source = view.sources.find((s) => s.name === 'Miller family');
  assert.equal(source.status, 'warning');
  assert.equal(source.feeds[0].name, 'Lax club');
  assert.equal(source.feeds[0].status, 'error');
  assert.ok(!JSON.stringify(view).includes('teamapp.com'));
});

test('time zones: changing the hub zone keeps imported instants and all-day dates', async () => {
  const env = makeEnv();
  const url = 'https://feeds.teamapp.com/t.ics';
  env.feeds.set(url, { body: icsFeed([
    ['UID:a', 'SUMMARY:Night game', 'DTSTART:20261216T030000Z', 'DTEND:20261216T043000Z'],
    ['UID:b', 'SUMMARY:Picture day', 'DTSTART;VALUE=DATE:20261218'],
  ]) });
  const { client, api } = await createCalendar(env, { tz: 'America/New_York' });
  await client.post(`${api}/sources`, { kind: 'ical', name: 'Team', url });
  await client.post(`${api}/events`, ev({ title: 'Manual', date: '2026-12-17', start: '09:00', end: '10:00' }));
  const before = (await client.get(api)).json.events;
  assert.equal(before.find((e) => e.title === 'Night game').date, '2026-12-15');
  await client.patch(api, { name: 'Miller family', kids: [], tz: 'Europe/London' });
  const after = (await client.get(api)).json.events;
  const night = after.find((e) => e.title === 'Night game');
  assert.equal(night.start, before.find((e) => e.title === 'Night game').start, 'same instant');
  assert.equal(night.date, '2026-12-16', 'shown on the new local date');
  assert.equal(after.find((e) => e.title === 'Picture day').date, '2026-12-18');
  assert.equal(new Date(after.find((e) => e.title === 'Manual').start).toISOString(), '2026-12-17T09:00:00.000Z', 'manual events keep their entered clock time');
});
