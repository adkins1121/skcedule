// iCalendar parsing (imported team feeds) and generation (skedule subscription feeds).
import { isValidTz, zonedToUtc, tzParts, pad2, addDays, weekdayOf, parseDate } from './time.js';
import { cleanText, guessType, emojiFor, directionsUrl } from './util.js';

const WINDOWS_TZ = {
  'eastern standard time': 'America/New_York',
  'central standard time': 'America/Chicago',
  'mountain standard time': 'America/Denver',
  'us mountain standard time': 'America/Phoenix',
  'pacific standard time': 'America/Los_Angeles',
  'alaskan standard time': 'America/Anchorage',
  'hawaiian standard time': 'Pacific/Honolulu',
  'atlantic standard time': 'America/Halifax',
  'gmt standard time': 'Europe/London',
  'utc': 'UTC',
};

function resolveTz(tzid, fallback) {
  if (!tzid) return fallback;
  const clean = tzid.replace(/^"|"$/g, '').replace(/^\/[^/]+\/[^/]+\//, '');
  if (isValidTz(clean)) return clean;
  return WINDOWS_TZ[clean.toLowerCase()] || fallback;
}

function unescapeText(v) {
  return (v || '').replace(/\\([nN,;\\])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));
}

function parseLine(line) {
  // NAME;PARAM=VAL;PARAM="quoted:val":VALUE
  let inQuote = false, split = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ':' && !inQuote) { split = i; break; }
  }
  if (split < 0) return null;
  const head = line.slice(0, split).split(';');
  const params = {};
  for (const p of head.slice(1)) {
    const i = p.indexOf('=');
    if (i > 0) params[p.slice(0, i).toUpperCase()] = p.slice(i + 1);
  }
  return { name: head[0].toUpperCase(), params, value: line.slice(split + 1) };
}

// Returns { allDay, date } | { allDay:false, ms, tz, local:{y,m,d,H,M} }
function parseDateValue(prop, defaultTz) {
  const v = prop.value.trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m) return { allDay: true, date: `${m[1]}-${m[2]}-${m[3]}` };
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/.exec(v);
  if (!m) return null;
  const local = { y: +m[1], m: +m[2], d: +m[3], H: +m[4], M: +m[5] };
  if (m[7]) {
    return { allDay: false, tz: 'UTC', local, ms: Date.UTC(local.y, local.m - 1, local.d, local.H, local.M) };
  }
  const tz = resolveTz(prop.params.TZID, defaultTz);
  return { allDay: false, tz, local, ms: zonedToUtc(local.y, local.m, local.d, local.H, local.M, tz) };
}

function parseDuration(v) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec((v || '').trim());
  if (!m) return null;
  const ms = ((+m[2] || 0) * 7 * 86400 + (+m[3] || 0) * 86400 + (+m[4] || 0) * 3600 + (+m[5] || 0) * 60 + (+m[6] || 0)) * 1000;
  return m[1] === '-' ? -ms : ms;
}

function parseRrule(v) {
  const r = {};
  for (const part of (v || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) r[part.slice(0, i).toUpperCase()] = part.slice(i + 1);
  }
  if (!r.FREQ) return null;
  return r;
}

const DAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// Yields candidate local dates (YYYY-MM-DD) for a rule, in order, starting at the first occurrence.
function* ruleDates(startDate, rule) {
  const interval = Math.max(1, parseInt(rule.INTERVAL || '1', 10) || 1);
  const start = parseDate(startDate);
  const freq = rule.FREQ.toUpperCase();
  const byday = (rule.BYDAY || '').split(',').filter(Boolean).map((s) => {
    const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(s.trim().toUpperCase());
    return m ? { n: m[1] ? parseInt(m[1], 10) : 0, day: DAY_CODES.indexOf(m[2]) } : null;
  }).filter(Boolean);

  if (freq === 'DAILY') {
    for (let i = 0; ; i += interval) {
      const date = addDays(startDate, i);
      if (!byday.length || byday.some((b) => b.day === weekdayOf(date))) yield date;
    }
  } else if (freq === 'WEEKLY') {
    const days = byday.length ? [...new Set(byday.map((b) => b.day))] : [weekdayOf(startDate)];
    // Week starts Monday (RFC default WKST=MO).
    const mondayOffset = (weekdayOf(startDate) + 6) % 7;
    const weekStart = addDays(startDate, -mondayOffset);
    const ordered = days.map((d) => (d + 6) % 7).sort((a, b) => a - b);
    for (let w = 0; ; w += interval) {
      for (const off of ordered) {
        const date = addDays(weekStart, w * 7 + off);
        if (date >= startDate) yield date;
      }
    }
  } else if (freq === 'MONTHLY') {
    const monthDays = (rule.BYMONTHDAY || '').split(',').map((s) => parseInt(s, 10)).filter((n) => n);
    for (let i = 0; ; i += interval) {
      const total = start.y * 12 + (start.m - 1) + i;
      const y = Math.floor(total / 12), m = (total % 12) + 1;
      const dim = daysInMonth(y, m);
      const out = [];
      if (byday.length) {
        for (const b of byday) {
          const matches = [];
          for (let d = 1; d <= dim; d++) {
            if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === b.day) matches.push(d);
          }
          if (b.n > 0 && matches[b.n - 1]) out.push(matches[b.n - 1]);
          else if (b.n < 0 && matches[matches.length + b.n]) out.push(matches[matches.length + b.n]);
          else if (b.n === 0) out.push(...matches);
        }
      } else if (monthDays.length) {
        for (const n of monthDays) {
          const d = n > 0 ? n : dim + n + 1;
          if (d >= 1 && d <= dim) out.push(d);
        }
      } else if (start.d <= dim) {
        out.push(start.d);
      }
      for (const d of [...new Set(out)].sort((a, b) => a - b)) {
        const date = `${y}-${pad2(m)}-${pad2(d)}`;
        if (date >= startDate) yield date;
      }
    }
  } else if (freq === 'YEARLY') {
    for (let i = 0; ; i += interval) {
      const y = start.y + i;
      if (start.d <= daysInMonth(y, start.m)) yield `${y}-${pad2(start.m)}-${pad2(start.d)}`;
    }
  }
}

function dateToMs(dateStr) {
  const d = parseDate(dateStr);
  return Date.UTC(d.y, d.m - 1, d.d);
}

/**
 * Parse an iCalendar feed into flat event instances inside a window.
 * Generated skedule weekly-plan events are skipped.
 */
