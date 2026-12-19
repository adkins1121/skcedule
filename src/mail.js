// Optional email: the weekly plan, and "email me my calendar links". Both stay unavailable
// until a verified sender is configured (RESEND_API_KEY and MAIL_FROM). One recipient per message.
import { HttpError, randomToken, sha256Hex, newId } from './util.js';
import { limitAction } from './auth.js';
import { loadCalendar } from './resolve.js';
import { buildPlan, planText, planHtml, planSendAt, currentSunday } from './plan.js';
import { addDays } from './time.js';

const CONFIRM_TTL_MS = 24 * 60 * 60 * 1000;
const SEND_WINDOW_MS = 48 * 60 * 60 * 1000; // don't send a plan more than two days late

export function mailEnabled(env) {
  return !!(env.RESEND_API_KEY && env.MAIL_FROM);
}

// The help inbox shown on the Help page (SUPPORT_EMAIL), or null when none is set or it doesn't look like an address.
export function supportEmail(env) {
  const v = String(env.SUPPORT_EMAIL || '').trim();
  return /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v) ? v : null;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export async function isSuppressed(db, email) {
  if (!db) return false;
  return !!(await db.prepare('SELECT 1 AS x FROM mail_suppressions WHERE email = ?').bind(String(email).toLowerCase()).first());
}

// Returns false, without sending, for an address that bounced or complained before.
async function send(env, { to, subject, html, text, idempotencyKey, headers }) {
  if (await isSuppressed(env.DB, to)) return false;
  const fetchImpl = env.fetchImpl || fetch;
  const res = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.RESEND_API_KEY}`,
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, html, text, headers }),
  });
  return res.ok;
}

export function normalizeEmail(input) {
  const email = String(input || '').trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z0-9-]{2,}$/.test(email)) {
    throw new HttpError(400, 'Enter a valid email address.');
  }
  return email;
}

export function maskEmail(email) {
  const [name, domain] = email.split('@');
  return `${name.slice(0, 2)}${'•'.repeat(Math.max(1, Math.min(6, name.length - 2)))}@${domain}`;
}

export async function requestSubscription(db, env, cal, body, ip, origin, nowMs) {
  if (!mailEnabled(env)) throw new HttpError(503, 'Weekly email isn’t available yet.');
  if (body.consent !== true) throw new HttpError(400, 'Tick the box to agree to receive the weekly email.');
  const email = normalizeEmail(body.email);
  await limitAction(db, `mail:${cal.id}:${ip}`, 5, 3600000, nowMs, 'Too many email requests. Try again in an hour.');
  await limitAction(db, `mail:${cal.id}`, 40, 3600000, nowMs, 'Too many email requests. Try again in an hour.');

  const existing = await db.prepare('SELECT * FROM email_subs WHERE cal_id = ? AND email = ?').bind(cal.id, email).first();
  // Never reveal whether an address is already subscribed.
  if (existing && existing.status === 'active') return;

  const token = randomToken(24);
  const confirmHash = await sha256Hex('confirm:' + token);
  const expires = nowMs + CONFIRM_TTL_MS;
  let id = existing?.id;
  if (existing) {
    await db.prepare('UPDATE email_subs SET confirm_hash = ?, confirm_expires = ? WHERE id = ?').bind(confirmHash, expires, id).run();
  } else {
    id = newId('sub_');
    await db.prepare(
      'INSERT INTO email_subs (id, cal_id, email, status, confirm_hash, confirm_expires, unsub_token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(id, cal.id, email, 'pending', confirmHash, expires, randomToken(24), nowMs).run();
  }
  const link = `${origin}/email/confirm?t=${token}`;
  const ok = await send(env, {
    to: email,
    subject: `Confirm your weekly plan for ${cal.name}`,
    idempotencyKey: `confirm-${id}-${confirmHash.slice(0, 16)}`,
    text: `You, or someone using this address, asked for the weekly plan for "${cal.name}".\n\nConfirm here (link works for 24 hours):\n${link}\n\nIf this wasn't you, ignore this email and nothing will be sent.`,
    html: `<p>You, or someone using this address, asked for the weekly plan for <strong>${esc(cal.name)}</strong>.</p>`
      + `<p><a href="${esc(link)}">Yes, send me the weekly plan</a> (link works for 24 hours)</p>`
      + `<p>If this wasn’t you, ignore this email and nothing will be sent.</p>`,
  });
  if (!ok) throw new HttpError(502, 'The confirmation email couldn’t be sent. Try again in a few minutes.');
}

