import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, Client, createCalendar, ORIGIN } from './helpers.js';
import { appleClientSecret, decodeJwtPayload } from '../src/social.js';
import { handleRequest } from '../src/app.js';

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const idToken = (claims) => `${b64url({ alg: 'RS256' })}.${b64url(claims)}.sig`;
const confirmToken = (m) => /\/email\/links\?t=([A-Za-z0-9_-]+)/.exec(m.text)[1];

function setup(extra = {}) {
  return makeEnv({
    RESEND_API_KEY: 're_test', MAIL_FROM: 'skcedule <hello@example.org>',
    GOOGLE_CLIENT_ID: 'gid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'gsecret', ...extra,
  });
}

async function calendarWithEmail(env, email = 'mom@example.org') {
  const cal = await createCalendar(env);
  await cal.client.put(`${cal.api}/link-email`, { email });
  await new Client(env).post('/api/email/links', { token: confirmToken(env.mail.at(-1)) });
  return cal;
}

const raw = (env, path, init = {}) => handleRequest(new Request(ORIGIN + path, {
  ...init, headers: { 'cf-connecting-ip': '203.0.113.5', ...(init.headers || {}) },
}), env, {});

// Starts a Google sign-in and returns what the provider would be sent.
async function start(env, key) {
  const res = await raw(env, `/auth/google/start?key=${key}`);
  assert.equal(res.status, 303);
  const to = new URL(res.headers.get('location'));
  assert.equal(to.origin + to.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  return Object.fromEntries(to.searchParams);
}

function tokenEndpoint(env, claims) {
  env.feeds.set('https://oauth2.googleapis.com/token', () => ({
    body: JSON.stringify({ id_token: idToken(claims) }),
    headers: { 'content-type': 'application/json' },
  }));
}

const fragment = (res) => new URL(res.headers.get('location')).hash;

test('SOCIAL-01: offered only when the provider is set up, email works and an address is confirmed', async () => {
  const off = makeEnv({ RESEND_API_KEY: 're', MAIL_FROM: 'x@example.org' });
  const a = await calendarWithEmail(off);
  assert.deepEqual((await new Client(off).get(a.api)).json.signInProviders, []);
  assert.equal((await raw(off, `/auth/google/start?key=${a.key}`)).status, 404);

  const env = setup();
  const noEmail = await createCalendar(env);
  assert.deepEqual((await new Client(env).get(noEmail.api)).json.signInProviders, []);
  const b = await calendarWithEmail(env);
  assert.deepEqual((await new Client(env).get(b.api)).json.signInProviders, ['google']);
});

test('SOCIAL-02: a matching verified Google email unlocks editing through a one-time fragment token', async () => {
  const env = setup();
  const cal = await calendarWithEmail(env);
  const q = await start(env, cal.key);
  assert.equal(q.redirect_uri, `${ORIGIN}/auth/google/callback`);
  assert.equal(q.scope, 'openid email');
  assert.equal(q.code_challenge_method, 'S256');

  tokenEndpoint(env, { iss: 'https://accounts.google.com', aud: 'gid.apps.googleusercontent.com', exp: env.clock / 1000 + 300,
    nonce: q.nonce, email: 'Mom@Example.org', email_verified: true });
  const sent = [];
  const realFetch = env.fetchImpl;
  env.fetchImpl = async (u, init) => { if (String(u).includes('oauth2.googleapis.com')) sent.push(new URLSearchParams(init.body)); return realFetch(u, init); };
  const res = await raw(env, `/auth/google/callback?state=${q.state}&code=abc`);
  assert.equal(res.status, 303);
  assert.equal(sent[0].get('client_secret'), 'gsecret');
  assert.equal(sent[0].get('code'), 'abc');
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sent[0].get('code_verifier')))).toString('base64url');
  assert.equal(challenge, q.code_challenge, 'the PKCE verifier matches the challenge');
  const hash = fragment(res);
  assert.match(hash, /^#signin=[A-Za-z0-9_-]{43}$/);
  assert.ok(res.headers.get('location').startsWith(`${ORIGIN}/c/${cal.key}#`));

  const browser = new Client(env);
  assert.equal((await browser.post(`${cal.api}/signin`, { token: hash.slice(8) })).status, 200);
  assert.equal((await browser.get(cal.api)).json.editing, true);

  const replay = await raw(env, `/auth/google/callback?state=${q.state}&code=abc`);
  assert.equal(new URL(replay.headers.get('location')).searchParams.get('signin-error'), 'expired', 'state is single use');
});

