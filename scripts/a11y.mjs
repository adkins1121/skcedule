// Automated accessibility scan (axe-core) of the main screens and dialogs.
// Usage: BASE=http://127.0.0.1:8787 KEY=<combined calendar key> node scripts/a11y.mjs
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');
const axe = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const KEY = process.env.KEY;

const browser = await chromium.launch();
const page = await (await browser.newContext({ ...devices['iPhone 13'] })).newPage();
let total = 0;
async function scan(name) {
  await page.addScriptTag({ content: axe });
  const res = await page.evaluate(() => window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'best-practice'] }));
  total += res.violations.length;
  console.log(`${res.violations.length ? '✗' : '✓'} ${name}`);
  for (const v of res.violations) console.log(`    ${v.id}: ${v.help} — ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
}
const open = async (label) => { await page.getByRole('button', { name: label }).first().click(); await page.waitForTimeout(150); };
const close = async () => { await page.getByRole('button', { name: 'Close' }).click(); };

await page.goto(BASE + '/'); await scan('home');
await page.goto(BASE + '/new'); await page.getByLabel('Calendar name').waitFor(); await scan('create');
await page.goto(BASE + '/new?with=link'); await page.getByLabel('Calendar link').waitFor(); await scan('create with link');
if (process.env.MCP) {
  const cb = 'http://localhost:6274/oauth/callback';
  const reg = await (await fetch(`${BASE}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [cb] }) })).json();
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: cb, code_challenge: 'c'.repeat(43), code_challenge_method: 'S256' });
  await page.goto(`${BASE}/oauth/authorize?${q}`); await page.getByLabel('Calendar link').waitFor(); await scan('connect an assistant'); await page.getByLabel(/View and edit/).check(); await scan('connect an assistant (edit)');
  await page.goto(`${BASE}/oauth/authorize?client_id=nope`); await page.getByRole('heading', { name: 'Can’t connect' }).waitFor(); await scan('connect an assistant (invalid)');
}
await page.goto(BASE + '/new?for=grandparents'); await page.getByLabel('Calendar name').waitFor(); await scan('create (grandparents)');
await page.goto(`${BASE}/c/${KEY}`); await page.getByRole('tab', { name: 'Upcoming' }).waitFor(); await scan('upcoming (viewer)');
await page.locator('.card-main').first().click(); await page.waitForTimeout(150); await scan('event details'); await close();
await open('Share calendar'); await scan('share'); await close();
await open('Add to my calendar'); await scan('subscribe'); await close();
await open('Save as app'); await scan('save as app'); await close();
await open(/View only/); await scan('unlock'); await open('Forgot password?'); await scan('recover'); await close();
await page.getByRole('tab', { name: 'Month' }).click(); await scan('month');
await page.getByRole('tab', { name: 'Weekly plan' }).click(); await scan('weekly plan');
await open('Setup guide'); await scan('guide (viewer)');
await page.getByRole('button', { name: 'Today', exact: true }).or(page.getByRole('tab', { name: 'Upcoming' })).first().click();
await page.getByRole('button', { name: 'Today', exact: true }).click(); await scan('filtered / empty');
await open(/View only/); await page.getByLabel('Editing password').fill('go-tigers-2026'); await page.getByRole('button', { name: 'Unlock', exact: true }).click();
await page.getByRole('tab', { name: 'Manage' }).waitFor(); await scan('upcoming (editing)');
await open(/Add event/); await page.getByLabel('On certain days, until a date').check(); await scan('event form'); await close();
await page.getByRole('tab', { name: 'Manage' }).click(); await scan('manage');
await open('Connect a team calendar'); await scan('team calendar form'); await close();
await open('Add a family’s skcedule'); await scan('family form'); await close();
await open('Edit details'); await scan('calendar details form'); await close();
await open('Change editing password'); await scan('password form'); await close();
await open('Setup guide'); await scan('guide (organizer)');
await page.goto(`${BASE}/c/AAAAAAAAAAAAAAAAAAAAAA`); await page.getByRole('heading', { name: 'Calendar not found' }).waitFor(); await scan('not found');
await page.goto(`${BASE}/offline.html`); await scan('offline');
await page.goto(`${BASE}/privacy`); await scan('privacy policy');
await page.goto(`${BASE}/terms`); await scan('terms of use');
await browser.close();
console.log(total ? `\n${total} violation type(s) found.` : '\nNo violations detected by axe-core.');
process.exit(total ? 1 : 0);
