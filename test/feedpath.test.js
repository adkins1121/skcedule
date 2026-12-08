import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, createCalendar, parseFeed } from './helpers.js';

test('SUB-02: the plain feed path omits alarms and weekly plans', async () => {
  const env = makeEnv();
  const { client, key, api } = await createCalendar(env);
  await client.post(`${api}/events`, { title: 'Game', type: 'soccer', date: '2026-12-12', start: '10:00' });
  const plain = parseFeed((await client.get(`/feed/plain/${key}.ics`)).text);
  assert.equal(plain.length, 1);
  assert.equal(plain[0].alarms, 0);
  assert.equal(plain[0].DTEND, '20261212T160000Z', 'an event with no end time gets one hour');
  const full = parseFeed((await client.get(`/feed/${key}.ics`)).text);
  assert.equal(full.length, 15);
});
