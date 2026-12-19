// HTTP routing and handlers. Runtime-agnostic: takes a Request and an env with
// { DB, ASSETS, RESEND_API_KEY?, MAIL_FROM? } and returns a Response.
import { HttpError, json, cleanText, newId, randomToken, safeEqual, EVENT_TYPES } from './util.js';
import { isValidTz, parseDate, parseTime } from './time.js';
import {
  newPasswordRecord, verifyPassword, checkPasswordRules, newRecoveryCode, hashRecoveryCode,
  clientIp, assertAttemptAllowed, recordFailedAttempt, clearFailedAttempts, limitAction,
  createSession, hasSession, endSession, revokeAllSessions, sessionCookie,
} from './auth.js';
import { expandRepeat } from './repeat.js';
import { eventFields, insertEvents, updateEventRow, setEventCancelled } from './events.js';
import {
  normalizeFeedUrl, loadFeed, saveEventsStatements, refreshSource, extractViewKey, healthResetStatement,
  MAX_SOURCES, MANUAL_RETRY_MS,
} from './sources.js';
import { loadCalendar, publicEvent } from './resolve.js';
import { buildIcs } from './ics.js';
import { buildPlan, planText, planSundays, nextPlanSunday } from './plan.js';
import { analyticsEnabled, sendHit } from './analytics.js';
import { handleMailEvent } from './mailevents.js';
import { localDate, addDays, weekdayOf } from './time.js';
import {
  mailEnabled, supportEmail, requestSubscription, tokenInfo, confirmSubscription, unsubscribe, normalizeEmail,
  linkEmailInfo, saveLinkEmail, removeLinkEmail, confirmLinkEmail, sendCalendarLinks,
  hasSignInEmail, sendSignInLink, useSignInLink,
} from './mail.js';
import { handleSocial, isSocialPath, socialProviders } from './social.js';

import {
  mcpEnabled, isMcpPath, handleMcpRequest, describeAuthRequest, approveAuthRequest,
  listConnections, removeConnection, revokeEditStatements,
} from './mcp.js';

const KEY_RE = /^[A-Za-z0-9_-]{20,40}$/;
const MAX_BODY = 64 * 1024;

const nowOf = (env) => (env.now ? env.now() : Date.now());

export async function handleRequest(request, env, ctx) {
  try {
    return await route(request, env, ctx);
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message, ...(err.extra || {}) }, err.status);
    console.error('skedule error', err && err.stack ? err.stack : err);
    return json({ error: 'Something went wrong on our side. Your calendar is safe — please try again.' }, 500);
  }
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  // /feed/<key>.ics has reminders and the weekly plan; /feed/plain/<key>.ics has neither.
  let m = /^\/feed\/(plain\/)?([^/]+)\.ics$/.exec(path);
  if (m) {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
    return feed(request, env, url, m[2], !!m[1]);
  }

  if (path.startsWith('/api/')) return api(request, env, url, method, ctx);

  // "Continue with Google / Apple" for editors (off until a provider's keys are set).
  if (isSocialPath(path)) return handleSocial(request, env, url, method, nowOf(env), clientIp(request));

  // Claude / ChatGPT connection (off unless MCP_ENABLED is set).
  if (isMcpPath(path)) {
    if (!mcpEnabled(env)) return json({ error: 'Not found.' }, 404);
    // The approve screen is a page of the web app; it must never be shown inside another site.
    if (path === '/oauth/authorize' && (method === 'GET' || method === 'HEAD')) {
      const res = await env.ASSETS.fetch(new Request(new URL('/', url), { headers: { accept: 'text/html' } }));
      return new Response(method === 'HEAD' ? null : await res.text(), {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
          'content-security-policy': "frame-ancestors 'none'",
        },
      });
    }
    const res = await handleMcpRequest(request, env, url, method, nowOf(env), clientIp(request));
    if (res) return res;
    return json({ error: 'Not found.' }, 404);
  }

  // Calendar pages get a calendar-specific install manifest (viewing key only).
  m = /^\/c\/([^/]+)\/?$/.exec(path);
  if (m && KEY_RE.test(m[1]) && (method === 'GET' || method === 'HEAD')) {
    const res = await env.ASSETS.fetch(new Request(new URL('/', url), { headers: { accept: 'text/html' } }));
    const html = (await res.text()).replace('href="/manifest.webmanifest"', `href="/api/c/${m[1]}/manifest.webmanifest"`);
    return new Response(html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      },
    });
  }
  return env.ASSETS.fetch(request);
}

