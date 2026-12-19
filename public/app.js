// skedule browser app: routing, actions, forms and dialogs.
import {
  $, $$, esc, api, store, toast, copyText, downloadText, openDialog, closeDialog, initDialog, dialogError, setErrorScope,
  zoneTools, typeOf, TYPES, dayShort, isIos, isIosSafari, isStandalone, addDays,
  canReadClipboard, readClipboardLink, clipboardProblem,
} from './ui.js';
import {
  state, PAGE_SIZE, viewHome, viewNew, viewCode, viewCalendar, viewEmailPage, viewProblem, viewLoading, viewConnect, viewHelp,
  eventWhen, childList, timeZoneOptions, checklist, linkStatus,
} from './views.js';
import { track, startAnalytics, appOf } from './analytics.js';

let installPrompt = null;
let subExtras = true;
let emailInfo = null;
let emailDone = null;
let loadedAt = 0;
let connectInfo = null;
let cameFrom = null; // the in-app page that opened /help, for its Back button

// ---------- routing ----------

function parseRoute() {
  const path = location.pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(location.search);
  let m;
  if ((m = /^\/c\/([A-Za-z0-9_-]{20,40})$/.exec(path))) return { name: 'cal', key: m[1] };
  if (path === '/new') return { name: 'new', grandparents: params.get('for') === 'grandparents', withLink: params.get('with') === 'link' };
  if ((m = /^\/email\/(confirm|unsubscribe|links)$/.exec(path))) return { name: 'email', kind: m[1], token: params.get('t') || '' };
  if (path === '/oauth/authorize') {
    const request = {};
    for (const k of ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'resource', 'scope']) {
      if (params.has(k)) request[k] = params.get(k);
    }
    return { name: 'connect', request };
  }
  if (path === '/help') return { name: 'help' };
  if (path === '/') return { name: 'home' };
  return { name: 'missing' };
}

function go(path) {
  cameFrom = location.pathname + location.hash;
  history.pushState({}, '', path);
  onRoute();
}

async function onRoute() {
  closeDialog();
  const prevKey = state.route.name === 'cal' ? state.route.key : null;
  state.route = parseRoute();
  state.codeScreen = null;
  if (state.route.name === 'cal') {
    const tab = location.hash.slice(1);
    state.tab = ['upcoming', 'month', 'plan', 'manage', 'guide'].includes(tab) ? tab : 'upcoming';
    if (prevKey !== state.route.key) {
      state.data = null;
      state.loadError = null;
      resetFilters();
      render();
      await useSignInFromHash();
      await loadCalendar();
      trackCalendarOpen();
    } else {
      render();
    }
  } else if (state.route.name === 'email') {
    emailInfo = null;
    emailDone = null;
    render();
    try {
      emailInfo = await api('GET', `/api/email/${state.route.kind}?t=${encodeURIComponent(state.route.token)}`);
    } catch (err) {
      emailInfo = { error: err.message };
    }
    render();
  } else if (state.route.name === 'help') {
    render();
    loadConfig();
    openHelpItem();
    return;
  } else if (state.route.name === 'connect') {
    connectInfo = null;
    render();
    try {
      connectInfo = await api('POST', '/api/oauth/request', state.route.request);
    } catch (err) {
      connectInfo = { error: err.status === 404 ? 'Connecting assistants isn’t available on skcedule yet.' : err.message };
    }
    render();
  } else {
    state.data = null;
    state.findSent = false;
    if (!state.route.withLink) state.link = { value: '', status: null };
    render();
    if (state.route.name === 'home' || state.route.name === 'new') loadConfig();
    if (state.route.withLink && state.link.value) checkLink();
  }
  window.scrollTo(0, 0);
  $('#main')?.focus({ preventScroll: true });
  const r = state.route;
  if (r.name !== 'cal') track('page_view', { page: r.name === 'new' && r.withLink ? 'new_link' : r.name });
}

// Analytics: one calendar page view per visit, and a "shared link" visit when the person can't
// edit (a relative who opened the viewing link). Only the tab and role are sent, never the link.
function trackCalendarOpen() {
  if (!state.data) return;
  const role = state.data.editing ? 'editor' : 'viewer';
  track('page_view', { page: 'calendar', tab: state.tab, role });
  if (role === 'viewer') track('shared_link_view', { tab: state.tab });
}

function resetFilters() {
  state.filters = { range: 'upcoming', family: 'all', child: 'all', date: '' };
  state.visible = PAGE_SIZE;
  state.peopleOpen = false;
  state.showRepeats = false;
  state.month = '';
  state.monthDate = '';
  state.planSunday = '';
  state.guideMode = '';
  state.emailSent = false;
}

const calApi = () => `/api/c/${state.route.key}`;

// Where the Help page's Back button goes: the page that opened it, else the last calendar.
function helpBack() {
  if (cameFrom && !cameFrom.startsWith('/help')) {
    return { href: cameFrom, label: cameFrom.startsWith('/c/') ? 'Back to the calendar' : 'Back' };
  }
  const recent = store.get('recent', [])[0];
  if (recent) return { href: `/c/${recent.key}`, label: `Open ${recent.name}` };
  return { href: '/', label: 'Go to skcedule home' };
}

// /help#phone-calendar opens that answer and scrolls to it.
function openHelpItem() {
  const id = decodeURIComponent(location.hash.slice(1));
  const item = id && document.getElementById(id);
  if (!item || item.tagName !== 'DETAILS') {
    window.scrollTo(0, 0);
    $('#main')?.focus({ preventScroll: true });
    return;
  }
  item.open = true;
  item.querySelector('summary').focus({ preventScroll: true });
  item.scrollIntoView({ block: 'start' });
}

// Server settings, fetched once. A failure leaves them unknown and tries again next time.
let configRequest = null;
function fetchConfig() {
  configRequest ||= api('GET', '/api/config').then((c) => (state.config = c)).catch(() => {
    configRequest = null;
    return null;
  });
  return configRequest;
}

// The home page offers “Lost your link?” only when the server can send email.
async function loadConfig() {
  if (state.config) return;
  if (!(await fetchConfig())) return; // the form stays hidden; everything else on the page works
  const name = state.route.name;
  if (name === 'help') {
    if (state.config.supportEmail) render(); // adds the "Email skcedule help" button
    return;
  }
  if ((name !== 'home' && name !== 'new') || !state.config.emailEnabled || state.codeScreen || $('#dialog').open) return;
  // Re-render to show the email fields, keeping anything already typed and where the cursor is.
  const typed = new Map($$('#app input[id], #app select[id]').map((el) => [el.id, el.value]));
  const focusId = document.activeElement && document.activeElement.id;
  render();
  for (const [id, value] of typed) {
    const el = document.getElementById(id);
    if (el) el.value = value;
  }
  if (focusId && typed.has(focusId)) document.getElementById(focusId)?.focus({ preventScroll: true });
}

async function loadCalendar({ quiet = false } = {}) {
  try {
    const data = await api('GET', calApi());
    state.data = data;
    state.loadError = null;
    state.zone = zoneTools(data.calendar.tz);
    loadedAt = Date.now();
    if (state.tab === 'manage' && !data.editing) state.tab = 'upcoming';
    if (state.filters.family !== 'all' && !data.families.some((f) => f.id === state.filters.family)) state.filters.family = 'all';
    const recent = store.get('recent', []).filter((r) => r.key !== data.calendar.key);
    recent.unshift({ key: data.calendar.key, name: data.calendar.name });
    store.set('recent', recent.slice(0, 6));
  } catch (err) {
    if (state.data && quiet) {
      // Keep showing the schedule we already have.
      toast('Couldn’t refresh just now. Showing the last loaded schedule.');
      return;
    }
    if (state.data) {
      toast(err.message);
      return;
    }
    state.loadError = { status: err.status, message: err.message };
  }
  render();
}

