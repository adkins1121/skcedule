// Time-zone helpers built on Intl only (no dependencies).

const fmtCache = new Map();

function formatter(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function isValidTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

// Wall-clock parts of an instant in a zone.
export function tzParts(ms, tz) {
  const out = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return { y: out.year, m: out.month, d: out.day, H: out.hour % 24, M: out.minute, S: out.second };
}

function offsetMs(ms, tz) {
  const p = tzParts(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.H, p.M, p.S) - Math.floor(ms / 1000) * 1000;
}

// Convert a wall-clock time in a zone to an instant (ms).
export function zonedToUtc(y, m, d, H, M, tz) {
  const guess = Date.UTC(y, m - 1, d, H, M, 0);
  const off1 = offsetMs(guess, tz);
  let t = guess - off1;
  const off2 = offsetMs(t, tz);
  if (off2 !== off1) t = guess - off2;
  return t;
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function localDate(ms, tz) {
  const p = tzParts(ms, tz);
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
}

export function localTime(ms, tz) {
  const p = tzParts(ms, tz);
  return `${pad2(p.H)}:${pad2(p.M)}`;
}

export function parseDate(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str || '');
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { y, m: mo, d };
}

export function parseTime(str) {
  const m = /^(\d{2}):(\d{2})$/.exec(str || '');
  if (!m) return null;
  const H = +m[1], M = +m[2];
  if (H > 23 || M > 59) return null;
  return { H, M };
}

// Instant for a local date + time in a zone.
export function localToUtc(dateStr, timeStr, tz) {
  const d = parseDate(dateStr);
  const t = parseTime(timeStr) || { H: 0, M: 0 };
  return zonedToUtc(d.y, d.m, d.d, t.H, t.M, tz);
}

export function addDays(dateStr, n) {
  const d = parseDate(dateStr);
  const dt = new Date(Date.UTC(d.y, d.m - 1, d.d + n));
  return dt.toISOString().slice(0, 10);
}

// 0 = Sunday … 6 = Saturday
export function weekdayOf(dateStr) {
  const d = parseDate(dateStr);
  return new Date(Date.UTC(d.y, d.m - 1, d.d)).getUTCDay();
}

export function daysBetween(a, b) {
  const pa = parseDate(a), pb = parseDate(b);
  return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / 86400000);
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "Mon Dec 7"
export function shortDate(dateStr, withWeekday = true) {
  const d = parseDate(dateStr);
  const label = `${MONTHS[d.m - 1]} ${d.d}`;
  return withWeekday ? `${WEEKDAYS[weekdayOf(dateStr)]} ${label}` : label;
}

// "4:30 PM"
export function clock12(H, M) {
  const h = H % 12 === 0 ? 12 : H % 12;
  return `${h}:${pad2(M)} ${H < 12 ? 'AM' : 'PM'}`;
}

export function clockAt(ms, tz) {
  const p = tzParts(ms, tz);
  return clock12(p.H, p.M);
}
