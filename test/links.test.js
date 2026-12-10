import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, Client, createCalendar, ORIGIN } from './helpers.js';

const withSender = (env) => Object.assign(env, { RESEND_API_KEY: 're_test', MAIL_FROM: 'skcedule <hello@example.org>' });
const tokenFrom = (message) => /\/email\/links\?t=([A-Za-z0-9_-]+)/.exec(message.text)[1];

async function saveAndConfirm(env, cal, email) {
  const res = await cal.client.put(`${cal.api}/link-email`, { email });
  assert.equal(res.status, 200, res.text);
  const token = tokenFrom(env.mail.at(-1));
  assert.equal((await new Client(env).post('/api/email/links', { token })).status, 200);
}

test('LINKS-01: the feature is off until a sender is configured', async () => {
  const env = makeEnv();
  const cal = await createCalendar(env);
  assert.equal((await new Client(env).get('/api/config')).json.emailEnabled, false);
  assert.equal((await cal.client.put(`${cal.api}/link-email`, { email: 'mom@example.org' })).status, 503);
  assert.equal((await new Client(env).post('/api/find-calendars', { email: 'mom@example.org' })).status, 503);
  assert.equal(env.mail.length, 0);
});

test('LINKS-02: only an editor can save or remove the address', async () => {
  const env = withSender(makeEnv());
  const cal = await createCalendar(env);
  const viewer = new Client(env);
  assert.equal((await viewer.put(`${cal.api}/link-email`, { email: 'mom@example.org' })).status, 401);
  assert.equal((await viewer.del(`${cal.api}/link-email`)).status, 401);
  assert.equal((await cal.client.put(`${cal.api}/link-email`, { email: 'nope' })).status, 400);
  assert.equal(env.mail.length, 0);
});

test('LINKS-03: saving sends a confirmation that also carries the calendar link', async () => {
  const env = withSender(makeEnv());
  const cal = await createCalendar(env);
  assert.equal((await new Client(env).get('/api/config')).json.emailEnabled, true);
  const res = await cal.client.put(`${cal.api}/link-email`, { email: ' Mom@Example.org ' });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json.linkEmail, { email: 'mo•@example.org', confirmed: false });
  assert.equal(env.mail.length, 1);
  assert.deepEqual(env.mail[0].to, ['mom@example.org']);
  assert.ok(env.mail[0].text.includes(`${ORIGIN}/c/${cal.key}`), 'the link is in the inbox straight away');

  // The editor sees a masked address; viewers see nothing about it.
  const editorView = await cal.client.get(cal.api);
  assert.deepEqual(editorView.json.linkEmail, { email: 'mo•@example.org', confirmed: false });
  const viewerView = await new Client(env).get(cal.api);
  assert.equal(viewerView.json.linkEmail, undefined);
  assert.ok(!editorView.text.includes('mom@example.org') && !viewerView.text.includes('example.org'));

  const token = tokenFrom(env.mail[0]);
  const info = await new Client(env).get(`/api/email/links?t=${token}`);
  assert.equal(info.json.calendarName, 'Miller family');
  assert.equal(info.json.email, 'mo•@example.org');
  const done = await new Client(env).post('/api/email/links', { token });
  assert.equal(done.status, 200);
  assert.equal(done.json.key, cal.key);
  assert.equal((await new Client(env).post('/api/email/links', { token })).status, 410, 'single use');
  assert.equal((await cal.client.get(cal.api)).json.linkEmail.confirmed, true);
});

test('LINKS-04: confirmation links expire after 24 hours', async () => {
  const env = withSender(makeEnv());
  const cal = await createCalendar(env);
  await cal.client.put(`${cal.api}/link-email`, { email: 'mom@example.org' });
  const token = tokenFrom(env.mail[0]);
  env.clock += 24 * 3600 * 1000 + 1000;
  assert.equal((await new Client(env).get(`/api/email/links?t=${token}`)).status, 410);
  assert.equal((await new Client(env).post('/api/email/links', { token })).status, 410);
});

