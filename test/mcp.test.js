import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { handleRequest } from '../src/app.js';
import { makeEnv, Client, createCalendar, icsFeed, ORIGIN } from './helpers.js';

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'v'.repeat(50);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const on = () => makeEnv({ MCP_ENABLED: '1' });

async function raw(env, method, path, { body, headers = {}, form } = {}) {
  const init = { method, headers: { 'cf-connecting-ip': '198.51.100.7', ...headers } };
  if (form) { init.body = new URLSearchParams(form).toString(); init.headers['content-type'] = 'application/x-www-form-urlencoded'; }
  else if (body !== undefined) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
  const res = await handleRequest(new Request(ORIGIN + path, init), env, {});
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, json: data };
}

async function register(env, redirect = CLAUDE) {
  const res = await raw(env, 'POST', '/oauth/register', { body: { client_name: 'Claude', redirect_uris: [redirect] } });
  assert.equal(res.status, 201, res.text);
  return res.json.client_id;
}

const authParams = (clientId, over = {}) => ({
  response_type: 'code', client_id: clientId, redirect_uri: CLAUDE, code_challenge: CHALLENGE, code_challenge_method: 'S256',
  state: 'xyz', resource: `${ORIGIN}/mcp`, scope: 'calendar.view', ...over,
});

// The whole sign-in, as a browser and then Claude's servers would do it.
async function connect(env, key) {
  const clientId = await register(env);
  const browser = new Client(env);
  const ok = await browser.post('/api/oauth/approve', { ...authParams(clientId), link: `${ORIGIN}/c/${key}` });
  assert.equal(ok.status, 200, ok.text);
  const back = new URL(ok.json.redirect);
  assert.equal(back.origin + back.pathname, CLAUDE);
  assert.equal(back.searchParams.get('state'), 'xyz');
  assert.equal(back.searchParams.get('iss'), ORIGIN);
  const code = back.searchParams.get('code');
  const tok = await raw(env, 'POST', '/oauth/token', { form: { grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: clientId, redirect_uri: CLAUDE, resource: `${ORIGIN}/mcp` } });
  assert.equal(tok.status, 200, tok.text);
  return { clientId, code, ...tok.json };
}

const rpc = (env, token, method, params, headers = {}) => raw(env, 'POST', '/mcp', {
  body: { jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }, headers: { authorization: `Bearer ${token}`, ...headers },
});
const call = async (env, token, name, args = {}) => (await rpc(env, token, 'tools/call', { name, arguments: args })).json.result;

async function millerCalendar(env) {
  const cal = await createCalendar(env);
  await cal.client.post(`${cal.api}/events`, { title: 'Game vs Tigers', child: 'Ava', type: 'basketball', date: '2026-12-15', start: '16:30', end: '17:30', venue: 'Lincoln Gym', notes: 'Gold jersey' });
  await cal.client.post(`${cal.api}/events`, { title: 'Soccer practice', child: 'Ben', type: 'practice', date: '2026-12-17', start: '17:00' });
  await cal.client.post(`${cal.api}/events`, { title: 'Spring opener', child: 'Ben', type: 'soccer', date: '2027-03-06', start: '09:00' });
  return cal;
}

test('AI-00: the connection is off unless MCP_ENABLED is set', async () => {
  const env = makeEnv();
  for (const [method, path] of [['POST', '/mcp'], ['GET', '/.well-known/oauth-protected-resource'], ['GET', '/.well-known/oauth-authorization-server'],
    ['POST', '/oauth/register'], ['POST', '/oauth/token'], ['GET', '/oauth/authorize']]) {
    assert.equal((await raw(env, method, path, { body: method === 'POST' ? {} : undefined })).status, 404, path);
  }
  assert.equal((await new Client(env).post('/api/oauth/approve', {})).status, 404);
});

