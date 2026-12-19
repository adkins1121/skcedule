// External iCal sources: URL safety, fetching, caching and refresh.
import { HttpError } from './util.js';
import { parseIcs } from './ics.js';

export const REFRESH_MS = 15 * 60 * 1000;     // team feeds refresh at most every 15 minutes
export const MANUAL_RETRY_MS = 30 * 1000;      // manual refresh retry interval
export const MAX_SOURCES = 6;
export const MAX_SOURCE_EVENTS = 500;
const MAX_BYTES = 3 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 4;
const MAX_REFRESH_PER_REQUEST = 8;
const BACKGROUND_BATCH = 200;                  // feeds refreshed per background run, at most
const BACKGROUND_CONCURRENCY = 4;              // fetched a few at a time, so one slow feed can't block the rest

// What kind of failure a feed refresh hit, so a dead link isn't treated like a slow server.
//   dead:  the link itself is wrong (signed in, not found, not a calendar). A parent must paste a new one.
//   flaky: the team app is slow or down, or DNS failed. Usually fixes itself.
function feedError(status, message, kind) {
  const err = new HttpError(status, message);
  err.kind = kind;
  return err;
}
export const failureKind = (err) => (err && (err.kind === 'dead' || err.kind === 'flaky') ? err.kind : 'flaky');

export function importWindow(nowMs) {
  const end = new Date(nowMs);
  end.setUTCMonth(end.getUTCMonth() + 18);
  return { windowStart: nowMs - 30 * 86400000, windowEnd: end.getTime() };
}

export function normalizeFeedUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) throw new HttpError(400, 'Paste the calendar’s iCal link.');
  raw = raw.replace(/^webcals?:\/\//i, 'https://');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = 'https://' + raw;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(400, 'That doesn’t look like a web link. Copy the full iCal link from the team app.');
  }
  if (url.protocol !== 'https:') {
    throw new HttpError(400, 'Calendar links must start with https:// or webcal://.');
  }
  if (url.username || url.password) {
    throw new HttpError(400, 'Links that contain a username or password aren’t supported.');
  }
  if (url.port && url.port !== '443') {
    throw new HttpError(400, 'That link uses an unusual port and can’t be added.');
  }
  url.hash = '';
  return url;
}

function ipv4Private(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0)
    || (a === 198 && (b === 18 || b === 19));
}

export function isPrivateAddress(ip) {
  const s = String(ip).toLowerCase().replace(/^\[|\]$/g, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) return ipv4Private(s);
  if (!s.includes(':')) return true;
  const mapped = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) return ipv4Private(mapped[1]);
  if (s === '::' || s === '::1') return true;
  if (/^f[cd]/.test(s)) return true;        // fc00::/7 unique local
  if (/^fe[89ab]/.test(s)) return true;     // fe80::/10 link local
  if (/^ff/.test(s)) return true;           // multicast
  if (/^::ffff:/.test(s)) return true;      // mapped (hex form)
  if (/^64:ff9b:/.test(s)) return true;     // NAT64
  return false;
}

function blockedHostname(host) {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':') || h.startsWith('[')) return isPrivateAddress(h);
  if (!h.includes('.')) return true;
  return /(^|\.)(localhost|local|internal|lan|home\.arpa|intranet|corp|test|invalid|example)$/.test(h);
}

async function dohLookup(host, fetchImpl) {
  const answers = [];
  for (const type of ['A', 'AAAA']) {
    const res = await fetchImpl(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: 'application/dns-json' },
    });
    if (!res.ok) throw new Error('dns-unavailable');
    const data = await res.json();
    for (const a of data.Answer || []) {
      if (a.type === 1 || a.type === 28) answers.push(a.data);
    }
  }
  return answers;
}