// ---------- rendering ----------

function render() {
  const app = $('#app');
  const active = document.activeElement;
  const focusKey = active && active.dataset && active.dataset.action
    ? `[data-action="${active.dataset.action}"]${active.dataset.value !== undefined ? `[data-value="${CSS.escape(active.dataset.value)}"]` : ''}`
    : null;
  const r = state.route;
  let html;
  let title = 'skcedule — family sports calendar';
  if (state.codeScreen) {
    html = viewCode();
    title = 'Save your recovery code · skcedule';
  } else if (r.name === 'home') {
    html = viewHome();
  } else if (r.name === 'new') {
    html = viewNew();
    title = `${r.withLink ? 'Create with a link' : 'Create a calendar'} · skcedule`;
  } else if (r.name === 'email') {
    html = viewEmailPage(emailInfo, emailDone);
    title = `${r.kind === 'links' ? 'Calendar link' : 'Weekly email'} · skcedule`;
  } else if (r.name === 'help') {
    // Re-rendering (e.g. when the support address arrives) keeps open answers open.
    const open = $$('#app details.faq[open]').map((el) => el.id);
    app.innerHTML = viewHelp({ back: helpBack(), supportEmail: state.config && state.config.supportEmail });
    for (const id of open) document.getElementById(id).open = true;
    document.title = 'Questions and answers · skcedule';
    return;
  } else if (r.name === 'connect') {
    html = viewConnect(connectInfo);
    title = 'Connect an assistant · skcedule';
  } else if (r.name === 'cal') {
    if (state.data) {
      html = viewCalendar();
      title = `${state.data.calendar.name} · skcedule`;
    } else if (state.loadError) {
      html = state.loadError.status === 404
        ? viewProblem('Calendar not found', 'This calendar link isn’t valid. Ask the person who shared it to send the link again.', false)
        : viewProblem('Can’t load the calendar', state.loadError.message, true);
    } else {
      html = viewLoading();
    }
  } else {
    html = viewProblem('Page not found', 'That page doesn’t exist.', false);
  }
  app.innerHTML = html;
  document.title = title;
  if (focusKey) {
    const again = $(focusKey, app);
    if (again) again.focus({ preventScroll: true });
  }
}

function setTab(tab) {
  const changed = tab !== state.tab;
  state.tab = tab;
  history.replaceState({}, '', location.pathname + (tab === 'upcoming' ? '' : '#' + tab));
  render();
  if (changed && state.data) track('page_view', { page: 'calendar', tab, role: state.data.editing ? 'editor' : 'viewer' });
}

// ---------- dialogs ----------

const backLabel = () => (state.tab === 'guide' ? 'Back to setup guide' : 'Done');

function sheet(title, body, { footer = '' } = {}) {
  return `<div class="sheet">
    <div class="sheet-head"><h2 id="dialog-title" tabindex="-1">${title}</h2>
      <button class="icon-btn" data-action="close-dialog" aria-label="Close">✕</button></div>
    <div class="sheet-body">${body}</div>${footer ? `<div class="sheet-foot">${footer}</div>` : ''}</div>`;
}

function markCheck(id, value = true) {
  const key = state.data.calendar.key;
  const c = checklist(key);
  c[id] = value;
  store.set(`check:${key}`, c);
}

function showEvent(id) {
  const e = state.data.events.find((x) => x.id === id);
  if (!e) return;
  const t = typeOf(e.type);
  const d = state.data;
  const url = e.venue || e.address
    ? 'https://www.google.com/maps/dir/?api=1&destination=' + encodeURIComponent([e.venue, e.address].filter(Boolean).join(', '))
    : '';
  const rows = [
    ['When', esc(eventWhen(e))],
    e.venue || e.address ? ['Where', `${esc(e.venue)}${e.venue && e.address ? '<br>' : ''}<span class="muted">${esc(e.address)}</span>`] : null,
    e.child ? ['Who', esc(e.child)] : null,
    d.calendar.combined ? ['Family', esc(e.familyName)] : null,
    ['Type', `${t.emoji} ${esc(t.label)}`],
    e.sourceName ? ['From', `${esc(e.sourceName)} <span class="muted">(team calendar)</span>`] : null,
  ].filter(Boolean);
  let actions = '';
  if (d.editing && e.editable) {
    actions = `<div class="stack">
      <button class="btn outline" data-action="edit-event" data-value="${esc(e.id)}">Edit event</button>
      ${e.cancelled
    ? `<button class="btn outline" data-action="restore-event" data-value="${esc(e.id)}">Restore event (not cancelled)</button>`
    : `<button class="btn danger-outline" data-action="cancel-event" data-value="${esc(e.id)}">Mark as cancelled</button>`}
      <button class="linklike danger" data-action="delete-event" data-value="${esc(e.id)}">Delete permanently</button></div>`;
  } else if (d.editing && e.origin === 'import') {
    actions = '<p class="small muted">This event comes from a connected team calendar, so it’s changed in the team’s app.</p>';
  } else if (d.editing) {
    actions = `<p class="small muted">This event belongs to ${esc(e.familyName)}. They edit it in their own calendar.</p>`;
  }
  openDialog(sheet(`<span aria-hidden="true">${t.emoji}</span> ${esc(e.title)}`, `
    ${e.cancelled ? '<p class="notice warn"><strong>Cancelled.</strong> This event is not happening.</p>' : ''}
    <dl class="facts">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>
    ${e.notes ? `<h3>Notes</h3><p class="notes">${esc(e.notes)}</p>` : ''}
    ${url && !e.cancelled ? `<a class="btn navy wide" href="${esc(url)}" target="_blank" rel="noopener"><span aria-hidden="true">➤</span> Get directions</a>` : ''}
    ${actions}`));
}