test('LINKS-05: a confirmed address receives every calendar saved to it', async () => {
  const env = withSender(makeEnv());
  const a = await createCalendar(env, { name: 'Miller family' });
  const b = await createCalendar(env, { name: 'Grandkids <games>' });
  const other = await createCalendar(env, { name: 'Lopez family' });
  await saveAndConfirm(env, a, 'mom@example.org');
  await saveAndConfirm(env, b, 'mom@example.org');
  await saveAndConfirm(env, other, 'lopez@example.org');
  env.mail.length = 0;

  const res = await new Client(env).post('/api/find-calendars', { email: 'MOM@example.org' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true });
  assert.equal(env.mail.length, 1);
  const mail = env.mail[0];
  assert.deepEqual(mail.to, ['mom@example.org']);
  assert.ok(mail.text.includes(`${ORIGIN}/c/${a.key}`) && mail.text.includes(`${ORIGIN}/c/${b.key}`));
  assert.ok(!mail.text.includes(other.key), 'other people’s calendars are never included');
  assert.ok(mail.html.includes('Grandkids &lt;games&gt;'), 'names are escaped in the HTML part');
  assert.ok(!mail.text.includes('go-tigers-2026') && !mail.html.includes('go-tigers-2026'), 'never the password');
});

test('LINKS-06: the answer is the same whether or not the address is known', async () => {
  const env = withSender(makeEnv());
  const cal = await createCalendar(env);
  // Saved but never confirmed: treated exactly like an unknown address.
  await cal.client.put(`${cal.api}/link-email`, { email: 'mom@example.org' });
  env.mail.length = 0;
  const c = new Client(env);
  const pending = await c.post('/api/find-calendars', { email: 'mom@example.org' });
  const unknown = await c.post('/api/find-calendars', { email: 'nobody@example.org' });
  assert.equal(pending.status, 200);
  assert.deepEqual(pending.json, unknown.json);
  assert.equal(env.mail.length, 0);
  assert.equal((await c.post('/api/find-calendars', { email: 'not-an-email' })).status, 400);
});

test('LINKS-07: requests are limited per address and per connection', async () => {
  const env = withSender(makeEnv());
  const cal = await createCalendar(env);
  await saveAndConfirm(env, cal, 'mom@example.org');
  env.mail.length = 0;
  // Three a day per address, from any connection; extra requests are dropped without a different answer.
  for (let i = 0; i < 5; i++) {
    const res = await new Client(env, { ip: `198.51.100.${i}` }).post('/api/find-calendars', { email: 'mom@example.org' });
    assert.equal(res.status, 200);
  }
  assert.equal(env.mail.length, 3);
  // Five an hour per connection.
  const c = new Client(env, { ip: '198.51.100.99' });
  for (let i = 0; i < 5; i++) assert.equal((await c.post('/api/find-calendars', { email: `x${i}@example.org` })).status, 200);
  assert.equal((await c.post('/api/find-calendars', { email: 'x9@example.org' })).status, 429);
  env.clock += 24 * 3600 * 1000 + 1000;
  await new Client(env).post('/api/find-calendars', { email: 'mom@example.org' });
  assert.equal(env.mail.length, 4, 'the limit resets the next day');
});

test('LINKS-08: changing the address needs a new confirmation; removing it stops delivery', async () => {
  const env = withSender(makeEnv());
  const cal = await createCalendar(env);
  await saveAndConfirm(env, cal, 'mom@example.org');
  env.mail.length = 0;

  // Saving the same confirmed address again changes nothing and sends nothing.
  const same = await cal.client.put(`${cal.api}/link-email`, { email: 'mom@example.org' });
  assert.deepEqual(same.json.linkEmail, { email: 'mo•@example.org', confirmed: true });
  assert.equal(env.mail.length, 0);

  await cal.client.put(`${cal.api}/link-email`, { email: 'dad@example.org' });
  assert.equal(env.mail.length, 1);
  assert.equal((await cal.client.get(cal.api)).json.linkEmail.confirmed, false);
  env.mail.length = 0;
  await new Client(env).post('/api/find-calendars', { email: 'mom@example.org' });
  await new Client(env).post('/api/find-calendars', { email: 'dad@example.org' });
  assert.equal(env.mail.length, 0, 'the old address is gone and the new one is not confirmed yet');

  await saveAndConfirm(env, cal, 'dad@example.org');
  assert.equal((await cal.client.del(`${cal.api}/link-email`)).status, 200);
  assert.equal((await cal.client.get(cal.api)).json.linkEmail, null);
  env.mail.length = 0;
  await new Client(env).post('/api/find-calendars', { email: 'dad@example.org' });
  assert.equal(env.mail.length, 0);
});