// Source URLs must resolve to public destinations.
export async function assertPublicUrl(url, env) {
  const host = url.hostname;
  if (blockedHostname(host)) {
    throw feedError(400, 'That address isn’t a public calendar link.', 'dead');
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[')) return;
  let addrs;
  try {
    addrs = env.resolveHost ? await env.resolveHost(host) : await dohLookup(host, env.fetchImpl || fetch);
  } catch {
    throw feedError(502, 'Couldn’t check that address right now. Try again in a minute.', 'flaky');
  }
  if (!addrs.length) throw feedError(400, 'Couldn’t find that web address. Check the link and try again.', 'flaky');
  if (addrs.some(isPrivateAddress)) throw feedError(400, 'That address isn’t a public calendar link.', 'dead');
}

async function readCapped(res) {
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_BYTES) throw feedError(400, 'That calendar has too many events to add. Look in the team app for a link to just one team or season.', 'dead');
  if (!res.body || !res.body.getReader) {
    const text = await res.text();
    if (text.length > MAX_BYTES) throw feedError(400, 'That calendar has too many events to add. Look in the team app for a link to just one team or season.', 'dead');
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw feedError(400, 'That calendar has too many events to add. Look in the team app for a link to just one team or season.', 'dead');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.length; }
  return new TextDecoder('utf-8').decode(all);
}

// Fetch a feed, validating the first URL and every redirect destination.
export async function fetchFeedText(urlInput, env) {
  const fetchImpl = env.fetchImpl || fetch;
  let url = urlInput instanceof URL ? urlInput : normalizeFeedUrl(urlInput);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicUrl(url, env);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
      res = await fetchImpl(url.toString(), {
        redirect: 'manual',
        signal: ctrl.signal,
        headers: {
          'user-agent': 'skedule-calendar/1.0',
          accept: 'text/calendar, text/plain;q=0.8, */*;q=0.5',
        },
      });
    } catch {
      throw feedError(502, 'The team’s calendar didn’t answer. It may be down for a bit. Try again in a few minutes.', 'flaky');
    } finally {
      clearTimeout(timer);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) throw feedError(502, 'The calendar link redirected nowhere.', 'dead');
      try {
        url = normalizeFeedUrl(new URL(loc, url).toString());
      } catch (err) {
        err.kind = 'dead';
        throw err;
      }
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw feedError(400, 'That calendar needs a sign-in. Use the public “subscribe” or iCal link from the team app instead.', 'dead');
    }
    if (res.status === 404 || res.status === 410) {
      throw feedError(400, 'That calendar link wasn’t found. Copy it again from the team app.', 'dead');
    }
    if (!res.ok) {
      // 5xx, 408 and 429 are the team app having a bad moment; any other 4xx means the link is wrong.
      const flaky = res.status >= 500 || res.status === 408 || res.status === 429;
      throw feedError(502, `The team’s calendar sent back an error (${res.status}). Copy the link again from the team app. If it still fails, try again later.`, flaky ? 'flaky' : 'dead');
    }
    return readCapped(res);
  }
  throw feedError(400, 'That link keeps sending us somewhere else. Copy the calendar link again from the team app.', 'dead');
}

// Fetch + parse. Throws HttpError with a user-facing message on any problem.
export async function loadFeed(url, env, defaultTz, nowMs) {
  const text = await fetchFeedText(url, env);
  try {
    return parseIcs(text, { defaultTz, ...importWindow(nowMs), max: MAX_SOURCE_EVENTS });
  } catch {
    throw feedError(400, 'That link didn’t return a calendar. Look for an iCal or “Subscribe” link, usually ending in .ics.', 'dead');
  }
}

const COLS = 12;
const ROWS_PER_STATEMENT = 8; // 96 bound values, under D1's limit of 100

export function saveEventsStatements(db, sourceId, events) {
  const stmts = [db.prepare('DELETE FROM source_events WHERE source_id = ?').bind(sourceId)];
  for (let i = 0; i < events.length; i += ROWS_PER_STATEMENT) {
    const chunk = events.slice(i, i + ROWS_PER_STATEMENT);
    const sql = 'INSERT INTO source_events (source_id, uid, title, type, all_day, start_ms, end_ms, date, end_date, location, notes, cancelled) VALUES '
      + chunk.map(() => `(${Array(COLS).fill('?').join(',')})`).join(',');
    const args = [];
    for (const e of chunk) {
      args.push(sourceId, e.uid, e.title, e.type, e.allDay, e.startMs, e.endMs, e.date, e.endDate, e.location, e.notes, e.cancelled);
    }
    stmts.push(db.prepare(sql).bind(...args));
  }
  return stmts;
}

// Upcoming events in a parsed feed (ends now or later), for spotting a feed that suddenly goes empty.
function upcomingCount(events, nowMs) {
  const today = new Date(nowMs).toISOString().slice(0, 10);
  return events.filter((e) => (e.allDay ? (e.endDate || e.date) >= today : (e.endMs ?? e.startMs ?? 0) >= nowMs)).length;
}

const EMPTY_AFTER = 5; // a feed that had this many upcoming events and now has none is "suspicious empty"

