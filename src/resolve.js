// Assemble everything a calendar shows: its own events, its team feeds, and (for a
// combined calendar) each connected family's events — read directly from the database.
import { localToUtc, localDate, addDays } from './time.js';
import { cyrb53 } from './util.js';
import { refreshDue } from './sources.js';

function placeholders(n) {
  return Array(n).fill('?').join(',');
}

async function inQuery(db, sqlHead, ids, sqlTail = '', extra = []) {
  if (!ids.length) return [];
  const res = await db.prepare(`${sqlHead} (${placeholders(ids.length)}) ${sqlTail}`).bind(...ids, ...extra).all();
  return res.results || [];
}

function manualEvent(row, sourceTz, hubTz, family, editable) {
  const start = localToUtc(row.date, row.start, sourceTz);
  const end = row.end ? localToUtc(row.date, row.end, sourceTz) : null;
  const e = {
    id: row.id,
    uid: `evt-${row.id}@skedule`,
    origin: 'manual',
    editable,
    title: row.title,
    child: row.child,
    type: row.type,
    allDay: false,
    start,
    end,
    date: localDate(start, hubTz),
    endDate: null,
    venue: row.venue,
    address: row.address,
    notes: row.notes,
    cancelled: !!row.cancelled,
    familyId: family.id,
    familyName: family.name,
    sourceName: '',
    seq: row.seq,
    updatedAt: row.updated_at,
    sortKey: start,
  };
  if (editable) e.local = { date: row.date, start: row.start, end: row.end || '' };
  return e;
}

function importedEvent(row, source, hubTz, family) {
  const allDay = !!row.all_day;
  const id = `${source.id}-${cyrb53(row.uid)}`;
  return {
    id,
    uid: `imp-${id}@skedule`,
    origin: 'import',
    editable: false,
    title: row.title,
    child: source.child,
    type: row.type,
    allDay,
    start: allDay ? null : row.start_ms,
    end: allDay ? null : row.end_ms,
    date: allDay ? row.date : localDate(row.start_ms, hubTz),
    endDate: allDay ? row.end_date : null,
    venue: row.location,
    address: '',
    notes: row.notes,
    cancelled: !!row.cancelled,
    familyId: family.id,
    familyName: family.name,
    sourceName: source.name,
    seq: 0,
    updatedAt: null,
    sortKey: allDay ? localToUtc(row.date, '00:00', hubTz) : row.start_ms,
  };
}

const STALE_MS = 24 * 60 * 60 * 1000; // viewers get a quiet "last updated" line after this long

function feedHealth(source, count, editing, nowMs, health) {
  const h = {
    id: source.id,
    kind: 'ical',
    name: source.name,
    child: source.child,
    status: source.last_error ? 'error' : source.last_ok_at ? 'ok' : 'pending',
    lastOkAt: source.last_ok_at,
    lastAttemptAt: source.last_attempt_at,
    error: source.last_error || '',
    savedEvents: count,
    stale: !!(source.last_ok_at && nowMs - source.last_ok_at > STALE_MS),
  };
  if (editing) {
    try { h.host = new URL(source.url).hostname; } catch { h.host = ''; }
    // 'dead' means the link itself needs replacing; 'flaky' means the team app is having trouble.
    h.failKind = source.last_error && health ? health.fail_kind || '' : '';
  }
  return h;
}

/**
 * Returns { combined, families, events, sources }.
 * `editing` only controls which private fields are included.
 */
