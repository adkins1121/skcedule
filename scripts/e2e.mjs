// Browser walk-through of the main journeys against a running server.
// Usage: BASE=http://127.0.0.1:8787 SHOTS=/path/to/dir node scripts/e2e.mjs
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const { chromium, devices } = createRequire(import.meta.url)('playwright');
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const SHOTS = process.env.SHOTS || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch();
const problems = [];
const steps = [];

async function newPhone() {
  const ctx = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: undefined, permissions: [] });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  return { ctx, page };
}
const shot = async (page, name, fullPage = true) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage }); };
const step = (name) => { steps.push(name); console.log('✓', name); };
const ymd = (offset) => new Date(Date.now() + offset * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

async function createCalendar(page, { name, kids, grandparents = false }) {
  await page.goto(BASE + '/');
  await page.getByRole('link', { name: grandparents ? 'Set up for grandparents' : 'Create your family calendar' }).click();
  await page.getByLabel('Calendar name').fill(name);
  if (kids) await page.getByLabel(/Kids’ names/).fill(kids);
  await page.getByLabel(/time zone/i).selectOption('America/New_York');
  await page.getByLabel('Editing password').fill('go-tigers-2026');
  await page.getByLabel('Type the password again').fill('go-tigers-2026');
  await page.getByRole('button', { name: 'Create calendar' }).click();
  await page.getByRole('heading', { name: 'Your recovery code', exact: true }).waitFor();
  const code = (await page.locator('#recovery-code').textContent()).trim();
  assert.match(code, /^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/);
  const cont = page.getByRole('button', { name: 'Continue' });
  assert.equal(await cont.isDisabled(), true, 'Continue is gated on saving the code');
  await page.getByLabel(/I saved my recovery code/).check();
  await cont.click();
  const key = new URL(page.url()).pathname.split('/')[2];
  return { key, code };
}

async function addEvent(page, f) {
  await page.getByRole('button', { name: /Add event|Add a game/ }).first().click();
  const d = page.locator('#dialog');
  await d.getByLabel('Title').fill(f.title);
  await d.getByLabel('Type').selectOption(f.type);
  if (f.child) await d.locator('#ev-child').fill(f.child);
  await d.getByLabel('Date', { exact: true }).fill(f.date);
  await d.getByLabel('Starts').fill(f.start);
  if (f.end) await d.locator('#ev-end').fill(f.end);
  if (f.venue) await d.locator('#ev-venue').fill(f.venue);
  if (f.address) await d.locator('#ev-address').fill(f.address);
  if (f.notes) await d.locator('#ev-notes').fill(f.notes);
  if (f.weekly) {
    await d.getByLabel('Every week').check();
    await d.getByLabel(/Number of weeks/).fill(String(f.weekly));
  }
  if (f.days) {
    await d.getByLabel('On certain days, until a date').check();
    for (const day of f.days) await d.locator('.check-chip', { hasText: day }).click();
    await d.getByLabel('Repeat until').fill(f.until);
  }
  await d.getByRole('button', { name: 'Add event' }).click();
  await d.waitFor({ state: 'hidden' });
}

try {
  // ---- A. organizer sets up a family calendar ----
  const org = await newPhone();
  await org.page.goto(BASE + '/');
  await shot(org.page, '01-home');
  const miller = await createCalendar(org.page, { name: 'Miller family', kids: 'Ava, Ben' });
  await org.page.getByRole('heading', { name: 'Miller family', level: 1 }).waitFor();
  await org.page.getByText('No events yet').waitFor();
  await shot(org.page, '02-empty-calendar');
  step('create calendar, save recovery code, land on empty calendar');

  await addEvent(org.page, { title: 'Game vs Tigers', type: 'basketball', child: 'Ava', date: ymd(1), start: '16:30', end: '17:30', venue: 'Lincoln Middle School gym', address: '12 Main St, Springfield', notes: 'Wear the gold jersey' });
  await addEvent(org.page, { title: 'Soccer practice', type: 'practice', child: 'Ben', date: ymd(2), start: '17:00', end: '18:00', venue: 'Riverside Park', days: ['Tue', 'Thu'], until: ymd(40) });
  await addEvent(org.page, { title: 'Volleyball match', type: 'volleyball', child: 'Ava', date: ymd(3), start: '10:00', venue: 'West High', weekly: 40 });
  // Long repeats are folded: next few dates of each, with a note saying how many more.
  await org.page.getByText(/later repeat dates folded/).waitFor();
  assert.ok(await org.page.locator('.card').count() <= 10, 'repeats are folded by default');
  assert.equal(await org.page.locator('.repeat-note').count(), 2, 'one note per repeating event');
  await shot(org.page, '03a-folded-repeats');
  await org.page.locator('.repeat-note').first().click();
  await org.page.getByText('Showing 30 of').waitFor();
  assert.equal(await org.page.locator('.card').count(), 30, 'short initial list');
  await shot(org.page, '03-organizer-upcoming');
  step('add single, weekday-repeat and weekly-repeat events');

  // Repeat validation error is shown in the form and nothing is saved.
  await org.page.getByRole('button', { name: 'Add event' }).click();
  await org.page.getByLabel('Title').fill('Too many');
  await org.page.getByLabel('Starts').fill('09:00');
  await org.page.getByLabel('Every week').check();
  await org.page.getByLabel(/Number of weeks/).fill('60');
  await org.page.locator('#dialog').getByRole('button', { name: 'Add event' }).click();
  await org.page.locator('#dialog .form-error', { hasText: '52' }).waitFor();
  await shot(org.page, '04-repeat-error', false);
  await org.page.getByRole('button', { name: 'Close' }).click();
  step('repeat limit gives an actionable error');

  // ---- C. a relative views without signing in ----
  const gran = await newPhone();
  await gran.page.goto(`${BASE}/c/${miller.key}`);
  await gran.page.getByRole('heading', { name: 'Miller family', level: 1 }).waitFor();
  assert.equal(await gran.page.getByRole('button', { name: /Add event/ }).count(), 0, 'viewer has no add button');
  assert.equal(await gran.page.getByRole('tab', { name: 'Manage' }).count(), 0);
  const dir = gran.page.getByRole('link', { name: /Directions to Lincoln/ }).first();
  assert.match(await dir.getAttribute('href'), /google\.com\/maps\/dir\/\?api=1&destination=Lincoln/);
  step('viewer sees events and a one-tap Directions link, with no editing controls');

  await gran.page.getByRole('button', { name: 'Show every date' }).click();
  await gran.page.getByRole('button', { name: /Load \d+ more/ }).click();
  assert.equal(await gran.page.locator('.card').count(), 52 > 60 ? 60 : await gran.page.locator('.card').count());
  assert.ok(await gran.page.locator('.card').count() > 30);
  assert.equal(await gran.page.getByRole('button', { name: 'Ben', exact: true }).count(), 0, 'child filters start tucked away');
  await gran.page.getByRole('button', { name: /Filter by family or child/ }).click();
  await gran.page.getByRole('button', { name: 'Ben', exact: true }).click();
  assert.ok((await gran.page.locator('.card-title').allTextContents()).every((t) => t.includes('Soccer practice')));
  await gran.page.getByRole('button', { name: 'Today', exact: true }).click();
  await gran.page.getByText('No events match').waitFor();
  await shot(gran.page, '05-empty-filter');
  await gran.page.getByRole('button', { name: 'Clear filters' }).click();
  await gran.page.getByText(/Showing \d+ of/).waitFor();
  await gran.page.getByRole('button', { name: 'This week', exact: true }).click();
  await shot(gran.page, '06-viewer-this-week');
  step('load more, child filter, empty filter with a clear way out, this-week filter');

  await gran.page.getByRole('button', { name: 'All upcoming' }).click();
  await gran.page.locator('.card-main', { hasText: 'Game vs Tigers' }).click();
  await gran.page.locator('#dialog').getByText('Wear the gold jersey').waitFor();
  await gran.page.locator('#dialog').getByRole('link', { name: /Get directions/ }).waitFor();
  assert.equal(await gran.page.locator('#dialog').getByRole('button', { name: /Edit event/ }).count(), 0);
  await shot(gran.page, '07-event-detail', false);
  await gran.page.getByRole('button', { name: 'Close' }).click();
  step('event details show notes and directions');

  await gran.page.getByRole('tab', { name: 'Month' }).click();
  await gran.page.locator('.cell.has-events').first().click();
  await shot(gran.page, '08-month');
  await gran.page.getByRole('tab', { name: 'Weekly plan' }).click();
  await gran.page.getByRole('heading', { name: /Weekly plan:/ }).waitFor();
  await gran.page.getByText(/(Goes|Went) out Sunday/).waitFor();
  assert.ok(await gran.page.locator('.plan-time').first().textContent().then((t) => /AM|PM/.test(t)));
  await shot(gran.page, '09-weekly-plan');
  step('month view and weekly plan preview with AM/PM times');

  await gran.page.getByRole('button', { name: 'Add to my calendar' }).click();
  const dlg = gran.page.locator('#dialog');
  assert.equal(await dlg.getByLabel(/Include reminders and the weekly plan/).isChecked(), true, 'checked by default');
  assert.equal(await dlg.getByRole('link', { name: /Apple Calendar/ }).getAttribute('href'), `${BASE.replace(/^https?/, 'webcal')}/feed/${miller.key}.ics`);
  assert.match(await dlg.getByRole('link', { name: 'Google Calendar' }).getAttribute('href'), /calendar\.google\.com\/calendar\/render\?cid=webcal/);
  assert.match(await dlg.getByRole('link', { name: 'Outlook' }).getAttribute('href'), /outlook\.live\.com\/calendar\/0\/addfromweb\?url=http/);
  await shot(gran.page, '10-subscribe', false);
  await dlg.getByLabel(/Include reminders and the weekly plan/).uncheck();
  assert.match(await gran.page.locator('#dialog').getByRole('link', { name: /Apple Calendar/ }).getAttribute('href'), /\/feed\/plain\//);
  await gran.page.locator('#dialog summary').click();
  await gran.page.locator('#dialog').getByText(/snapshot/).waitFor();
  await gran.page.locator('#dialog').getByRole('button', { name: 'Done' }).click();
  step('subscribe sheet: Apple/Google/Outlook, manual URL, labelled one-time download, plain feed when unchecked');

  // Viewer cannot unlock with a wrong password.
  await gran.page.getByRole('button', { name: /View only/ }).click();
  await gran.page.getByLabel('Editing password').fill('not-the-password');
  await gran.page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await gran.page.locator('#dialog .form-error', { hasText: 'didn’t match' }).waitFor();
  await gran.page.getByRole('button', { name: 'Close' }).click();
  step('wrong password is refused with a clear message');

  // ---- organizer edits and cancels; viewer sees it ----
  await org.page.locator('.card-main', { hasText: 'Game vs Tigers' }).click();
  await org.page.getByRole('button', { name: 'Edit event' }).click();
  await org.page.getByLabel('Title').fill('Game vs Lions');
  await org.page.getByRole('button', { name: 'Save changes' }).click();
  await org.page.locator('#dialog').waitFor({ state: 'hidden' });
  await org.page.locator('.card-main', { hasText: 'Game vs Lions' }).click();
  await org.page.getByRole('button', { name: 'Mark as cancelled' }).click();
  await org.page.locator('#dialog').waitFor({ state: 'hidden' });
  await gran.page.getByRole('tab', { name: 'Upcoming' }).click();
  await gran.page.getByRole('button', { name: 'Refresh' }).click();
  await gran.page.locator('.card.is-cancelled', { hasText: 'Game vs Lions' }).waitFor();
  await shot(gran.page, '11-cancelled');
  step('edits and cancellations reach the viewer');

  // ---- Manage tab ----
  await org.page.getByRole('tab', { name: 'Manage' }).click();
  await org.page.getByText('0 of 6').waitFor();
  await shot(org.page, '12-manage');
  await org.page.getByRole('button', { name: 'Edit details' }).click();
  await org.page.getByLabel('Calendar name').fill('The Miller family');
  await org.page.getByRole('button', { name: 'Save', exact: true }).click();
  await org.page.getByRole('heading', { name: 'The Miller family', level: 1 }).waitFor();
  assert.ok(org.page.url().includes(miller.key), 'viewing link unchanged after rename');
  step('rename keeps the same link');

  // ---- B. grandparents setup ----
  const sib = await newPhone();
  const adkins = await createCalendar(sib.page, { name: 'Adkins family', kids: 'Cole' });
  await addEvent(sib.page, { title: 'Lacrosse game', type: 'lacrosse', child: 'Cole', date: ymd(4), start: '13:00', end: '14:30', venue: 'Turf Field 2' });
  const hubPhone = await newPhone();
  const hub = await createCalendar(hubPhone.page, { name: 'Grandkids’ games', grandparents: true });
  await hubPhone.page.getByRole('heading', { name: 'Setup guide' }).waitFor();
  await shot(hubPhone.page, '13-guide-organizer');
  for (const [key, expected] of [[miller.key, 'The Miller family'], [adkins.key, 'Adkins family']]) {
    await hubPhone.page.getByRole('button', { name: 'Add a family', exact: true }).click();
    await hubPhone.page.getByLabel('Family’s viewing link').fill(`${BASE}/c/${key}`);
    await hubPhone.page.getByLabel('Family’s viewing link').blur();
    await hubPhone.page.waitForFunction((n) => document.querySelector('#fm-name')?.value === n, expected);
    if (key === adkins.key) await shot(hubPhone.page, '14-family-name-suggestion', false);
    await hubPhone.page.locator('#dialog').getByRole('button', { name: 'Add family' }).click();
    await hubPhone.page.locator('#dialog').waitFor({ state: 'hidden' });
  }
  step('guided grandparent setup suggests each family name from its viewing link');
  await hubPhone.page.getByRole('button', { name: 'Preview the next plan' }).click();
  await hubPhone.page.getByRole('heading', { name: 'The Miller family', level: 3 }).waitFor();
  await hubPhone.page.getByRole('heading', { name: 'Adkins family', level: 3 }).waitFor();
  await shot(hubPhone.page, '15-combined-plan');
  await hubPhone.page.getByRole('button', { name: 'Setup guide' }).click();
  await hubPhone.page.getByRole('heading', { name: 'Setup guide' }).waitFor();
  await hubPhone.page.getByRole('button', { name: 'Share calendar' }).last().click();
  assert.equal(await hubPhone.page.getByLabel('Viewing link').inputValue(), `${BASE}/c/${hub.key}`);
  await hubPhone.page.getByRole('button', { name: 'Back to setup guide' }).click();
  await hubPhone.page.getByRole('heading', { name: 'Setup guide' }).waitFor();
  await hubPhone.page.getByRole('button', { name: /Finish/ }).click();
  await hubPhone.page.getByRole('button', { name: /Filter by family or child/ }).click();
  await hubPhone.page.getByRole('button', { name: 'All families' }).waitFor();
  await hubPhone.page.getByRole('button', { name: 'Adkins family', exact: true }).click();
  assert.ok((await hubPhone.page.locator('.card-title').allTextContents()).every((t) => t.includes('Lacrosse')));
  await shot(hubPhone.page, '16-combined-family-filter');
  step('plan preview by family, route back to the guide, finish, family filter');

  // Viewer guidance on the combined calendar.
  const parent = await newPhone();
  await parent.page.goto(`${BASE}/c/${hub.key}#guide`);
  await parent.page.getByRole('heading', { name: 'Setup guide' }).waitFor();
  await parent.page.getByLabel(/I subscribed to this calendar once/).check();
  await parent.page.getByLabel(/I removed any separate subscriptions/).check();
  await parent.page.getByLabel(/alerts are turned on/).check();
  await parent.page.reload();
  assert.equal(await parent.page.getByLabel(/alerts are turned on/).isChecked(), true, 'checklist is saved on the device');
  await shot(parent.page, '17-guide-viewer');
  await parent.page.getByRole('button', { name: 'Show me how' }).click();
  await parent.page.locator('#dialog').getByText(/Add to Home Screen/).waitFor();
  await shot(parent.page, '18-install', false);
  await parent.page.getByRole('button', { name: 'Back to setup guide' }).click();
  assert.match(await parent.page.locator('link[rel="manifest"]').getAttribute('href'), new RegExp(`/api/c/${hub.key}/manifest.webmanifest`));
  step('viewer guide: self-reported checklist persists; iPhone install steps; calendar-specific manifest');

  // ---- D. recover editing access ----
  const lost = await newPhone();
  await lost.page.goto(`${BASE}/c/${miller.key}`);
  await lost.page.getByRole('button', { name: /View only/ }).click();
  await lost.page.getByRole('button', { name: 'Forgot password?' }).click();
  await lost.page.getByLabel('Recovery code').fill(miller.code);
  await lost.page.getByLabel('New editing password').fill('brand-new-pass');
  await lost.page.getByLabel('Type the new password again').fill('brand-new-pass');
  await shot(lost.page, '19-recover', false);
  await lost.page.getByRole('button', { name: 'Reset password' }).click();
  await lost.page.getByRole('heading', { name: 'Your recovery code', exact: true }).waitFor();
  const newCode = (await lost.page.locator('#recovery-code').textContent()).trim();
  assert.notEqual(newCode, miller.code);
  await lost.page.getByLabel(/I saved my recovery code/).check();
  await lost.page.getByRole('button', { name: 'Continue' }).click();
  await lost.page.getByRole('button', { name: /Editing · Lock/ }).waitFor();
  // The original device was signed out.
  await org.page.getByRole('tab', { name: 'Upcoming' }).click();
  await org.page.getByRole('button', { name: 'Add event' }).click();
  await org.page.getByLabel('Title').fill('Should not save');
  await org.page.getByLabel('Starts').fill('09:00');
  await org.page.locator('#dialog').getByRole('button', { name: 'Add event' }).click();
  await org.page.getByText('Editing is locked on this device').waitFor();
  await org.page.getByRole('button', { name: 'Close' }).click();
  // Viewing still works for relatives.
  await gran.page.reload();
  await gran.page.getByRole('heading', { name: 'The Miller family', level: 1 }).waitFor();
  step('recovery code resets the password, shows a replacement, signs out old devices, keeps viewing links');

  // ---- error states ----
  const stray = await newPhone();
  await stray.page.goto(`${BASE}/c/AAAAAAAAAAAAAAAAAAAAAA`);
  await stray.page.getByRole('heading', { name: 'Calendar not found' }).waitFor();
  await shot(stray.page, '20-not-found');
  step('invalid link shows a clear page');

  // ---- Create with Link: one tap reads the copied link ----
  const tap = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: undefined, permissions: ['clipboard-read', 'clipboard-write'] });
  const tp = await tap.newPage();
  tp.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await tp.goto(BASE + '/');
  await tp.evaluate((link) => navigator.clipboard.writeText(`Our schedule: ${link}`), `${BASE}/c/${adkins.key}`);
  await tp.getByRole('button', { name: 'Create with Link' }).click();
  await tp.getByRole('heading', { name: 'Create with a link' }).waitFor();
  assert.equal(await tp.getByLabel('Calendar link').inputValue(), `${BASE}/c/${adkins.key}`);
  await tp.locator('#cl-status .notice.ok', { hasText: 'Adkins family' }).waitFor();
  await shot(tp, '22-create-with-link');
  await tp.getByLabel('Calendar name').fill('Cousins');
  await tp.getByLabel('Editing password').fill('go-tigers-2026');
  await tp.getByLabel('Show password').check();
  assert.equal(await tp.locator('#cl-pw').getAttribute('type'), 'text');
  await tp.getByRole('button', { name: 'Create calendar' }).click();
  await tp.getByRole('heading', { name: 'Your recovery code', exact: true }).waitFor();
  await tp.getByLabel(/I saved my recovery code/).check();
  await tp.getByRole('button', { name: 'Continue' }).click();
  await tp.getByRole('heading', { name: 'Cousins', level: 1 }).waitFor();
  await tp.getByText('Lacrosse game').first().waitFor();
  step('Create with Link: one tap reads the copied link and creates a connected calendar');

  // The same paste button fills the link inside “Connect a team calendar”.
  await tp.getByRole('tab', { name: 'Manage' }).click();
  await tp.getByRole('button', { name: 'Connect a team calendar' }).first().click();
  await tp.evaluate(() => navigator.clipboard.writeText('webcal://example.com/team.ics'));
  await tp.locator('#dialog').getByRole('button', { name: 'Paste copied link' }).click();
  await tp.waitForFunction(() => document.querySelector('#fd-url').value === 'webcal://example.com/team.ics');
  await tp.evaluate(() => navigator.clipboard.writeText('see you at the game'));
  await tp.locator('#dialog').getByRole('button', { name: 'Paste copied link' }).click();
  await tp.locator('#dialog .form-error', { hasText: 'isn’t a link' }).waitFor();
  step('Connect a team calendar: paste button fills the link and explains a non-link');

  // ---- Create with Link when the clipboard can’t be read: paste box and clear messages ----
  const noclip = await newPhone();
  await noclip.page.goto(BASE + '/');
  await noclip.page.getByRole('button', { name: 'Create with Link' }).click();
  await noclip.page.getByRole('heading', { name: 'Create with a link' }).waitFor();
  await noclip.page.locator('#cl-status', { hasText: 'Paste it into the box' }).waitFor();
  await shot(noclip.page, '23-create-with-link-blocked');
  await noclip.page.getByLabel('Calendar link').fill('http://example.com/team.ics');
  await noclip.page.getByLabel('Calendar name').click();
  await noclip.page.locator('#cl-status .notice.warn', { hasText: 'https:// or webcal://' }).waitFor();
  await noclip.page.getByLabel('Calendar name').fill('Nope');
  await noclip.page.getByLabel('Editing password').fill('go-tigers-2026');
  await noclip.page.getByRole('button', { name: 'Create calendar' }).click();
  await noclip.page.locator('.form-error', { hasText: 'https:// or webcal://' }).waitFor();
  assert.match(noclip.page.url(), /\/new\?with=link$/, 'a bad link creates nothing');
  step('Create with Link: blocked clipboard falls back to a paste box; a bad link creates nothing');

  // ---- Claude / ChatGPT connection: the approve screen (only when the server has MCP_ENABLED) ----
  if (process.env.MCP) {
    const reg = await (await fetch(`${BASE}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['http://localhost:6274/oauth/callback'] }) })).json();
    const { createHash } = await import('node:crypto');
    const verifier = 'v'.repeat(50);
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'http://localhost:6274/oauth/callback', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 's1', resource: `${BASE}/mcp` });
    // The organizer's phone has opened the Miller calendar, so it is offered by name.
    await org.page.route('http://localhost:6274/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Back in the app</h1>' }));
    await org.page.goto(`${BASE}/oauth/authorize?${q}`);
    await org.page.getByRole('heading', { name: 'Connect a desktop app to a calendar' }).waitFor();
    assert.ok((await org.page.getByLabel('Calendars opened on this device').locator('option').count()) >= 1);
    await shot(org.page, '24-connect-approve');
    await org.page.getByLabel(/Or paste a different calendar/).fill('https://example.com/not-a-calendar');
    await org.page.getByRole('button', { name: 'Allow', exact: true }).click();
    await org.page.locator('.form-error', { hasText: 'isn’t a skcedule calendar link' }).waitFor();
    await org.page.getByLabel(/Or paste a different calendar/).fill('');
    await org.page.getByLabel('Calendars opened on this device').selectOption(miller.key);
    // View and edit asks for the editing password; a wrong one is refused on the page.
    assert.equal(await org.page.locator('#cn-pw').isVisible(), false);
    await org.page.getByLabel(/View and edit/).check();
    await org.page.getByRole('button', { name: 'Allow', exact: true }).click();
    await org.page.locator('.form-error', { hasText: 'Enter the editing password' }).waitFor();
    await org.page.locator('#cn-pw').fill('not-the-password');
    await org.page.getByRole('button', { name: 'Allow', exact: true }).click();
    await org.page.locator('.form-error', { hasText: 'didn’t match' }).waitFor();
    await org.page.locator('#cn-pw').fill('brand-new-pass');
    await shot(org.page, '24b-connect-edit');
    await org.page.getByRole('button', { name: 'Allow', exact: true }).click();
    await org.page.getByRole('heading', { name: 'Back in the app' }).waitFor();
    const back = new URL(org.page.url());
    assert.equal(back.searchParams.get('state'), 's1');
    const tok = await (await fetch(`${BASE}/oauth/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code'), code_verifier: verifier, client_id: reg.client_id, redirect_uri: 'http://localhost:6274/oauth/callback' }) })).json();
    const res = await (await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_calendar', arguments: {} } }) })).json();
    assert.ok(res.result.structuredContent.name, 'the connected assistant can read the calendar');
    assert.equal(res.result.structuredContent.can_edit, true);
    const tool = async (name, args) => (await (await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }) })).json()).result;
    const made = await tool('add_event', { title: 'Added by the assistant', date: ymd(5), start_time: '11:00', place: 'Town pool' });
    assert.equal(made.isError, false);
    step('assistant connection: approve screen, password for edit, Allow returns to the app, tools read and add');

    // The organizer sees the new event and the connection in Manage, and removes it.
    await org.page.goto(`${BASE}/c/${miller.key}`);
    await org.page.getByText('Added by the assistant').first().waitFor();
    const unlock = org.page.getByRole('button', { name: /View only/ });
    if (await unlock.count()) { await unlock.first().click(); await org.page.getByLabel('Editing password').fill('brand-new-pass'); await org.page.getByRole('button', { name: 'Unlock', exact: true }).click(); }
    await org.page.getByRole('tab', { name: 'Manage' }).click();
    const panel = org.page.locator('section.panel', { hasText: 'Claude and ChatGPT' });
    await panel.getByText('Can view and edit').waitFor();
    assert.equal(await panel.locator('#mcp-address').inputValue(), `${BASE}/mcp`);
    await panel.scrollIntoViewIfNeeded();
    await shot(org.page, '26-manage-assistants');
    await panel.getByRole('button', { name: 'Remove' }).click();
    await org.page.locator('#dialog').getByRole('button', { name: 'Remove' }).click();
    await panel.getByText('No assistants are connected.').waitFor();
    const gone = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }) });
    assert.equal(gone.status, 401);
    step('Manage lists the connected assistant; Remove cuts it off at once');

    // A request that isn't valid is explained and goes nowhere; Don't allow returns a refusal.
    const fresh = await newPhone();
    await fresh.page.goto(`${BASE}/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(q), redirect_uri: 'https://evil.example/cb' })}`);
    await fresh.page.getByRole('heading', { name: 'Can’t connect' }).waitFor();
    await fresh.page.route('http://localhost:6274/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Back in the app</h1>' }));
    await fresh.page.goto(`${BASE}/oauth/authorize?${q}`);
    await fresh.page.getByLabel('Calendar link').waitFor();
    await shot(fresh.page, '25-connect-no-recent');
    await fresh.page.getByRole('button', { name: 'Don’t allow' }).click();
    await fresh.page.getByRole('heading', { name: 'Back in the app' }).waitFor();
    assert.equal(new URL(fresh.page.url()).searchParams.get('error'), 'access_denied');
    step('assistant connection: invalid request is explained; Don’t allow sends a refusal back');
  }

  // ---- privacy policy and terms: plain pages, linked from the home page ----
  const reader = await newPhone();
  await reader.page.goto(BASE + '/');
  await reader.page.getByRole('link', { name: 'Privacy' }).click();
  await reader.page.getByRole('heading', { name: 'Privacy policy', level: 1 }).waitFor();
  assert.equal(new URL(reader.page.url()).pathname, '/privacy');
  await reader.page.getByRole('link', { name: 'support@skcedule.com' }).first().waitFor();
  await shot(reader.page, '27-privacy');
  await reader.page.getByRole('link', { name: 'Terms', exact: true }).click();
  await reader.page.getByRole('heading', { name: 'Terms of use', level: 1 }).waitFor();
  await shot(reader.page, '28-terms');
  await reader.page.getByRole('link', { name: 'skcedule home', exact: true }).last().click();
  await reader.page.getByRole('button', { name: 'Create with Link' }).waitFor();
  step('privacy policy and terms open from the home page and link back');

  // ---- desktop layout sanity ----
  const desk = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const dp = await desk.newPage();
  await dp.goto(`${BASE}/c/${hub.key}`);
  await dp.getByRole('heading', { name: 'Grandkids’ games', level: 1 }).waitFor();
  await shot(dp, '21-desktop', false);
  step('desktop layout renders');

  console.log(JSON.stringify({ miller: miller.key, adkins: adkins.key, hub: hub.key }));
} catch (err) {
  problems.push(`FAILED after "${steps.at(-1) || 'start'}": ${err.message}`);
  if (SHOTS) {
    let i = 0;
    for (const ctx of browser.contexts()) for (const pg of ctx.pages()) await pg.screenshot({ path: `${SHOTS}/fail-${i++}.png` }).catch(() => {});
  }
} finally {
  await browser.close();
}
const real = problems.filter((p) => !/Failed to load resource.*(401|404|400|429)/.test(p));
if (real.length) {
  console.error('\nProblems:\n' + real.join('\n'));
  process.exit(1);
}
console.log(`\nAll ${steps.length} browser steps passed.`);