test('SOCIAL-03: another email, an unverified email, a wrong nonce or audience never unlocks', async () => {
  const env = setup();
  const cal = await calendarWithEmail(env);
  const base = { iss: 'https://accounts.google.com', aud: 'gid.apps.googleusercontent.com', email_verified: true };
  const cases = [
    [{ email: 'stranger@example.org' }, '#signin-error=nomatch'],
    [{ email: 'mom@example.org', email_verified: false }, '#signin-error=failed'],
    [{ email: 'mom@example.org', nonce: 'wrong' }, '#signin-error=failed'],
    [{ email: 'mom@example.org', aud: 'someone-else' }, '#signin-error=failed'],
    [{ email: 'mom@example.org', iss: 'https://evil.example' }, '#signin-error=failed'],
  ];
  for (const [claims, expected] of cases) {
    const q = await start(env, cal.key);
    tokenEndpoint(env, { ...base, exp: env.clock / 1000 + 300, nonce: q.nonce, ...claims });
    const res = await raw(env, `/auth/google/callback?state=${q.state}&code=abc`);
    assert.equal(fragment(res), expected, JSON.stringify(claims));
  }
  const q = await start(env, cal.key);
  assert.equal(fragment(await raw(env, `/auth/google/callback?state=${q.state}&error=access_denied`)), '#signin-error=cancelled');
});

test('SOCIAL-04: a sign-in left open more than 10 minutes expires', async () => {
  const env = setup();
  const cal = await calendarWithEmail(env);
  const q = await start(env, cal.key);
  env.clock += 10 * 60 * 1000 + 1;
  const res = await raw(env, `/auth/google/callback?state=${q.state}&code=abc`);
  assert.equal(new URL(res.headers.get('location')).searchParams.get('signin-error'), 'expired');
});

test('SOCIAL-05: Apple uses a signed client secret and a form POST callback', async () => {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64');
  const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
  const env = setup({ APPLE_CLIENT_ID: 'com.skcedule.web', APPLE_TEAM_ID: 'TEAM123', APPLE_KEY_ID: 'KEY123', APPLE_PRIVATE_KEY: pem });

  const secret = await appleClientSecret(env, env.clock);
  const [h, p, sig] = secret.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'KEY123' });
  assert.equal(decodeJwtPayload(secret).sub, 'com.skcedule.web');
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, keys.publicKey,
    Buffer.from(sig, 'base64url'), new TextEncoder().encode(`${h}.${p}`)), 'signature verifies');

  const cal = await calendarWithEmail(env);
  assert.deepEqual((await new Client(env).get(cal.api)).json.signInProviders, ['google', 'apple']);
  const res = await raw(env, `/auth/apple/start?key=${cal.key}`);
  const q = Object.fromEntries(new URL(res.headers.get('location')).searchParams);
  assert.equal(q.response_mode, 'form_post');
  env.feeds.set('https://appleid.apple.com/auth/token', () => ({
    body: JSON.stringify({ id_token: idToken({ iss: 'https://appleid.apple.com', aud: 'com.skcedule.web',
      exp: env.clock / 1000 + 300, nonce: q.nonce, email: 'mom@example.org', email_verified: 'true' }) }),
  }));
  const cb = await raw(env, '/auth/apple/callback', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://appleid.apple.com' },
    body: new URLSearchParams({ state: q.state, code: 'xyz' }).toString(),
  });
  assert.match(fragment(cb), /^#signin=/);
});