function showEventForm(id) {
  const d = state.data;
  const e = id ? d.events.find((x) => x.id === id) : null;
  const v = e ? { ...e, ...e.local } : { title: '', child: '', type: 'basketball', date: state.zone.date(Date.now()), start: '', end: '', venue: '', address: '', notes: '' };
  const kids = childList();
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  openDialog(sheet(e ? 'Edit event' : 'Add an event', `
    <form data-form="event" novalidate>
      <input type="hidden" name="id" value="${esc(id || '')}">
      <label for="ev-title">Title</label>
      <input id="ev-title" name="title" type="text" maxlength="120" required value="${esc(v.title)}" placeholder="Game vs Tigers" ${e ? '' : 'autofocus'}>
      <div class="two">
        <div><label for="ev-type">Type</label>
          <select id="ev-type" name="type">${Object.entries(TYPES).map(([k, t]) => `<option value="${k}"${k === v.type ? ' selected' : ''}>${t.emoji} ${t.label}</option>`).join('')}</select></div>
        <div><label for="ev-child">Child <span class="opt">optional</span></label>
          <input id="ev-child" name="child" type="text" maxlength="40" list="kid-list" value="${esc(v.child)}" autocomplete="off">
          <datalist id="kid-list">${kids.map((k) => `<option value="${esc(k)}">`).join('')}</datalist></div>
      </div>
      <label for="ev-date">Date</label>
      <input id="ev-date" name="date" type="date" required value="${esc(v.date)}">
      <div class="two">
        <div><label for="ev-start">Starts</label><input id="ev-start" name="start" type="time" required value="${esc(v.start)}"></div>
        <div><label for="ev-end">Ends <span class="opt">optional</span></label><input id="ev-end" name="end" type="time" value="${esc(v.end || '')}"></div>
      </div>
      <label for="ev-venue">Place <span class="opt">optional</span></label>
      <input id="ev-venue" name="venue" type="text" maxlength="120" value="${esc(v.venue)}" placeholder="Lincoln Middle School gym">
      <label for="ev-address">Address <span class="opt">optional</span></label>
      <input id="ev-address" name="address" type="text" maxlength="200" value="${esc(v.address)}" placeholder="12 Main St, Springfield" aria-describedby="ev-address-h">
      <p class="hint" id="ev-address-h">A place or address adds a Directions link.</p>
      <label for="ev-notes">Notes <span class="opt">optional</span></label>
      <textarea id="ev-notes" name="notes" rows="3" maxlength="2000" placeholder="Bring the gold jersey">${esc(v.notes)}</textarea>
      ${e ? '' : `<fieldset class="repeat">
        <legend>Repeat</legend>
        <label class="check"><input type="radio" name="repeatMode" value="none" checked data-change="repeat-mode"> <span>Doesn’t repeat</span></label>
        <label class="check"><input type="radio" name="repeatMode" value="weekly" data-change="repeat-mode"> <span>Every week</span></label>
        <div class="indent" data-repeat="weekly" hidden>
          <label for="ev-count">Number of weeks <span class="opt">up to 52</span></label>
          <input id="ev-count" name="count" type="number" inputmode="numeric" min="2" max="52" value="8">
        </div>
        <label class="check"><input type="radio" name="repeatMode" value="days" data-change="repeat-mode"> <span>On certain days, until a date</span></label>
        <div class="indent" data-repeat="days" hidden>
          <div class="chips" role="group" aria-label="Days of the week">
            ${weekdays.map((w, i) => `<label class="chip check-chip"><input type="checkbox" name="weekday" value="${i}"><span>${w}</span></label>`).join('')}
          </div>
          <label for="ev-until">Repeat until</label>
          <input id="ev-until" name="until" type="date" aria-describedby="ev-until-h">
          <p class="hint" id="ev-until-h">Up to one year, 96 events at most.</p>
        </div>
        <p class="hint">Each repeat becomes its own event, so one can be changed or cancelled without touching the rest.</p>
      </fieldset>`}
      <p class="form-error" role="alert" hidden></p>
      <button class="btn navy wide" type="submit">${e ? 'Save changes' : 'Add event'}</button>
    </form>`));
}

function showUnlock(message) {
  openDialog(sheet('Unlock editing', `
    ${message ? `<p class="notice warn">${esc(message)}</p>` : '<p>Enter this calendar’s editing password. Viewing never needs one.</p>'}
    <form data-form="unlock" novalidate>
      <label for="un-pw">Editing password</label>
      <input id="un-pw" name="password" type="password" required autocomplete="current-password" autofocus>
      <p class="form-error" role="alert" hidden></p>
      <button class="btn navy wide" type="submit">Unlock</button>
    </form>
    ${emailSignInButton()}
    <button class="linklike" data-action="forgot">Forgot password?</button>`));
}

// Shown only when this calendar has a confirmed email address saved.
function emailSignInButton() {
  if (!state.data || !state.data.signInByEmail) return '';
  const names = { google: 'Google', apple: 'Apple' };
  const social = (state.data.signInProviders || []).map((p) => `
      <a class="btn outline wide" href="/auth/${p}/start?key=${encodeURIComponent(state.route.key)}">Continue with ${names[p]}</a>`).join('');
  return `<div class="or-email">
      <p class="small muted">No password handy?</p>
      <div class="stack">${social}
      <button class="btn outline wide" data-action="email-signin">Email me a sign-in link</button></div>
      ${social ? `<p class="small muted">${(state.data.signInProviders || []).map((p) => names[p]).join(' and ')} works when it uses the email saved for this calendar.</p>` : ''}
    </div>`;
}

const SIGNIN_ERRORS = {
  nomatch: 'That account’s email isn’t the one saved for this calendar. Try another account, or email yourself a sign-in link.',
  cancelled: 'Sign-in was cancelled. Editing is still locked.',
  failed: 'Sign-in didn’t work this time. Try again, or email yourself a sign-in link.',
};

function showSignInSent() {
  openDialog(sheet('Check your email', `
    <p>A sign-in link is on its way to the email address saved for this calendar.</p>
    <p>Open it on the device you want to edit on. It works once, for 15 minutes.</p>
    <p class="small muted">Nothing there after a few minutes? Check your spam folder, or use the password instead.</p>
    <button class="btn navy wide" data-action="close-dialog">Done</button>
    <button class="linklike" data-action="unlock">Back to password</button>`));
}

// A sign-in link from email opens /c/<key>#signin=<token>. Use it once, then drop it from the address.
async function useSignInFromHash() {
  const err = /^#signin-error=(\w+)$/.exec(location.hash);
  if (err) {
    history.replaceState({}, '', location.pathname);
    toast(SIGNIN_ERRORS[err[1]] || SIGNIN_ERRORS.failed);
    return;
  }
  const m = /^#signin=([A-Za-z0-9_-]{32,64})$/.exec(location.hash);
  if (!m) return;
  history.replaceState({}, '', location.pathname);
  try {
    await api('POST', `${calApi()}/signin`, { token: m[1] });
    toast('Editing unlocked');
  } catch (err) {
    toast(err.message);
  }
}

function showRecover() {
  openDialog(sheet('Reset the password', `
    <p>Enter the recovery code you saved when the calendar was created, then choose a new password.</p>
    <form data-form="recover" novalidate>
      <label for="rc-code">Recovery code</label>
      <input id="rc-code" name="code" type="text" required autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXXX-XXXXX-XXXXX-XXXXX" autofocus>
      <label for="rc-pw">New editing password</label>
      <input id="rc-pw" name="newPassword" type="password" minlength="8" required autocomplete="new-password" aria-describedby="rc-pw-h">
      <p class="hint" id="rc-pw-h">At least 8 characters.</p>
      <label for="rc-pw2">Type the new password again</label>
      <input id="rc-pw2" name="password2" type="password" minlength="8" required autocomplete="new-password">
      <p class="form-error" role="alert" hidden></p>
      <button class="btn navy wide" type="submit">Reset password</button>
    </form>
    ${state.data && state.data.signInByEmail ? `<p class="small muted">Easier: <button class="linklike" data-action="email-signin">email me a sign-in link</button> instead, then change the password later if you like.</p>` : ''}
    <p class="small muted">Resetting signs out every device that was editing. Viewing links and calendar subscriptions keep working.</p>
    <p class="small muted">No code? Calendars created before recovery codes existed need one created in Manage → Password &amp; recovery while editing is unlocked.</p>
    <button class="linklike" data-action="unlock">Back to password</button>`));
}

function showShare() {
  const d = state.data;
  const link = `${location.origin}/c/${d.calendar.key}`;
  openDialog(sheet('Share calendar', `
    <p>Send this link to grandparents and relatives. It always shows the latest schedule, so they only need it once. They can look, but they can’t change anything.</p>
    <label for="share-link">Viewing link</label>
    <input id="share-link" type="text" readonly value="${esc(link)}" data-select>
    <div class="stack">
      <button class="btn navy" data-action="copy-link">Copy link</button>
      ${navigator.share ? '<button class="btn outline" data-action="native-share">Send by text or email…</button>' : ''}
    </div>
    ${d.calendar.combined ? '<p class="small muted">This is a combined calendar: the link shows every connected family’s events.</p>' : ''}
    <p class="small muted">The link keeps working when you rename the calendar or change events. Never share the editing password or recovery code with viewers.</p>`,
  { footer: `<button class="btn outline wide" data-action="close-dialog">${backLabel()}</button>` }));
}