test('AI-01: discovery documents point Claude and ChatGPT at the sign-in', async () => {
  const env = on();
  const unauth = await raw(env, 'POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate'), /^Bearer resource_metadata="https:\/\/skedule\.test\/\.well-known\/oauth-protected-resource\/mcp", scope="calendar\.view"$/);
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const res = (await raw(env, 'GET', path)).json;
    assert.equal(res.resource, `${ORIGIN}/mcp`);
    assert.deepEqual(res.authorization_servers, [ORIGIN]);
  }
  const meta = (await raw(env, 'GET', '/.well-known/oauth-authorization-server')).json;
  assert.equal(meta.issuer, ORIGIN);
  assert.equal(meta.authorization_endpoint, `${ORIGIN}/oauth/authorize`);
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(meta.token_endpoint_auth_methods_supported, ['none']);
  assert.ok(meta.registration_endpoint && meta.token_endpoint);
  const page = await raw(env, 'GET', '/oauth/authorize?client_id=x');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal((await raw(env, 'GET', '/mcp')).status, 405);
});

test('AI-01: only Claude, ChatGPT and apps on the same computer can register', async () => {
  const env = on();
  const reg = (uris) => raw(env, 'POST', '/oauth/register', { body: { client_name: 'x', redirect_uris: uris } });
  for (const good of [CLAUDE, 'https://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/abc_123', 'http://localhost:6274/oauth/callback', 'http://127.0.0.1:9/callback']) {
    assert.equal((await reg([good])).status, 201, good);
  }
  for (const bad of ['https://evil.example/callback', 'https://claude.ai.evil.example/api/mcp/auth_callback', 'https://claude.ai/other', 'http://claude.ai/api/mcp/auth_callback',
    'https://user@claude.ai/api/mcp/auth_callback', 'https://chatgpt.com/connector/oauth/a/b', 'http://192.168.1.5/callback', 'javascript:alert(1)', 'myapp://callback']) {
    const res = await reg([bad]);
    assert.equal(res.status, 400, bad);
    assert.equal(res.json.error, 'invalid_redirect_uri');
  }
  assert.equal((await reg([])).status, 400);
  assert.equal((await reg([CLAUDE, 'https://evil.example/cb'])).status, 400);
});

