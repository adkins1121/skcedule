// skedule on a plain Node server (Railway). Same request handler as the Cloudflare Worker;
// the database is a SQLite file, kept on a persistent volume.
//
//   PORT                        port to listen on (Railway sets it)
//   DATA_DIR                    folder for skedule.db; defaults to the mounted volume, else ./data
//   RESEND_API_KEY, MAIL_FROM   optional: turn on the weekly email
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY
//                               optional: "Continue with Google / Apple" for editors (see src/social.js)
//   SUPPORT_EMAIL               optional: help inbox shown on the Help page (/help)
//   HEALTH_TOKEN                optional: turns on /healthz/deep?token=… for an uptime monitor (docs/monitoring.md)
//   RESEND_WEBHOOK_SECRET       optional: the Resend webhook's signing secret (whsec_…); turns on
//                               POST /api/mail/events, so bounced and complained addresses stop getting mail
//   BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY
//                               optional: also upload the weekly database backup to S3-compatible
//                               storage such as Cloudflare R2 (BACKUP_S3_REGION defaults to auto)
//   PUBLIC_ORIGIN               optional: the site's own address, e.g. https://www.example.com. Other hosts
//                               redirect to it, and email links use it (default: the Railway domain)
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleRequest } from './src/app.js';
import { embeddedAssets } from './src/static.js';
import { SqliteD1 } from './src/sqlite-d1.js';
import { mailEnabled, runWeeklyEmail, runFeedNotices } from './src/mail.js';
import { refreshAllDue } from './src/sources.js';
import { deepHealth, ErrorWindow } from './src/health.js';
import { timingSafeEqual } from 'node:crypto';
import { analyticsEnabled } from './src/analytics.js';
import { isMediaPath, serveMedia } from './src/media.js';
import { backupDue, offsiteConfig, runBackup } from './src/backup.js';

const port = Number(process.env.PORT) || 8080;
const dataDir = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || join(process.cwd(), 'data');
mkdirSync(dataDir, { recursive: true });

// Restoring a backup: put the copy at <data>/restore.db and restart. It replaces the database
// before it is opened, so nothing is writing to the file while it is swapped.
const dbFile = join(dataDir, 'skedule.db');
const restoreFile = join(dataDir, 'restore.db');
if (existsSync(restoreFile)) {
  rmSync(`${dbFile}-wal`, { force: true });
  rmSync(`${dbFile}-shm`, { force: true });
  renameSync(restoreFile, dbFile);
  console.log(`database restored from ${restoreFile}`);
}

const db = new SqliteD1(dbFile);
// Every migration is idempotent (CREATE … IF NOT EXISTS), so all of them run at each start.
const migrationsDir = new URL('./migrations/', import.meta.url);
for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
  db.exec(readFileSync(new URL(file, migrationsDir), 'utf8'));
}

const env = {
  DB: db,
  ASSETS: embeddedAssets,
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  MAIL_FROM: process.env.MAIL_FROM,
  SUPPORT_EMAIL: process.env.SUPPORT_EMAIL,
  MCP_ENABLED: process.env.MCP_ENABLED,
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
  APPLE_CLIENT_ID: process.env.APPLE_CLIENT_ID,
  APPLE_TEAM_ID: process.env.APPLE_TEAM_ID,
  APPLE_KEY_ID: process.env.APPLE_KEY_ID,
  APPLE_PRIVATE_KEY: process.env.APPLE_PRIVATE_KEY,
  GA_MEASUREMENT_ID: process.env.GA_MEASUREMENT_ID,
  GA_API_SECRET: process.env.GA_API_SECRET,
  RESEND_WEBHOOK_SECRET: process.env.RESEND_WEBHOOK_SECRET,
};

// What /healthz/deep looks at. Kept in memory; a restart starts it fresh.
const health = { startedAt: Date.now(), errors: new ErrorWindow(), lastFeedTickAt: null, lastWeeklyEmail: null };
const healthToken = process.env.HEALTH_TOKEN || '';
function tokenMatches(given) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(healthToken);
  return healthToken.length >= 16 && a.length === b.length && timingSafeEqual(a, b);
}
const ctx = { waitUntil: (p) => Promise.resolve(p).catch((err) => console.error('background task failed', err)) };

const MAX_BODY = 256 * 1024;

// Large media (the explainer video) is streamed from disk, not packed into the app bundle.
const mediaDir = fileURLToPath(new URL('./media/', import.meta.url));

// When PUBLIC_ORIGIN is set (the branded address), visits to any other host this service
// answers on — such as its *.up.railway.app address — are sent there, so shared links,
// installed apps and saved device settings all use one address.
const canonical = process.env.PUBLIC_ORIGIN ? new URL(process.env.PUBLIC_ORIGIN) : null;

function first(value) {
  return String(Array.isArray(value) ? value[0] : value || '').split(',')[0].trim();
}

class TooLarge extends Error {}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new TooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Build a standard Request from Node's. The platform's proxy terminates TLS, routes by Host,
// and passes the real scheme and client address in headers; nothing reaches this server directly.
async function toRequest(req) {
  const proto = first(req.headers['x-forwarded-proto']) === 'https' ? 'https' : 'http';
  const host = req.headers.host || 'localhost';
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (name === 'cf-connecting-ip' || name.startsWith(':')) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  const ip = first(req.headers['x-real-ip']) || first(req.headers['x-forwarded-for']) || req.socket.remoteAddress || '';
  if (ip) headers.set('cf-connecting-ip', ip);
  const init = { method: req.method, headers };
  if (req.method !== 'GET' && req.method !== 'HEAD') init.body = await readBody(req);
  return new Request(`${proto}://${host}${req.url}`, init);
}