// Statement that records a good refresh. If the owner was told the feed broke, the
// "working again" note is queued for the next background run.
export function healthOkStatement(db, sourceId, upcoming, nowMs) {
  return db.prepare(
    `INSERT INTO source_health (source_id, fail_count, last_event_count) VALUES (?1, 0, ?2)
     ON CONFLICT (source_id) DO UPDATE SET
       fail_kind = NULL, fail_count = 0, first_fail_at = NULL,
       fixed_pending = CASE WHEN notified_at IS NOT NULL THEN 1 ELSE fixed_pending END,
       empty_since = CASE
         WHEN ?2 = 0 AND last_event_count >= ${EMPTY_AFTER} THEN COALESCE(empty_since, ?3)
         WHEN ?2 = 0 THEN empty_since
         ELSE NULL END,
       last_event_count = ?2`,
  ).bind(sourceId, upcoming, nowMs);
}

// Statement that forgets a feed's health, used when a parent pastes a new link: the old link's
// problem is solved by hand, so no "working again" note is sent.
export const healthResetStatement = (db, sourceId) => db.prepare('DELETE FROM source_health WHERE source_id = ?').bind(sourceId);

/**
 * Refresh one iCal source. A failure keeps the cached events and records the error and its kind.
 * Returns { ok, kind?, error? }.
 */
export async function refreshSource(db, env, source, defaultTz, nowMs) {
  await db.prepare('UPDATE sources SET last_attempt_at = ? WHERE id = ?').bind(nowMs, source.id).run();
  try {
    const feed = await loadFeed(source.url, env, defaultTz, nowMs);
    await db.batch([
      ...saveEventsStatements(db, source.id, feed.events),
      db.prepare('UPDATE sources SET last_ok_at = ?, last_error = NULL WHERE id = ?').bind(nowMs, source.id),
      healthOkStatement(db, source.id, upcomingCount(feed.events, nowMs), nowMs),
    ]);
    return { ok: true };
  } catch (err) {
    const message = err instanceof HttpError ? err.message : 'The calendar couldn’t be refreshed.';
    const kind = failureKind(err);
    await db.batch([
      db.prepare('UPDATE sources SET last_error = ? WHERE id = ?').bind(message, source.id),
      db.prepare(
        `INSERT INTO source_health (source_id, fail_kind, fail_count, first_fail_at) VALUES (?1, ?2, 1, ?3)
         ON CONFLICT (source_id) DO UPDATE SET
           fail_kind = ?2, fail_count = fail_count + 1, first_fail_at = COALESCE(first_fail_at, ?3), fixed_pending = 0`,
      ).bind(source.id, kind, nowMs),
    ]);
    return { ok: false, kind, error: message };
  }
}

// Refresh the stalest due sources (bounded per request). entries: [{ source, tz }]
export async function refreshDue(db, env, entries, nowMs) {
  const due = entries
    .filter(({ source }) => source.kind === 'ical' && (!source.last_attempt_at || nowMs - source.last_attempt_at >= REFRESH_MS))
    .sort((a, b) => (a.source.last_attempt_at || 0) - (b.source.last_attempt_at || 0))
    .slice(0, MAX_REFRESH_PER_REQUEST);
  if (!due.length) return 0;
  await Promise.all(due.map(({ source, tz }) => refreshSource(db, env, source, tz, nowMs)));
  return due.length;
}

/**
 * Background refresh: every team feed that is due, whether or not anyone opened the calendar.
 * Stalest first, at most BACKGROUND_BATCH per run, a few at a time. Each fetch has its own
 * timeout, so one slow feed holds up only its own slot.
 */
export async function refreshAllDue(db, env, nowMs, { limit = BACKGROUND_BATCH, concurrency = BACKGROUND_CONCURRENCY } = {}) {
  const due = (await db.prepare(
    `SELECT s.*, c.tz AS cal_tz FROM sources s JOIN calendars c ON c.id = s.cal_id
     WHERE s.kind = 'ical' AND (s.last_attempt_at IS NULL OR s.last_attempt_at <= ?)
     ORDER BY COALESCE(s.last_attempt_at, 0) LIMIT ?`,
  ).bind(nowMs - REFRESH_MS, limit).all()).results || [];
  const summary = { checked: due.length, ok: 0, dead: 0, flaky: 0 };
  let next = 0;
  const worker = async () => {
    while (next < due.length) {
      const source = due[next++];
      const r = await refreshSource(db, env, source, source.cal_tz, nowMs);
      summary[r.ok ? 'ok' : r.kind]++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, due.length) }, worker));
  return summary;
}

// Pull a viewing key out of a pasted skedule link (page link, feed link or bare key).
export function extractViewKey(input) {
  const raw = String(input || '').trim();
  if (/^[A-Za-z0-9_-]{20,40}$/.test(raw)) return raw;
  const m = /\/(?:c|feed)\/([A-Za-z0-9_-]{20,40})(?:\.ics)?(?:[/?#]|$)/.exec(raw);
  return m ? m[1] : null;
}