test('LINKS-09: one address cannot be flooded with confirmation emails', async () => {
  const env = withSender(makeEnv());
  let sent = 0;
  for (let i = 0; i < 6; i++) {
    const cal = await createCalendar(env, { name: `Calendar ${i}` });
    const res = await cal.client.put(`${cal.api}/link-email`, { email: 'victim@example.org' });
    if (res.status === 200) sent++;
    else assert.equal(res.status, 429);
  }
  assert.equal(sent, 4);
  assert.equal(env.mail.length, 4);
});

test('LINKS-10: a failed send is reported and leaves nothing confirmed', async () => {
  const env = withSender(makeEnv());
  const cal = await createCalendar(env);
  env.mailStatus = 500;
  assert.equal((await cal.client.put(`${cal.api}/link-email`, { email: 'mom@example.org' })).status, 502);
  env.mailStatus = 200;
  await new Client(env).post('/api/find-calendars', { email: 'mom@example.org' });
  assert.equal(env.mail.length, 0);
});

test('LINKS-11: an email given while creating a calendar is saved, pending confirmation', async () => {
  const env = withSender(makeEnv());
  const res = await new Client(env).post('/api/calendars', {
    name: 'Miller family', tz: 'America/New_York', password: 'go-tigers-2026', email: 'Mom@example.org',
  });
  assert.equal(res.status, 201, res.text);
  assert.deepEqual(res.json.linkEmail, { email: 'mo•@example.org', confirmed: false });
  assert.equal(env.mail.length, 1);
  assert.ok(env.mail[0].text.includes(`${ORIGIN}/c/${res.json.key}`));
  assert.equal((await new Client(env).post('/api/email/links', { token: tokenFrom(env.mail[0]) })).status, 200);
  env.mail.length = 0;
  await new Client(env).post('/api/find-calendars', { email: 'mom@example.org' });
  assert.equal(env.mail.length, 1);
});

test('LINKS-12: a bad address stops creation; a failed send or a server without email does not', async () => {
  const count = async (env) => (await env.DB.prepare('SELECT COUNT(*) AS n FROM calendars').first()).n;
  const fields = { name: 'Miller family', tz: 'America/New_York', password: 'go-tigers-2026' };

  const env = withSender(makeEnv());
  const bad = await new Client(env).post('/api/calendars', { ...fields, email: 'not-an-email' });
  assert.equal(bad.status, 400);
  assert.equal(await count(env), 0, 'nothing is created when the address is mistyped');

  env.mailStatus = 500;
  const failed = await new Client(env).post('/api/calendars', { ...fields, email: 'mom@example.org' });
  assert.equal(failed.status, 201);
  assert.ok(failed.json.recoveryCode && failed.json.emailError);
  assert.equal(failed.json.linkEmail, undefined);
  const owner = new Client(env);
  await owner.post(`/api/c/${failed.json.key}/unlock`, { password: 'go-tigers-2026' });
  assert.equal((await owner.get(`/api/c/${failed.json.key}`)).json.linkEmail, null, 'no half-saved address is left behind');
  env.mailStatus = 200;

  const blank = await new Client(env).post('/api/calendars', { ...fields, email: '  ' });
  assert.equal(blank.status, 201, 'the field is optional');
  assert.equal(env.mail.length, 0);

  const off = makeEnv();
  const ignored = await new Client(off).post('/api/calendars', { ...fields, email: 'mom@example.org' });
  assert.equal(ignored.status, 201);
  assert.equal(ignored.json.linkEmail, undefined);
  assert.equal(off.mail.length, 0);
});
