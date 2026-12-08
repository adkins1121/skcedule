// Optional weekly email. Stays unavailable until a verified sender is configured
// (RESEND_API_KEY and MAIL_FROM secrets). One recipient per message.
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

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function send(env, { to, subject, html, text, idempotencyKey, headers }) {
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
    text: `Someone asked to send the weekly plan for "${cal.name}" to this address.\n\nConfirm here (link works for 24 hours):\n${link}\n\nIf this wasn't you, ignore this email and nothing will be sent.`,
    html: `<p>Someone asked to send the weekly plan for <strong>${esc(cal.name)}</strong> to this address.</p>`
      + `<p><a href="${esc(link)}">Confirm the weekly email</a> (link works for 24 hours)</p>`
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
    for (const sub of subs) {
      const unsubscribeUrl = `${origin}/email/unsubscribe?t=${sub.unsub_token}`;
      let ok = false;
      try {
        ok = await send(env, {
          to: sub.email,
          subject: `${cal.name} — ${plan.title}`,
          idempotencyKey: `plan-${sub.id}-${sunday}`,
          text: planText(plan, { liveUrl, calendarName: cal.name }) + `\n\nUnsubscribe: ${unsubscribeUrl}`,
          html: planHtml(plan, { liveUrl, calendarName: cal.name, unsubscribeUrl }),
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
