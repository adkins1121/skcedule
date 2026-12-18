// Usage counts (signups, links shared, team apps connected, share-link visits, weekly use).
//
// Events go to skcedule's own server (/api/hit), which checks them against a fixed list and passes
// them on to Google Analytics. No Google script runs on the page and no cookies are set. Only the
// kind of page and a few fixed labels are sent: never the calendar link, names, events or places.
// Off when the server has no analytics set up, when the browser sends Global Privacy Control or
// Do Not Track, or when the person turns it off on the Privacy page.
import { store } from './ui.js';

const SESSION_GAP = 30 * 60 * 1000;
let enabled = null; // null until the server's settings are known
let serverConfig = null;
let queue = [];
let engaged = 0;
let visibleAt = document.visibilityState === 'visible' ? performance.now() : null;

export function browserOptOut() {
  return navigator.globalPrivacyControl === true || navigator.doNotTrack === '1' || window.doNotTrack === '1';
}

export function analyticsOff() {
  return browserOptOut() || store.get('analytics-off', false) === true;
}

export function setAnalyticsOff(off) {
  store.set('analytics-off', !!off);
  if (!off) {
    if (serverConfig) enabled = !!serverConfig.analytics && !analyticsOff();
  } else {
    enabled = false;
    queue = [];
    try {
      localStorage.removeItem('skedule:aid');
      localStorage.removeItem('skedule:asession');
    } catch { /* private mode */ }
  }
}

// Called once the server says whether analytics is set up.
export function startAnalytics(config) {
  serverConfig = config;
  enabled = !!(config && config.analytics) && !analyticsOff();
  const waiting = queue;
  queue = [];
  if (enabled && waiting.length) send(waiting);
}

export function track(name, params = {}) {
  if (enabled === false) return;
  const event = { name, params, ms: takeEngagement() };
  if (enabled === null) {
    if (queue.length < 10) queue.push(event);
    return;
  }
  send([event]);
}

// A random number for this browser, in Google's usual "random.time" form. Not tied to any calendar.
function clientId() {
  let id = store.get('aid', '');
  if (!/^\d{1,12}\.\d{9,11}$/.test(id)) {
    const rand = crypto.getRandomValues(new Uint32Array(1))[0];
    id = `${rand}.${Math.floor(Date.now() / 1000)}`;
    store.set('aid', id);
  }
  return id;
}

// A visit ends after 30 minutes without activity, as in Google Analytics.
function sessionId() {
  const now = Date.now();
  let s = store.get('asession', null);
  if (!s || typeof s.id !== 'string' || now - s.last > SESSION_GAP) s = { id: String(Math.floor(now / 1000)) };
  s.last = now;
  store.set('asession', s);
  return s.id;
}

function takeEngagement() {
  const now = performance.now();
  const ms = engaged + (visibleAt === null ? 0 : now - visibleAt);
  engaged = 0;
  if (visibleAt !== null) visibleAt = now;
  return Math.max(1, Math.round(ms));
}

function send(events) {
  try {
    fetch('/api/hit', {
      method: 'POST',
      credentials: 'omit',
      keepalive: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cid: clientId(), sid: sessionId(), events }),
    }).catch(() => {});
  } catch { /* never let analytics break the page */ }
}

// Time spent looking at the page counts toward "engaged" visits. Report it when the page is hidden.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    if (visibleAt !== null) engaged += performance.now() - visibleAt;
    visibleAt = null;
    if (enabled && engaged >= 1000) send([{ name: 'user_engagement', params: {}, ms: takeEngagement() }]);
  } else {
    visibleAt = performance.now();
  }
});

// Which team app a calendar link comes from, by its web address. Only the label is sent.
export function appOf(link) {
  let host = '';
  try { host = new URL(String(link).trim().replace(/^webcals?:\/\//i, 'https://')).hostname.toLowerCase(); } catch { return 'other'; }
  const is = (d) => host === d || host.endsWith('.' + d);
  if (is('teamsnap.com')) return 'teamsnap';
  if (is('gc.com') || is('gamechanger.io') || is('gamechanger.com')) return 'gamechanger';
  if (is('sportsengine.com') || is('sportngin.com')) return 'sportsengine';
  if (is('leagueapps.com')) return 'leagueapps';
  if (is('google.com')) return 'google';
  if (is('icloud.com')) return 'apple';
  if (is('outlook.com') || is('office365.com') || is('live.com')) return 'outlook';
  return 'other';
}