async function readBody(request) {
  const type = request.headers.get('content-type') || '';
  if (!type.toLowerCase().includes('application/json')) {
    throw new HttpError(415, 'Send JSON.');
  }
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, 'That is too much text to save at once.');
  try {
    const body = JSON.parse(text || '{}');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('shape');
    return body;
  } catch {
    throw new HttpError(400, 'The request could not be read.');
  }
}

async function getCalendar(db, key) {
  if (!KEY_RE.test(key || '')) throw new HttpError(404, 'This calendar link isn’t valid. Ask for the link again.');
  const cal = await db.prepare('SELECT * FROM calendars WHERE view_key = ?').bind(key).first();
  if (!cal) throw new HttpError(404, 'This calendar link isn’t valid. Ask for the link again.');
  return cal;
}

function parseKids(input) {
  const list = Array.isArray(input) ? input : String(input || '').split(',');
  const kids = [];
  for (const k of list) {
    const name = cleanText(k, 40);
    if (name && !kids.some((x) => x.toLowerCase() === name.toLowerCase())) kids.push(name);
  }
  return kids.slice(0, 12);
}

function calendarFields(body) {
  const name = cleanText(body.name, 80);
  if (!name) throw new HttpError(400, 'Give the calendar a name, like “Miller family”.');
  if (!isValidTz(body.tz)) throw new HttpError(400, 'Choose the family’s time zone.');
  return { name, kids: parseKids(body.kids), tz: body.tz };
}

function thisWeekSunday(nowMs, tz) {
  const today = localDate(nowMs, tz);
  const mondayOffset = (weekdayOf(today) + 6) % 7;
  return addDays(today, -mondayOffset - 1);
}

// Works out what a pasted link points at, before anything is saved: another skcedule calendar
// (read from the database, never fetched) or a public iCal feed (fetched and parsed).
async function resolveLink(db, env, link, tz, nowMs) {
  const key = extractViewKey(link);
  if (key) {
    const target = await db.prepare('SELECT id, name FROM calendars WHERE view_key = ?').bind(key).first();
    if (target) {
      const nested = await db.prepare("SELECT COUNT(*) AS n FROM sources WHERE cal_id = ? AND kind = 'family'").bind(target.id).first();
      if (nested?.n) {
        throw new HttpError(400, 'That link is already a combined calendar. Use each family’s own viewing link instead.');
      }
      return { kind: 'family', target };
    }
  }
  const feedUrl = normalizeFeedUrl(link);
  const feed = await loadFeed(feedUrl, env, tz, nowMs);
  return { kind: 'ical', feedUrl, feed };
}

