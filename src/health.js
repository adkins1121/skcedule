// GET /healthz/deep: one URL an uptime monitor can watch for everything that should page the
// founder. Answers 200 or 503 with short reasons. It never includes names, addresses, viewing
// keys or feed links; a provider is named only by host (for example go.teamsnap.com).
import { mailRates } from './mailevents.js';

const MIN = 60 * 1000;
export const ERROR_WINDOW_MS = 15 * MIN;
export const ERROR_LIMIT = 5;                 // 500s in the window
export const FEED_TICK_LATE_MS = 45 * MIN;    // background feed refresh must finish this often
export const PROVIDER_WINDOW_MS = 6 * 60 * MIN;
export const PROVIDER_SHARE = 0.1;            // share of one provider's feeds failing at once
export const PROVIDER_MIN_FAILING = 3;        // …and at least this many, so one parent's link isn't an outage
export const WEEKLY_FAIL_SHARE = 0.05;
export const BOUNCE_LIMIT = 0.04;
export const COMPLAINT_LIMIT = 0.001;
export const RATE_MIN_SENT = 25;              // too few emails in 7 days to judge a rate

// Rolling count of server errors, kept in memory.
export class ErrorWindow {
  constructor() { this.times = []; }
  add(nowMs) { this.times.push(nowMs); this.prune(nowMs); }
  prune(nowMs) {
    while (this.times.length && this.times[0] <= nowMs - ERROR_WINDOW_MS) this.times.shift();
    if (this.times.length > 1000) this.times.splice(0, this.times.length - 1000);
  }
  count(nowMs) { this.prune(nowMs); return this.times.length; }
}

export async function providerFailures(db, nowMs) {
  const rows = (await db.prepare(
    `SELECT s.url, h.fail_count, h.first_fail_at FROM sources s
     LEFT JOIN source_health h ON h.source_id = s.id WHERE s.kind = 'ical'`,
  ).all()).results || [];
  const byHost = new Map();
  for (const r of rows) {
    let host;
    try { host = new URL(r.url).hostname.toLowerCase(); } catch { continue; }
    const h = byHost.get(host) || { host, feeds: 0, failing: 0 };
    h.feeds++;
    if (r.fail_count > 0 && r.first_fail_at >= nowMs - PROVIDER_WINDOW_MS) h.failing++;
    byHost.set(host, h);
  }
  return [...byHost.values()].filter((h) => h.failing >= PROVIDER_MIN_FAILING && h.failing / h.feeds >= PROVIDER_SHARE);
}

/**
 * state: { startedAt, errors: ErrorWindow, lastFeedTickAt, lastWeeklyEmail: { sent, failed } | null }
 * Returns { ok, reasons: [...], checks: {...} }.
 */
export async function deepHealth(db, state, nowMs) {
  const reasons = [];
  await db.prepare('SELECT 1 AS ok').first();

  const errors = state.errors ? state.errors.count(nowMs) : 0;
  if (errors >= ERROR_LIMIT) reasons.push(`${errors} server errors in the last 15 minutes`);

  const since = state.lastFeedTickAt || state.startedAt || nowMs;
  const feedTickAgeMin = Math.round((nowMs - since) / MIN);
  if (nowMs - since > FEED_TICK_LATE_MS) reasons.push(`team feed refresh hasn't finished in ${feedTickAgeMin} minutes`);

  const providers = await providerFailures(db, nowMs);
  for (const p of providers) reasons.push(`${p.failing} of ${p.feeds} feeds from ${p.host} are failing`);

  const weekly = state.lastWeeklyEmail;
  const weeklyTotal = weekly ? weekly.sent + weekly.failed : 0;
  if (weeklyTotal && weekly.failed / weeklyTotal > WEEKLY_FAIL_SHARE) {
    reasons.push(`${weekly.failed} of ${weeklyTotal} weekly emails failed to send`);
  }

  const rates = await mailRates(db, nowMs);
  if (rates.delivered + rates.bounced >= RATE_MIN_SENT) {
    if (rates.bounceRate > BOUNCE_LIMIT) reasons.push(`bounce rate ${(rates.bounceRate * 100).toFixed(1)}% over 7 days`);
    if (rates.complaintRate > COMPLAINT_LIMIT) reasons.push(`complaint rate ${(rates.complaintRate * 100).toFixed(2)}% over 7 days`);
  }

  return {
    ok: reasons.length === 0,
    reasons,
    checks: {
      serverErrors15m: errors,
      feedTickAgeMinutes: feedTickAgeMin,
      providersFailing: providers.map((p) => p.host),
      weeklyEmail: weekly ? { sent: weekly.sent, failed: weekly.failed } : null,
      mail7d: { delivered: rates.delivered, bounced: rates.bounced, complained: rates.complained },
    },
  };
}
