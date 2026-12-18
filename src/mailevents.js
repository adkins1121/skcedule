// Resend delivery webhook (POST /api/mail/events). Hard bounces and spam complaints stop all
// mail to that address; delivered, bounced and complained counts feed the 7-day rates that
// /healthz/deep checks. Off until RESEND_WEBHOOK_SECRET (the webhook's whsec_… signing secret) is set.
//
// Resend signs webhooks the Svix way: HMAC-SHA256 over "<svix-id>.<svix-timestamp>.<raw body>",
// keyed with the base64 part of the secret, sent as one or more "v1,<base64>" in svix-signature.
import { HttpError, json } from './util.js';

const TOLERANCE_S = 5 * 60;
const MAX_BODY = 64 * 1024;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const bytesToB64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function svixSignature(secret, id, timestamp, body) {
  const key = await crypto.subtle.importKey(
    'raw', b64ToBytes(String(secret).replace(/^whsec_/, '')), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return bytesToB64(mac);
}

export async function verifySvix(secret, headers, body, nowMs) {
  const id = headers.get('svix-id');
  const ts = headers.get('svix-timestamp');
  const sigs = headers.get('svix-signature');
  if (!id || !ts || !sigs || !/^\d+$/.test(ts)) return false;
  if (Math.abs(nowMs / 1000 - Number(ts)) > TOLERANCE_S) return false;
  let expected;
  try {
    expected = await svixSignature(secret, id, ts, body);
  } catch {
    return false;
  }
  return sigs.split(' ').some((part) => {
    const [version, sig] = part.split(',');
    return version === 'v1' && typeof sig === 'string' && constantTimeEqual(sig, expected);
  });
}

const KINDS = { 'email.delivered': 'delivered', 'email.bounced': 'bounced', 'email.complained': 'complained' };

export async function handleMailEvent(request, env, nowMs) {
  if (!env.RESEND_WEBHOOK_SECRET) throw new HttpError(404, 'Not found.');
  const body = await request.text();
  if (body.length > MAX_BODY) throw new HttpError(413, 'Too large.');
  if (!(await verifySvix(env.RESEND_WEBHOOK_SECRET, request.headers, body, nowMs))) {
    throw new HttpError(401, 'Bad signature.');
  }
  let event;
  try {
    event = JSON.parse(body);
  } catch {
    throw new HttpError(400, 'The request could not be read.');
  }
  let kind = KINDS[event && event.type];
  if (!kind) return json({ ok: true, ignored: true });
  // A temporary bounce (mailbox full, greylisting) is kept apart: it doesn't stop mail or count in the bounce rate.
  if (kind === 'bounced' && String(event.data?.bounce?.type || 'Permanent') !== 'Permanent') kind = 'soft_bounced';
  const db = env.DB;
  // A retried delivery has the same svix-id, so it is counted once.
  const added = await db.prepare('INSERT OR IGNORE INTO mail_events (id, kind, at) VALUES (?, ?, ?)')
    .bind(request.headers.get('svix-id'), kind, nowMs).run();
  if (!added.meta.changes) return json({ ok: true, duplicate: true });

  if (kind === 'bounced' || kind === 'complained') {
    const to = Array.isArray(event.data?.to) ? event.data.to : [];
    for (const raw of to) {
      const email = String(raw).trim().toLowerCase();
      if (!email.includes('@')) continue;
      await db.batch([
        db.prepare('INSERT OR IGNORE INTO mail_suppressions (email, reason, created_at) VALUES (?, ?, ?)').bind(email, kind, nowMs),
        db.prepare("UPDATE email_subs SET status = 'bounced' WHERE email = ?").bind(email),
        db.prepare("UPDATE link_emails SET status = 'bounced' WHERE email = ?").bind(email),
      ]);
    }
  }
  await db.prepare('DELETE FROM mail_events WHERE at < ?').bind(nowMs - KEEP_MS).run();
  return json({ ok: true });
}

// Bounce and complaint rates over the last 7 days, as fractions of delivered + bounced mail.
export async function mailRates(db, nowMs) {
  const rows = (await db.prepare('SELECT kind, COUNT(*) AS n FROM mail_events WHERE at >= ? GROUP BY kind')
    .bind(nowMs - WEEK_MS).all()).results || [];
  const n = Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)]));
  const delivered = n.delivered || 0;
  const bounced = n.bounced || 0;
  const complained = n.complained || 0;
  const total = delivered + bounced;
  return {
    delivered, bounced, complained,
    bounceRate: total ? bounced / total : 0,
    complaintRate: total ? complained / total : 0,
  };
}