async function findByConfirmToken(db, token, nowMs) {
  if (typeof token !== 'string' || token.length < 16) return null;
  const row = await db.prepare(
    'SELECT s.*, c.name AS cal_name, c.view_key FROM email_subs s JOIN calendars c ON c.id = s.cal_id WHERE s.confirm_hash = ?',
  ).bind(await sha256Hex('confirm:' + token)).first();
  if (!row || row.status !== 'pending' || row.confirm_expires <= nowMs) return null;
  return row;
}

async function findByUnsubToken(db, token) {
  if (typeof token !== 'string' || token.length < 16) return null;
  return db.prepare(
    'SELECT s.*, c.name AS cal_name, c.view_key FROM email_subs s JOIN calendars c ON c.id = s.cal_id WHERE s.unsub_token = ?',
  ).bind(token).first();
}

// Lets the confirmation / unsubscribe page describe what the link is for.
export async function tokenInfo(db, kind, token, nowMs) {
  if (kind === 'links') {
    const saved = await findByLinkToken(db, token, nowMs);
    if (!saved) throw new HttpError(410, LINK_EXPIRED);
    return { calendarName: saved.cal_name, email: maskEmail(saved.email), key: saved.view_key };
  }
  const row = kind === 'confirm' ? await findByConfirmToken(db, token, nowMs) : await findByUnsubToken(db, token);
  if (!row) throw new HttpError(410, kind === 'confirm'
    ? 'This confirmation link has expired or was already used. Ask for the weekly email again from the calendar.'
    : 'This unsubscribe link is no longer active. You aren’t receiving this weekly email.');
  return { calendarName: row.cal_name, email: maskEmail(row.email), key: row.view_key };
}

export async function confirmSubscription(db, token, nowMs) {
  const row = await findByConfirmToken(db, token, nowMs);
  if (!row) throw new HttpError(410, 'This confirmation link has expired or was already used. Ask for the weekly email again from the calendar.');
  await db.prepare("UPDATE email_subs SET status = 'active', confirm_hash = NULL, confirm_expires = NULL WHERE id = ?").bind(row.id).run();
  return { calendarName: row.cal_name, key: row.view_key };
}

// Removes only the email subscription; calendar-app subscriptions are untouched.
export async function unsubscribe(db, token) {
  const row = await findByUnsubToken(db, token);
  if (!row) throw new HttpError(410, 'This unsubscribe link is no longer active. You aren’t receiving this weekly email.');
  await db.prepare('DELETE FROM email_subs WHERE id = ?').bind(row.id).run();
  return { calendarName: row.cal_name, key: row.view_key };
}

/**
 * Scheduled delivery. For each calendar with confirmed recipients, send the plan that is
 * currently due (Sunday 6 PM in the calendar's zone), skipping weeks already sent.
 * A delivery is marked only after the provider accepts it, so failures retry next run.
 */