export function parseIcs(text, { defaultTz, windowStart, windowEnd, max = 500 }) {
  if (typeof text !== 'string' || !/BEGIN:VCALENDAR/i.test(text)) {
    throw new Error('not-a-calendar');
  }
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const raw = [];
  let cur = null, depth = 0, calName = '';
  for (const line of lines) {
    if (!line) continue;
    const p = parseLine(line);
    if (!p) continue;
    if (p.name === 'BEGIN') {
      const kind = p.value.trim().toUpperCase();
      if (kind === 'VEVENT' && !cur) { cur = { props: [] }; depth = 0; }
      else if (cur) depth++;
      continue;
    }
    if (p.name === 'END') {
      const kind = p.value.trim().toUpperCase();
      if (cur && depth === 0 && kind === 'VEVENT') { raw.push(cur); cur = null; }
      else if (cur && depth > 0) depth--;
      continue;
    }
    if (cur) { if (depth === 0) cur.props.push(p); }
    else if (p.name === 'X-WR-CALNAME' && !calName) calName = cleanText(unescapeText(p.value), 80);
  }

  const parsed = [];
  for (const ev of raw) {
    const get = (n) => ev.props.find((p) => p.name === n);
    const all = (n) => ev.props.filter((p) => p.name === n);
    const uid = (get('UID')?.value || '').trim();
    if (get('X-SKEDULE-PLAN') || uid.startsWith('skedule-plan-')) continue;
    const startProp = get('DTSTART');
    if (!startProp) continue;
    const start = parseDateValue(startProp, defaultTz);
    if (!start) continue;
    const endProp = get('DTEND');
    const end = endProp ? parseDateValue(endProp, defaultTz) : null;
    const duration = parseDuration(get('DURATION')?.value);
    const title = cleanText(unescapeText(get('SUMMARY')?.value), 200) || 'Untitled event';
    const item = {
      uid: uid || `${title}|${startProp.value}`,
      title,
      location: cleanText(unescapeText(get('LOCATION')?.value).replace(/\n+/g, ', '), 300),
      notes: cleanText(unescapeText(get('DESCRIPTION')?.value), 2000),
      cancelled: /CANCEL/i.test(get('STATUS')?.value || '') ? 1 : 0,
      start,
      rrule: parseRrule(get('RRULE')?.value),
      exdates: [],
      rid: null,
    };
    if (start.allDay) {
      let days = 1;
      if (end && end.allDay) days = Math.max(1, Math.round((dateToMs(end.date) - dateToMs(start.date)) / 86400000));
      else if (duration) days = Math.max(1, Math.round(duration / 86400000));
      item.days = days;
    } else {
      let len = null;
      if (end && !end.allDay) len = end.ms - start.ms;
      else if (duration != null) len = duration;
      item.lengthMs = len != null && len > 0 ? len : null;
    }
    for (const ex of all('EXDATE')) {
      for (const v of ex.value.split(',')) {
        const d = parseDateValue({ value: v, params: ex.params }, defaultTz);
        if (d) item.exdates.push(d.allDay ? d.date : d.ms);
      }
    }
    const ridProp = get('RECURRENCE-ID');
    if (ridProp) {
      const rid = parseDateValue(ridProp, defaultTz);
      if (rid) item.rid = rid.allDay ? rid.date : rid.ms;
    }
    parsed.push(item);
  }

  const overrides = new Set(parsed.filter((e) => e.rid != null).map((e) => `${e.uid}|${e.rid}`));
  const startDateLimit = new Date(windowStart).toISOString().slice(0, 10);
  const endDateLimit = new Date(windowEnd).toISOString().slice(0, 10);
  const out = [];

  const emit = (item, key, occ) => {
    const base = {
      uid: key,
      title: item.title,
      type: guessType(item.title),
      location: item.location,
      notes: item.notes,
      cancelled: item.cancelled,
    };
    if (occ.allDay) {
      const last = item.days > 1 ? addDays(occ.date, item.days - 1) : null;
      if ((last || occ.date) < startDateLimit || occ.date > endDateLimit) return;
      out.push({ ...base, allDay: 1, date: occ.date, endDate: last, startMs: null, endMs: null, sort: dateToMs(occ.date) });
    } else {
      const endMs = item.lengthMs ? occ.ms + item.lengthMs : null;
      if ((endMs || occ.ms) < windowStart || occ.ms > windowEnd) return;
      out.push({ ...base, allDay: 0, date: null, endDate: null, startMs: occ.ms, endMs, sort: occ.ms });
    }
  };

  for (const item of parsed) {
    if (!item.rrule) {
      const key = item.rid != null ? `${item.uid}|${item.rid}` : item.uid;
      emit(item, key, item.start.allDay ? { allDay: true, date: item.start.date } : { allDay: false, ms: item.start.ms });
      continue;
    }
    const rule = item.rrule;
    const count = rule.COUNT ? parseInt(rule.COUNT, 10) : Infinity;
    let untilMs = Infinity, untilDate = null;
    if (rule.UNTIL) {
      const u = parseDateValue({ value: rule.UNTIL, params: {} }, item.start.tz || defaultTz);
      if (u) { if (u.allDay) untilDate = u.date; else untilMs = u.ms; }
    }
    const startDate = item.start.allDay
      ? item.start.date
      : `${item.start.local.y}-${pad2(item.start.local.m)}-${pad2(item.start.local.d)}`;
    const exset = new Set(item.exdates);
    let n = 0, guard = 0;
    for (const date of ruleDates(startDate, rule)) {
      if (++guard > 3000 || n >= count) break;
      if (date > endDateLimit) break;
      if (untilDate && date > untilDate) break;
      n++;
      if (item.start.allDay) {
        if (exset.has(date) || overrides.has(`${item.uid}|${date}`)) continue;
        emit(item, `${item.uid}|${date}`, { allDay: true, date });
      } else {
        const d = parseDate(date);
        const ms = zonedToUtc(d.y, d.m, d.d, item.start.local.H, item.start.local.M, item.start.tz);
        if (ms > untilMs) break;
        if (exset.has(ms) || overrides.has(`${item.uid}|${ms}`)) continue;
        emit(item, `${item.uid}|${ms}`, { allDay: false, ms });
      }
    }
  }

  out.sort((a, b) => a.sort - b.sort);
  // De-duplicate keys (malformed feeds) and cap.
  const seen = new Set();
  const events = [];
  for (const e of out) {
    if (seen.has(e.uid)) continue;
    seen.add(e.uid);
    delete e.sort;
    events.push(e);
    if (events.length >= max) break;
  }
  return { name: calName, events };
}

// ---------- generation ----------

