// Events a family adds itself: validation and the three writes (add, change, cancel).
// Used by the web app's routes and by the assistant connection's edit tools.
import { HttpError, cleanText, newId, EVENT_TYPES } from './util.js';
import { parseDate, parseTime } from './time.js';

export const MAX_EVENTS_PER_CALENDAR = 3000;

export function eventFields(body) {
  const title = cleanText(body.title, 120);
  if (!title) throw new HttpError(400, 'Give the event a title, like “Game vs Tigers”.');
  const d = parseDate(body.date);
  if (!d || d.y < 2000 || d.y > 2100) throw new HttpError(400, 'Choose the event’s date.');
  if (!parseTime(body.start)) throw new HttpError(400, 'Choose a start time.');
  let end = null;
  if (body.end) {
    if (!parseTime(body.end)) throw new HttpError(400, 'The end time isn’t valid.');
    if (body.end <= body.start) {
      throw new HttpError(400, 'The end time must be later than the start time on the same day.');
    }
    end = body.end;
  }
  return {
    title,
    child: cleanText(body.child, 40),
    type: EVENT_TYPES[body.type] ? body.type : 'other',
    date: body.date,
    start: body.start,
    end,
    venue: cleanText(body.venue, 120),
    address: cleanText(body.address, 200),
    notes: cleanText(body.notes, 2000),
  };
}

// Adds one event per date (a repeat is several dates). Returns the new ids.
export async function insertEvents(db, calId, fields, dates, nowMs) {
  const count = await db.prepare('SELECT COUNT(*) AS n FROM events WHERE cal_id = ?').bind(calId).first();
  if ((count?.n || 0) + dates.length > MAX_EVENTS_PER_CALENDAR) {
    throw new HttpError(400, 'This calendar is full. Remove some past events before adding more.');
  }
  const ids = [];
  const stmts = dates.map((date) => {
    const eid = newId('e');
    ids.push(eid);
    return db.prepare(
      `INSERT INTO events (id, cal_id, title, child, type, date, start, end, venue, address, notes, cancelled, seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
    ).bind(eid, calId, fields.title, fields.child, fields.type, date, fields.start, fields.end,
      fields.venue, fields.address, fields.notes, nowMs, nowMs);
  });
  await db.batch(stmts);
  return ids;
}

// Same row, same id: calendar apps see an update, not a new event.
export async function updateEventRow(db, id, f, cancelled, nowMs) {
  await db.prepare(
    `UPDATE events SET title = ?, child = ?, type = ?, date = ?, start = ?, end = ?, venue = ?, address = ?, notes = ?,
       cancelled = ?, seq = seq + 1, updated_at = ? WHERE id = ?`,
  ).bind(f.title, f.child, f.type, f.date, f.start, f.end, f.venue, f.address, f.notes, cancelled ? 1 : 0, nowMs, id).run();
}

export async function setEventCancelled(db, id, cancelled, nowMs) {
  await db.prepare('UPDATE events SET cancelled = ?, seq = seq + 1, updated_at = ? WHERE id = ?')
    .bind(cancelled ? 1 : 0, nowMs, id).run();
}
