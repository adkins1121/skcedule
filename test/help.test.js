import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeEnv, Client } from './helpers.js';
import { FAQ, faqSections, helpContact } from '../public/faq.js';
import { supportEmail } from '../src/mail.js';

const items = FAQ.flatMap((g) => g.items);
const words = (html) => html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;

test('HELP-01: every question has a unique id, a short question and a short answer', () => {
  const ids = [...FAQ.map((g) => `faq-${g.id}`), ...items.map((i) => i.id)];
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  for (const item of items) {
    assert.match(item.id, /^[a-z][a-z0-9-]*$/);
    assert.ok(words(item.q) <= 14, `question is short: ${item.q}`);
    const answer = item.a({ supportEmail: 'help@example.org' });
    assert.ok(words(answer) <= 110, `answer is short (${words(answer)} words): ${item.q}`);
  }
});

test('HELP-02: covers the questions relatives and parents ask', () => {
  for (const id of ['no-app', 'up-to-date', 'phone-calendar', 'twice', 'weekly-email', 'lost-link', 'team-apps', 'share', 'password', 'privacy']) {
    assert.ok(items.some((i) => i.id === id), `has ${id}`);
  }
  const all = items.map((i) => i.a({})).join(' ');
  assert.match(all, /TeamSnap/);
  assert.match(all, /Apple Calendar/);
  assert.match(all, /Google Calendar/);
  assert.match(all, /Unsubscribe/);
});

test('HELP-03: the page is native, keyboard-friendly <details> with ids for deep links', () => {
  const html = faqSections({ open: 'phone-calendar' });
  assert.equal((html.match(/<details class="faq"/g) || []).length, items.length);
  assert.match(html, /<details class="faq" id="phone-calendar" open>/);
  assert.equal((html.match(/<h2 /g) || []).length, FAQ.length);
});

test('HELP-04: the help inbox appears only when SUPPORT_EMAIL is a real-looking address', async () => {
  assert.equal(supportEmail({}), null);
  assert.equal(supportEmail({ SUPPORT_EMAIL: 'not an email' }), null);
  assert.equal(supportEmail({ SUPPORT_EMAIL: ' help@example.org ' }), 'help@example.org');

  assert.doesNotMatch(helpContact({}), /mailto:/);
  assert.match(helpContact({}), /Ask the parent who shared the calendar/);
  assert.match(helpContact({ supportEmail: 'help@example.org' }), /href="mailto:help@example\.org\?subject=Help%20with%20skcedule"/);
  const privacy = items.find((i) => i.id === 'privacy');
  assert.doesNotMatch(privacy.a({}), /mailto:/);
  assert.match(privacy.a({ supportEmail: 'help@example.org' }), /mailto:help@example\.org/);

  const off = await new Client(makeEnv()).get('/api/config');
  assert.equal(off.json.supportEmail, null);
  const on = await new Client(makeEnv({ SUPPORT_EMAIL: 'help@example.org' })).get('/api/config');
  assert.equal(on.json.supportEmail, 'help@example.org');
});

test('HELP-05: Help is linked from the home page, the calendar, the add-to-calendar sheet and error pages', () => {
  const views = readFileSync(new URL('../public/views.js', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /if \(path === '\/help'\) return \{ name: 'help' \}/);
  assert.match(app, /href="\/help#phone-calendar"/);
  assert.match(views, /<a class="top-help" href="\/help" data-link>/, 'calendar header');
  assert.match(views, /Questions\? Get help/, 'calendar footer and error pages');
  assert.match(views, /Read the easy answers/, 'home page');
});