export async function loadCalendar(db, env, cal, nowMs, { editing = false, refresh = true } = {}) {
  const read = async () => {
    const own = (await db.prepare('SELECT * FROM sources WHERE cal_id = ? ORDER BY created_at, rowid').bind(cal.id).all()).results || [];
    const famIds = own.filter((s) => s.kind === 'family').map((s) => s.family_cal_id);
    const [famCals, famFeeds] = await Promise.all([
      inQuery(db, 'SELECT id, view_key, name, tz FROM calendars WHERE id IN', famIds),
      // One level only: a connected family contributes its own events and team feeds.
      inQuery(db, 'SELECT * FROM sources WHERE cal_id IN', famIds, "AND kind = 'ical' ORDER BY created_at, rowid"),
    ]);
    return { own, famIds, famCals, famFeeds };
  };

  let data = await read();
  if (refresh) {
    const tzOf = new Map(data.famCals.map((c) => [c.id, c.tz]));
    const entries = [
      ...data.own.filter((s) => s.kind === 'ical').map((source) => ({ source, tz: cal.tz })),
      ...data.famFeeds.map((source) => ({ source, tz: tzOf.get(source.cal_id) || cal.tz })),
    ];
    if (await refreshDue(db, env, entries, nowMs)) data = await read();
  }
  const { own, famIds, famCals, famFeeds } = data;

  const since = addDays(new Date(nowMs).toISOString().slice(0, 10), -31);
  const icalSources = [...own.filter((s) => s.kind === 'ical'), ...famFeeds];
  const [manualRows, importedRows] = await Promise.all([
    inQuery(db, 'SELECT * FROM events WHERE cal_id IN', [cal.id, ...famIds], 'AND date >= ? ORDER BY date, start', [since]),
    inQuery(db, 'SELECT * FROM source_events WHERE source_id IN', icalSources.map((s) => s.id)),
  ]);

  const famCalById = new Map(famCals.map((c) => [c.id, c]));
  const familySources = own.filter((s) => s.kind === 'family');
  const combined = familySources.length > 0;
  const ownFeeds = own.filter((s) => s.kind === 'ical');
  const importedBySource = new Map();
  for (const row of importedRows) {
    if (!importedBySource.has(row.source_id)) importedBySource.set(row.source_id, []);
    importedBySource.get(row.source_id).push(row);
  }

  // Families are keyed by stable identity, so same-named families never merge.
  const selfFamily = { id: 'self', name: cal.name };
  const families = [];
  const events = [];
  const ownManual = manualRows.filter((r) => r.cal_id === cal.id);
  if (!combined || ownManual.length || ownFeeds.length) families.push(selfFamily);

  for (const row of ownManual) events.push(manualEvent(row, cal.tz, cal.tz, selfFamily, true));
  for (const src of ownFeeds) {
    for (const row of importedBySource.get(src.id) || []) events.push(importedEvent(row, src, cal.tz, selfFamily));
  }

  const healthRows = editing ? await inQuery(db, 'SELECT * FROM source_health WHERE source_id IN', ownFeeds.map((s) => s.id)) : [];
  const healthOf = new Map(healthRows.map((r) => [r.source_id, r]));
  const sources = ownFeeds.map((s) => feedHealth(s, (importedBySource.get(s.id) || []).length, editing, nowMs, healthOf.get(s.id)));

  for (const fs of familySources) {
    const target = famCalById.get(fs.family_cal_id);
    const family = { id: fs.id, name: fs.name };
    families.push(family);
    const health = {
      id: fs.id,
      kind: 'family',
      name: fs.name,
      child: '',
      status: target ? 'ok' : 'error',
      error: target ? '' : 'This family’s calendar is no longer available.',
      lastOkAt: null,
      lastAttemptAt: null,
      savedEvents: 0,
      feeds: [],
    };
    if (target) {
      for (const row of manualRows) {
        if (row.cal_id === target.id) {
          events.push(manualEvent(row, target.tz, cal.tz, family, false));
          health.savedEvents++;
        }
      }
      for (const src of famFeeds.filter((s) => s.cal_id === target.id)) {
        const rows = importedBySource.get(src.id) || [];
        for (const row of rows) events.push(importedEvent(row, src, cal.tz, family));
        health.savedEvents += rows.length;
        const fh = feedHealth(src, rows.length, false, nowMs);
        health.feeds.push({ name: fh.name, child: fh.child, status: fh.status, lastOkAt: fh.lastOkAt, error: fh.error, savedEvents: fh.savedEvents, stale: fh.stale });
        if (fh.status === 'error') health.status = 'warning';
      }
    }
    sources.push(health);
  }

  events.sort((a, b) => (a.sortKey - b.sortKey) || a.title.localeCompare(b.title));
  return { combined, families, events, sources };
}

export function publicEvent(e) {
  const { uid, seq, updatedAt, sortKey, ...rest } = e;
  return rest;
}
