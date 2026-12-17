import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, Client, createCalendar, ORIGIN } from './helpers.js';

const withSender = (env) => Object.assign(env, { RESEND_API_KEY: 're_test', MAIL_FROM: 'skcedule <hello@example.org>' });
const confirmToken = (message) => /\/email\/links\?t=([A-Za-z0-9_-]+)/.exec(message.text)[1];
const signinToken = (message) => /#signin=([A-Za-z0-9_-]+)/.exec(message.text)[1];

async function calendarWithEmail(env, email = 'mom@example.org') {
  const cal = await createCalendar(env);
  assert.equal((await cal.client.put(`${cal.api}/link-email`, { email })).status, 200);
  assert.equal((await new Client(env).post('/api/email/links', { token: confirmToken(env.mail.at(-1)) })).status, 200);
  env.mail.length = 0;
  return cal;
}

test('SIGNIN-01: the option shows only when email works and a confirmed address is saved', async () => {
  const plain = makeEnv();
  const a = await createCalendar(plain);
  assert.equal((await new Client(plain).get(a.api)).json.signInByEmail, false);
  assert.equal((await new Client(plain).post(`${a.api}/signin-link`, {})).status, 503);

  const env = withSender(makeEnv());
  const b = await createCalendar(env);
  await b.client.put(`${b.api}/link-email`, { email: 'mom@example.org' });
  assert.equal((await new Client(env).get(b.api)).json.signInByEmail, false, 'pending is not enough');
  await new Client(env).post('/api/email/links', { token: confirmToken(env.mail.at(-1)) });
  const viewer = await new Client(env).get(b.api);
  assert.equal(viewer.json.signInByEmail, true);
  assert.ok(!viewer.text.includes('example.org'), 'the address itself is never shown to viewers');
});

test('SIGNIN-02: the link goes to the saved address and unlocks editing once, on any device', async () => {
  const env = withSender(makeEnv());
  const cal = await calendarWithEmail(env);
  const phone = new Client(env, { ip: '198.51.100.7' });
  const res = await phone.post(`${cal.api}/signin-link`, {});
  assert.equal(res.status, 200);
  assert.equal(env.mail.length, 1);
  assert.deepEqual(env.mail[0].to, ['mom@example.org']);
  assert.ok(env.mail[0].text.includes(`${ORIGIN}/c/${cal.key}#signin=`), 'the token is in the fragment');

  const token = signinToken(env.mail[0]);
  assert.equal((await phone.get(cal.api)).json.editing, false);
  const ok = await phone.post(`${cal.api}/signin`, { token });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await phone.get(cal.api)).json.editing, true);
  assert.equal((await phone.post(`${cal.api}/events`, { title: 'Practice', date: '2026-12-12', start: '09:00' })).status, 201);

  const again = await new Client(env).post(`${cal.api}/signin`, { token });
  assert.equal(again.status, 410, 'single use');
});

test('SIGNIN-03: with no saved address the reply is the same and nothing is sent', async () => {
  const env = withSender(makeEnv());
  const cal = await createCalendar(env);
  const res = await new Client(env).post(`${cal.api}/signin-link`, {});
  assert.equal(res.status, 200);
  assert.equal(env.mail.length, 0);
});

test('SIGNIN-04: links expire after 15 minutes and only work for their own calendar', async () => {
  const env = withSender(makeEnv());
  const cal = await calendarWithEmail(env);
  const other = await calendarWithEmail(env, 'dad@example.org');
  await new Client(env).post(`${cal.api}/signin-link`, {});
  const token = signinToken(env.mail.at(-1));
  assert.equal((await new Client(env).post(`${other.api}/signin`, { token })).status, 410, 'wrong calendar');
  assert.equal((await new Client(env).post(`${cal.api}/signin`, { token })).status, 200, 'still good after a wrong-calendar try');

  await new Client(env).post(`${cal.api}/signin-link`, {});
  const late = signinToken(env.mail.at(-1));
  env.clock += 15 * 60 * 1000 + 1;
  assert.equal((await new Client(env).post(`${cal.api}/signin`, { token: late })).status, 410);
});

test('SIGNIN-05: changing the address or the password cancels links already sent', async () => {
  const env = withSender(makeEnv());
  const cal = await calendarWithEmail(env);
  await new Client(env).post(`${cal.api}/signin-link`, {});
  const beforeEmailChange = signinToken(env.mail.at(-1));
  await cal.client.put(`${cal.api}/link-email`, { email: 'new@example.org' });
  assert.equal((await new Client(env).post(`${cal.api}/signin`, { token: beforeEmailChange })).status, 410);

  const cal2 = await calendarWithEmail(env, 'gran@example.org');
  await new Client(env).post(`${cal2.api}/signin-link`, {});
  const beforePwChange = signinToken(env.mail.at(-1));
  const pw = await cal2.client.post(`${cal2.api}/password`, { currentPassword: 'go-tigers-2026', newPassword: 'go-lions-2027' });
  assert.equal(pw.status, 200, pw.text);
  assert.equal((await new Client(env).post(`${cal2.api}/signin`, { token: beforePwChange })).status, 410);
});

test('SIGNIN-06: the inbox cannot be flooded, and bad tokens count as failed tries', async () => {
  const env = withSender(makeEnv());
  const cal = await calendarWithEmail(env);
  for (let i = 0; i < 9; i++) {
    const res = await new Client(env, { ip: `198.51.100.${i + 1}` }).post(`${cal.api}/signin-link`, {});
    assert.equal(res.status, 200, 'the reply never changes');
  }
  assert.equal(env.mail.length, 6, 'at most 6 per calendar per hour');

  const guesser = new Client(env, { ip: '192.0.2.9' });
  for (let i = 0; i < 8; i++) {
    assert.equal((await guesser.post(`${cal.api}/signin`, { token: 'x'.repeat(43) })).status, 410);
  }
  assert.equal((await guesser.post(`${cal.api}/signin`, { token: 'x'.repeat(43) })).status, 429);
});