export async function runWeeklyEmail(env, nowMs, origin) {
  const summary = { enabled: mailEnabled(env), sent: 0, failed: 0, skipped: 0 };
  if (!summary.enabled) return summary;
  const db = env.DB;
  const cals = (await db.prepare(
    "SELECT * FROM calendars WHERE id IN (SELECT DISTINCT cal_id FROM email_subs WHERE status = 'active')",
  ).all()).results || [];
  for (const cal of cals) {
    let sunday = currentSunday(nowMs, cal.tz);
    if (planSendAt(sunday, cal.tz) > nowMs) sunday = addDays(sunday, -7);
    const dueAt = planSendAt(sunday, cal.tz);
    if (nowMs - dueAt > SEND_WINDOW_MS) continue;
    const subs = (await db.prepare(
      "SELECT * FROM email_subs WHERE cal_id = ? AND status = 'active' AND (last_sent_week IS NULL OR last_sent_week <> ?)",
    ).bind(cal.id, sunday).all()).results || [];
    if (!subs.length) { summary.skipped++; continue; }
    const data = await loadCalendar(db, env, cal, nowMs);
    const plan = buildPlan(sunday, cal.tz, data.families, data.events);
    const liveUrl = `${origin}/c/${cal.view_key}`;
    const helpUrl = `${origin}/help`;
    for (const sub of subs) {
      const unsubscribeUrl = `${origin}/email/unsubscribe?t=${sub.unsub_token}`;
      let ok = false;
      try {
        ok = await send(env, {
          to: sub.email,
          subject: `${cal.name} — ${plan.title}`,
          idempotencyKey: `plan-${sub.id}-${sunday}`,
          text: planText(plan, { liveUrl, calendarName: cal.name }) + `\n\nQuestions? Easy answers: ${helpUrl}\nUnsubscribe: ${unsubscribeUrl}`,
          html: planHtml(plan, { liveUrl, calendarName: cal.name, unsubscribeUrl, helpUrl }),
          headers: { 'List-Unsubscribe': `<${unsubscribeUrl}>` },
        });
      } catch {
        ok = false;
      }
      if (ok) {
        await db.prepare('UPDATE email_subs SET last_sent_week = ? WHERE id = ?').bind(sunday, sub.id).run();
        summary.sent++;
      } else {
        summary.failed++;
      }
    }
  }
  return summary;
}

// ---- "Email me my calendar links" ----
// An editor may save one address per calendar. After that address is confirmed, anyone who
// types it on the home page gets the viewing links emailed to it. Links only ever go to the
// saved inbox, and the page answers the same way whether or not the address is known.

const DAY_MS = 24 * 60 * 60 * 1000;
const LINK_EXPIRED = 'This confirmation link has expired or was already used. Save the email address again in the calendar’s Manage tab.';

const addressKey = async (email) => (await sha256Hex('addr:' + email)).slice(0, 32);

export async function linkEmailInfo(db, cal) {
  const row = await db.prepare('SELECT email, status FROM link_emails WHERE cal_id = ?').bind(cal.id).first();
  return row ? { email: maskEmail(row.email), confirmed: row.status === 'active' } : null;
}

export async function saveLinkEmail(db, env, cal, body, origin, nowMs) {
  if (!mailEnabled(env)) throw new HttpError(503, 'Email isn’t available yet.');
  const email = normalizeEmail(body.email);
  const existing = await db.prepare('SELECT email, status FROM link_emails WHERE cal_id = ?').bind(cal.id).first();
  if (existing && existing.email === email && existing.status === 'active') return linkEmailInfo(db, cal);

  await limitAction(db, `linkmail:${cal.id}`, 5, 3600000, nowMs, 'Too many emails were sent for this calendar. Try again in an hour.');
  await limitAction(db, `linkmail:to:${await addressKey(email)}`, 4, DAY_MS, nowMs, 'Too many emails were sent to that address today. Try again tomorrow.');

  const token = randomToken(24);
  const confirmHash = await sha256Hex('links:' + token);
  await db.prepare(
    `INSERT INTO link_emails (cal_id, email, status, confirm_hash, confirm_expires, created_at) VALUES (?1, ?2, 'pending', ?3, ?4, ?5)
     ON CONFLICT (cal_id) DO UPDATE SET email = ?2, status = 'pending', confirm_hash = ?3, confirm_expires = ?4, created_at = ?5`,
  ).bind(cal.id, email, confirmHash, nowMs + CONFIRM_TTL_MS, nowMs).run();

  const confirmUrl = `${origin}/email/links?t=${token}`;
  const liveUrl = `${origin}/c/${cal.view_key}`;
  const ok = await send(env, {
    to: email,
    subject: `Confirm your email for ${cal.name}`,
    idempotencyKey: `links-confirm-${confirmHash.slice(0, 24)}`,
    text: `This address was saved on the skcedule calendar "${cal.name}", so its link can be sent here if it is ever lost.\n\n`
      + `Confirm the address (link works for 24 hours):\n${confirmUrl}\n\n`
      + `The calendar's view-only link, to keep:\n${liveUrl}\n\n`
      + 'If this wasn\'t you, ignore this email. Nothing else will be sent.',
    html: `<p>This address was saved on the skcedule calendar <strong>${esc(cal.name)}</strong>, so its link can be sent here if it is ever lost.</p>`
      + `<p><a href="${esc(confirmUrl)}">Confirm the address</a> (link works for 24 hours)</p>`
      + `<p>The calendar’s view-only link, to keep:<br><a href="${esc(liveUrl)}">${esc(liveUrl)}</a></p>`
      + '<p>If this wasn’t you, ignore this email. Nothing else will be sent.</p>',
  });
  if (!ok) throw new HttpError(502, 'The confirmation email couldn’t be sent. Try again in a few minutes.');
  return { email: maskEmail(email), confirmed: false };
}