function feedLinks() {
  const d = state.data;
  const key = d.calendar.key;
  const https = `${location.origin}/feed/${subExtras ? '' : 'plain/'}${key}.ics`;
  const webcal = https.replace(/^https?:/, 'webcal:');
  return {
    https,
    webcal,
    google: 'https://calendar.google.com/calendar/render?cid=' + encodeURIComponent(webcal),
    outlook: 'https://outlook.live.com/calendar/0/addfromweb?url=' + encodeURIComponent(https) + '&name=' + encodeURIComponent(d.calendar.name),
    download: https + '?download=1',
  };
}

function showSubscribe() {
  const d = state.data;
  const L = feedLinks();
  const others = d.families.filter((f) => f.id !== 'self').map((f) => f.name);
  const checks = checklist(d.calendar.key);
  openDialog(sheet('Add to my calendar', `
    <p>Want the games in the calendar on your phone or computer? Pick the one you use below. You only do this once, and changes come through by themselves.</p>
    <p class="small muted">Don’t use a calendar app? You don’t need one. Just keep the link you were sent.</p>
    <label class="check boxed"><input type="checkbox" data-change="sub-extras" ${subExtras ? 'checked' : ''}>
      <span><strong>Include reminders and the weekly plan</strong><br><span class="muted">An alert 1 hour before each event, and the plan every Sunday at 6 PM (${esc(state.zone.label)}).</span></span></label>
    <h3>Choose your calendar app</h3>
    <div class="stack">
      <a class="btn navy" href="${esc(L.webcal)}"><span aria-hidden="true"></span>Apple Calendar <span class="btn-sub">iPhone, iPad, Mac</span></a>
      <a class="btn navy" href="${esc(L.google)}" target="_blank" rel="noopener">Google Calendar</a>
      <a class="btn navy" href="${esc(L.outlook)}" target="_blank" rel="noopener">Outlook</a>
    </div>
    ${d.calendar.combined ? `<div class="notice info"><p class="notice-title">Subscribe once to avoid duplicates</p>
      <p>This combined calendar already includes ${others.length ? esc(others.join(', ')) : 'each family'}. If you subscribed to any of those separately, remove them from your calendar app.</p>
      <label class="check"><input type="checkbox" data-change="check" data-value="subscribed" ${checks.subscribed ? 'checked' : ''}> <span>I subscribed to this calendar once.</span></label>
      <label class="check"><input type="checkbox" data-change="check" data-value="removed" ${checks.removed ? 'checked' : ''}> <span>I removed separate family subscriptions.</span></label>
      <p class="small muted">Your own checklist, saved on this device. skcedule can’t see your calendar app.</p></div>` : ''}
    <details class="more"><summary>Other ways</summary>
      <label for="feed-url">Calendar address <span class="opt">for any app that can subscribe by URL</span></label>
      <input id="feed-url" type="text" readonly value="${esc(L.https)}" data-select>
      <button class="btn outline" data-action="copy-feed">Copy address</button>
      <h4>One-time copy</h4>
      <p class="small">A download is a <strong>snapshot</strong>: it will not update when the schedule changes. Subscribe instead if you can.</p>
      <a class="btn outline" href="${esc(L.download)}">Download one-time copy (.ics)</a>
    </details>
    <p class="small muted">Calendar apps choose how often to check for changes — sometimes every few hours. For last-minute changes, open this page.</p>
    <p class="small"><a class="linklike" href="/help#phone-calendar" data-link>Step-by-step help</a></p>`,
  { footer: `<button class="btn outline wide" data-action="close-dialog">${backLabel()}</button>` }));
}

function showInstall() {
  let body;
  if (isStandalone()) {
    body = '<p>You’re already using skcedule as a saved app. 🎉</p>';
  } else if (isIos() && !isIosSafari()) {
    body = `<p>On iPhone and iPad, saving to the home screen works from <strong>Safari</strong>.</p>
      <ol class="how-list"><li>Copy this calendar’s link.</li><li>Open Safari and paste it.</li><li>Come back to this guide there.</li></ol>
      <button class="btn navy" data-action="copy-link">Copy link</button>`;
  } else if (isIos()) {
    body = `<ol class="how-list">
      <li>Tap the <strong>Share</strong> button <span class="kbd" aria-hidden="true">⎋</span> in Safari’s toolbar (the square with an arrow).</li>
      <li>Scroll down and tap <strong>Add to Home Screen</strong>.</li>
      <li>Tap <strong>Add</strong>. The skcedule icon opens straight to this calendar.</li></ol>`;
  } else if (installPrompt) {
    body = `<p>Add skcedule to your home screen so this calendar opens with one tap.</p>
      <button class="btn navy" data-action="install-now">Add to home screen</button>`;
  } else {
    body = `<ol class="how-list">
      <li>Open your browser’s menu (<span class="kbd" aria-hidden="true">⋮</span> or <span class="kbd" aria-hidden="true">⋯</span>).</li>
      <li>Choose <strong>Install app</strong> or <strong>Add to Home screen</strong>.</li>
      <li>Confirm. The skcedule icon opens straight to this calendar.</li></ol>
      <p class="small muted">On a computer, look for an install icon at the right end of the address bar.</p>`;
  }
  const checks = checklist(state.data.calendar.key);
  openDialog(sheet('Add to home screen', `
    ${body}
    <p class="small muted">The saved app opens this calendar’s view-only link. It needs an internet connection to show the latest schedule.</p>
    ${isStandalone() ? '' : `<label class="check"><input type="checkbox" data-change="check" data-value="installed" ${checks.installed ? 'checked' : ''}> <span>I added skcedule to my home screen.</span></label>`}`,
  { footer: `<button class="btn outline wide" data-action="close-dialog">${backLabel()}</button>` }));
}

function showFeedForm(source) {
  const kids = childList();
  openDialog(sheet(source ? 'Edit team calendar' : 'Connect a team calendar', `
    <p>${source ? 'Rename it, change the child, or paste a replacement link.' : 'Paste the calendar link from your team app (TeamSnap, GameChanger, a school calendar). You only do this once. When the coach changes a time or cancels a game there, it changes here too.'}</p>
    <form data-form="feed" novalidate>
      <input type="hidden" name="id" value="${esc(source?.id || '')}">
      <label for="fd-name">Name</label>
      <input id="fd-name" name="name" type="text" maxlength="80" required value="${esc(source?.name || '')}" placeholder="U12 soccer" ${source ? '' : 'autofocus'}>
      <label for="fd-child">Child <span class="opt">optional</span></label>
      <input id="fd-child" name="child" type="text" maxlength="40" list="kid-list2" value="${esc(source?.child || '')}" autocomplete="off">
      <datalist id="kid-list2">${kids.map((k) => `<option value="${esc(k)}">`).join('')}</datalist>
      <label for="fd-url">${source ? 'Replacement link' : 'Calendar link'} ${source ? '<span class="opt">leave empty to keep the current one</span>' : ''}</label>
      <input id="fd-url" name="url" type="text" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" ${source ? '' : 'required'} placeholder="webcal:// or https://…" aria-describedby="fd-url-h">
      ${canReadClipboard() ? '<button class="btn outline small" type="button" data-action="paste-feed-link">Paste copied link</button>' : ''}
      <p class="hint" id="fd-url-h">${source ? `Currently reading from ${esc(source.host || 'the saved link')}. A new link is checked first; if it doesn’t work, the current one stays.` : 'Must be a public https:// or webcal:// link.'}</p>
      <p class="form-error" role="alert" hidden></p>
      <button class="btn navy wide" type="submit">${source ? 'Save' : 'Connect calendar'}</button>
    </form>`));
}

