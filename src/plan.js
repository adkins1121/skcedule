// Weekly plan: one plan per week, generated for Sunday 6 PM in the calendar's zone,
// covering the following Monday through Sunday, grouped by family.
import { localDate, localToUtc, addDays, weekdayOf, shortDate, clockAt } from './time.js';
import { emojiFor, directionsUrl } from './util.js';

export const PLAN_HOUR = '18:00';
export const PLAN_WEEKS = 14;

// "Eastern Time", for saying which zone the plan's clock times are in.
export function zoneName(tz) {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longGeneric' }).formatToParts(new Date())
      .find((p) => p.type === 'timeZoneName')?.value || tz;
  } catch {
    return tz;
  }
}

export function planSendAt(sunday, tz) {
  return localToUtc(sunday, PLAN_HOUR, tz);
}

// The latest Sunday on or before today's local date.
export function currentSunday(nowMs, tz) {
  const today = localDate(nowMs, tz);
  return addDays(today, -weekdayOf(today));
}

// The Sunday whose 6 PM plan is the next one to go out.
export function nextPlanSunday(nowMs, tz) {
  const s = currentSunday(nowMs, tz);
  return planSendAt(s, tz) >= nowMs ? s : addDays(s, 7);
}

// Sundays whose plans belong in the feed: the current week's plan plus the following ones.
export function planSundays(nowMs, tz, count = PLAN_WEEKS) {
  const first = currentSunday(nowMs, tz);
  return Array.from({ length: count }, (_, i) => addDays(first, i * 7));
}

function eventDates(e, tz) {
  if (!e.allDay) return [localDate(e.start, tz)];
  const out = [];
  const last = e.endDate || e.date;
  for (let d = e.date; d <= last && out.length < 14; d = addDays(d, 1)) out.push(d);
  return out;
}

export function timeLabel(e, tz) {
  if (e.allDay) return 'All day';
  const start = clockAt(e.start, tz);
  return e.end ? `${start} – ${clockAt(e.end, tz)}` : start;
}

/**
 * families: [{ id, name }] in display order. events: resolved events (hub zone).
 * Every family gets a section, even with no events.
 */
export function buildPlan(sunday, tz, families, events) {
  const weekStart = addDays(sunday, 1);
  const weekEnd = addDays(sunday, 7);
  const sections = families.map((f) => ({ id: f.id, name: f.name, days: [], count: 0 }));
  const byId = new Map(sections.map((s) => [s.id, s]));
  const sorted = [...events].sort((a, b) => (a.sortKey - b.sortKey) || a.title.localeCompare(b.title));
  for (const e of sorted) {
    const section = byId.get(e.familyId);
    if (!section) continue;
    for (const date of eventDates(e, tz)) {
      if (date < weekStart || date > weekEnd) continue;
      let day = section.days.find((d) => d.date === date);
      if (!day) {
        day = { date, label: shortDate(date), events: [] };
        section.days.push(day);
      }
      day.events.push({
        id: e.id,
        title: e.title,
        child: e.child,
        type: e.type,
        emoji: emojiFor(e.type),
        time: timeLabel(e, tz),
        allDay: !!e.allDay,
        venue: e.venue,
        address: e.address,
        directions: directionsUrl(e.venue, e.address),
        cancelled: !!e.cancelled,
      });
      section.count++;
    }
  }
  for (const s of sections) s.days.sort((a, b) => a.date.localeCompare(b.date));
  return {
    sunday,
    tz,
    sendAt: planSendAt(sunday, tz),
    weekStart,
    weekEnd,
    title: `Weekly plan: ${shortDate(weekStart, false)} – ${shortDate(weekEnd, false)}`,
    families: sections,
  };
}

export function planText(plan, { liveUrl, calendarName } = {}) {
  const out = [];
  out.push(`${calendarName ? calendarName + ' — ' : ''}${shortDate(plan.weekStart)} through ${shortDate(plan.weekEnd)}`);
  if (plan.tz) out.push(`Times are ${zoneName(plan.tz)}.`);
  const single = plan.families.length === 1;
  for (const f of plan.families) {
    out.push('');
    if (!single) out.push(f.name.toUpperCase());
    if (!f.count) {
      out.push('No events this week');
      continue;
    }
    for (const day of f.days) {
      out.push(day.label);
      for (const e of day.events) {
        let line = `• ${e.time} ${e.emoji} ${e.title}`;
        if (e.child) line += ` (${e.child})`;
        if (e.venue) line += ` — ${e.venue}`;
        if (e.cancelled) line = `• CANCELLED: ${line.slice(2)}`;
        out.push(line);
        if (e.directions && !e.cancelled) out.push(`  Directions: ${e.directions}`);
      }
    }
  }
  if (liveUrl) {
    out.push('');
    out.push(`Times can change after this email goes out. The latest schedule is always here: ${liveUrl}`);
  }
  return out.join('\n');
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function planHtml(plan, { liveUrl, calendarName, unsubscribeUrl, helpUrl }) {
  const parts = [];
  parts.push(`<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#12213f">`);
  parts.push(`<div style="background:#12213f;color:#f2c230;padding:16px 20px;font-size:22px;font-weight:800;color:#ffffff">s<span style="color:#f5b921">kc</span>edule</div>`);
  parts.push(`<div style="padding:20px"><h1 style="font-size:20px;margin:0 0 4px">${esc(calendarName)}</h1>`);
  parts.push(`<p style="margin:0 0 16px;color:#44506a">${esc(plan.title)}${plan.tz ? ` · Times are ${esc(zoneName(plan.tz))}` : ''}</p>`);
  for (const f of plan.families) {
    if (plan.families.length > 1) {
      parts.push(`<h2 style="font-size:15px;letter-spacing:.06em;text-transform:uppercase;border-bottom:3px solid #f2c230;padding-bottom:4px;margin:20px 0 8px">${esc(f.name)}</h2>`);
    }
    if (!f.count) {
      parts.push(`<p style="color:#44506a;margin:4px 0">No events this week</p>`);
      continue;
    }
    for (const day of f.days) {
      parts.push(`<p style="font-weight:700;margin:12px 0 4px">${esc(day.label)}</p>`);
      for (const e of day.events) {
        const title = `${e.emoji} ${esc(e.title)}${e.child ? ` (${esc(e.child)})` : ''}`;
        parts.push(`<p style="margin:2px 0 8px 12px">${e.cancelled ? '<strong>Cancelled:</strong> <s>' : ''}${esc(e.time)} · ${title}${e.cancelled ? '</s>' : ''}`
          + (e.venue ? `<br><span style="color:#44506a">${esc(e.venue)}</span>` : '')
          + (e.directions && !e.cancelled ? ` · <a href="${esc(e.directions)}" style="color:#1d4ed8">Directions</a>` : '')
          + `</p>`);
      }
    }
  }
  if (liveUrl) parts.push(`<p style="margin-top:24px">Times can change after this email goes out. The live calendar always has the latest: <a href="${esc(liveUrl)}" style="color:#1d4ed8">Open the live calendar</a></p>`);
  if (helpUrl) parts.push(`<p style="margin-top:20px">Questions about the link or your phone’s calendar? <a href="${esc(helpUrl)}" style="color:#1d4ed8">Read the easy answers</a></p>`);
  if (unsubscribeUrl) parts.push(`<p style="margin-top:24px;font-size:12px;color:#6b7280">You asked for this weekly email. <a href="${esc(unsubscribeUrl)}" style="color:#6b7280">Unsubscribe</a></p>`);
  parts.push(`</div></div>`);
  return parts.join('');
}