function escapeText(v) {
  return String(v || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

const encoder = new TextEncoder();

// Fold to 75 octets per line (RFC 5545 §3.1) without splitting a UTF-8 character.
function fold(line) {
  if (encoder.encode(line).length <= 75) return line;
  let out = '', cur = '', bytes = 0, limit = 75;
  for (const ch of line) {
    const len = encoder.encode(ch).length;
    if (bytes + len > limit) {
      out += cur + '\r\n ';
      cur = '';
      bytes = 0;
      limit = 74;
    }
    cur += ch;
    bytes += len;
  }
  return out + cur;
}

function utcStamp(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function dateStamp(dateStr) {
  return dateStr.replace(/-/g, '');
}

export function eventSummary(e) {
  let s = `${emojiFor(e.type)} ${e.title}`;
  if (e.child) s += ` (${e.child})`;
  if (e.cancelled) s = `CANCELLED: ${s}`;
  return s;
}

/**
 * Build a subscription feed.
 * events: resolved events; plans: [{ sunday, sendAt, title, text }]
 * extras=true adds a one-hour alarm to each timed event and the Sunday weekly-plan events.
 */
export function buildIcs({ calId, name, tz, events, plans = [], extras = true, combined = false, nowMs, liveUrl }) {
  const L = [];
  const add = (s) => L.push(fold(s));
  const stamp = utcStamp(nowMs);
  add('BEGIN:VCALENDAR');
  add('VERSION:2.0');
  add('PRODID:-//skedule//family calendar//EN');
  add('CALSCALE:GREGORIAN');
  add('METHOD:PUBLISH');
  add(`X-WR-CALNAME:${escapeText(name)}`);
  add(`X-WR-TIMEZONE:${tz}`);
  add('REFRESH-INTERVAL;VALUE=DURATION:PT1H');
  add('X-PUBLISHED-TTL:PT1H');

  for (const e of events) {
    add('BEGIN:VEVENT');
    add(`UID:${e.uid}`);
    add(`DTSTAMP:${stamp}`);
    add(`SEQUENCE:${e.seq || 0}`);
    if (e.updatedAt) add(`LAST-MODIFIED:${utcStamp(e.updatedAt)}`);
    add(`SUMMARY:${escapeText(eventSummary(e))}`);
    if (e.allDay) {
      add(`DTSTART;VALUE=DATE:${dateStamp(e.date)}`);
      add(`DTEND;VALUE=DATE:${dateStamp(addDays(e.endDate || e.date, 1))}`);
    } else {
      add(`DTSTART:${utcStamp(e.start)}`);
      add(`DTEND:${utcStamp(e.end || e.start + 3600000)}`);
    }
    const where = [e.venue, e.address].filter(Boolean).join(', ');
    if (where) add(`LOCATION:${escapeText(where)}`);
    const desc = [];
    if (e.cancelled) desc.push('This event was cancelled.');
    if (e.notes) desc.push(e.notes);
    const dir = directionsUrl(e.venue, e.address);
    if (dir) desc.push(`Directions: ${dir}`);
    if (combined && e.familyName) desc.push(`Family: ${e.familyName}`);
    if (liveUrl) desc.push(`Latest details: ${liveUrl}`);
    if (desc.length) add(`DESCRIPTION:${escapeText(desc.join('\n\n'))}`);
    add(`STATUS:${e.cancelled ? 'CANCELLED' : 'CONFIRMED'}`);
    add('TRANSP:OPAQUE');
    if (extras && !e.allDay && !e.cancelled) {
      add('BEGIN:VALARM');
      add('ACTION:DISPLAY');
      add(`DESCRIPTION:${escapeText(eventSummary(e))} in 1 hour`);
      add('TRIGGER:-PT1H');
      add('END:VALARM');
    }
    add('END:VEVENT');
  }

  if (extras) {
    for (const p of plans) {
      add('BEGIN:VEVENT');
      add(`UID:skedule-plan-${p.sunday}-${calId}@skedule`);
      add(`DTSTAMP:${stamp}`);
      add('X-SKEDULE-PLAN:1');
      add(`SUMMARY:${escapeText('📋 ' + p.title)}`);
      add(`DTSTART:${utcStamp(p.sendAt)}`);
      add(`DTEND:${utcStamp(p.sendAt + 30 * 60000)}`);
      add(`DESCRIPTION:${escapeText(p.text)}`);
      add('STATUS:CONFIRMED');
      add('TRANSP:TRANSPARENT');
      add('BEGIN:VALARM');
      add('ACTION:DISPLAY');
      add(`DESCRIPTION:${escapeText(p.title)}`);
      add('TRIGGER:PT0M');
      add('END:VALARM');
      add('END:VEVENT');
    }
  }
  add('END:VCALENDAR');
  return L.join('\r\n') + '\r\n';
}

// Exposed for tests.
export const _internal = { fold, tzParts };