function showFamilyForm(source) {
  openDialog(sheet(source ? 'Rename family' : 'Add a family’s skcedule', source ? `
    <form data-form="family" novalidate>
      <input type="hidden" name="id" value="${esc(source.id)}">
      <label for="fm-name">Family name</label>
      <input id="fm-name" name="name" type="text" maxlength="80" required value="${esc(source.name)}" autofocus>
      <p class="form-error" role="alert" hidden></p>
      <button class="btn navy wide" type="submit">Save</button>
    </form>` : `
    <p>Paste the <strong>view-only link</strong> a parent sent from <em>Share calendar</em> in their skcedule. Their events appear here under their family name — you never need their password.</p>
    <form data-form="family" novalidate>
      <input type="hidden" name="id" value="">
      <label for="fm-link">Family’s viewing link</label>
      <input id="fm-link" name="link" type="text" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" required placeholder="https://…/c/…" data-change="family-link" autofocus>
      <label for="fm-name">Family name</label>
      <input id="fm-name" name="name" type="text" maxlength="80" placeholder="Filled in from the link" aria-describedby="fm-name-h">
      <p class="hint" id="fm-name-h" aria-live="polite">We’ll suggest the name once the link checks out. You can change it.</p>
      <p class="form-error" role="alert" hidden></p>
      <button class="btn navy wide" type="submit">Add family</button>
    </form>
    <p class="small muted">Adding a family means their events are visible to everyone who has this combined calendar’s link.</p>`));
}

function showCalendarForm() {
  const c = state.data.calendar;
  openDialog(sheet('Calendar details', `
    <form data-form="calendar" novalidate>
      <label for="cf-name">Calendar name</label>
      <input id="cf-name" name="name" type="text" maxlength="80" required value="${esc(c.name)}">
      <label for="cf-kids">Kids’ names <span class="opt">optional</span></label>
      <input id="cf-kids" name="kids" type="text" value="${esc(c.kids.join(', '))}" autocomplete="off" aria-describedby="cf-kids-h">
      <p class="hint" id="cf-kids-h">Separate names with commas.</p>
      <label for="cf-tz">Time zone</label>
      <select id="cf-tz" name="tz" aria-describedby="cf-tz-h">${timeZoneOptions(c.tz)}</select>
      <p class="hint" id="cf-tz-h">Events you typed in keep their clock times. Events from team calendars keep their real moment in time.</p>
      <p class="form-error" role="alert" hidden></p>
      <button class="btn navy wide" type="submit">Save</button>
    </form>`));
}

function showPasswordForm() {
  openDialog(sheet('Change editing password', `
    <form data-form="password" novalidate>
      <label for="pw-cur">Current password</label>
      <input id="pw-cur" name="currentPassword" type="password" required autocomplete="current-password" autofocus>
      <label for="pw-new">New password</label>
      <input id="pw-new" name="newPassword" type="password" minlength="8" required autocomplete="new-password" aria-describedby="pw-new-h">
      <p class="hint" id="pw-new-h">At least 8 characters.</p>
      <label for="pw-new2">Type the new password again</label>
      <input id="pw-new2" name="password2" type="password" minlength="8" required autocomplete="new-password">
      <p class="form-error" role="alert" hidden></p>
      <button class="btn navy wide" type="submit">Change password</button>
    </form>
    <p class="small muted">Other devices that were editing will need the new password.</p>`));
}

function showRecoveryForm() {
  const has = state.data.hasRecoveryCode;
  openDialog(sheet(has ? 'Replace recovery code' : 'Create a recovery code', `
    <p>${has ? 'The old code stops working as soon as a new one is created.' : 'A recovery code lets you reset a forgotten password.'} Enter the current editing password to continue.</p>
    <form data-form="recovery" novalidate>
      <label for="rv-pw">Current editing password</label>
      <input id="rv-pw" name="password" type="password" required autocomplete="current-password" autofocus>
      <p class="form-error" role="alert" hidden></p>
      <button class="btn navy wide" type="submit">${has ? 'Create new code' : 'Create code'}</button>
    </form>`));
}

function showLinkEmailForm() {
  const saved = state.data.linkEmail;
  openDialog(sheet(saved ? 'Change the email address' : 'Save an email address', `
    <p>If this calendar’s link is ever lost, skcedule can send it to this address. We’ll email a confirmation first.</p>
    <form data-form="link-email" novalidate>
      <label for="le-email">Your email address</label>
      <input id="le-email" name="email" type="email" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" required placeholder="you@example.com" autofocus>
      <p class="form-error" role="alert" hidden></p>
      <button class="btn navy wide" type="submit">Send confirmation email</button>
    </form>
    <p class="small muted">${saved ? `This replaces ${esc(saved.email)}. ` : ''}The address is used only to send this calendar’s link. Viewers never see it.</p>`));
}

function confirmDialog(title, message, action, value, label, danger = true) {
  openDialog(sheet(title, `<p>${message}</p>
    <div class="stack"><button class="btn ${danger ? 'danger' : 'navy'}" data-action="${action}" data-value="${esc(value)}" data-confirmed="1">${label}</button>
    <button class="btn outline" data-action="close-dialog">Keep it</button></div>`));
}

// ---------- mutations ----------

async function run(fn, { reload = true, success } = {}) {
  try {
    const result = await fn();
    if (reload) await loadCalendar();
    if (success) toast(typeof success === 'function' ? success(result) : success);
    return result;
  } catch (err) {
    if (err.status === 401 && err.data && err.data.needsUnlock) {
      if (state.data) state.data.editing = false;
      render();
      showUnlock('Editing is locked on this device. Enter the password to continue.');
    } else {
      dialogError(err.message);
    }
    return null;
  }
}

// What the recovery-code screen says about an email address given while creating a calendar.
function emailNote(res) {
  if (res.linkEmail) {
    return { kind: 'info', text: `We emailed ${res.linkEmail.email}. Open that email and confirm your address, so we can send you this calendar’s link if you ever lose it.` };
  }
  if (res.emailError) {
    return { kind: 'warn', text: `Your calendar was created, but your email address wasn’t saved: ${res.emailError} You can save it later in Manage.` };
  }
  return null;
}

function showCode(code, title, next, note = null) {
  closeDialog();
  state.codeScreen = { code, title, next, note };
  render();
  window.scrollTo(0, 0);
  $('#main')?.focus({ preventScroll: true });
}

// ---------- create with link ----------

let linkCheck = 0;

function setLinkStatus(kind, text) {
  state.link.status = text ? { kind, text } : null;
  const box = $('#cl-status');
  if (box) box.innerHTML = linkStatus();
}

// Asks the server what the pasted link is, and fills in the calendar name when the feed has one.
async function checkLink() {
  const input = $('#cl-link');
  if (!input) return;
  const link = input.value.trim();
  state.link.value = link;
  const mine = ++linkCheck;
  if (!link) return setLinkStatus();
  setLinkStatus('info', 'Checking the link…');
  try {
    const found = await api('POST', '/api/link-preview', { link, tz: $('#cl-tz')?.value });
    if (mine !== linkCheck) return null;
    if (found.kind === 'family') {
      setLinkStatus('ok', `Found the skcedule calendar “${found.name}”. Your new calendar will include its events.`);
    } else {
      const n = found.events;
      setLinkStatus('ok', `Found ${found.name ? `“${found.name}”` : 'the calendar'} with ${n} event${n === 1 ? '' : 's'}. ${n ? 'Changes made in the team app will keep showing up here on their own.' : 'New events will appear as the team adds them.'}`);
      const name = $('#cl-name');
      if (name && !name.value.trim() && found.name) name.value = found.name;
    }
  } catch (err) {
    if (mine === linkCheck) setLinkStatus('warn', err.message);
  }
  return null;
}

// ---------- actions ----------