export async function removeLinkEmail(db, cal) {
  await db.prepare('DELETE FROM link_emails WHERE cal_id = ?').bind(cal.id).run();
}

async function findByLinkToken(db, token, nowMs) {
  if (typeof token !== 'string' || token.length < 16) return null;
  const row = await db.prepare(
    'SELECT l.*, c.name AS cal_name, c.view_key FROM link_emails l JOIN calendars c ON c.id = l.cal_id WHERE l.confirm_hash = ?',
  ).bind(await sha256Hex('links:' + token)).first();
  if (!row || row.status !== 'pending' || row.confirm_expires <= nowMs) return null;
  return row;
}

export async function confirmLinkEmail(db, token, nowMs) {
  const row = await findByLinkToken(db, token, nowMs);
  if (!row) throw new HttpError(410, LINK_EXPIRED);
  await db.prepare("UPDATE link_emails SET status = 'active', confirm_hash = NULL, confirm_expires = NULL WHERE cal_id = ?").bind(row.cal_id).run();
  return { calendarName: row.cal_name, key: row.view_key };
}

// Sends the viewing links of every calendar that has this confirmed address. Returns nothing:
// the caller must answer identically for known, unknown and rate-limited addresses.
export async function sendCalendarLinks(db, env, email, origin, nowMs) {
  const cals = (await db.prepare(
    "SELECT c.name, c.view_key FROM link_emails l JOIN calendars c ON c.id = l.cal_id WHERE l.email = ? AND l.status = 'active' ORDER BY c.name, c.created_at",
  ).bind(email).all()).results || [];
  if (!cals.length) return;
  try {
    await limitAction(db, `linkmail:find:${await addressKey(email)}`, 3, DAY_MS, nowMs);
  } catch {
    return;
  }
  const many = cals.length > 1;
  const list = cals.map((c) => ({ name: c.name, url: `${origin}/c/${c.view_key}` }));
  const how = 'These links are view-only. To edit, open the calendar and choose Unlock editing. '
    + 'You can type the editing password, or choose Email me a sign-in link to get a one-time link at this address.';
  await send(env, {
    to: email,
    subject: many ? 'Your skcedule calendar links' : `Your skcedule calendar link: ${cals[0].name}`,
    idempotencyKey: `links-${await addressKey(email)}-${nowMs}`,
    text: `Here ${many ? 'are the calendars' : 'is the calendar'} saved to this address on skcedule.\n\n`
      + list.map((c) => `${c.name}\n${c.url}`).join('\n\n')
      + `\n\n${how}\n\nIf you didn't ask for this, you can ignore it. Nothing has changed.`,
    html: `<p>Here ${many ? 'are the calendars' : 'is the calendar'} saved to this address on skcedule.</p>`
      + list.map((c) => `<p><strong>${esc(c.name)}</strong><br><a href="${esc(c.url)}">${esc(c.url)}</a></p>`).join('')
      + `<p>${esc(how)}</p><p>If you didn’t ask for this, you can ignore it. Nothing has changed.</p>`,
  });
}

// ---- Team feed problems ----
// When a team link stops working, the calendar's confirmed owner address gets one email, and one
// short "working again" note once it recovers. Viewers are never emailed about it.

const HOUR_MS = 60 * 60 * 1000;
export const FLAKY_NOTICE_MS = 6 * HOUR_MS; // a slow or down team app gets this long to come back
export const DEAD_NOTICE_TRIES = 2;         // a dead link must fail this many refreshes in a row

