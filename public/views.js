// Page rendering. Every function returns an HTML string built from `state`.
import { faqSections, helpContact } from './faq.js';
import { esc, typeOf, TYPES, addDays, weekdayOf, dayShort, dayLong, monthLong, ago, directionsUrl, store, isStandalone, canReadClipboard } from './ui.js';

export const PAGE_SIZE = 30;

export const state = {
  route: { name: 'home' },
  data: null,
  loadError: null,
  tab: 'upcoming',
  filters: { range: 'upcoming', family: 'all', child: 'all', date: '' },
  visible: PAGE_SIZE,
  peopleOpen: false,   // family / child filter rows expanded
  showRepeats: false,  // list every date of long repeating events
  month: '',
  monthDate: '',
  planSunday: '',
  guideMode: '',
  codeScreen: null,
  zone: null,
  emailSent: false,
  config: null,        // { emailEnabled } once loaded
  findSent: false,     // “Lost your link?” form was submitted
  link: { value: '', status: null }, // “Create with Link”: pasted link and what the check found
};

export const SHIELD = `<svg class="shield" viewBox="0 0 64 72" aria-hidden="true" focusable="false">
  <path d="M32 2 60 11v25c0 17-11.5 28-28 34C15.500 64 4 53 4 36V11z" fill="#f5b921"/>
  <path d="M32 8.200 54.500 15.400V36c0 13.800-9 23-22.500 28.200C18.500 59 9.500 49.800 9.500 36V15.400z" fill="#0f1e3d"/>
  <path d="M9.500 30h45v6c0 1.400-.1 2.700-.3 4H9.800c-.2-1.300-.3-2.600-.3-4z" fill="#f5b921"/>
  <path d="M22 14.500l2 4.100 4.500.6-3.300 3.200.8 4.500-4-2.100-4 2.100.8-4.500-3.300-3.200 4.500-.6zM42 14.500l2 4.100 4.500.6-3.300 3.200.8 4.500-4-2.100-4 2.100.8-4.500-3.300-3.200 4.500-.6z" fill="#f5b921"/>
  <path d="M32 44l2.600 5.300 5.900.9-4.300 4.100 1 5.800-5.200-2.700-5.200 2.700 1-5.800-4.300-4.100 5.900-.9z" fill="#f5b921"/>
</svg>`;

// The name with its "kc" picked out in gold. Read aloud as one word.
export const NAME = 'skcedule';
const MARK = `<span class="sr-only">${NAME}</span><span aria-hidden="true">s<span class="kc">kc</span>edule</span>`;
export const WORDMARK = `<span class="wordmark">${MARK}</span>`;

const today = () => state.zone.date(Date.now());

// ---------- shared pieces ----------

function eventTime(e) {
  if (e.allDay) return e.endDate ? `All day · through ${dayShort(e.endDate)}` : 'All day';
  const start = state.zone.time(e.start);
  return e.end ? `${start} – ${state.zone.time(e.end)}` : start;
}

export function eventWhen(e) {
  return `${dayLong(e.date)} · ${eventTime(e)}`;
}

function dirLink(venue, address, label = 'Directions', cls = 'dir') {
  const url = directionsUrl(venue, address);
  if (!url) return '';
  return `<a class="${cls}" href="${esc(url)}" target="_blank" rel="noopener" aria-label="Directions to ${esc(venue || address)}"><span aria-hidden="true">➤</span> ${label}</a>`;
}

function eventCard(e, more) {
  const t = typeOf(e.type);
  const showFamily = state.data.calendar.combined;
  const bits = [];
  if (e.child) bits.push(`<span class="pill kid">${esc(e.child)}</span>`);
  if (showFamily) bits.push(`<span class="pill fam">${esc(e.familyName)}</span>`);
  if (e.cancelled) bits.push('<span class="pill cancelled">Cancelled</span>');
  return `<li class="card${e.cancelled ? ' is-cancelled' : ''}">
    <button class="card-main" data-action="event" data-value="${esc(e.id)}" aria-haspopup="dialog">
      <span class="emoji" aria-hidden="true">${t.emoji}</span>
      <span class="card-text">
        <span class="card-time">${esc(eventTime(e))}</span>
        <span class="card-title">${esc(e.title)}<span class="sr"> (${esc(t.label)})</span></span>
        ${e.venue ? `<span class="card-venue">${esc(e.venue)}</span>` : ''}
        ${bits.length ? `<span class="pills">${bits.join('')}</span>` : ''}
      </span>
    </button>
    ${e.cancelled ? '' : dirLink(e.venue, e.address)}
  </li>${more ? `<li class="repeat-row"><button class="repeat-note" data-action="show-repeats">
      <span aria-hidden="true">🔁</span> <span>${esc(more.days)} · <strong>${more.count} more</strong> through ${esc(dayShort(more.until))}</span>
      <span class="repeat-cta">Show all</span></button></li>` : ''}`;
}

function dayHeading(date) {
  const t = today();
  let prefix = '';
  if (date === t) prefix = 'Today';
  else if (date === addDays(t, 1)) prefix = 'Tomorrow';
  return `<h3 class="day">${prefix ? `<span class="day-flag">${prefix}</span>` : ''}${esc(dayLong(date))}</h3>`;
}

function chip(action, value, label, pressed) {
  return `<button class="chip" data-action="${action}" data-value="${esc(value)}" aria-pressed="${pressed ? 'true' : 'false'}">${esc(label)}</button>`;
}

export function childList() {
  const names = [...(state.data.calendar.kids || [])];
  for (const e of state.data.events) {
    if (e.child && !names.some((n) => n.toLowerCase() === e.child.toLowerCase())) names.push(e.child);
  }
  return names;
}

function passesPeople(e) {
  const f = state.filters;
  if (f.family !== 'all' && e.familyId !== f.family) return false;
  if (f.child !== 'all' && (e.child || '') !== f.child) return false;
  return true;
}

function onDate(e, date) {
  return e.date <= date && (e.endDate || e.date) >= date;
}

export function filteredEvents() {
  const f = state.filters;
  const t = today();
  const weekEnd = addDays(t, (7 - weekdayOf(t)) % 7);
  return state.data.events.filter((e) => {
    if (!passesPeople(e)) return false;
    const last = e.endDate || e.date;
    if (f.range === 'today') return onDate(e, t);
    if (f.range === 'week') return last >= t && e.date <= weekEnd;
    if (f.range === 'date') return f.date ? onDate(e, f.date) : last >= t;
    return last >= t;
  });
}

function peopleFilters() {
  const d = state.data;
  const f = state.filters;
  let html = '';
  if (d.families.length > 1) {
    html += `<div class="chips" role="group" aria-label="Family">
      ${chip('filter-family', 'all', 'All families', f.family === 'all')}
      ${d.families.map((fam) => chip('filter-family', fam.id, fam.name, f.family === fam.id)).join('')}
    </div>`;
  }
  const kids = childList();
  if (kids.length > 1) {
    html += `<div class="chips" role="group" aria-label="Child">
      ${chip('filter-child', 'all', 'All kids', f.child === 'all')}
      ${kids.map((k) => chip('filter-child', k, k, f.child === k)).join('')}
    </div>`;
  }
  return html;
}