const actions = {
  'close-dialog': () => closeDialog(),
  tab: (el) => setTab(el.dataset.value),
  reload: async () => {
    if (state.route.name !== 'cal') return location.reload();
    await loadCalendar({ quiet: true });
    if (state.data) toast('Schedule refreshed');
  },
  'filter-range': (el) => { state.filters.range = el.dataset.value; state.filters.date = ''; state.visible = PAGE_SIZE; render(); },
  'filter-family': (el) => { state.filters.family = el.dataset.value; state.visible = PAGE_SIZE; render(); },
  'filter-child': (el) => { state.filters.child = el.dataset.value; state.visible = PAGE_SIZE; render(); },
  'clear-filters': () => { state.filters = { range: 'upcoming', family: 'all', child: 'all', date: '' }; state.visible = PAGE_SIZE; render(); $('#main')?.focus(); },
  'load-more': () => { state.visible += PAGE_SIZE; render(); },
  'toggle-people': () => { state.peopleOpen = !state.peopleOpen; render(); $('.filter-toggle')?.focus(); },
  'show-repeats': () => { state.showRepeats = true; state.visible = PAGE_SIZE; render(); },
  'fold-repeats': () => { state.showRepeats = false; state.visible = PAGE_SIZE; render(); window.scrollTo(0, 0); $('#main')?.focus({ preventScroll: true }); },
  'month-day': (el) => { state.monthDate = el.dataset.value; render(); },
  'month-step': (el) => {
    const cur = state.month || state.zone.date(Date.now()).slice(0, 7);
    const [y, m] = cur.split('-').map(Number);
    const next = new Date(Date.UTC(y, m - 1 + Number(el.dataset.value), 1));
    state.month = next.toISOString().slice(0, 7);
    state.monthDate = '';
    render();
  },
  'month-today': () => { state.month = ''; state.monthDate = ''; render(); },
  'plan-week': (el) => { state.planSunday = el.dataset.value; render(); },

  event: (el) => showEvent(el.dataset.value),
  'add-event': () => (state.data.editing ? showEventForm() : showUnlock()),
  'edit-event': (el) => showEventForm(el.dataset.value),
  'cancel-event': (el) => run(() => api('POST', `${calApi()}/events/${el.dataset.value}/cancel`, { cancelled: true }), { success: 'Marked as cancelled' }).then((r) => r && closeDialog()),
  'restore-event': (el) => run(() => api('POST', `${calApi()}/events/${el.dataset.value}/cancel`, { cancelled: false }), { success: 'Event restored' }).then((r) => r && closeDialog()),
  'delete-event': (el) => {
    if (!el.dataset.confirmed) {
      return confirmDialog('Delete this event?', 'It disappears for everyone, including from subscribed calendars. To tell people a game is off, use “Mark as cancelled” instead.', 'delete-event', el.dataset.value, 'Delete permanently');
    }
    return run(() => api('DELETE', `${calApi()}/events/${el.dataset.value}`), { success: 'Event deleted' }).then((r) => r && closeDialog());
  },

  unlock: () => showUnlock(),
  forgot: () => showRecover(),
  'email-signin': async () => {
    try {
      await api('POST', `${calApi()}/signin-link`, {});
      showSignInSent();
    } catch (err) {
      dialogError(err.message);
    }
  },
  lock: () => run(() => api('POST', `${calApi()}/lock`, {}), { success: 'Editing locked on this device' }),

  share: () => showShare(),
  'copy-link': () => {
    copyText(`${location.origin}/c/${state.data.calendar.key}`, 'Viewing link copied');
    if (state.data.editing) markCheck('shared');
    track('share', { method: 'copy_link', content_type: 'viewing_link' });
  },
  'native-share': async () => {
    try {
      await navigator.share({ title: state.data.calendar.name, text: `${state.data.calendar.name}’s games and practices. Tap to see when and where. This link always shows the latest schedule, so save it and keep using it.`, url: `${location.origin}/c/${state.data.calendar.key}` });
      if (state.data.editing) markCheck('shared');
      track('share', { method: 'share_sheet', content_type: 'viewing_link' });
    } catch { /* dismissed */ }
  },
  subscribe: () => showSubscribe(),
  'copy-feed': () => copyText(feedLinks().https, 'Calendar address copied'),
  install: () => showInstall(),
  'install-now': async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    const choice = await installPrompt.userChoice.catch(() => null);
    installPrompt = null;
    if (choice && choice.outcome === 'accepted') { markCheck('installed'); toast('Added to your home screen'); }
    closeDialog();
    render();
  },

  'connect-deny': async () => {
    try {
      const res = await api('POST', '/api/oauth/approve', { ...state.route.request, decision: 'deny' });
      location.assign(res.redirect);
    } catch (err) {
      dialogError(err.message);
    }
  },
  'create-with-link': async () => {
    const clip = await readClipboardLink();
    state.link = { value: clip.link || '', status: clip.link ? null : { kind: 'info', text: clipboardProblem(clip.reason) } };
    go('/new?with=link');
    if (!clip.link) $('#cl-link')?.focus();
  },
  'paste-link': async () => {
    const clip = await readClipboardLink();
    if (!clip.link) return setLinkStatus('warn', clipboardProblem(clip.reason));
    $('#cl-link').value = clip.link;
    return checkLink();
  },
  'paste-feed-link': async () => {
    const clip = await readClipboardLink();
    if (!clip.link) return dialogError(clipboardProblem(clip.reason));
    const err = $('#dialog .form-error');
    if (err) err.hidden = true;
    $('#fd-url').value = clip.link;
    const name = $('#fd-name');
    if (name.value.trim()) return null;
    // Offer the feed's own name; the link is checked again when it is connected.
    try {
      const found = await api('POST', '/api/link-preview', { link: clip.link });
      if (found.name && document.contains(name) && !name.value.trim()) name.value = found.name;
    } catch { /* the connect step explains any problem with the link */ }
    return null;
  },

  'add-feed': () => (state.data.editing ? showFeedForm() : showUnlock()),
  'add-family': () => (state.data.editing ? showFamilyForm() : showUnlock()),
  'edit-source': (el) => {
    const s = state.data.sources.find((x) => x.id === el.dataset.value);
    if (s) (s.kind === 'family' ? showFamilyForm(s) : showFeedForm(s));
  },
  'copy-assistant-address': () => copyText(state.data.assistants.address, 'Address copied'),
  'remove-assistant': (el) => {
    const c = state.data.assistants?.connections.find((x) => x.id === el.dataset.value);
    if (!c) return null;
    if (!el.dataset.confirmed) {
      return confirmDialog(`Remove ${esc(c.app)}?`, 'It stops being able to read this calendar straight away. It can be connected again later.', 'remove-assistant', c.id, 'Remove');
    }
    return run(() => api('DELETE', `${calApi()}/assistants/${c.id}`), { success: 'Removed' }).then((r) => r && closeDialog());
  },
  'remove-source': (el) => {
    const s = state.data.sources.find((x) => x.id === el.dataset.value);
    if (!s) return null;
    if (!el.dataset.confirmed) {
      return confirmDialog(`Remove ${esc(s.name)}?`, 'Its events leave this calendar and subscribed calendar apps. You can connect it again later.', 'remove-source', s.id, 'Remove');
    }
    return run(() => api('DELETE', `${calApi()}/sources/${s.id}`), { success: 'Removed' }).then((r) => r && closeDialog());
  },
  'refresh-source': async (el) => {
    el.disabled = true;
    try {
      const res = await api('POST', `${calApi()}/sources/${el.dataset.value}/refresh`, {});
      await loadCalendar();
      toast(res.ok ? 'Refreshed' : `Still can’t refresh: ${res.error}`);
    } catch (err) {
      toast(err.message);
      el.disabled = false;
    }
  },

  'edit-calendar': () => showCalendarForm(),
  'change-password': () => showPasswordForm(),
  'new-recovery': () => showRecoveryForm(),
  'link-email': () => (state.data.editing ? showLinkEmailForm() : showUnlock()),
  'new-link': async (el) => {
    if (!el.dataset.confirmed) {
      return confirmDialog('Make a new link?', `The current link stops working right away, for everyone who has it.</p>
        <ul class="small bullets">
          <li>Send the new link to the people who should still see the calendar.</li>
          <li>Anyone who added it to their phone’s calendar will need to add it again.</li>
          <li>Other phones and computers editing this calendar will need to unlock again.</li>
          <li>Families who combined this calendar with theirs keep seeing it.</li>
        </ul><p>`, 'new-link', '', 'Make a new link');
    }
    const oldKey = state.route.key;
    const res = await run(() => api('POST', `${calApi()}/new-link`, { confirm: true }), { reload: false });
    if (!res) return;
    store.set('recent', store.get('recent', []).filter((r) => r.key !== oldKey));
    // Wait for the dialog's close event, which empties it, before the share sheet reuses it.
    const dlg = $('#dialog');
    if (dlg.open) {
      await new Promise((resolve) => { dlg.addEventListener('close', resolve, { once: true }); closeDialog(); });
    }
    history.replaceState({}, '', `/c/${res.key}#manage`);
    await onRoute();
    if (state.data) {
      showShare();
      toast('New link made. The old one no longer works.');
    }
  },
  'remove-link-email': (el) => {
    if (!el.dataset.confirmed) {
      return confirmDialog('Remove the email address?', 'skcedule will no longer be able to email you this calendar’s link. Nothing else changes.', 'remove-link-email', '', 'Remove the address');
    }
    return run(() => api('DELETE', `${calApi()}/link-email`), { success: 'Email address removed' }).then((r) => r && closeDialog());
  },
  'find-again': () => { state.findSent = false; render(); $('#find-email')?.focus(); },

  'open-guide': () => setTab('guide'),
  'guide-mode': (el) => { state.guideMode = el.dataset.value; render(); },
  'guide-plan': () => { markCheck('previewed'); setTab('plan'); toast('This is the next weekly plan. Setup guide is at the bottom of the page.'); },
  'finish-guide': () => { setTab('upcoming'); toast('You’re all set'); window.scrollTo(0, 0); },

  'copy-code': () => copyText(state.codeScreen.code, 'Recovery code copied'),
  'download-code': () => {
    const c = state.codeScreen;
    downloadText('skcedule-recovery-code.txt', `skcedule recovery code\n\n${c.code}\n\nCalendar: ${state.data ? state.data.calendar.name : ''}\nLink: ${location.origin}/c/${state.route.key}\n\nKeep this private. It resets the editing password.\n`);
  },
  'code-done': () => {
    const next = state.codeScreen.next;
    state.codeScreen = null;
    if (next === 'guide') { state.tab = 'guide'; state.guideMode = 'organizer'; }
    render();
    window.scrollTo(0, 0);
    $('#main')?.focus({ preventScroll: true });
  },

  'email-go': async () => {
    try {
      emailDone = await api('POST', `/api/email/${state.route.kind}`, { token: state.route.token });
      render();
      $('#main')?.focus();
    } catch (err) {
      dialogError(err.message);
    }
  },
};

