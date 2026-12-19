import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, Client, createCalendar } from './helpers.js';

test('NEWLINK-01: only an editor can make a new link, and must confirm', async () => {
  const env = makeEnv();
  const cal = await createCalendar(env);
  assert.equal((await new Client(env).post(`${cal.api}/new-link`, { confirm: true })).status, 401);
  assert.equal((await cal.client.post(`${cal.api}/new-link`, {})).status, 400);
  assert.equal((await new Client(env).get(cal.api)).status, 200, 'nothing changed');
});

test('NEWLINK-02: the old link and its feeds stop working; the new one shows the same calendar', async () => {
  const env = makeEnv();
  const cal = await createCalendar(env);
  const added = await cal.client.post(`${cal.api}/events`, { title: 'Practice', date: '2026-12-12', start: '09:00' });
  assert.equal(added.status, 201, added.text);

  const res = await cal.client.post(`${cal.api}/new-link`, { confirm: true });
  assert.equal(res.status, 200, res.text);
  const key = res.json.key;
  assert.notEqual(key, cal.key);
  assert.match(key, /^[A-Za-z0-9_-]{22}$/);

  const viewer = new Client(env);
  assert.equal((await viewer.get(cal.api)).status, 404);
  assert.equal((await viewer.get(`/feed/${cal.key}.ics`)).status, 404);
  const fresh = await viewer.get(`/api/c/${key}`);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.json.calendar.name, 'Miller family');
  assert.ok(fresh.json.events.some((e) => e.title === 'Practice'));
  assert.equal((await viewer.get(`/feed/${key}.ics`)).status, 200);

  // The editor who asked keeps editing on the new link.
  const me = await cal.client.get(`/api/c/${key}`);
  assert.equal(me.json.editing, true);
});

test('NEWLINK-03: other editing devices must unlock again', async () => {
  const env = makeEnv();
  const cal = await createCalendar(env);
  const other = new Client(env, { ip: '198.51.100.20' });
  assert.equal((await other.post(`${cal.api}/unlock`, { password: 'go-tigers-2026' })).status, 200);
  const { key } = (await cal.client.post(`${cal.api}/new-link`, { confirm: true })).json;
  assert.equal((await other.get(`/api/c/${key}`)).json.editing, false);
  assert.equal((await other.post(`/api/c/${key}/unlock`, { password: 'go-tigers-2026' })).status, 200);
  assert.equal((await other.get(`/api/c/${key}`)).json.editing, true);
});

test('NEWLINK-04: limited to 5 a day per calendar', async () => {
  const env = makeEnv();
  const cal = await createCalendar(env);
  let api = cal.api;
  for (let i = 0; i < 5; i++) {
    const res = await cal.client.post(`${api}/new-link`, { confirm: true });
    assert.equal(res.status, 200, res.text);
    api = `/api/c/${res.json.key}`;
  }
  assert.equal((await cal.client.post(`${api}/new-link`, { confirm: true })).status, 429);
});

test('NEWLINK-05: a family that combined this calendar keeps seeing it', async () => {
  const env = makeEnv();
  const miller = await createCalendar(env);
  await miller.client.post(`${miller.api}/events`, { title: 'Recital', date: '2026-12-12', start: '15:00' });
  const hub = await createCalendar(env, { name: 'Grandparents' });
  const add = await hub.client.post(`${hub.api}/sources`, { kind: 'family', link: miller.key });
  assert.equal(add.status, 201, add.text);
  await miller.client.post(`${miller.api}/new-link`, { confirm: true });
  const view = await new Client(env).get(hub.api);
  assert.ok(view.json.events.some((e) => e.title === 'Recital'), view.text.slice(0, 300));
});
