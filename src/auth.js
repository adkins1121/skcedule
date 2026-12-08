// Passwords, recovery codes, editing sessions and rate limits.
import { HttpError, bytesToB64url, b64urlToBytes, randomBytes, randomToken, sha256Hex, safeEqual, parseCookies } from './util.js';

export const PBKDF2_ITERATIONS = 100000; // Workers' Web Crypto maximum
export const SESSION_DAYS = 30;
export const COOKIE_NAME = 'sk_edit';
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS_PER_IP = 8;
const MAX_FAILS_PER_CAL = 40;

export async function hashPassword(password, saltB64, iterations = PBKDF2_ITERATIONS) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: b64urlToBytes(saltB64), iterations },
    key,
    256,
  );
  return bytesToB64url(new Uint8Array(bits));
}

export async function newPasswordRecord(password) {
  const salt = bytesToB64url(randomBytes(16));
  return { pw_salt: salt, pw_iter: PBKDF2_ITERATIONS, pw_hash: await hashPassword(password, salt) };
}

export async function verifyPassword(cal, password) {
  if (typeof password !== 'string' || !password) return false;
  const hash = await hashPassword(password, cal.pw_salt, cal.pw_iter);
  return safeEqual(hash, cal.pw_hash);
}

export function checkPasswordRules(password) {
  if (typeof password !== 'string' || password.length < 8) {
    throw new HttpError(400, 'Choose an editing password with at least 8 characters.');
  }
  if (password.length > 200) throw new HttpError(400, 'That password is too long.');
}

// Recovery code: 20 characters from a 32-symbol alphabet = 100 bits.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function newRecoveryCode() {
  const b = randomBytes(20);
  let s = '';
  for (let i = 0; i < 20; i++) {
    s += CODE_ALPHABET[b[i] % 32];
    if (i % 5 === 4 && i < 19) s += '-';
  }
  return s;
}

export function normalizeRecoveryCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashRecoveryCode(code) {
  return sha256Hex('recovery:' + normalizeRecoveryCode(code));
}

export function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown';
}

// ---- rate limits ----

async function readLimit(db, key, nowMs) {
  const row = await db.prepare('SELECT n, reset_at FROM rate_limits WHERE k = ?').bind(key).first();
  if (!row || row.reset_at <= nowMs) return 0;
  return row.n;
}

async function bump(db, key, nowMs, windowMs) {
  await db.prepare(
    `INSERT INTO rate_limits (k, n, reset_at) VALUES (?1, 1, ?2)
     ON CONFLICT (k) DO UPDATE SET
       n = CASE WHEN rate_limits.reset_at <= ?3 THEN 1 ELSE rate_limits.n + 1 END,
       reset_at = CASE WHEN rate_limits.reset_at <= ?3 THEN ?2 ELSE rate_limits.reset_at END`,
  ).bind(key, nowMs + windowMs, nowMs).run();
}

// Failed password and recovery attempts are limited per calendar and per client IP.
export async function assertAttemptAllowed(db, calId, ip, nowMs) {
  const [a, b] = await Promise.all([
    readLimit(db, `fail:${calId}:${ip}`, nowMs),
    readLimit(db, `fail:${calId}`, nowMs),
  ]);
  if (a >= MAX_FAILS_PER_IP || b >= MAX_FAILS_PER_CAL) {
    throw new HttpError(429, 'Too many tries. Wait 15 minutes, then try again.');
  }
}

export async function recordFailedAttempt(db, calId, ip, nowMs) {
  await bump(db, `fail:${calId}:${ip}`, nowMs, WINDOW_MS);
  await bump(db, `fail:${calId}`, nowMs, WINDOW_MS);
}

export async function clearFailedAttempts(db, calId, ip) {
  await db.prepare('DELETE FROM rate_limits WHERE k = ?').bind(`fail:${calId}:${ip}`).run();
}

// Generic counter limit (calendar creation, feed lookups, email requests).
export async function limitAction(db, key, max, windowMs, nowMs, message) {
  const n = await readLimit(db, key, nowMs);
  if (n >= max) throw new HttpError(429, message || 'Too many requests. Try again in a little while.');
  await bump(db, key, nowMs, windowMs);
}

// ---- sessions ----

export async function createSession(db, cal, nowMs) {
  const token = randomToken(32);
  const expires = nowMs + SESSION_DAYS * 86400000;
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(nowMs),
    db.prepare('INSERT INTO sessions (token_hash, cal_id, expires_at) VALUES (?, ?, ?)')
      .bind(await sha256Hex('session:' + token), cal.id, expires),
  ]);
  return sessionCookie(cal.view_key, token, SESSION_DAYS * 86400);
}

// Scoped to this calendar's API path only.
export function sessionCookie(viewKey, token, maxAge) {
  return `${COOKIE_NAME}=${token}; Path=/api/c/${viewKey}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

export async function hasSession(db, cal, request, nowMs) {
  const token = parseCookies(request.headers.get('cookie'))[COOKIE_NAME];
  if (!token) return false;
  const row = await db.prepare('SELECT cal_id, expires_at FROM sessions WHERE token_hash = ?')
    .bind(await sha256Hex('session:' + token)).first();
  return !!row && row.cal_id === cal.id && row.expires_at > nowMs;
}

export async function endSession(db, request) {
  const token = parseCookies(request.headers.get('cookie'))[COOKIE_NAME];
  if (token) {
    await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex('session:' + token)).run();
  }
}

export async function revokeAllSessions(db, calId) {
  await db.prepare('DELETE FROM sessions WHERE cal_id = ?').bind(calId).run();
}