async function send(res, response) {
  const headers = {};
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies;
  const body = response.body ? Buffer.from(await response.arrayBuffer()) : null;
  if (body) headers['content-length'] = String(body.length);
  res.writeHead(response.status, headers);
  res.end(body);
}

const server = createServer(async (req, res) => {
  try {
    if (req.url === '/healthz') {
      await db.prepare('SELECT 1 AS ok').first();
      res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end('ok');
      return;
    }
    if (req.url.startsWith('/healthz/deep')) {
      const token = new URL(req.url, 'http://x').searchParams.get('token');
      if (!tokenMatches(token)) {
        res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
        res.end('not found');
        return;
      }
      const report = await deepHealth(db, health, Date.now());
      res.writeHead(report.ok ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(report));
      return;
    }
    if (canonical && req.headers.host && req.headers.host.toLowerCase() !== canonical.host) {
      const safe = req.method === 'GET' || req.method === 'HEAD';
      res.writeHead(safe ? 302 : 307, { location: canonical.origin + req.url, 'cache-control': 'no-store' });
      res.end();
      return;
    }
    if (isMediaPath(req.url)) {
      await serveMedia(req, res, mediaDir);
      return;
    }
    const response = await handleRequest(await toRequest(req), env, ctx);
    // The app answers its own unexpected errors with a 500; count those for /healthz/deep too.
    if (response.status === 500) health.errors.add(Date.now());
    await send(res, response);
  } catch (err) {
    if (err instanceof TooLarge) {
      res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', connection: 'close' });
      res.end(JSON.stringify({ error: 'That is too much text to save at once.' }));
      return;
    }
    health.errors.add(Date.now());
    console.error('request failed', req.method, req.url.replace(/\?.*$/, ''), err);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Something went wrong. Please try again.' }));
  }
});

server.listen(port, () => {
  console.log(`skedule listening on port ${port}; database at ${join(dataDir, 'skedule.db')}; weekly email ${mailEnabled(env) ? 'on' : 'off'}; analytics ${analyticsEnabled(env) ? 'on' : 'off'}`);
});

// Weekly email: checked hourly, each calendar's plan is sent once (after Sunday 6 PM its time).
// Stays idle until RESEND_API_KEY and MAIL_FROM are set.
const publicOrigin = (process.env.PUBLIC_ORIGIN || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '')).replace(/\/$/, '');
let mailRunning = false;
async function weeklyEmailTick() {
  if (mailRunning || !publicOrigin || !mailEnabled(env)) return;
  mailRunning = true;
  try {
    const summary = await runWeeklyEmail(env, Date.now(), publicOrigin);
    if (summary.sent || summary.failed) health.lastWeeklyEmail = { sent: summary.sent, failed: summary.failed };
    console.log('weekly email run', JSON.stringify(summary));
  } catch (err) {
    console.error('weekly email run failed', err);
  } finally {
    mailRunning = false;
  }
}
const mailTimer = setInterval(weeklyEmailTick, 60 * 60 * 1000);

// Counters that limit password guessing are keyed by internet address; expired ones are
// cleared hourly so those addresses are not kept (see the privacy policy).
const purgeTimer = setInterval(() => {
  db.prepare('DELETE FROM rate_limits WHERE reset_at <= ?').bind(Date.now()).run()
    .catch((err) => console.error('rate limit cleanup failed', err));
}, 60 * 60 * 1000);
purgeTimer.unref();
mailTimer.unref();
setTimeout(weeklyEmailTick, 60 * 1000).unref();

// Team feeds: every 15 minutes, refresh each feed that is due, whether or not anyone opened the
// calendar, then email owners about feeds that stopped (or started) working.
let feedRunning = false;
async function feedTick() {
  if (feedRunning) return;
  feedRunning = true;
  try {
    const refreshed = await refreshAllDue(db, env, Date.now());
    const notices = publicOrigin ? await runFeedNotices(env, Date.now(), publicOrigin) : null;
    health.lastFeedTickAt = Date.now();
    if (refreshed.checked || notices?.broken || notices?.fixed || notices?.failed) {
      console.log('feed refresh', JSON.stringify({ ...refreshed, notices }));
    }
  } catch (err) {
    console.error('feed refresh failed', err);
  } finally {
    feedRunning = false;
  }
}
const feedTimer = setInterval(feedTick, 15 * 60 * 1000);
feedTimer.unref();
setTimeout(feedTick, 3 * 60 * 1000).unref();

// Weekly backup: checked hourly; a copy is written when the newest one is a week old.
let backupRunning = false;
async function backupTick() {
  if (backupRunning || !backupDue(dataDir, Date.now())) return;
  backupRunning = true;
  try {
    console.log('database backup', JSON.stringify(await runBackup(db.raw, dataDir, process.env, Date.now())));
  } catch (err) {
    console.error('database backup failed', err);
  } finally {
    backupRunning = false;
  }
}
const backupTimer = setInterval(backupTick, 60 * 60 * 1000);
backupTimer.unref();
setTimeout(backupTick, 2 * 60 * 1000).unref();
console.log(`weekly database backup on; off-site copy ${offsiteConfig(process.env) ? 'on' : 'off'}`);

function shutdown() {
  server.close(() => {
    try { db.close(); } catch { /* already closed */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