const PROVIDERS = [
  [/(^|\.)teamsnap\.com$/, 'TeamSnap'],
  [/(^|\.)(gc\.com|gamechanger\.(io|com))$/, 'GameChanger'],
  [/(^|\.)(sportsengine|sportngin)\.com$/, 'SportsEngine'],
  [/(^|\.)leagueapps\.com$/, 'LeagueApps'],
  [/(^|\.)heja\.(io|app|com)$/, 'Heja'],
  [/(^|\.)playmetrics\.com$/, 'PlayMetrics'],
  [/(^|\.)google\.com$/, 'Google Calendar'],
];

export function providerName(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { /* keep generic */ }
  const hit = PROVIDERS.find(([re]) => re.test(host));
  return hit ? hit[1] : '';
}

function feedLabel(row) {
  return row.child ? `${row.child}’s ${row.name}` : row.name;
}

export function feedBrokenEmail(row, manageUrl) {
  const provider = providerName(row.url);
  const what = `The ${provider ? `${provider} ` : 'team calendar '}link for ${feedLabel(row)}`;
  const dead = row.fail_kind === 'dead';
  const lead = dead
    ? `${what} stopped working, so new game times aren’t coming through to “${row.cal_name}”.`
    : `${what} hasn’t answered for several hours, so new game times may not be coming through to “${row.cal_name}”.`;
  const ask = dead
    ? 'Open Manage and paste the link again from the team app. It takes a minute.'
    : 'This usually fixes itself. If it isn’t working by tomorrow, open Manage and paste the link again from the team app.';
  const keep = 'Everything already on the calendar is still there. We’ll email once more when it’s working again.';
  return {
    subject: `${row.cal_name}: the ${feedLabel(row)} schedule stopped updating`,
    text: `${lead}\n\n${ask}\n${manageUrl}\n\n${keep}`,
    html: `<p>${esc(lead)}</p><p>${esc(ask)}</p>`
      + `<p><a href="${esc(manageUrl)}" style="display:inline-block;padding:10px 16px;background:#1d3a6b;color:#fff;border-radius:8px;text-decoration:none;font-weight:700">Open Manage</a></p>`
      + `<p>${esc(keep)}</p>`,
  };
}

export function feedFixedEmail(row, liveUrl) {
  const line = `Good news: the ${feedLabel(row)} schedule on “${row.cal_name}” is updating again. New game times are coming through.`;
  return {
    subject: `${row.cal_name}: the ${feedLabel(row)} schedule is working again`,
    text: `${line}\n\n${liveUrl}`,
    html: `<p>${esc(line)}</p><p><a href="${esc(liveUrl)}">Open the calendar</a></p>`,
  };
}

const FEED_ROW_SQL = `SELECT h.*, s.name, s.child, s.url, s.cal_id, c.name AS cal_name, c.view_key, l.email
  FROM source_health h
  JOIN sources s ON s.id = h.source_id
  JOIN calendars c ON c.id = s.cal_id
  JOIN link_emails l ON l.cal_id = s.cal_id AND l.status = 'active'`;

/**
 * Send the feed-problem and feed-fixed emails that are due. Each is marked only after the
 * provider accepts it, so a failed send retries on the next run.
 */
export async function runFeedNotices(env, nowMs, origin) {
  const summary = { enabled: mailEnabled(env), broken: 0, fixed: 0, failed: 0 };
  if (!summary.enabled) return summary;
  const db = env.DB;

  const broken = (await db.prepare(
    `${FEED_ROW_SQL} WHERE h.notified_at IS NULL AND h.fail_count > 0
       AND ((h.fail_kind = 'dead' AND h.fail_count >= ?) OR h.first_fail_at <= ?)`,
  ).bind(DEAD_NOTICE_TRIES, nowMs - FLAKY_NOTICE_MS).all()).results || [];
  for (const row of broken) {
    const msg = feedBrokenEmail(row, `${origin}/c/${row.view_key}#manage`);
    let ok = false;
    try {
      ok = await send(env, { to: row.email, idempotencyKey: `feed-broken-${row.source_id}-${row.first_fail_at}`, ...msg });
    } catch { ok = false; }
    if (ok) {
      await db.prepare('UPDATE source_health SET notified_at = ? WHERE source_id = ?').bind(nowMs, row.source_id).run();
      summary.broken++;
    } else summary.failed++;
  }

  const fixed = (await db.prepare(`${FEED_ROW_SQL} WHERE h.fixed_pending = 1`).all()).results || [];
  for (const row of fixed) {
    const msg = feedFixedEmail(row, `${origin}/c/${row.view_key}`);
    let ok = false;
    try {
      ok = await send(env, { to: row.email, idempotencyKey: `feed-fixed-${row.source_id}-${row.notified_at}`, ...msg });
    } catch { ok = false; }
    if (ok) {
      await db.prepare('UPDATE source_health SET notified_at = NULL, fixed_pending = 0 WHERE source_id = ?').bind(row.source_id).run();
      summary.fixed++;
    } else summary.failed++;
  }
  // A recovered feed whose calendar no longer has a confirmed address: nothing to send, so just clear it.
  await db.prepare(
    `UPDATE source_health SET notified_at = NULL, fixed_pending = 0 WHERE fixed_pending = 1 AND source_id NOT IN (
       SELECT s.id FROM sources s JOIN link_emails l ON l.cal_id = s.cal_id AND l.status = 'active')`,
  ).run();
  return summary;
}