const changes = {
  'link-check': () => checkLink(),
  'connect-access': (el) => { const wrap = $('#cn-pw-wrap'); if (wrap) wrap.hidden = el.value !== 'edit'; },
  'show-password': (el) => { const box = $(`#${el.dataset.value}`); if (box) box.type = el.checked ? 'text' : 'password'; },
  'filter-date': (el) => {
    if (el.value) { state.filters.range = 'date'; state.filters.date = el.value; } else { state.filters.range = 'upcoming'; state.filters.date = ''; }
    state.visible = PAGE_SIZE;
    render();
  },
  check: (el) => {
    markCheck(el.dataset.value, el.checked);
    if (!$('#dialog').open) render();
  },
  'code-saved': (el) => { $('[data-action="code-done"]').disabled = !el.checked; },
  'sub-extras': (el) => { subExtras = el.checked; showSubscribe(); },
  'repeat-mode': (el) => {
    for (const box of $$('[data-repeat]', el.form)) box.hidden = box.dataset.repeat !== el.value;
  },
  'family-link': async (el) => {
    const nameInput = $('#fm-name');
    const hint = $('#fm-name-h');
    if (!el.value.trim() || !nameInput) return;
    try {
      const res = await api('GET', `/api/family-preview?link=${encodeURIComponent(el.value.trim())}`);
      if (!nameInput.value.trim() || nameInput.dataset.suggested === nameInput.value) {
        nameInput.value = res.name;
        nameInput.dataset.suggested = res.name;
      }
      hint.textContent = `Found “${res.name}”. You can change the name shown here.`;
    } catch (err) {
      hint.textContent = err.message;
    }
  },
};

// ---------- forms ----------

function fields(form) {
  const out = {};
  for (const [k, v] of new FormData(form)) out[k] = typeof v === 'string' ? v.trim() : v;
  return out;
}

function passwordsMatch(f, key = 'newPassword') {
  if ((f[key] || '').length < 8) { dialogError('Choose a password with at least 8 characters.'); return false; }
  if (f[key] !== f.password2) { dialogError('The two passwords don’t match. Type them again.'); return false; }
  return true;
}