async function api(request, env, url, method, ctx) {
  const db = env.DB;
  const nowMs = nowOf(env);
  const parts = url.pathname.slice(5).split('/').filter(Boolean);
  const mutating = method !== 'GET' && method !== 'HEAD';

  // Resend's delivery webhook: server to server, signed, with its own raw-body check.
  if (parts[0] === 'mail' && parts[1] === 'events' && parts.length === 2) {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    return handleMailEvent(request, env, nowMs);
  }

  if (mutating) {
    // Same-origin only: browsers attach Origin to cross-site writes.
    const origin = request.headers.get('origin');
    if (origin) {
      let host = '';
      try { host = new URL(origin).host; } catch { /* malformed */ }
      if (host !== url.host) throw new HttpError(403, 'This request came from another site and was blocked.');
    }
  }
  const body = mutating && method !== 'DELETE' ? await readBody(request) : {};
  const ip = clientIp(request);

  // ---- top level ----
  // Checks a pasted link and says what it is, so "Create with Link" can show it before creating.
  if (parts[0] === 'link-preview' && parts.length === 1 && method === 'POST') {
    await limitAction(db, `linkpreview:${ip}`, 20, 600000, nowMs, 'Too many links were checked from this connection. Wait a few minutes.');
    const found = await resolveLink(db, env, body.link, isValidTz(body.tz) ? body.tz : 'UTC', nowMs);
    if (found.kind === 'family') return json({ kind: 'family', name: found.target.name });
    return json({ kind: 'ical', name: found.feed.name || '', events: found.feed.events.length });
  }

  if (parts[0] === 'calendars' && parts.length === 1 && method === 'POST') {
    const fields = calendarFields(body);
    checkPasswordRules(body.password);
    // Optional: an address to send the link to if it is ever lost. Checked before anything is created.
    const wantsEmail = mailEnabled(env) && typeof body.email === 'string' && body.email.trim() !== '';
    if (wantsEmail) normalizeEmail(body.email);
    await limitAction(db, `create:${ip}`, 20, 3600000, nowMs, 'Too many calendars were created from this connection. Try again in an hour.');
    // "Create with Link": the link is checked first, so a bad link never leaves an empty calendar behind.
    const hasLink = typeof body.link === 'string' && body.link.trim() !== '';
    const found = hasLink ? await resolveLink(db, env, body.link, fields.tz, nowMs) : null;
    const pw = await newPasswordRecord(body.password);
    const recoveryCode = newRecoveryCode();
    const cal = { id: newId('cal_'), view_key: randomToken(16), ...fields };
    const statements = [db.prepare(
      `INSERT INTO calendars (id, view_key, name, kids, tz, pw_hash, pw_salt, pw_iter, recovery_hash, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(cal.id, cal.view_key, cal.name, JSON.stringify(cal.kids), cal.tz, pw.pw_hash, pw.pw_salt, pw.pw_iter,
      await hashRecoveryCode(recoveryCode), nowMs, nowMs)];
    let connected;
    if (found?.kind === 'family') {
      statements.push(db.prepare(
        'INSERT INTO sources (id, cal_id, kind, name, child, family_cal_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(newId('s'), cal.id, 'family', found.target.name, '', found.target.id, nowMs));
      connected = { kind: 'family', name: found.target.name };
    } else if (found) {
      const sid = newId('s');
      const sourceName = cleanText(body.linkName, 80) || found.feed.name || cal.name;
      statements.push(
        db.prepare(
          'INSERT INTO sources (id, cal_id, kind, name, child, url, last_attempt_at, last_ok_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind(sid, cal.id, 'ical', sourceName, '', found.feedUrl.toString(), nowMs, nowMs, nowMs),
        ...saveEventsStatements(db, sid, found.feed.events),
      );
      connected = { kind: 'ical', name: sourceName, imported: found.feed.events.length };
    }
    await db.batch(statements);
    const cookie = await createSession(db, cal, nowMs);
    // A problem sending the confirmation never undoes the calendar; the address can be saved again in Manage.
    let linkEmail;
    let emailError;
    if (wantsEmail) {
      try {
        linkEmail = await saveLinkEmail(db, env, cal, body, url.origin, nowMs);
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        await removeLinkEmail(db, cal);
        emailError = err.message;
      }
    }
    // The response carries the viewing key and the one-time recovery code — never a reusable editing URL.
    return json({ key: cal.view_key, recoveryCode, linkEmail, emailError, ...(connected ? { connected } : {}) }, 201, { 'set-cookie': cookie });
  }

  if (parts[0] === 'family-preview' && method === 'GET') {
    await limitAction(db, `preview:${ip}`, 60, 600000, nowMs);
    const key = extractViewKey(url.searchParams.get('link'));
    const cal = key ? await db.prepare('SELECT name FROM calendars WHERE view_key = ?').bind(key).first() : null;
    if (!cal) throw new HttpError(404, 'That isn’t a skcedule viewing link. Ask the family to send theirs from Share calendar.');
    return json({ name: cal.name });
  }

  if (parts[0] === 'email' && parts.length === 2) {
    const kind = parts[1];
    if (kind !== 'confirm' && kind !== 'unsubscribe' && kind !== 'links') throw new HttpError(404, 'Not found.');
    if (method === 'GET') return json(await tokenInfo(db, kind, url.searchParams.get('t'), nowMs));
    if (method === 'POST') {
      const result = kind === 'confirm' ? await confirmSubscription(db, body.token, nowMs)
        : kind === 'links' ? await confirmLinkEmail(db, body.token, nowMs)
          : await unsubscribe(db, body.token);
      return json({ ok: true, ...result });
    }
  }

  if (parts[0] === 'config' && parts.length === 1 && method === 'GET') {
    return json({ emailEnabled: mailEnabled(env), supportEmail: supportEmail(env), analytics: analyticsEnabled(env) });
  }

  // Usage counts: checked against a fixed list in analytics.js, then passed on to Google Analytics.
  if (parts[0] === 'hit' && parts.length === 1 && method === 'POST') {
    if (!analyticsEnabled(env)) return new Response(null, { status: 204 });
    await limitAction(db, `hit:${ip}`, 300, 600000, nowMs, 'Too many requests.');
    const work = sendHit(env, body, url.origin, request.headers.get('user-agent') || '');
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work);
    else await work;
    return new Response(null, { status: 204 });
  }

  // The approve screen for a Claude / ChatGPT connection.
  if (parts[0] === 'oauth' && parts.length === 2 && method === 'POST' && mcpEnabled(env)) {
    if (parts[1] === 'request') return json(await describeAuthRequest(db, url.origin, body));
    if (parts[1] === 'approve') return json(await approveAuthRequest(db, url.origin, body, ip, nowMs));
  }

  // "Email me my calendar links": the reply never says whether the address is known.
  if (parts[0] === 'find-calendars' && parts.length === 1 && method === 'POST') {
    if (!mailEnabled(env)) throw new HttpError(503, 'Email isn’t available yet.');
    const email = normalizeEmail(body.email);
    await limitAction(db, `find:${ip}`, 5, 3600000, nowMs, 'Too many requests from this connection. Try again in an hour.');
    const work = sendCalendarLinks(db, env, email, url.origin, nowMs).catch((err) => console.error('calendar links email failed', err));
    // Sent after the reply where the runtime allows it, so response time doesn't give the answer away.
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work);
    else await work;
    return json({ ok: true });
  }

  if (parts[0] !== 'c' || !parts[1]) throw new HttpError(404, 'Not found.');

  // ---- calendar scoped ----
  const cal = await getCalendar(db, parts[1]);
  const sub = parts[2] || '';
  const id = parts[3] || '';
  const editing = await hasSession(db, cal, request, nowMs);
  const requireEdit = () => {
    if (!editing) throw new HttpError(401, 'Unlock editing with the calendar password first.', { needsUnlock: true });
  };

  if (!sub && method === 'GET') {
    const data = await loadCalendar(db, env, cal, nowMs, { editing });
    const first = thisWeekSunday(nowMs, cal.tz);
    const plans = [0, 7, 14].map((d) => buildPlan(addDays(first, d), cal.tz, data.families, data.events));
    return json({
      calendar: { key: cal.view_key, name: cal.name, kids: JSON.parse(cal.kids || '[]'), tz: cal.tz, combined: data.combined },
      editing,
      hasRecoveryCode: editing ? !!cal.recovery_hash : undefined,
      linkEmail: editing ? await linkEmailInfo(db, cal) : undefined,
      families: data.families,
      events: data.events.map(publicEvent),
      sources: data.sources,
      plans,
      nextPlanSunday: nextPlanSunday(nowMs, cal.tz),
      emailEnabled: mailEnabled(env),
      // Whether "Email me a sign-in link" can work here. Says only that an address is saved, never which.
      signInByEmail: mailEnabled(env) && await hasSignInEmail(db, cal),
      // Google / Apple sign-in, offered on the same condition (they must match that saved address).
      signInProviders: mailEnabled(env) && await hasSignInEmail(db, cal) ? socialProviders(env) : [],
      maxSources: MAX_SOURCES,
      // Claude / ChatGPT connections, for Manage. Only editors see them.
      assistants: editing && mcpEnabled(env) ? { address: `${url.origin}/mcp`, connections: await listConnections(db, cal.id, nowMs) } : undefined,
      now: nowMs,
    });
  }

  if (sub === 'manifest.webmanifest' && method === 'GET') {
    return new Response(JSON.stringify({
      name: `${cal.name} · skcedule`,
      short_name: 'skcedule',
      description: 'Family sports and events calendar',
      start_url: `/c/${cal.view_key}`,
      scope: '/',
      display: 'standalone',
      background_color: '#0f1e3d',
      theme_color: '#0f1e3d',
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    }), { headers: { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-cache' } });
  }

  if (!sub && method === 'PATCH') {
    requireEdit();
    const fields = calendarFields(body);
    // Name, kids and time zone change in place; the viewing key (and so every link) stays the same.
    await db.prepare('UPDATE calendars SET name = ?, kids = ?, tz = ?, updated_at = ? WHERE id = ?')
      .bind(fields.name, JSON.stringify(fields.kids), fields.tz, nowMs, cal.id).run();
    return json({ ok: true });
  }

  // ---- access ----
  if (sub === 'unlock' && method === 'POST') {
    await assertAttemptAllowed(db, cal.id, ip, nowMs);
    if (!(await verifyPassword(cal, body.password))) {
      await recordFailedAttempt(db, cal.id, ip, nowMs);
      throw new HttpError(401, 'That password didn’t match. Check it and try again, or use Forgot password.');
    }
    await clearFailedAttempts(db, cal.id, ip);
    return json({ ok: true }, 200, { 'set-cookie': await createSession(db, cal, nowMs) });
  }

  // "Email me a sign-in link": goes only to the confirmed address; the reply is the same either way.
  if (sub === 'signin-link' && method === 'POST') {
    if (!mailEnabled(env)) throw new HttpError(503, 'Email isn’t available yet.');
    await limitAction(db, `signinreq:${ip}`, 10, 3600000, nowMs, 'Too many requests from this connection. Try again in an hour.');
    const work = sendSignInLink(db, env, cal, url.origin, nowMs).catch((err) => console.error('sign-in email failed', err));
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work);
    else await work;
    return json({ ok: true });
  }

  if (sub === 'signin' && method === 'POST') {
    await assertAttemptAllowed(db, cal.id, ip, nowMs);
    if (!(await useSignInLink(db, cal, body.token, nowMs))) {
      await recordFailedAttempt(db, cal.id, ip, nowMs);
      throw new HttpError(410, 'This sign-in link has expired or was already used. Ask for a new one from Unlock editing.');
    }
    await clearFailedAttempts(db, cal.id, ip);
    return json({ ok: true }, 200, { 'set-cookie': await createSession(db, cal, nowMs) });
  }

  // "Make a new link": replaces the viewing key, so the old link (and anything built on it) stops
  // working at once. Editing sessions are tied to the old key's path, so they end too; the editor
  // who asked gets a fresh one. Families that combined this calendar keep it (they store its id).
  if (sub === 'new-link' && method === 'POST') {
    requireEdit();
    if (body.confirm !== true) throw new HttpError(400, 'Confirm that the old link should stop working.');
    await limitAction(db, `newlink:${cal.id}`, 5, 86400000, nowMs, 'A new link was made several times today. Try again tomorrow.');
    const newKey = randomToken(16);
    await db.batch([
      db.prepare('UPDATE calendars SET view_key = ?, updated_at = ? WHERE id = ?').bind(newKey, nowMs, cal.id),
      db.prepare('DELETE FROM sessions WHERE cal_id = ?').bind(cal.id),
      db.prepare('DELETE FROM signin_links WHERE cal_id = ?').bind(cal.id),
    ]);
    return json({ ok: true, key: newKey }, 200, {
      'set-cookie': await createSession(db, { ...cal, view_key: newKey }, nowMs),
    });
  }

  if (sub === 'lock' && method === 'POST') {
    await endSession(db, request);
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie(cal.view_key, '', 0) });
  }

  if (sub === 'recover' && method === 'POST') {
    await assertAttemptAllowed(db, cal.id, ip, nowMs);
    checkPasswordRules(body.newPassword);
    const given = await hashRecoveryCode(body.code);
    if (!cal.recovery_hash || !safeEqual(given, cal.recovery_hash)) {
      await recordFailedAttempt(db, cal.id, ip, nowMs);
      throw new HttpError(401, cal.recovery_hash
        ? 'That recovery code didn’t match. Check each character and try again.'
        : 'This calendar doesn’t have a recovery code yet. One can be created in Password settings while editing is unlocked.');
    }
    const pw = await newPasswordRecord(body.newPassword);
    const recoveryCode = newRecoveryCode();
    // The used code is replaced and every earlier editing session is revoked.
    // Viewing and subscription links are untouched.
    await db.batch([
      db.prepare('UPDATE calendars SET pw_hash = ?, pw_salt = ?, pw_iter = ?, recovery_hash = ?, updated_at = ? WHERE id = ?')
        .bind(pw.pw_hash, pw.pw_salt, pw.pw_iter, await hashRecoveryCode(recoveryCode), nowMs, cal.id),
      db.prepare('DELETE FROM sessions WHERE cal_id = ?').bind(cal.id),
      ...revokeEditStatements(db, cal.id),
    ]);
    await clearFailedAttempts(db, cal.id, ip);
    return json({ ok: true, recoveryCode }, 200, { 'set-cookie': await createSession(db, cal, nowMs) });
  }

  if (sub === 'password' && method === 'POST') {
    requireEdit();
    await assertAttemptAllowed(db, cal.id, ip, nowMs);
    checkPasswordRules(body.newPassword);
    if (!(await verifyPassword(cal, body.currentPassword))) {
      await recordFailedAttempt(db, cal.id, ip, nowMs);
      throw new HttpError(401, 'The current password didn’t match. Check it and try again, or use Forgot password.');
    }
    const pw = await newPasswordRecord(body.newPassword);
    await db.prepare('UPDATE calendars SET pw_hash = ?, pw_salt = ?, pw_iter = ?, updated_at = ? WHERE id = ?')
      .bind(pw.pw_hash, pw.pw_salt, pw.pw_iter, nowMs, cal.id).run();
    await revokeAllSessions(db, cal.id);
    await db.batch(revokeEditStatements(db, cal.id));
    return json({ ok: true }, 200, { 'set-cookie': await createSession(db, cal, nowMs) });
  }

  if (sub === 'recovery-code' && method === 'POST') {
    requireEdit();
    // Replacing a saved code needs the current editing password, not just an open session.
    await assertAttemptAllowed(db, cal.id, ip, nowMs);
    if (!(await verifyPassword(cal, body.password))) {
      await recordFailedAttempt(db, cal.id, ip, nowMs);
      throw new HttpError(401, 'The password didn’t match, so the recovery code was not changed.');
    }
    const recoveryCode = newRecoveryCode();
    await db.prepare('UPDATE calendars SET recovery_hash = ?, updated_at = ? WHERE id = ?')
      .bind(await hashRecoveryCode(recoveryCode), nowMs, cal.id).run();
    return json({ ok: true, recoveryCode });
  }

  // ---- events ----
  if (sub === 'events') {
    requireEdit();
    if (!id && method === 'POST') {
      const fields = eventFields(body);
      const dates = expandRepeat(fields.date, body.repeat);
      const ids = await insertEvents(db, cal.id, fields, dates, nowMs);
      return json({ ok: true, ids, created: ids.length }, 201);
    }
    if (id) {
      const row = await db.prepare('SELECT * FROM events WHERE id = ? AND cal_id = ?').bind(id, cal.id).first();
      if (!row) throw new HttpError(404, 'That event no longer exists. Refresh to see the latest schedule.');
      if (method === 'PUT') {
        const f = eventFields(body);
        const cancelled = body.cancelled === undefined ? row.cancelled : body.cancelled ? 1 : 0;
        await updateEventRow(db, id, f, cancelled, nowMs);
        return json({ ok: true });
      }
      if (parts[4] === 'cancel' && method === 'POST') {
        await setEventCancelled(db, id, body.cancelled !== false, nowMs);
        return json({ ok: true });
      }
      if (method === 'DELETE') {
        await db.prepare('DELETE FROM events WHERE id = ?').bind(id).run();
        return json({ ok: true });
      }
    }
  }

  // ---- Claude / ChatGPT connections ----
  if (sub === 'assistants' && id && method === 'DELETE') {
    requireEdit();
    await removeConnection(db, cal.id, id);
    return json({ ok: true });
  }

  // ---- connected calendars ----
  if (sub === 'sources') {
    requireEdit();
    const existing = (await db.prepare('SELECT * FROM sources WHERE cal_id = ? ORDER BY created_at, rowid').bind(cal.id).all()).results || [];

    if (!id && method === 'POST') {
      if (existing.length >= MAX_SOURCES) {
        throw new HttpError(400, `A calendar can connect up to ${MAX_SOURCES} calendars. Remove one before adding another.`);
      }
      let kind = body.kind === 'family' ? 'family' : 'ical';
      let link = kind === 'family' ? body.link : body.url;
      // A skedule link pasted as a team feed is read from the database, never fetched over the network.
      let target = null;
      const key = extractViewKey(link);
      if (key) target = await db.prepare('SELECT id, name FROM calendars WHERE view_key = ?').bind(key).first();
      if (kind === 'ical' && target) kind = 'family';

      if (kind === 'family') {
        if (!target) throw new HttpError(400, 'That isn’t a valid skcedule viewing link. Ask the family to send theirs from Share calendar.');
        if (target.id === cal.id) throw new HttpError(400, 'A calendar can’t include itself. Paste another family’s viewing link.');
        if (existing.some((s) => s.family_cal_id === target.id)) throw new HttpError(400, 'That family is already connected to this calendar.');
        const nested = await db.prepare("SELECT COUNT(*) AS n FROM sources WHERE cal_id = ? AND kind = 'family'").bind(target.id).first();
        if (nested?.n) {
          throw new HttpError(400, 'That link is already a combined calendar. Add each family’s own viewing link instead.');
        }
        const sid = newId('s');
        await db.prepare(
          'INSERT INTO sources (id, cal_id, kind, name, child, family_cal_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).bind(sid, cal.id, 'family', cleanText(body.name, 80) || target.name, '', target.id, nowMs).run();
        return json({ ok: true, id: sid, kind: 'family' }, 201);
      }

      const name = cleanText(body.name, 80);
      if (!name) throw new HttpError(400, 'Give this calendar a name, like “U12 soccer”.');
      const feedUrl = normalizeFeedUrl(link);
      if (existing.some((s) => s.url === feedUrl.toString())) throw new HttpError(400, 'That calendar is already connected.');
      await limitAction(db, `feed:${cal.id}`, 30, 600000, nowMs, 'Too many calendar links were tried. Wait a few minutes.');
      const feed = await loadFeed(feedUrl, env, cal.tz, nowMs);
      const sid = newId('s');
      await db.batch([
        db.prepare(
          'INSERT INTO sources (id, cal_id, kind, name, child, url, last_attempt_at, last_ok_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind(sid, cal.id, 'ical', name, cleanText(body.child, 40), feedUrl.toString(), nowMs, nowMs, nowMs),
        ...saveEventsStatements(db, sid, feed.events),
      ]);
      return json({ ok: true, id: sid, kind: 'ical', imported: feed.events.length }, 201);
    }

    const source = existing.find((s) => s.id === id);
    if (!source) throw new HttpError(404, 'That connected calendar no longer exists.');

    if (!parts[4] && method === 'PUT') {
      const name = cleanText(body.name, 80) || source.name;
      if (source.kind === 'family') {
        await db.prepare('UPDATE sources SET name = ? WHERE id = ?').bind(name, source.id).run();
        return json({ ok: true });
      }
      const child = body.child === undefined ? source.child : cleanText(body.child, 40);
      const newUrl = body.url ? normalizeFeedUrl(body.url).toString() : source.url;
      if (newUrl === source.url) {
        // Name and child changes keep every imported event's identity.
        await db.prepare('UPDATE sources SET name = ?, child = ? WHERE id = ?').bind(name, child, source.id).run();
        return json({ ok: true, replaced: false });
      }
      if (existing.some((s) => s.id !== source.id && s.url === newUrl)) throw new HttpError(400, 'That calendar is already connected.');
      await limitAction(db, `feed:${cal.id}`, 30, 600000, nowMs, 'Too many calendar links were tried. Wait a few minutes.');
      // Validate the replacement first. If this throws, the old source is left exactly as it was.
      const feed = await loadFeed(newUrl, env, cal.tz, nowMs);
      await db.batch([
        db.prepare('UPDATE sources SET name = ?, child = ?, url = ?, last_attempt_at = ?, last_ok_at = ?, last_error = NULL WHERE id = ?')
          .bind(name, child, newUrl, nowMs, nowMs, source.id),
        ...saveEventsStatements(db, source.id, feed.events),
        healthResetStatement(db, source.id),
      ]);
      return json({ ok: true, replaced: true, imported: feed.events.length });
    }

    if (!parts[4] && method === 'DELETE') {
      await db.batch([
        db.prepare('DELETE FROM source_events WHERE source_id = ?').bind(source.id),
        db.prepare('DELETE FROM sources WHERE id = ?').bind(source.id),
        healthResetStatement(db, source.id),
      ]);
      return json({ ok: true });
    }

    if (parts[4] === 'refresh' && method === 'POST') {
      let targets = [{ source, tz: cal.tz }];
      if (source.kind === 'family') {
        const fam = await db.prepare('SELECT id, tz FROM calendars WHERE id = ?').bind(source.family_cal_id).first();
        const feeds = fam
          ? (await db.prepare("SELECT * FROM sources WHERE cal_id = ? AND kind = 'ical'").bind(fam.id).all()).results || []
          : [];
        targets = feeds.map((s) => ({ source: s, tz: fam.tz }));
      }
      const waiting = targets.filter((t) => t.source.last_attempt_at && nowMs - t.source.last_attempt_at < MANUAL_RETRY_MS);
      if (targets.length && waiting.length === targets.length) {
        const wait = Math.ceil((MANUAL_RETRY_MS - (nowMs - waiting[0].source.last_attempt_at)) / 1000);
        throw new HttpError(429, `This was just refreshed. Try again in ${wait} seconds.`);
      }
      const results = await Promise.all(
        targets.filter((t) => !waiting.includes(t)).map((t) => refreshSource(db, env, t.source, t.tz, nowMs)),
      );
      const failed = results.find((r) => !r.ok);
      return json({ ok: !failed, error: failed ? failed.error : '' });
    }
  }

  // ---- optional email for sending a lost link ----
  if (sub === 'link-email' && !id) {
    requireEdit();
    if (method === 'PUT') return json({ ok: true, linkEmail: await saveLinkEmail(db, env, cal, body, url.origin, nowMs) });
    if (method === 'DELETE') {
      await removeLinkEmail(db, cal);
      return json({ ok: true });
    }
  }

  // ---- optional weekly email ----
  if (sub === 'email' && method === 'POST') {
    await requestSubscription(db, env, cal, body, ip, url.origin, nowMs);
    return json({ ok: true });
  }

  throw new HttpError(404, 'Not found.');
}

async function feed(request, env, url, key, plain = false) {
  const db = env.DB;
  const nowMs = nowOf(env);
  let cal;
  try {
    cal = await getCalendar(db, key);
  } catch {
    return new Response('Calendar not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  const data = await loadCalendar(db, env, cal, nowMs);
  const extras = !plain && url.searchParams.get('plain') !== '1';
  const liveUrl = `${url.origin}/c/${cal.view_key}`;
  const plans = extras
    ? planSundays(nowMs, cal.tz).map((sunday) => {
      const plan = buildPlan(sunday, cal.tz, data.families, data.events);
      return { sunday, sendAt: plan.sendAt, title: plan.title, text: planText(plan, { liveUrl, calendarName: cal.name }) };
    })
    : [];
  const body = buildIcs({
    calId: cal.id, name: cal.name, tz: cal.tz, events: data.events, plans, extras,
    combined: data.combined, nowMs, liveUrl,
  });
  const headers = {
    'content-type': 'text/calendar; charset=utf-8',
    'cache-control': 'no-cache, private',
    'x-content-type-options': 'nosniff',
    'x-robots-tag': 'noindex',
  };
  if (url.searchParams.get('download') === '1') {
    const safe = cal.name.replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/\s+/g, '-') || 'skcedule';
    headers['content-disposition'] = `attachment; filename="${safe}.ics"`;
  }
  return new Response(request.method === 'HEAD' ? null : body, { headers });
}