// ---- email sign-in links for editors ----
// Anyone with the viewing link can ask, but the link only ever goes to the calendar's confirmed
// address. The caller answers the same way whether or not an address is saved.

export const SIGNIN_TTL_MS = 15 * 60 * 1000;

export async function hasSignInEmail(db, cal) {
  const row = await db.prepare("SELECT 1 AS ok FROM link_emails WHERE cal_id = ? AND status = 'active'").bind(cal.id).first();
  return !!row;
}

// A one-time token, handed to the page in the URL fragment and swapped for an editing session.
// Email sign-in and Google / Apple sign-in both end here.
export async function issueSignInToken(db, cal, email, nowMs, ttlMs = SIGNIN_TTL_MS) {
  const token = randomToken(32);
  const tokenHash = await sha256Hex('signin:' + token);
  await db.batch([
    db.prepare('DELETE FROM signin_links WHERE expires_at <= ?').bind(nowMs),
    db.prepare('INSERT INTO signin_links (token_hash, cal_id, email, expires_at) VALUES (?, ?, ?, ?)')
      .bind(tokenHash, cal.id, email, nowMs + ttlMs),
  ]);
  return { token, tokenHash };
}

export async function sendSignInLink(db, env, cal, origin, nowMs) {
  const row = await db.prepare("SELECT email FROM link_emails WHERE cal_id = ? AND status = 'active'").bind(cal.id).first();
  if (!row) return;
  try {
    await limitAction(db, `signin:${cal.id}`, 6, 3600000, nowMs);
  } catch {
    return;
  }
  const { token, tokenHash } = await issueSignInToken(db, cal, row.email, nowMs);
  // The token rides in the fragment, so it never reaches server logs or other sites.
  const link = `${origin}/c/${cal.view_key}#signin=${token}`;
  await send(env, {
    to: row.email,
    subject: `Sign in to edit ${cal.name}`,
    idempotencyKey: `signin-${tokenHash.slice(0, 24)}`,
    text: `Tap this link to edit the skcedule calendar "${cal.name}" on this device:\n${link}\n\n`
      + 'It works once, for 15 minutes. If you didn\'t ask for it, ignore this email. Nothing has changed.',
    html: `<p><a href="${esc(link)}">Sign in to edit ${esc(cal.name)}</a></p>`
      + '<p>It works once, for 15 minutes, and unlocks editing on the device where you open it.</p>'
      + '<p>If you didn’t ask for it, ignore this email. Nothing has changed.</p>',
  });
}

// Uses a sign-in link. Returns true when it was valid; it can never be used again.
export async function useSignInLink(db, cal, token, nowMs) {
  if (typeof token !== 'string' || token.length < 32 || token.length > 64) return false;
  const tokenHash = await sha256Hex('signin:' + token);
  const row = await db.prepare('SELECT * FROM signin_links WHERE token_hash = ?').bind(tokenHash).first();
  if (!row || row.cal_id !== cal.id) return false;
  await db.prepare('DELETE FROM signin_links WHERE token_hash = ?').bind(tokenHash).run();
  if (row.expires_at <= nowMs) return false;
  const current = await db.prepare("SELECT email FROM link_emails WHERE cal_id = ? AND status = 'active'").bind(cal.id).first();
  return !!current && current.email === row.email;
}