const forms = {
  'open-link': (form) => {
    const f = fields(form);
    const m = /\/(?:c|feed)\/([A-Za-z0-9_-]{20,40})/.exec(f.link) || /^([A-Za-z0-9_-]{20,40})$/.exec(f.link);
    if (!m) return dialogError('That doesn’t look like a skcedule link. It should contain /c/ followed by a long code.');
    return go(`/c/${m[1]}`);
  },

  create: async (form) => {
    const f = fields(form);
    if (!f.name) return dialogError('Give the calendar a name.');
    if (!passwordsMatch(f, 'password')) return null;
    try {
      const res = await api('POST', '/api/calendars', { name: f.name, kids: f.kids || '', tz: f.tz, password: f.password, email: f.email || undefined });
      const grandparents = state.route.grandparents;
      track('sign_up', { method: 'blank', audience: grandparents ? 'grandparents' : 'family' });
      history.replaceState({}, '', `/c/${res.key}`);
      state.route = { name: 'cal', key: res.key };
      resetFilters();
      state.tab = 'upcoming';
      state.data = null;
      await loadCalendar();
      showCode(res.recoveryCode, 'Calendar created — save your recovery code', grandparents ? 'guide' : '', emailNote(res));
    } catch (err) {
      dialogError(err.message);
    }
    return null;
  },

  'connect-allow': async (form) => {
    const f = fields(form);
    const link = f.link || f.pick || '';
    if (!link) return dialogError('Choose a calendar, or paste its viewing link.');
    if (f.access === 'edit' && !f.password) return dialogError('Enter the editing password, or choose View only.');
    try {
      const res = await api('POST', '/api/oauth/approve', { ...state.route.request, link, access: f.access === 'edit' ? 'edit' : 'view', password: f.access === 'edit' ? f.password : undefined });
      location.assign(res.redirect);
    } catch (err) {
      dialogError(err.message);
    }
    return null;
  },

  'create-link': async (form) => {
    const f = fields(form);
    if ((f.password || '').length < 8) return dialogError('Choose a password with at least 8 characters.');
    const btn = $('button[type="submit"]', form);
    btn.textContent = 'Checking the link…';
    try {
      const res = await api('POST', '/api/calendars', { name: f.name, kids: '', tz: f.tz, password: f.password, link: f.link, email: f.email || undefined });
      const joined = res.connected && res.connected.kind === 'family';
      track('sign_up', { method: joined ? 'family_link' : 'team_link', audience: 'family' });
      if (res.connected) track('feed_added', joined ? { kind: 'family' } : { kind: 'team_app', app: appOf(f.link) });
      history.replaceState({}, '', `/c/${res.key}`);
      state.route = { name: 'cal', key: res.key };
      state.link = { value: '', status: null };
      resetFilters();
      state.tab = 'upcoming';
      state.data = null;
      await loadCalendar();
      showCode(res.recoveryCode, 'Calendar created — save your recovery code', '', emailNote(res));
      const c = res.connected;
      if (c) toast(c.kind === 'family' ? `Connected to ${c.name}` : `Connected. ${c.imported} event${c.imported === 1 ? '' : 's'} added, and changes in the team app will show up here automatically.`);
    } catch (err) {
      if (document.contains(btn)) btn.textContent = 'Create calendar';
      dialogError(err.message);
    }
    return null;
  },

  unlock: async (form) => {
    const f = fields(form);
    try {
      await api('POST', `${calApi()}/unlock`, { password: f.password });
      closeDialog();
      await loadCalendar();
      toast('Editing unlocked');
    } catch (err) {
      dialogError(err.message);
    }
  },

  recover: async (form) => {
    const f = fields(form);
    if (!f.code) return dialogError('Enter your recovery code.');
    if (!passwordsMatch(f)) return null;
    try {
      const res = await api('POST', `${calApi()}/recover`, { code: f.code, newPassword: f.newPassword });
      await loadCalendar();
      showCode(res.recoveryCode, 'Password reset — save your new recovery code', '');
    } catch (err) {
      dialogError(err.message);
    }
    return null;
  },

  event: async (form) => {
    const f = fields(form);
    const body = { title: f.title, child: f.child, type: f.type, date: f.date, start: f.start, end: f.end, venue: f.venue, address: f.address, notes: f.notes };
    if (!f.id && f.repeatMode && f.repeatMode !== 'none') {
      body.repeat = f.repeatMode === 'weekly'
        ? { mode: 'weekly', count: Number(f.count) }
        : { mode: 'days', weekdays: new FormData(form).getAll('weekday').map(Number), until: f.until };
    }
    const res = await run(
      () => (f.id ? api('PUT', `${calApi()}/events/${f.id}`, body) : api('POST', `${calApi()}/events`, body)),
      { success: (r) => (f.id ? 'Event saved' : r.created > 1 ? `${r.created} events added` : 'Event added') },
    );
    if (res) closeDialog();
  },

  feed: async (form) => {
    const f = fields(form);
    const btn = $('button[type="submit"]', form);
    btn.disabled = true;
    btn.textContent = 'Checking the link…';
    const res = await run(
      () => (f.id
        ? api('PUT', `${calApi()}/sources/${f.id}`, { name: f.name, child: f.child, url: f.url || undefined })
        : api('POST', `${calApi()}/sources`, { kind: 'ical', name: f.name, child: f.child, url: f.url })),
      { success: (r) => (r.imported !== undefined ? `Connected. ${r.imported} event${r.imported === 1 ? '' : 's'} added, and changes in the team app will show up here automatically.` : 'Saved') },
    );
    if (res && !f.id) track('feed_added', { kind: 'team_app', app: appOf(f.url) });
    if (res) closeDialog();
    else if (document.contains(btn)) { btn.disabled = false; btn.textContent = f.id ? 'Save' : 'Connect calendar'; }
  },

  family: async (form) => {
    const f = fields(form);
    const res = await run(
      () => (f.id
        ? api('PUT', `${calApi()}/sources/${f.id}`, { name: f.name })
        : api('POST', `${calApi()}/sources`, { kind: 'family', link: f.link, name: f.name })),
      { success: f.id ? 'Saved' : 'Family added' },
    );
    if (res && !f.id) track('feed_added', { kind: 'family' });
    if (res) closeDialog();
  },

  calendar: async (form) => {
    const f = fields(form);
    const res = await run(() => api('PATCH', calApi(), { name: f.name, kids: f.kids, tz: f.tz }), { success: 'Calendar details saved' });
    if (res) closeDialog();
  },

  password: async (form) => {
    const f = fields(form);
    if (!passwordsMatch(f)) return;
    const res = await run(() => api('POST', `${calApi()}/password`, { currentPassword: f.currentPassword, newPassword: f.newPassword }), { success: 'Password changed' });
    if (res) closeDialog();
  },

  recovery: async (form) => {
    const f = fields(form);
    const res = await run(() => api('POST', `${calApi()}/recovery-code`, { password: f.password }));
    if (res) showCode(res.recoveryCode, 'Save your new recovery code', '');
  },

  'link-email': async (form) => {
    const f = fields(form);
    const res = await run(() => api('PUT', `${calApi()}/link-email`, { email: f.email }), {
      success: (r) => (r.linkEmail.confirmed ? 'That address is already confirmed' : 'Check your inbox to confirm the address'),
    });
    if (res) closeDialog();
  },

  'find-calendars': async (form) => {
    const f = fields(form);
    try {
      await api('POST', '/api/find-calendars', { email: f.email });
      state.findSent = true;
      render();
      $('#main')?.focus({ preventScroll: true });
    } catch (err) {
      dialogError(err.message);
    }
  },

  email: async (form) => {
    const f = fields(form);
    const consent = $('input[name="consent"]', form).checked;
    if (!consent) return dialogError('Tick the box to agree to receive the weekly email.');
    try {
      await api('POST', `${calApi()}/email`, { email: f.email, consent: true });
      state.emailSent = true;
      render();
    } catch (err) {
      dialogError(err.message);
    }
    return null;
  },
};

// ---------- wiring ----------

document.addEventListener('click', (e) => {
  const link = e.target.closest('a[data-link]');
  if (link && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) {
    e.preventDefault();
    go(link.getAttribute('href'));
    return;
  }
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  setErrorScope(el.closest('.sheet, .panel'));
  const fn = actions[el.dataset.action];
  if (fn) {
    e.preventDefault();
    fn(el, e);
  }
});

document.addEventListener('change', (e) => {
  const el = e.target.closest('[data-change]');
  if (el && changes[el.dataset.change]) changes[el.dataset.change](el);
});

document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  setErrorScope(form);
  const err = $('.form-error', form);
  if (err) err.hidden = true;
  const invalid = $$('input, select, textarea', form).find((i) => i.required && !String(i.value).trim() && i.type !== 'checkbox');
  if (invalid) {
    const label = $(`label[for="${invalid.id}"]`, form);
    dialogError(`Fill in “${label ? label.childNodes[0].textContent.trim() : 'the highlighted field'}”.`);
    invalid.focus();
    return;
  }
  const btn = $('button[type="submit"]', form);
  if (btn) btn.disabled = true;
  try {
    await forms[form.dataset.form](form);
  } finally {
    if (btn && document.contains(btn)) btn.disabled = false;
  }
});

document.addEventListener('focusin', (e) => {
  if (e.target.matches && e.target.matches('input[data-select]')) e.target.select();
});

// Arrow keys move between tabs.
document.addEventListener('keydown', (e) => {
  const tab = e.target.closest && e.target.closest('[role="tab"]');
  if (!tab || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return;
  const tabs = $$('[role="tab"]');
  const next = tabs[(tabs.indexOf(tab) + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
  setTab(next.dataset.value);
  $(`#tab-${next.dataset.value}`)?.focus();
});

window.addEventListener('popstate', onRoute);

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
});

// Refresh when someone comes back to the page after a while.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.route.name === 'cal' && state.data
    && !state.codeScreen && !$('#dialog').open && Date.now() - loadedAt > 2 * 60 * 1000) {
    loadCalendar({ quiet: true });
  }
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

initDialog();
fetchConfig().then(startAnalytics);
onRoute();

// Exposed for automated checks only.
window.__skedule = { state, dayShort, addDays };