test('AI-02: the approve screen checks the request, and a refusal goes back to the app', async () => {
  const env = on();
  const cal = await millerCalendar(env);
  const clientId = await register(env);
  const browser = new Client(env);
  const link = `${ORIGIN}/c/${cal.key}`;
  assert.deepEqual((await browser.post('/api/oauth/request', authParams(clientId))).json, { app: 'Claude', access: 'view' });
  const bad = [
    { client_id: 'app_nope' },
    { redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' }, // allowed in general, but not this app's
    { redirect_uri: 'https://evil.example/cb' },
    { response_type: 'token' },
    { code_challenge_method: 'plain' },
    { code_challenge: '' },
    { resource: 'https://other.example/mcp' },
  ];
  for (const over of bad) {
    for (const path of ['/api/oauth/request', '/api/oauth/approve']) {
      const res = await browser.post(path, { ...authParams(clientId, over), link });
      assert.equal(res.status, 400, JSON.stringify(over));
      assert.match(res.json.error, /isn’t valid/);
      assert.equal(res.json.redirect, undefined, 'a bad request is never sent on to the return address');
    }
  }
  const notCal = await browser.post('/api/oauth/approve', { ...authParams(clientId), link: 'https://example.com/team.ics' });
  assert.equal(notCal.status, 400);
  assert.match(notCal.json.error, /isn’t a skcedule calendar link/);
  const deny = await browser.post('/api/oauth/approve', { ...authParams(clientId), decision: 'deny' });
  const back = new URL(deny.json.redirect);
  assert.equal(back.searchParams.get('error'), 'access_denied');
  assert.equal(back.searchParams.get('state'), 'xyz');
  assert.equal(back.searchParams.get('code'), null);
  // Another site can't press Allow for someone.
  const cross = await browser.request('POST', '/api/oauth/approve', { ...authParams(clientId), link }, { origin: 'https://evil.example' });
  assert.equal(cross.status, 403);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM oauth_codes').first()).n, 0);
});

test('AI-02: a code works once, only with its security check, and only for a short time', async () => {
  const env = on();
  const cal = await millerCalendar(env);
  const clientId = await register(env);
  const browser = new Client(env);
  const newCode = async () => new URL((await browser.post('/api/oauth/approve', { ...authParams(clientId), link: cal.key })).json.redirect).searchParams.get('code');
  const exchange = (code, over = {}) => raw(env, 'POST', '/oauth/token', { form: { grant_type: 'authorization_code', code, code_verifier: VERIFIER, client_id: clientId, redirect_uri: CLAUDE, ...over } });

  for (const over of [{ code_verifier: 'w'.repeat(50) }, { code_verifier: '' }, { client_id: 'app_other' }, { redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' }]) {
    const code = await newCode();
    const res = await exchange(code, over);
    assert.equal(res.status, 400, JSON.stringify(over));
    assert.equal(res.json.error, 'invalid_grant');
    assert.equal((await exchange(code)).status, 400, 'a failed try also uses the code up');
  }
  const stale = await newCode();
  env.clock += 5 * 60 * 1000 + 1;
  assert.equal((await exchange(stale)).json.error, 'invalid_grant');
  const code = await newCode();
  assert.equal((await exchange(code, { resource: 'https://other.example/mcp' })).json.error, 'invalid_target');
  const good = await newCode();
  const first = await exchange(good);
  assert.equal(first.status, 200);
  assert.equal(first.json.token_type, 'Bearer');
  assert.equal(first.json.expires_in, 3600);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.equal((await exchange(good)).status, 400);
  assert.equal((await raw(env, 'POST', '/oauth/token', { form: { grant_type: 'password' } })).json.error, 'unsupported_grant_type');
  // Nothing readable is stored.
  const dump = JSON.stringify((await env.DB.prepare('SELECT * FROM ai_connections').all()).results);
  assert.ok(!dump.includes(first.json.access_token) && !dump.includes(first.json.refresh_token));
});

test('AI-03: tokens expire after an hour, refresh rotates, and a reused refresh token ends the connection', async () => {
  const env = on();
  const cal = await millerCalendar(env);
  const t = await connect(env, cal.key);
  assert.equal((await rpc(env, t.access_token, 'ping')).status, 200);
  env.clock += 3600 * 1000 + 1;
  const expired = await rpc(env, t.access_token, 'ping');
  assert.equal(expired.status, 401);
  assert.match(expired.headers.get('www-authenticate'), /error="invalid_token"/);
  const refresh = (token) => raw(env, 'POST', '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: token, client_id: t.clientId } });
  const second = await refresh(t.refresh_token);
  assert.equal(second.status, 200);
  assert.notEqual(second.json.refresh_token, t.refresh_token);
  assert.equal((await rpc(env, second.json.access_token, 'ping')).status, 200);
  assert.equal((await rpc(env, t.access_token, 'ping')).status, 401);
  // The old refresh token turns up again: the connection is ended for everyone holding it.
  const replay = await refresh(t.refresh_token);
  assert.equal(replay.status, 400);
  assert.equal(replay.json.error, 'invalid_grant');
  assert.equal((await rpc(env, second.json.access_token, 'ping')).status, 401);
  assert.equal((await refresh(second.json.refresh_token)).status, 400);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_connections').first()).n, 0);
  // An unused connection lapses after 90 days.
  const idle = await connect(env, cal.key);
  env.clock += 90 * 86400000 + 1;
  assert.equal((await refresh(idle.refresh_token)).status, 400);
});

test('AI-04: tools read one calendar — details, events by date and child, and the weekly plan', async () => {
  const env = on();
  const cal = await millerCalendar(env);
  env.feeds.set('https://feeds.teamapp.com/u12.ics', { body: icsFeed([['UID:t1@team', 'SUMMARY:Holiday tournament', 'DTSTART;VALUE=DATE:20261219', 'DTEND;VALUE=DATE:20261221']]) });
  await cal.client.post(`${cal.api}/sources`, { kind: 'ical', name: 'U12 soccer', child: 'Ben', url: 'https://feeds.teamapp.com/u12.ics' });
  const other = await createCalendar(env, { name: 'Adkins family' });
  await other.client.post(`${other.api}/events`, { title: 'Secret recital', type: 'performance', date: '2026-12-15', start: '19:00' });
  const t = await connect(env, cal.key);

  const init = (await rpc(env, t.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } })).json.result;
  assert.equal(init.protocolVersion, '2025-06-18');
  assert.equal(init.serverInfo.name, 'skcedule');
  assert.ok(init.capabilities.tools);
  assert.equal((await rpc(env, t.access_token, 'initialize', { protocolVersion: '1999-01-01' })).json.result.protocolVersion, '2025-11-25');
  const note = await raw(env, 'POST', '/mcp', { body: { jsonrpc: '2.0', method: 'notifications/initialized' }, headers: { authorization: `Bearer ${t.access_token}` } });
  assert.equal(note.status, 202);
  assert.equal(note.text, '');

  const tools = (await rpc(env, t.access_token, 'tools/list')).json.result.tools;
  assert.deepEqual(tools.map((x) => x.name), ['get_calendar', 'list_events', 'get_weekly_plan']);
  for (const tool of tools) {
    assert.ok(tool.title && tool.description && tool.inputSchema.type === 'object', tool.name);
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
    assert.equal(tool.annotations.destructiveHint, false, tool.name);
    assert.equal(tool.annotations.openWorldHint, false, tool.name);
  }

  const info = (await call(env, t.access_token, 'get_calendar')).structuredContent;
  assert.equal(info.name, 'Miller family');
  assert.equal(info.time_zone, 'America/New_York');
  assert.equal(info.today, '2026-12-09');
  assert.deepEqual(info.children, ['Ava', 'Ben']);
  assert.deepEqual(info.team_calendars, [{ name: 'U12 soccer', child: 'Ben', working: true }]);

  const list = await call(env, t.access_token, 'list_events');
  assert.equal(list.isError, false);
  assert.deepEqual(JSON.parse(list.content[0].text), list.structuredContent);
  assert.deepEqual(list.structuredContent.events.map((e) => e.title), ['Game vs Tigers', 'Soccer practice', 'Holiday tournament']);
  const game = list.structuredContent.events[0];
  assert.deepEqual({ date: game.date, start: game.start_time, end: game.end_time, child: game.child, place: game.place, notes: game.notes, cancelled: game.cancelled },
    { date: '2026-12-15', start: '16:30', end: '17:30', child: 'Ava', place: 'Lincoln Gym', notes: 'Gold jersey', cancelled: false });
  const tourney = list.structuredContent.events[2];
  assert.deepEqual({ all_day: tourney.all_day, start: tourney.start_time, end_date: tourney.end_date, team: tourney.team_calendar }, { all_day: true, start: null, end_date: '2026-12-20', team: 'U12 soccer' });

  const ben = (await call(env, t.access_token, 'list_events', { from: '2026-12-16', to: '2027-03-31', child: 'ben' })).structuredContent;
  assert.deepEqual(ben.events.map((e) => e.title), ['Soccer practice', 'Holiday tournament', 'Spring opener']);
  const one = (await call(env, t.access_token, 'list_events', { from: '2026-12-20', to: '2026-12-20' })).structuredContent;
  assert.deepEqual(one.events.map((e) => e.title), ['Holiday tournament'], 'a multi-day event shows on each of its days');
  const capped = (await call(env, t.access_token, 'list_events', { limit: 1 })).structuredContent;
  assert.deepEqual([capped.events.length, capped.total, capped.truncated], [1, 3, true]);

  const plan = (await call(env, t.access_token, 'get_weekly_plan', { date: '2026-12-16' })).structuredContent;
  assert.deepEqual([plan.week_start, plan.week_end], ['2026-12-14', '2026-12-20']);
  assert.match(plan.text, /Game vs Tigers/);
  assert.match(plan.text, /4:30 PM/);

  for (const args of [{ from: 'tomorrow' }, { from: '2026-12-20', to: '2026-12-01' }, { from: '2026-01-01', to: '2028-01-01' }]) {
    const res = await call(env, t.access_token, 'list_events', args);
    assert.equal(res.isError, true, JSON.stringify(args));
  }
  assert.equal((await rpc(env, t.access_token, 'tools/call', { name: 'delete_everything' })).json.error.code, -32602);
  assert.equal((await rpc(env, t.access_token, 'resources/list')).json.error.code, -32601);

  // Nothing private, and nothing from any other calendar, is reachable.
  const everything = JSON.stringify([info, (await call(env, t.access_token, 'list_events', { from: '2026-01-01', to: '2027-01-30' })).structuredContent, plan]);
  for (const secret of ['Secret recital', 'teamapp.com', cal.recoveryCode, 'go-tigers-2026', 'pw_hash', other.key]) assert.ok(!everything.includes(secret), secret);
});

test('AI-05: handshake-free clients (2026-07-28) are served on the same address', async () => {
  const env = on();
  const cal = await millerCalendar(env);
  const t = await connect(env, cal.key);
  const V = '2026-07-28';
  const meta = { 'io.modelcontextprotocol/protocolVersion': V, 'io.modelcontextprotocol/clientCapabilities': {} };
  const modern = (method, params = {}, headers = {}) => rpc(env, t.access_token, method, { ...params, _meta: meta },
    { 'mcp-protocol-version': V, 'mcp-method': method, ...(params.name ? { 'mcp-name': params.name } : {}), ...headers });

  const found = (await modern('server/discover')).json.result;
  assert.equal(found.resultType, 'complete');
  assert.ok(found.supportedVersions.includes(V) && found.supportedVersions.includes('2025-11-25'));
  assert.equal(found._meta['io.modelcontextprotocol/serverInfo'].name, 'skcedule');
  const list = (await modern('tools/list')).json.result;
  assert.equal(list.tools.length, 3);
  assert.deepEqual([list.resultType, list.cacheScope, typeof list.ttlMs], ['complete', 'public', 'number']);
  const res = (await modern('tools/call', { name: 'list_events', arguments: { to: '2026-12-16' } })).json.result;
  assert.equal(res.resultType, 'complete');
  assert.deepEqual(res.structuredContent.events.map((e) => e.title), ['Game vs Tigers']);
  const b64 = await modern('tools/call', { name: 'get_calendar' }, { 'mcp-name': `=?base64?${Buffer.from('get_calendar').toString('base64')}?=` });
  assert.equal(b64.status, 200);

  const cases = [
    [await modern('tools/list', {}, { 'mcp-method': 'tools/call' }), 400, -32020],
    [await modern('tools/list', {}, { 'mcp-protocol-version': '2025-11-25' }), 400, -32020],
    [await modern('tools/call', { name: 'get_calendar' }, { 'mcp-name': 'list_events' }), 400, -32020],
    [await modern('ping'), 404, -32601],
    [await modern('tools/call', { name: 'nope' }), 400, -32602],
    [await rpc(env, t.access_token, 'tools/list', { _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } }, { 'mcp-protocol-version': '2030-01-01', 'mcp-method': 'tools/list' }), 400, -32022],
    [await rpc(env, t.access_token, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': V } }, { 'mcp-protocol-version': V, 'mcp-method': 'tools/list' }), 400, -32602],
    [await rpc(env, t.access_token, 'tools/list', undefined, { 'mcp-protocol-version': '2001-01-01' }), 400, -32022],
  ];
  for (const [i, [r, status, code]] of cases.entries()) {
    assert.equal(r.status, status, `case ${i}`);
    assert.equal(r.json.error.code, code, `case ${i}`);
  }
});

test('AI-06: other websites, bad tokens and floods are turned away', async () => {
  const env = on();
  const cal = await millerCalendar(env);
  const t = await connect(env, cal.key);
  assert.equal((await rpc(env, t.access_token, 'ping', undefined, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await rpc(env, t.access_token, 'ping', undefined, { origin: 'https://claude.ai' })).status, 200);
  assert.equal((await rpc(env, 'x'.repeat(43), 'ping')).status, 401);
  assert.equal((await rpc(env, t.refresh_token, 'ping')).status, 401, 'a refresh token is not an access token');
  assert.equal((await raw(env, 'POST', `/mcp?access_token=${t.access_token}`, { body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).status, 401, 'tokens in the address are ignored');
  assert.equal((await raw(env, 'POST', '/mcp', { headers: { authorization: `Bearer ${t.access_token}`, 'content-type': 'application/json' }, form: undefined, body: undefined })).status, 400);
  // The editing cookie of a signed-in browser is no help here.
  assert.equal((await cal.client.request('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  let last;
  for (let i = 0; i < 245; i++) last = await rpc(env, t.access_token, 'ping');
  assert.equal(last.status, 429);
  env.clock += 10 * 60 * 1000 + 1;
  assert.equal((await rpc(env, t.access_token, 'ping')).status, 200);
});
