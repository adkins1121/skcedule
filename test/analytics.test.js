import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, Client, createCalendar } from './helpers.js';
import { buildPayload, deviceCategory } from '../src/analytics.js';

const CID = '1234567890.1765300000';
const SID = '1765300000';

// Captures what would be sent to Google; everything else goes to the usual stub.
function withGa(env) {
  env.GA_MEASUREMENT_ID = 'G-TEST12345';
  env.GA_API_SECRET = 'secret-abc';
  env.ga = [];
  const base = env.fetchImpl;
  env.fetchImpl = async (url, init = {}) => {
    if (String(url).startsWith('https://www.google-analytics.com/')) {
      env.ga.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(null, { status: 204 });
    }
    return base(url, init);
  };
  return env;
}

test('GA-01: off until both the measurement ID and API secret are set', async () => {
  const env = makeEnv({ GA_MEASUREMENT_ID: 'G-TEST12345' });
  assert.equal((await new Client(env).get('/api/config')).json.analytics, false);
  const res = await new Client(env).post('/api/hit', { cid: CID, sid: SID, events: [{ name: 'page_view', params: { page: 'home' } }] });
  assert.equal(res.status, 204);
  assert.ok(!env.fetchLog.some((u) => String(u).includes('google-analytics')));
  env.GA_API_SECRET = 's';
  env.GA_MEASUREMENT_ID = 'UA-123';
  assert.equal((await new Client(env).get('/api/config')).json.analytics, false, 'old Universal Analytics IDs are ignored');
});

test('GA-02: allowed events are forwarded with a page type, never the real address', async () => {
  const env = withGa(makeEnv());
  assert.equal((await new Client(env).get('/api/config')).json.analytics, true);
  const res = await new Client(env).request('POST', '/api/hit', {
    cid: CID,
    sid: SID,
    events: [
      { name: 'page_view', params: { page: 'calendar', tab: 'month', role: 'viewer' }, ms: 4200 },
      { name: 'shared_link_view', params: { tab: 'month' } },
    ],
  }, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148' });
  assert.equal(res.status, 204);
  assert.equal(env.ga.length, 1);
  const { url, body } = env.ga[0];
  assert.match(url, /^https:\/\/www\.google-analytics\.com\/mp\/collect\?measurement_id=G-TEST12345&api_secret=secret-abc$/);
  assert.equal(body.client_id, CID);
  assert.deepEqual(body.device, { category: 'mobile' });
  assert.equal(body.non_personalized_ads, true);
  assert.equal(body.events[0].name, 'page_view');
  assert.equal(body.events[0].params.page_location, 'https://skedule.test/calendar/month');
  assert.equal(body.events[0].params.page_title, 'Calendar');
  assert.equal(body.events[0].params.role, 'viewer');
  assert.equal(body.events[0].params.engagement_time_msec, 4200);
  assert.equal(body.events[0].params.session_id, SID);
  assert.equal(body.events[1].name, 'shared_link_view');
  assert.ok(!('ip_override' in body) && !('user_location' in body) && !('user_id' in body));
});

test('GA-03: anything not on the list is dropped, so links, names and places cannot leak', async () => {
  const env = withGa(makeEnv());
  const cal = await createCalendar(env);
  await new Client(env).post('/api/hit', {
    cid: CID,
    sid: SID,
    user_id: 'mom@example.org',
    events: [
      { name: 'page_view', params: { page: 'calendar', page_location: `https://skedule.test/c/${cal.key}`, page_title: 'Miller family · skcedule', tab: 'bogus-tab' } },
      { name: 'share', params: { method: 'copy_link', content_type: 'viewing_link', link: `https://skedule.test/c/${cal.key}` } },
      { name: 'feed_added', params: { kind: 'team_app', app: 'https://go.teamsnap.com/ical/abc' } },
      { name: 'event_viewed', params: { title: 'Ava soccer at Lincoln Park' } },
      { name: 'sign_up', params: { method: 'blank', audience: 'Ava and Ben' } },
    ],
  });
  const sent = JSON.stringify(env.ga);
  for (const secret of [cal.key, 'Miller', 'mom@example.org', 'teamsnap.com', 'Lincoln', 'Ava', 'bogus-tab']) {
    assert.ok(!sent.includes(secret), `${secret} must not be sent`);
  }
  const events = env.ga[0].body.events;
  assert.deepEqual(events.map((e) => e.name), ['page_view', 'share', 'feed_added', 'sign_up']);
  assert.equal(events[0].params.page_location, 'https://skedule.test/calendar');
  assert.deepEqual(Object.keys(events[2].params).sort(), ['engagement_time_msec', 'kind', 'session_id']);
  assert.equal(events[3].params.audience, undefined);
});

test('GA-04: bad client IDs and empty batches send nothing; batches are capped', async () => {
  const env = withGa(makeEnv());
  const c = new Client(env);
  assert.equal((await c.post('/api/hit', { cid: 'abc', events: [{ name: 'page_view', params: { page: 'home' } }] })).status, 204);
  assert.equal((await c.post('/api/hit', { cid: CID, events: [{ name: 'nope' }] })).status, 204);
  assert.equal(env.ga.length, 0);
  const many = Array.from({ length: 20 }, () => ({ name: 'page_view', params: { page: 'home' } }));
  await c.post('/api/hit', { cid: CID, events: many });
  assert.equal(env.ga[0].body.events.length, 5);
});

test('GA-05: a hit from another site is refused', async () => {
  const env = withGa(makeEnv());
  const res = await new Client(env).post('/api/hit', { cid: CID, events: [{ name: 'page_view', params: { page: 'home' } }] });
  assert.equal(res.status, 204);
  const other = await new Client(env).request('POST', '/api/hit', { cid: CID, events: [{ name: 'page_view', params: { page: 'home' } }] }, { origin: 'https://evil.example' });
  assert.equal(other.status, 403);
  assert.equal(env.ga.length, 1);
});

test('GA-06: a failure reaching Google never breaks the request', async () => {
  const env = withGa(makeEnv());
  env.fetchImpl = async () => { throw new Error('network down'); };
  const res = await new Client(env).post('/api/hit', { cid: CID, events: [{ name: 'page_view', params: { page: 'home' } }] });
  assert.equal(res.status, 204);
});

test('GA-07: device type is the only thing taken from the browser description', () => {
  assert.equal(deviceCategory('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)'), 'tablet');
  assert.equal(deviceCategory('Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari'), 'mobile');
  assert.equal(deviceCategory('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'), 'desktop');
  assert.equal(buildPayload({ cid: CID, events: [{ name: 'user_engagement', ms: 99999999 }] }, 'https://x.test', '').events[0].params.engagement_time_msec, 1800000);
});