// Family and child filters sit behind one button so the first game stays near the top of the screen.
function peopleFilterToggle() {
  const rows = peopleFilters();
  if (!rows) return '';
  const f = state.filters;
  const picked = [];
  if (f.family !== 'all') picked.push((state.data.families.find((fam) => fam.id === f.family) || {}).name || 'Family');
  if (f.child !== 'all') picked.push(f.child);
  const label = picked.length ? picked.join(' · ') : 'Filter';
  return `<button class="chip filter-toggle${picked.length ? ' on' : ''}" data-action="toggle-people" aria-expanded="${state.peopleOpen}" aria-controls="people-filters"
    aria-label="Filter by family or child${picked.length ? `, showing ${esc(picked.join(', '))}` : ''}">
    <span aria-hidden="true">${state.peopleOpen ? '▴' : '▾'}</span> <span class="filter-label">${esc(label)}</span></button>`;
}

function peopleFilterPanel() {
  const rows = peopleFilters();
  if (!rows || !state.peopleOpen) return '';
  return `<div id="people-filters" class="people-filters">${rows}</div>`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SHOW_PER_REPEAT = 3;   // dates of one repeating event shown before the rest are folded
const MIN_FOLDED = 2;        // don't fold for the sake of hiding a single date

/**
 * In the long "All upcoming" list, a weekly practice would otherwise fill the screen with
 * identical cards. Keep the next few dates of each repeating event (and everything in the
 * coming week), fold the later identical ones, and say so on the last card shown.
 * Cancelled or edited dates never match their series, so they are always shown.
 */
function foldRepeats(events) {
  const soon = addDays(today(), 7);
  const series = new Map();
  for (const e of events) {
    if (e.cancelled || e.endDate) continue;
    const key = [e.familyId, e.origin, e.sourceName, e.title, e.child, e.type, e.allDay ? 'all-day' : `${state.zone.time(e.start)}-${e.end ? state.zone.time(e.end) : ''}`,
      e.venue, e.address, e.notes].join('\u0001');
    if (!series.has(key)) series.set(key, []);
    series.get(key).push(e);
  }
  const hidden = new Set();
  const notes = new Map();
  for (const list of series.values()) {
    const keep = list.filter((e, i) => i < SHOW_PER_REPEAT || e.date <= soon);
    const folded = list.length - keep.length;
    if (folded < MIN_FOLDED) continue;
    for (const e of list.slice(keep.length)) hidden.add(e.id);
    const days = [...new Set(list.map((e) => weekdayOf(e.date)))].sort((a, b) => a - b);
    notes.set(keep[keep.length - 1].id, {
      count: folded,
      until: list[list.length - 1].date,
      days: days.length === 7 ? 'Repeats every day' : days.length === 1 ? `Repeats every ${WEEKDAYS[days[0]]}` : `Repeats ${days.map((d) => WEEKDAYS[d]).join(' & ')}`,
    });
  }
  return { events: events.filter((e) => !hidden.has(e.id)), notes, folded: hidden.size };
}

function filtersActive() {
  const f = state.filters;
  return f.range !== 'upcoming' || f.family !== 'all' || f.child !== 'all';
}

// Viewers (often grandparents) see no error language: only a quiet line once a team schedule
// hasn't updated for a day. Editors see the details, and Manage says what to do.
function staleNotes() {
  const out = [];
  const line = (name, child, lastOkAt) => `${child ? `${esc(child)}’s ` : ''}<strong>${esc(name)}</strong> schedule last updated ${esc(state.zone.day(lastOkAt))}. Check with the coach for changes.`;
  for (const s of state.data.sources) {
    if (s.kind === 'ical' && s.stale) out.push(line(s.name, s.child, s.lastOkAt));
    for (const fd of s.feeds || []) if (fd.stale) out.push(line(fd.name, fd.child, fd.lastOkAt));
  }
  if (!out.length) return '';
  return `<div class="notice info" role="status"><ul>${out.map((o) => `<li>${o}</li>`).join('')}</ul></div>`;
}

function sourceWarnings() {
  if (!state.data.editing) return staleNotes();
  const out = [];
  for (const s of state.data.sources) {
    if (s.kind === 'ical' && s.status === 'error') {
      out.push(`<strong>${esc(s.name)}</strong> couldn’t be refreshed. Showing ${s.savedEvents} saved event${s.savedEvents === 1 ? '' : 's'}${s.lastOkAt ? ` from ${esc(state.zone.stamp(s.lastOkAt))}` : ''}.`);
    }
    if (s.kind === 'family') {
      if (s.status === 'error') out.push(`<strong>${esc(s.name)}</strong>: ${esc(s.error)}`);
      for (const fd of s.feeds || []) {
        if (fd.status === 'error') {
          out.push(`<strong>${esc(s.name)}</strong> — the “${esc(fd.name)}” team calendar couldn’t be refreshed. Showing ${fd.savedEvents} saved event${fd.savedEvents === 1 ? '' : 's'}${fd.lastOkAt ? ` from ${esc(state.zone.stamp(fd.lastOkAt))}` : ''}.`);
        }
      }
    }
  }
  if (!out.length) return '';
  return `<div class="notice warn" role="status"><p class="notice-title">Some schedules may be out of date</p><ul>${out.map((o) => `<li>${o}</li>`).join('')}</ul>
    <p class="small">Check with the team for last-minute changes.</p></div>`;
}

function groupedList(events, notes) {
  const t = today();
  const groups = new Map();
  for (const e of events) {
    // An ongoing multi-day event is listed under today, not a past date.
    const key = state.filters.range === 'date' && state.filters.date ? state.filters.date : (e.date < t ? t : e.date);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  return [...groups.entries()].map(([date, list]) => `<section class="day-group">${dayHeading(date)}<ul class="cards">${list.map((e) => eventCard(e, notes && notes.get(e.id))).join('')}</ul></section>`).join('');
}

// ---------- calendar tabs ----------

function viewUpcoming() {
  const d = state.data;
  const f = state.filters;
  const matching = filteredEvents();
  const fold = f.range === 'upcoming' && !state.showRepeats ? foldRepeats(matching) : { events: matching, notes: null, folded: 0 };
  const all = fold.events;
  const shown = all.slice(0, state.visible);
  const none = d.events.length === 0;
  const canFold = f.range === 'upcoming' && state.showRepeats && foldRepeats(matching).folded > 0;
  let body;
  if (none) {
    body = d.editing
      ? `<div class="empty"><p class="empty-emoji" aria-hidden="true">🏟️</p><h3>No events yet</h3>
          <p>Add the first game, or connect a team calendar so its schedule appears here automatically.</p>
          <div class="stack"><button class="btn navy" data-action="add-event">Add a game</button>
          <button class="btn outline" data-action="add-feed">Connect a team calendar</button>
          ${d.calendar.combined ? '' : '<button class="btn outline" data-action="add-family">Combine other families (for grandparents)</button>'}</div></div>`
      : `<div class="empty"><p class="empty-emoji" aria-hidden="true">🏟️</p><h3>Nothing scheduled yet</h3><p>The organizer hasn’t added events. Check back soon.</p></div>`;
  } else if (!all.length) {
    body = `<div class="empty"><p class="empty-emoji" aria-hidden="true">🔍</p><h3>No events match</h3>
      <p>${f.range === 'today' ? 'Nothing is scheduled today for this selection.' : f.range === 'week' ? 'Nothing else is scheduled this week for this selection.' : f.range === 'date' ? `Nothing is scheduled on ${esc(dayLong(f.date))} for this selection.` : 'There are no upcoming events for this selection.'}</p>
      ${filtersActive() ? '<button class="btn navy" data-action="clear-filters">Clear filters</button>' : ''}</div>`;
  } else {
    body = groupedList(shown, fold.notes)
      + `<p class="count" aria-live="polite">Showing ${shown.length} of ${all.length} event${all.length === 1 ? '' : 's'}${fold.folded ? ` · ${fold.folded} later repeat date${fold.folded === 1 ? '' : 's'} folded` : ''}</p>`
      + (fold.folded ? '<button class="linklike center" data-action="show-repeats">Show every date</button>' : '')
      + (canFold ? '<button class="linklike center" data-action="fold-repeats">Fold later repeat dates</button>' : '')
      + (all.length > shown.length ? `<button class="btn outline wide" data-action="load-more">Load ${Math.min(PAGE_SIZE, all.length - shown.length)} more</button>` : '');
  }
  return `
    ${sourceWarnings()}
    <div class="filters">
      <div class="chips" role="group" aria-label="When">
        ${peopleFilterToggle()}
        ${chip('filter-range', 'today', 'Today', f.range === 'today')}
        ${chip('filter-range', 'week', 'This week', f.range === 'week')}
        ${chip('filter-range', 'upcoming', 'All upcoming', f.range === 'upcoming')}
        <label class="chip date-chip${f.range === 'date' ? ' on' : ''}"><span>${f.range === 'date' && f.date ? esc(dayShort(f.date)) : 'Pick a date'}</span>
          <input type="date" data-change="filter-date" value="${esc(f.range === 'date' ? f.date : '')}" aria-label="Show a specific date"></label>
      </div>
      ${peopleFilterPanel()}
    </div>
    <h2 class="sr">Events</h2>
    ${body}`;
}

function viewMonth() {
  const t = today();
  const month = state.month || t.slice(0, 7);
  const first = `${month}-01`;
  const [y, m] = month.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lead = weekdayOf(first);
  const selected = state.monthDate || (t.startsWith(month) ? t : '');
  const events = state.data.events.filter(passesPeople);
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push('<span class="cell pad"></span>');
  for (let d = 1; d <= days; d++) {
    const date = `${month}-${String(d).padStart(2, '0')}`;
    const n = events.filter((e) => onDate(e, date)).length;
    const cls = ['cell', date === t ? 'is-today' : '', date === selected ? 'is-selected' : '', n ? 'has-events' : ''].filter(Boolean).join(' ');
    cells.push(`<button class="${cls}" data-action="month-day" data-value="${date}" aria-pressed="${date === selected}"
      aria-label="${esc(dayLong(date))}${date === t ? ', today' : ''}, ${n ? `${n} event${n === 1 ? '' : 's'}` : 'no events'}">
      <span class="num">${d}</span>${n ? `<span class="dots" aria-hidden="true">${n > 3 ? `<i></i><i></i><i></i><b>+</b>` : '<i></i>'.repeat(n)}</span>` : ''}</button>`);
  }
  const dayEvents = selected ? events.filter((e) => onDate(e, selected)) : [];
  return `
    ${peopleFilters() ? `<div class="filters"><div class="chips">${peopleFilterToggle()}</div>${peopleFilterPanel()}</div>` : ''}
    <div class="month-nav">
      <button class="icon-btn" data-action="month-step" data-value="-1" aria-label="Previous month">‹</button>
      <h2 class="month-title" aria-live="polite">${esc(monthLong(first))}</h2>
      <button class="icon-btn" data-action="month-step" data-value="1" aria-label="Next month">›</button>
    </div>
    <div class="grid" role="group" aria-label="${esc(monthLong(first))}">
      ${['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((w, i) => `<span class="dow" aria-hidden="true">${w}</span>`).join('')}
      ${cells.join('')}
    </div>
    ${month !== t.slice(0, 7) ? '<button class="btn outline wide" data-action="month-today">Back to this month</button>' : ''}
    ${selected ? `<section class="day-group">${dayHeading(selected)}${dayEvents.length
      ? `<ul class="cards">${dayEvents.map(eventCard).join('')}</ul>`
      : '<p class="muted pad-s">No events on this day.</p>'}</section>` : '<p class="muted pad-s">Tap a day to see its events.</p>'}`;
}

function viewPlan() {
  const d = state.data;
  const plans = d.plans;
  const current = plans.find((p) => p.sunday === state.planSunday) || plans.find((p) => p.sunday === d.nextPlanSunday) || plans[0];
  const md = (date) => dayShort(date).replace(/^\w+, /, '');
  const range = (p) => (p.weekStart.slice(0, 7) === p.weekEnd.slice(0, 7)
    ? `${md(p.weekStart)}–${Number(p.weekEnd.slice(8))}`
    : `${md(p.weekStart)} – ${md(p.weekEnd)}`);
  const label = (p, i) => (p.sunday === d.nextPlanSunday ? 'Next plan' : i === 0 ? 'This week' : 'Week after');
  const sent = current.sendAt <= Date.now();
  const sections = current.families.map((f) => {
    const inner = f.count
      ? f.days.map((day) => `<h4 class="plan-day">${esc(dayLong(day.date))}</h4><ul class="plan-list">${day.events.map((e) => `
          <li class="${e.cancelled ? 'is-cancelled' : ''}">
            <span class="plan-time">${esc(e.time)}</span>
            <span class="plan-what"><span aria-hidden="true">${e.emoji}</span> ${esc(e.title)}${e.child ? ` <span class="muted">(${esc(e.child)})</span>` : ''}
              ${e.cancelled ? '<span class="pill cancelled">Cancelled</span>' : ''}
              ${e.venue ? `<span class="plan-venue">${esc(e.venue)}</span>` : ''}</span>
            ${e.cancelled ? '' : dirLink(e.venue, e.address, 'Directions', 'dir small')}
          </li>`).join('')}</ul>`).join('')
      : '<p class="muted">No events this week</p>';
    return `<section class="plan-family">${current.families.length > 1 ? `<h3 class="plan-family-name">${esc(f.name)}</h3>` : ''}${inner}</section>`;
  }).join('');

  let email = '';
  if (d.emailEnabled) {
    email = state.emailSent
      ? `<div class="notice ok" role="status"><p class="notice-title">Check your inbox</p><p>Open the email from skcedule and press Confirm. Nothing is sent until you do.</p></div>`
      : `<section class="panel"><h3>Get this plan by email</h3>
          <form data-form="email" novalidate>
            <label for="em">Email address</label>
            <input id="em" name="email" type="email" autocomplete="email" inputmode="email" required>
            <label class="check"><input type="checkbox" name="consent" required> <span>Yes, email me the weekly plan every Sunday. I can unsubscribe at any time.</span></label>
            <p class="form-error" role="alert" hidden></p>
            <button class="btn navy" type="submit">Send me a confirmation link</button>
          </form></section>`;
  }
  return `
    <div class="chips week-chips" role="group" aria-label="Week">
      ${plans.map((p, i) => `<button class="chip two-line" data-action="plan-week" data-value="${p.sunday}" aria-pressed="${p.sunday === current.sunday}"><strong>${label(p, i)}</strong><span>${esc(range(p))}</span></button>`).join('')}
    </div>
    <div class="plan-head">
      <h2>${esc(current.title)}</h2>
      <p class="muted">${sent ? 'Went out' : 'Goes out'} ${esc(dayLong(current.sunday))} at 6:00 PM · ${esc(state.zone.label)}</p>
    </div>
    <div class="plan">${sections}</div>
    <p class="small muted pad-s">Subscribed calendars get this plan as a Sunday 6 PM event with an alert. For last-minute changes, check this page.</p>
    ${email}`;
}

const updatedLine = (f, now) => (f.lastOkAt ? `updated ${ago(f.lastOkAt, now)}` : 'waiting for first update');

function statusLine(s, now, editing) {
  // Viewers see when each schedule last updated, never error wording.
  if (!editing) {
    if (s.kind === 'family') {
      const feeds = (s.feeds || []).map((f) => `<li>${esc(f.name)} — ${updatedLine(f, now)}</li>`).join('');
      return `<p class="src-status muted">${s.savedEvents} event${s.savedEvents === 1 ? '' : 's'}</p>${feeds ? `<ul class="src-feeds">${feeds}</ul>` : ''}`;
    }
    return `<p class="src-status muted">${s.savedEvents} event${s.savedEvents === 1 ? '' : 's'} · ${updatedLine(s, now)}</p>`;
  }
  if (s.kind === 'family') {
    const feeds = (s.feeds || []).map((f) => `<li>${f.status === 'error' ? '⚠️' : '✓'} ${esc(f.name)} — ${f.status === 'error'
      ? `couldn’t refresh; ${f.savedEvents} saved event${f.savedEvents === 1 ? '' : 's'} shown`
      : f.lastOkAt ? `updated ${ago(f.lastOkAt, now)}` : 'waiting for first update'}</li>`).join('');
    const head = s.status === 'error' ? `⚠️ ${esc(s.error)}` : `${s.savedEvents} event${s.savedEvents === 1 ? '' : 's'} · read live from this family’s calendar`;
    return `<p class="src-status ${s.status}">${head}</p>${feeds ? `<ul class="src-feeds">${feeds}</ul>` : ''}`;
  }
  if (s.status === 'error' && s.failKind === 'dead') {
    return `<p class="src-status error dead" role="alert"><strong>This link stopped working.</strong> New game times aren’t coming through. Copy the calendar link from the team app again and paste it here with Edit. ${esc(s.error)} Showing ${s.savedEvents} saved event${s.savedEvents === 1 ? '' : 's'}${s.lastOkAt ? ` from ${esc(state.zone.stamp(s.lastOkAt))}` : ''}.</p>`;
  }
  if (s.status === 'error') {
    return `<p class="src-status error">⚠️ ${esc(s.error)} Showing ${s.savedEvents} saved event${s.savedEvents === 1 ? '' : 's'}${s.lastOkAt ? ` from ${esc(state.zone.stamp(s.lastOkAt))}` : ''}.</p>`;
  }
  return `<p class="src-status ok">✓ ${s.savedEvents} event${s.savedEvents === 1 ? '' : 's'} · ${s.lastOkAt ? `updated ${ago(s.lastOkAt, now)}` : 'waiting for first update'}</p>`;
}

export function sourceList(editing) {
  const d = state.data;
  const now = Date.now();
  if (!d.sources.length) return '<p class="muted">No calendars are connected yet.</p>';
  return `<ul class="sources">${d.sources.map((s) => `<li class="source">
    <div class="source-head"><span class="source-icon" aria-hidden="true">${s.kind === 'family' ? '👪' : '🔗'}</span>
      <div><p class="source-name">${esc(s.name)}</p>
      <p class="small muted">${s.kind === 'family' ? 'Family calendar' : `Team calendar${s.child ? ` · ${esc(s.child)}` : ''}${s.host ? ` · ${esc(s.host)}` : ''}`}</p></div></div>
    ${statusLine(s, now, editing)}
    ${editing ? `<div class="row">
      <button class="btn small outline" data-action="refresh-source" data-value="${esc(s.id)}">Refresh now</button>
      <button class="btn small outline" data-action="edit-source" data-value="${esc(s.id)}">Edit</button>
      <button class="btn small danger-outline" data-action="remove-source" data-value="${esc(s.id)}">Remove</button></div>` : ''}
  </li>`).join('')}</ul>`;
}

function viewManage() {
  const d = state.data;
  if (!d.editing) {
    return `<div class="empty"><p class="empty-emoji" aria-hidden="true">🔒</p><h3>Editing is locked</h3>
      <p>Enter the calendar’s editing password to add games and manage connected calendars.</p>
      <button class="btn navy" data-action="unlock">Unlock editing</button></div>`;
  }
  const full = d.sources.length >= d.maxSources;
  return `
    <section class="panel">
      <h2>Calendar details</h2>
      <dl class="facts">
        <div><dt>Name</dt><dd>${esc(d.calendar.name)}</dd></div>
        <div><dt>Kids</dt><dd>${d.calendar.kids.length ? esc(d.calendar.kids.join(', ')) : '<span class="muted">None listed</span>'}</dd></div>
        <div><dt>Time zone</dt><dd>${esc(state.zone.label)} <span class="muted">(${esc(d.calendar.tz)})</span></dd></div>
      </dl>
      <button class="btn outline" data-action="edit-calendar">Edit details</button>
      <p class="small muted">Changing these never changes the viewing link or anyone’s subscription.</p>
    </section>
    <section class="panel">
      <h2>Connected calendars <span class="tally">${d.sources.length} of ${d.maxSources}</span></h2>
      ${sourceList(true)}
      ${full ? `<p class="notice warn">This calendar has the most connections it can hold (${d.maxSources}). Remove one to add another.</p>` : `<div class="stack">
        <button class="btn navy" data-action="add-feed">Connect a team calendar</button>
        <button class="btn outline" data-action="add-family">Add a family’s skcedule</button></div>`}
    </section>
    <section class="panel">
      <h2>Password &amp; recovery</h2>
      <p>${d.hasRecoveryCode ? 'A recovery code is saved for this calendar.' : '<strong>This calendar has no recovery code yet.</strong> Create one so you can reset a forgotten password.'}</p>
      <div class="stack">
        <button class="btn outline" data-action="change-password">Change editing password</button>
        <button class="btn outline" data-action="new-recovery">${d.hasRecoveryCode ? 'Replace recovery code' : 'Create a recovery code'}</button>
      </div>
    </section>
    <section class="panel">
      <h2>Viewing link</h2>
      <p>If the link reached someone who shouldn’t have it, make a new one. The old link stops working right away.</p>
      <button class="btn outline" data-action="new-link">Make a new link</button>
    </section>
    ${linkEmailPanel()}
    ${assistantsPanel()}
    <section class="panel">
      <h2>Setup help</h2>
      <p>Step-by-step help for sharing with parents, grandparents and relatives.</p>
      <button class="btn outline" data-action="open-guide">Open setup guide</button>
    </section>`;
}

// Optional owner email, so a lost viewing link can be sent again.
// Example questions for Claude / ChatGPT, shown in Manage and on the approve screen.
// The server's instructions (src/mcp.js) tell the assistant how to answer each one.
const ASSISTANT_EXAMPLES = [
  ['“What’s on this week?”'],
  ['“Do any of the kids’ games or practices clash this week?”'],
  ['“Write a short text for Grandma with this week’s games.”'],
  ['“What’s on today and tomorrow, and where?”'],
  ['“Add the games from this email.” Paste it, or attach the PDF or a photo of the flyer.', 'Needs “View and edit”.'],
];
function assistantExamples() {
  return `<ul class="ask-list">${ASSISTANT_EXAMPLES.map(([ask, note]) => `<li>${esc(ask)}${note ? ` <span class="small muted">${esc(note)}</span>` : ''}</li>`).join('')}</ul>`;
}

// Claude / ChatGPT connections. Shown only when the server offers them.
function assistantsPanel() {
  const a = state.data.assistants;
  if (!a) return '';
  const now = Date.now();
  const list = a.connections.length ? `<ul class="sources">${a.connections.map((c) => `<li class="source">
    <div class="source-head"><span class="source-icon" aria-hidden="true">🤖</span>
      <div><p class="source-name">${esc(c.app[0].toUpperCase() + c.app.slice(1))}</p>
      <p class="small muted">${c.access === 'edit' ? 'Can view and edit' : 'View only'} · connected ${esc(ago(c.createdAt, now))} · ${c.lastUsedAt ? `last used ${esc(ago(c.lastUsedAt, now))}` : 'not used yet'}</p></div></div>
    <div class="row"><button class="btn small danger-outline" data-action="remove-assistant" data-value="${esc(c.id)}">Remove</button></div>
  </li>`).join('')}</ul>` : '<p class="muted">No assistants are connected.</p>';
  return `<section class="panel">
      <h2>Claude and ChatGPT</h2>
      <p>Let an AI assistant answer questions about this calendar, like “what’s on this weekend?” You choose whether it can only look, or also add and change events.</p>
      ${list}
      <h3>How to connect one</h3>
      <ol class="how-list">
        <li>In Claude or ChatGPT, open the settings and add a custom connector.</li>
        <li><label for="mcp-address">Paste this address</label>
          <input id="mcp-address" type="text" readonly value="${esc(a.address)}" data-select>
          <button class="btn small outline" data-action="copy-assistant-address">Copy address</button></li>
        <li>When skcedule opens, choose this calendar and tap Allow.</li>
      </ol>
      <h3>Things to ask</h3>
      ${assistantExamples()}
      <p class="small muted">Changing the editing password disconnects assistants that can edit. Removing one here stops it straight away.</p>
    </section>`;
}

function linkEmailPanel() {
  const d = state.data;
  const saved = d.linkEmail;
  if (!saved && !d.emailEnabled) return '';
  let body;
  if (!saved) {
    body = `<p>Save an email address and skcedule can send you this calendar’s link if you ever lose it, or a sign-in link when you forget the password.</p>
      <button class="btn outline" data-action="link-email">Save an email address</button>`;
  } else {
    body = `${saved.confirmed
      ? `<p>If this calendar’s link is ever lost, it can be sent to <strong>${esc(saved.email)}</strong>. Choose “Lost your link?” on the skcedule home page.</p>
        <p>Forgot the password? Choose Unlock editing, then “Email me a sign-in link”.</p>`
      : `<div class="notice warn"><p class="notice-title">One more step</p>
        <p>Open the email sent to <strong>${esc(saved.email)}</strong> and confirm the address. The link can’t be sent there until you do.</p></div>`}
      <div class="stack">
        ${d.emailEnabled ? `<button class="btn outline" data-action="link-email">${saved.confirmed ? 'Change the address' : 'Send again or change the address'}</button>` : ''}
        <button class="btn outline" data-action="remove-link-email">Remove the address</button>
      </div>`;
  }
  return `<section class="panel">
      <h2>If you lose the link or password</h2>
      ${body}
      <p class="small muted">The address is used only to send this calendar’s link and sign-in links. Viewers never see it.</p>
    </section>`;
}

// ---------- setup guide ----------

export function checklist(key) {
  return store.get(`check:${key}`, {});
}

function guideStep(n, title, body, done) {
  return `<li class="step${done ? ' done' : ''}"><span class="step-n" aria-hidden="true">${done ? '✓' : n}</span>
    <div class="step-body"><h3>${title}${done ? '<span class="sr"> (done)</span>' : ''}</h3>${body}</div></li>`;
}

function viewGuide() {
  const d = state.data;
  const key = d.calendar.key;
  const mode = state.guideMode || (d.editing ? 'organizer' : 'viewer');
  const checks = checklist(key);
  const families = d.sources.filter((s) => s.kind === 'family');
  const box = (id, label) => `<label class="check"><input type="checkbox" data-change="check" data-value="${id}" ${checks[id] ? 'checked' : ''}> <span>${label}</span></label>`;
  let steps;
  if (mode === 'organizer') {
    if (!d.editing) {
      steps = `<div class="empty"><p class="empty-emoji" aria-hidden="true">🔒</p><h3>Organizer steps need editing</h3><p>Unlock editing to connect calendars, or switch to “I’m viewing”.</p><button class="btn navy" data-action="unlock">Unlock editing</button></div>`;
    } else {
      steps = `<ol class="steps">
        ${guideStep(1, 'Add each family’s viewing link', `
          <p>Ask each parent for the view-only link from <em>Share calendar</em> in their skcedule, then paste it here. You never need their password.</p>
          ${families.length ? `<ul class="mini">${families.map((f) => `<li>👪 ${esc(f.name)}</li>`).join('')}</ul>` : ''}
          ${d.sources.length >= d.maxSources ? '<p class="small muted">This calendar is full (six connections).</p>' : '<button class="btn navy" data-action="add-family">Add a family</button>'}
          <p class="small muted">Only one family? Skip this and <button class="linklike" data-action="add-event">add games</button> or <button class="linklike" data-action="add-feed">connect a team calendar</button> instead.</p>`, families.length > 0)}
        ${guideStep(2, 'Preview the weekly plan', `
          <p>Every Sunday at 6 PM, subscribers get one plan with a section for each family.</p>
          <button class="btn outline" data-action="guide-plan">Preview the next plan</button>`, !!checks.previewed)}
        ${guideStep(3, 'Send the viewing link', `
          <p>Send one link to grandparents and relatives. They can view and subscribe without an account or password.</p>
          <button class="btn gold" data-action="share">Share calendar</button>`, !!checks.shared)}
        ${guideStep(4, 'Keep your recovery code safe', `
          <p>${d.hasRecoveryCode ? 'You saved a recovery code at setup. It’s the only way to reset a forgotten password.' : 'This calendar has no recovery code yet.'}</p>
          ${d.hasRecoveryCode ? '' : '<button class="btn outline" data-action="new-recovery">Create a recovery code</button>'}`, !!d.hasRecoveryCode)}
        ${d.emailEnabled || d.linkEmail ? guideStep(5, 'Save an email in case you lose the link', d.linkEmail
    ? `<p>${d.linkEmail.confirmed ? `The link can be sent to ${esc(d.linkEmail.email)}.` : `Open the email sent to ${esc(d.linkEmail.email)} and confirm the address.`}</p>`
    : `<p>If the link is ever lost, skcedule can email it to you.</p>
          <button class="btn outline" data-action="link-email">Save an email address</button>`, !!(d.linkEmail && d.linkEmail.confirmed)) : ''}
      </ol>`;
    }
  } else {
    const included = d.families.filter((f) => f.id !== 'self').map((f) => f.name);
    steps = `<ol class="steps">
      ${guideStep(1, 'Add this calendar to your phone', `
        <p>Subscribe once and every game shows up in your own calendar app, with reminders.</p>
        <button class="btn navy" data-action="subscribe">Add to my calendar</button>`, !!checks.subscribed)}
      ${guideStep(2, 'Check for duplicates and alerts', `
        <p>These are for you to tick off — skcedule can’t see inside your calendar app.</p>
        ${box('subscribed', 'I subscribed to this calendar once.')}
        ${d.calendar.combined ? box('removed', `I removed any separate subscriptions already included here${included.length ? ` (${esc(included.join(', '))})` : ''}, so events don’t show twice.`) : ''}
        ${box('alerts', 'I checked that alerts are turned on for this calendar in my calendar app.')}
        <p class="small muted">Saved on this device only.</p>`, !!(checks.subscribed && checks.alerts && (!d.calendar.combined || checks.removed)))}
      ${guideStep(3, 'Save skcedule to your home screen', `
        <p>Open the live schedule with one tap, like an app.</p>
        ${isStandalone() ? '<p class="small muted">You’re already using the saved app.</p>' : '<button class="btn outline" data-action="install">Show me how</button>'}`, !!checks.installed || isStandalone())}
    </ol>`;
  }
  return `
    <h2>Setup guide</h2>
    <div class="seg" role="group" aria-label="Who is setting up">
      <button data-action="guide-mode" data-value="organizer" aria-pressed="${mode === 'organizer'}">I’m organizing</button>
      <button data-action="guide-mode" data-value="viewer" aria-pressed="${mode === 'viewer'}">I’m viewing</button>
    </div>
    ${steps}
    <button class="btn navy wide" data-action="finish-guide">Finish and go to the calendar</button>`;
}

// ---------- pages ----------

const HELP_LINE = '<p class="help-line"><a class="linklike" href="/help" data-link>Questions? Get help</a></p>';

// /help: plain-language questions and answers. `back` is { href, label } for the way out.
export function viewHelp({ back, supportEmail, open } = {}) {
  const ctx = { supportEmail, open };
  return `
    <header class="top slim">
      <div class="top-row"><a class="brand" href="/" data-link aria-label="skcedule home">${SHIELD}${WORDMARK}</a></div>
      <h1>Questions and answers</h1>
      <p class="top-sub">Tap a question to see the answer. Tap it again to close it.</p>
    </header>
    <main id="main" class="faq-main" tabindex="-1">
      ${back ? `<a class="btn outline back-btn" href="${esc(back.href)}" data-link><span aria-hidden="true">←</span> ${esc(back.label)}</a>` : ''}
      ${faqSections(ctx)}
      ${helpContact(ctx)}
    </main>`;
}

export function viewCalendar() {
  const d = state.data;
  const tabs = [['upcoming', 'Upcoming'], ['month', 'Month'], ['plan', 'Weekly plan']];
  if (d.editing) tabs.push(['manage', 'Manage']);
  const tab = state.tab;
  const body = tab === 'month' ? viewMonth() : tab === 'plan' ? viewPlan() : tab === 'manage' ? viewManage() : tab === 'guide' ? viewGuide() : viewUpcoming();
  const viewerSources = !d.editing && d.sources.length && tab === 'upcoming'
    ? `<details class="panel quiet"><summary>Where these events come from</summary>${sourceList(false)}</details>` : '';
  return `
    <header class="top">
      <div class="top-row">
        <a class="brand" href="/" data-link aria-label="skcedule home">${SHIELD}${WORDMARK}</a>
        ${d.editing
    ? '<button class="lock-btn on" data-action="lock"><span aria-hidden="true">✏️</span> Editing · Lock</button>'
    : '<button class="lock-btn quiet" data-action="unlock" aria-label="View only. Unlock editing"><span aria-hidden="true">🔒</span> Unlock</button>'}
      </div>
      <h1>${esc(d.calendar.name)}</h1>
      <p class="top-sub">Times shown in ${esc(state.zone.label)}</p>
      <div class="top-actions">
        <button class="btn gold" data-action="share">Share calendar</button>
        <button class="btn outline-light" data-action="subscribe">Add to my calendar</button>
      </div>
      <a class="top-help" href="/help" data-link><span class="top-help-q" aria-hidden="true">?</span><span class="top-help-t">Questions? Get help</span></a>
    </header>
    <main id="main" class="cal-main" tabindex="-1">
      <div class="tabs" role="tablist" aria-label="Calendar views">
        ${tabs.map(([id, label]) => `<button role="tab" id="tab-${id}" data-action="tab" data-value="${id}" aria-selected="${tab === id}" aria-controls="panel" tabindex="${tab === id ? 0 : -1}">${label}</button>`).join('')}
      </div>
      <div id="panel" class="tab-panel" ${tab === 'guide' ? 'role="region" aria-label="Setup guide"' : `role="tabpanel" aria-labelledby="tab-${tab}"`}>
        ${body}
        ${viewerSources}
      </div>
    </main>
    <footer class="foot">
      <a class="linklike" href="/help" data-link>Questions? Get help</a>
      <button class="linklike" data-action="open-guide">Setup guide</button>
      <button class="linklike" data-action="install">Save as app</button>
      <button class="linklike" data-action="reload">Refresh</button>
      <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
      <p class="small">Events update here first. Calendar apps can take a few hours to catch up.</p>
    </footer>
    ${d.editing && (tab === 'upcoming' || tab === 'month') ? '<button class="fab" data-action="add-event"><span aria-hidden="true">＋</span> Add event</button>' : ''}`;
}

export function viewHome() {
  const recent = store.get('recent', []);
  return `
    <header class="hero">
      <div class="hero-mark">${SHIELD}<p class="wordmark big">${MARK}</p></div>
      <h1>Every game.<br>One family calendar.</h1>
      <p class="hero-sub">Put the kids’ games, practices and events in one place. Relatives open a link to see when and where to show up — no account, no app store.</p>
      <div class="stack">
        <a class="btn gold" href="/new" data-link>Create your family calendar</a>
        <button class="btn outline-light" type="button" data-action="create-with-link" aria-describedby="link-how">Create with Link</button>
        <a class="btn outline-light" href="/new?for=grandparents" data-link>Set up for grandparents</a>
      </div>
      <p class="hero-how" id="link-how"><strong>Already have a team calendar?</strong> Go to your team’s calendar app, copy its iCal or sharing link, then come back and tap Create with Link.</p>
    </header>
    <main id="main" tabindex="-1">
      ${recent.length ? `<section class="panel"><h2>On this device</h2><ul class="recent">${recent.map((r) => `<li><a href="/c/${esc(r.key)}" data-link><span aria-hidden="true">🗓️</span> ${esc(r.name)}</a></li>`).join('')}</ul></section>` : ''}
      <section class="panel explainer" aria-labelledby="explainer-h">
        <h2 id="explainer-h">New here? Watch the <span class="nowrap">1-minute</span> tour</h2>
        <div class="video-frame">
          <video controls playsinline preload="metadata" poster="/media/skcedule-explainer-poster.jpg" aria-labelledby="explainer-h" aria-describedby="explainer-d">
            <source src="/media/skcedule-explainer.mp4" type="video/mp4">
            <track kind="captions" src="/media/skcedule-explainer.vtt" srclang="en" label="English">
            <p>Your browser can’t play this video. <a href="/media/skcedule-explainer.mp4">Download the 1-minute tour (MP4)</a>.</p>
          </video>
        </div>
        <p class="hint" id="explainer-d">See how to make a calendar, add games and share one link with family. Captions are available from the player’s CC button.</p>
      </section>
      <section class="panel">
        <h2>Have a calendar link?</h2>
        <form data-form="open-link" novalidate>
          <label for="open-link">Paste the viewing link someone sent you</label>
          <input id="open-link" name="link" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://…/c/…">
          <p class="form-error" role="alert" hidden></p>
          <button class="btn navy" type="submit">Open calendar</button>
        </form>
      </section>
      ${state.config && state.config.emailEnabled ? `<section class="panel">
        <h2>Lost your link?</h2>
        ${state.findSent ? `<p class="notice ok" role="status">If that address is saved on a calendar, its link is on the way. Check your inbox and your spam folder.</p>
        <button class="linklike" data-action="find-again">Try a different address</button>` : `<form data-form="find-calendars" novalidate>
          <label for="find-email">Email address saved on your calendar</label>
          <input id="find-email" name="email" type="email" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" required placeholder="you@example.com" aria-describedby="find-email-h">
          <p class="hint" id="find-email-h">We’ll email the viewing link for each calendar that address was saved on.</p>
          <p class="form-error" role="alert" hidden></p>
          <button class="btn outline" type="submit">Email me my links</button>
        </form>`}
      </section>` : ''}
      <section class="panel how">
        <h2>How it works</h2>
        <ol class="plain">
          <li><span aria-hidden="true">🏀</span><div><strong>Add games</strong> or connect a team’s calendar feed.</div></li>
          <li><span aria-hidden="true">📣</span><div><strong>Share one view-only link.</strong> Viewers never need a password.</div></li>
          <li><span aria-hidden="true">👵</span><div><strong>Combine families</strong> so grandparents get one weekly plan.</div></li>
        </ol>
      </section>
      <section class="panel">
        <h2>Questions?</h2>
        <p>Short answers about links, phone calendars, team apps and privacy.</p>
        <a class="btn outline" href="/help" data-link>Read the easy answers</a>
      </section>
    </main>
    <footer class="foot legal-foot">
      <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
    </footer>`;
}

export function timeZoneOptions(selected) {
  let zones = [];
  try { zones = Intl.supportedValuesOf('timeZone'); } catch { zones = []; }
  const common = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu'];
  const names = { 'America/New_York': 'Eastern', 'America/Chicago': 'Central', 'America/Denver': 'Mountain', 'America/Phoenix': 'Arizona', 'America/Los_Angeles': 'Pacific', 'America/Anchorage': 'Alaska', 'Pacific/Honolulu': 'Hawaii' };
  if (selected && !zones.includes(selected) && !common.includes(selected)) zones.unshift(selected);
  const opt = (z, label) => `<option value="${esc(z)}"${z === selected ? ' selected' : ''}>${esc(label)}</option>`;
  return `<optgroup label="United States">${common.map((z) => opt(z, `${names[z]} (${z.split('/')[1].replace(/_/g, ' ')})`)).join('')}</optgroup>
    <optgroup label="All time zones">${zones.filter((z) => !common.includes(z)).map((z) => opt(z, z.replace(/_/g, ' '))).join('')}</optgroup>`;
}

export function linkStatus() {
  const s = state.link.status;
  return s ? `<p class="notice ${s.kind}">${esc(s.text)}</p>` : '';
}

function viewNewWithLink(guess) {
  return `
    <header class="top slim">
      <div class="top-row"><a class="brand" href="/" data-link aria-label="skcedule home">${SHIELD}${WORDMARK}</a></div>
      <h1>Create with a link</h1>
      <p class="top-sub">Copy the iCal or sharing link in your team’s calendar app, then paste it here. Its events will be on your new calendar and stay up to date.</p>
    </header>
    <main id="main" tabindex="-1">
      <form class="panel" data-form="create-link" novalidate>
        <label for="cl-link">Calendar link</label>
        <input id="cl-link" name="link" type="text" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" required value="${esc(state.link.value)}" placeholder="webcal:// or https://…" aria-describedby="cl-link-h" data-change="link-check">
        <p class="hint" id="cl-link-h">Look for “Subscribe”, “Export” or “iCal link” in the team’s app (TeamSnap, GameChanger, a school calendar…).</p>
        ${canReadClipboard() ? '<button class="btn outline" type="button" data-action="paste-link">Paste copied link</button>' : ''}
        <div id="cl-status" role="status">${linkStatus()}</div>
        <label for="cl-name">Calendar name</label>
        <input id="cl-name" name="name" type="text" maxlength="80" required autocomplete="off" placeholder="Miller family">
        <label for="cl-tz">Family time zone</label>
        <select id="cl-tz" name="tz" required>${timeZoneOptions(guess)}</select>
        <label for="cl-pw">Editing password</label>
        <input id="cl-pw" name="password" type="password" minlength="8" required autocomplete="new-password" aria-describedby="cl-pw-h">
        <p class="hint" id="cl-pw-h">At least 8 characters. Only people who edit need it.</p>
        <label class="check"><input type="checkbox" data-change="show-password" data-value="cl-pw"> <span>Show password</span></label>
        ${state.config && state.config.emailEnabled ? `<label for="cl-email">Your email <span class="opt">optional</span></label>
        <input id="cl-email" name="email" type="email" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" placeholder="you@example.com" aria-describedby="cl-email-h">
        <p class="hint" id="cl-email-h">If you ever lose this calendar’s link, we can email it to you. Viewers never see your address.</p>` : ''}
        <p class="form-error" role="alert" hidden></p>
        <button class="btn navy wide" type="submit">Create calendar</button>
      </form>
    </main>`;
}

export function viewNew() {
  const gp = state.route.grandparents;
  let guess = 'America/New_York';
  try { guess = Intl.DateTimeFormat().resolvedOptions().timeZone || guess; } catch { /* default */ }
  if (state.route.withLink) return viewNewWithLink(guess);
  return `
    <header class="top slim">
      <div class="top-row"><a class="brand" href="/" data-link aria-label="skcedule home">${SHIELD}${WORDMARK}</a></div>
      <h1>${gp ? 'Set up for grandparents' : 'Create your family calendar'}</h1>
      <p class="top-sub">${gp ? 'You’ll make one combined calendar, then add each family’s viewing link. Grandparents only ever need the link you send them.' : 'About three minutes. Relatives won’t need an account or password to view it.'}</p>
    </header>
    <main id="main" tabindex="-1">
      <form class="panel" data-form="create" novalidate>
        <label for="c-name">Calendar name</label>
        <input id="c-name" name="name" type="text" maxlength="80" required autocomplete="off" placeholder="${gp ? 'Grandkids’ games' : 'Miller family'}">
        ${gp ? '<input type="hidden" name="kids" value="">' : `<label for="c-kids">Kids’ names <span class="opt">optional</span></label>
        <input id="c-kids" name="kids" type="text" autocomplete="off" placeholder="Ava, Ben" aria-describedby="c-kids-h">
        <p class="hint" id="c-kids-h">Separate names with commas. They become quick filters.</p>`}
        <label for="c-tz">${gp ? 'Time zone for the weekly plan' : 'Family time zone'}</label>
        <select id="c-tz" name="tz" required>${timeZoneOptions(guess)}</select>
        <label for="c-pw">Editing password</label>
        <input id="c-pw" name="password" type="password" minlength="8" required autocomplete="new-password" aria-describedby="c-pw-h">
        <p class="hint" id="c-pw-h">At least 8 characters. Only people who edit need it.</p>
        <label for="c-pw2">Type the password again</label>
        <input id="c-pw2" name="password2" type="password" minlength="8" required autocomplete="new-password">
        ${state.config && state.config.emailEnabled ? `<label for="c-email">Your email <span class="opt">optional</span></label>
        <input id="c-email" name="email" type="email" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" placeholder="you@example.com" aria-describedby="c-email-h">
        <p class="hint" id="c-email-h">If you ever lose this calendar’s link, we can email it to you. Viewers never see your address.</p>` : ''}
        <p class="form-error" role="alert" hidden></p>
        <button class="btn navy wide" type="submit">Create calendar</button>
      </form>
    </main>`;
}

export function viewCode() {
  const c = state.codeScreen;
  return `
    <header class="top slim">
      <div class="top-row"><span class="brand">${SHIELD}${WORDMARK}</span></div>
      <h1>${esc(c.title)}</h1>
      <p class="top-sub">This code is the only way to reset a forgotten editing password. It is shown once.</p>
    </header>
    <main id="main" tabindex="-1">
      ${c.note ? `<p class="notice ${c.note.kind}" role="status">${esc(c.note.text)}</p>` : ''}
      <section class="panel">
        <h2>Your recovery code</h2>
        <p class="code" id="recovery-code">${esc(c.code)}</p>
        <div class="row">
          <button class="btn outline" data-action="copy-code">Copy code</button>
          <button class="btn outline" data-action="download-code">Download as a file</button>
        </div>
        <p class="small muted">Keep it somewhere private, like a password manager or a printed note. Don’t share it with viewers.</p>
        <label class="check"><input type="checkbox" data-change="code-saved"> <span>I saved my recovery code somewhere safe.</span></label>
        <button class="btn navy wide" data-action="code-done" disabled>Continue</button>
      </section>
    </main>`;
}

export function viewEmailPage(info, done) {
  const kind = state.route.kind;
  let body;
  if (done && kind === 'links') {
    body = `<h2>Address confirmed ✓</h2><p>If you ever lose the link to <strong>${esc(done.calendarName)}</strong>, choose “Lost your link?” on the skcedule home page and we’ll email it to you.</p>
      <a class="btn navy" href="/c/${esc(done.key)}" data-link>Open the calendar</a>`;
  } else if (done) {
    body = kind === 'confirm'
      ? `<h2>You’re confirmed ✓</h2><p>The weekly plan for <strong>${esc(done.calendarName)}</strong> will arrive each Sunday evening.</p>`
      : `<h2>You’re unsubscribed</h2><p>You won’t get the weekly email for <strong>${esc(done.calendarName)}</strong> any more. Any calendar-app subscription you set up is unchanged.</p>`;
    body += `<a class="btn navy" href="/c/${esc(done.key)}" data-link>Open the calendar</a>`;
  } else if (info && info.error) {
    body = `<h2>This link can’t be used</h2><p>${esc(info.error)}</p><a class="btn outline" href="/" data-link>Go to skcedule</a>`;
  } else if (info && kind === 'links') {
    body = `<h2>Confirm your email address</h2><p>Use <strong>${esc(info.email)}</strong> to send you the link to <strong>${esc(info.calendarName)}</strong> if it is ever lost?</p>
      <p class="small muted">Nothing else is sent to this address.</p>
      <p class="form-error" role="alert" hidden></p><button class="btn navy" data-action="email-go">Yes, confirm</button>`;
  } else if (info) {
    body = kind === 'confirm'
      ? `<h2>Confirm your weekly email</h2><p>Send the weekly plan for <strong>${esc(info.calendarName)}</strong> to <strong>${esc(info.email)}</strong> every Sunday?</p>
         <p class="form-error" role="alert" hidden></p><button class="btn navy" data-action="email-go">Yes, confirm</button>`
      : `<h2>Stop the weekly email?</h2><p>Stop sending the weekly plan for <strong>${esc(info.calendarName)}</strong> to <strong>${esc(info.email)}</strong>?</p>
         <p class="small muted">This only stops the email. Calendar-app subscriptions are not changed.</p>
         <p class="form-error" role="alert" hidden></p><button class="btn navy" data-action="email-go">Yes, unsubscribe</button>`;
  } else {
    body = '<p>Checking your link…</p>';
  }
  return `
    <header class="top slim"><div class="top-row"><a class="brand" href="/" data-link aria-label="skcedule home">${SHIELD}${WORDMARK}</a></div>
      <h1>${kind === 'links' ? 'Calendar link' : 'Weekly email'}</h1></header>
    <main id="main" tabindex="-1"><section class="panel">${body}</section>${HELP_LINE}</main>`;
}

export function viewProblem(title, message, retry) {
  return `
    <header class="top slim"><div class="top-row"><a class="brand" href="/" data-link aria-label="skcedule home">${SHIELD}${WORDMARK}</a></div>
      <h1>${esc(title)}</h1></header>
    <main id="main" tabindex="-1"><section class="panel">
      <p>${esc(message)}</p>
      <div class="stack">${retry ? '<button class="btn navy" data-action="reload">Try again</button>' : ''}
      <a class="btn outline" href="/" data-link>Go to skcedule home</a></div>
    </section>${HELP_LINE}</main>`;
}

// The approve screen for a Claude / ChatGPT connection. `info` is null while the request is
// being checked, { error } when it isn't valid, or { app } once it is.
export function viewConnect(info) {
  if (!info) return `<main id="main" class="boot" tabindex="-1"><p class="boot-mark">${MARK}</p><p>Checking the request…</p></main>`;
  if (info.error) return viewProblem('Can’t connect', info.error, false);
  const app = esc(info.app);
  const recent = store.get('recent', []);
  return `
    <header class="top slim">
      <div class="top-row"><span class="brand">${SHIELD}${WORDMARK}</span></div>
      <h1>Connect ${app} to a calendar</h1>
      <p class="top-sub">${app[0].toUpperCase()}${app.slice(1)} is asking to read one skcedule calendar, so it can answer questions like “what’s on this weekend?”</p>
    </header>
    <main id="main" tabindex="-1">
      <section class="panel">
        <h2>What ${app} will be able to do</h2>
        <ul class="can-list">
          <li><span aria-hidden="true">✓</span><div><strong>See</strong> the events, times, places, notes and children’s names on the calendar you choose.</div></li>
          <li><span aria-hidden="true">✓</span><div><strong>Add, change and cancel events</strong>, but only if you choose “View and edit” below and enter the editing password.</div></li>
          <li><span aria-hidden="true">✕</span><div><strong>Not see</strong> your editing password, your email address or any other calendar.</div></li>
        </ul>
        <details class="more"><summary>Things to ask ${app}</summary>${assistantExamples()}</details>
      </section>
      <form class="panel" data-form="connect-allow" novalidate>
        <h2>Which calendar?</h2>
        ${recent.length ? `<label for="cn-pick">Calendars opened on this device</label>
        <select id="cn-pick" name="pick">${recent.map((r) => `<option value="${esc(r.key)}">${esc(r.name)}</option>`).join('')}</select>` : ''}
        <label for="cn-link">${recent.length ? 'Or paste a different calendar’s link' : 'Calendar link'} ${recent.length ? '<span class="opt">optional</span>' : ''}</label>
        <input id="cn-link" name="link" type="text" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" ${recent.length ? '' : 'required'} placeholder="https://…/c/…" aria-describedby="cn-link-h">
        <p class="hint" id="cn-link-h">Open your calendar, tap Share calendar, and copy the viewing link.</p>
        <fieldset class="plain-set">
          <legend>What may ${app} do?</legend>
          <label class="check"><input type="radio" name="access" value="view" checked data-change="connect-access"> <span><strong>View only</strong> — answer questions about the schedule.</span></label>
          <label class="check"><input type="radio" name="access" value="edit" data-change="connect-access"> <span><strong>View and edit</strong> — also add, change and cancel events. Needs the editing password.</span></label>
        </fieldset>
        <div id="cn-pw-wrap" hidden>
          <label for="cn-pw">Editing password</label>
          <input id="cn-pw" name="password" type="password" autocomplete="current-password" aria-describedby="cn-pw-h">
          <p class="hint" id="cn-pw-h">${app} never sees this password.</p>
        </div>
        <p class="form-error" role="alert" hidden></p>
        <div class="stack">
          <button class="btn navy" type="submit">Allow</button>
          <button class="btn outline" type="button" data-action="connect-deny">Don’t allow</button>
        </div>
        <p class="small muted">You can stop it any time: open the calendar’s Manage tab and remove it under “Claude and ChatGPT”. See the <a href="/privacy">privacy policy</a>.</p>
      </form>
    </main>`;
}

export function viewLoading() {
  return `<main id="main" class="boot" tabindex="-1"><p class="boot-mark">${MARK}</p><p>Loading the schedule…</p></main>`;
}

export { TYPES };
