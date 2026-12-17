// Usage counts for Google Analytics 4, sent from this server with the GA4 Measurement Protocol.
//
// The browser never loads Google's script. It posts a small event to /api/hit, and this module
// checks it against a fixed list of events and values before passing it on. That keeps calendar
// links (which work like passwords), calendar and children's names, event titles, places, email
// addresses and the visitor's IP address from ever reaching Google: none of them can get through
// the list below. Off until GA_MEASUREMENT_ID and GA_API_SECRET are both set.

const COLLECT = 'https://www.google-analytics.com/mp/collect';

// Pages are reported by what kind of page they are, never by their real address.
const PAGES = {
  home: ['/', 'Home'],
  new: ['/new', 'Create a calendar'],
  new_link: ['/new/with-link', 'Create with a link'],
  calendar: ['/calendar', 'Calendar'],
  email: ['/email', 'Email link'],
  connect: ['/connect', 'Connect an assistant'],
  privacy: ['/privacy', 'Privacy'],
  missing: ['/not-found', 'Page not found'],
};
const TABS = ['upcoming', 'month', 'plan', 'manage', 'guide'];
const ROLES = ['viewer', 'editor'];
const APPS = ['teamsnap', 'gamechanger', 'sportsengine', 'leagueapps', 'google', 'apple', 'outlook', 'other'];

// Every event and every value it may carry. Anything else is dropped.
const EVENTS = {
  page_view: { page: Object.keys(PAGES), tab: TABS, role: ROLES },
  sign_up: { method: ['blank', 'team_link', 'family_link'], audience: ['family', 'grandparents'] },
  share: { method: ['copy_link', 'share_sheet'], content_type: ['viewing_link'] },
  feed_added: { kind: ['team_app', 'family'], app: APPS },
  shared_link_view: { tab: TABS },
  user_engagement: {},
};

const MAX_EVENTS = 5;

export function analyticsEnabled(env) {
  return /^G-[A-Z0-9]{4,20}$/.test(env.GA_MEASUREMENT_ID || '') && typeof env.GA_API_SECRET === 'string' && env.GA_API_SECRET.length > 0;
}

// Phone, tablet or computer, from the browser's description of itself. Nothing finer is sent.
export function deviceCategory(userAgent = '') {
  if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(userAgent)) return 'tablet';
  if (/Mobi|iPhone|iPod|Android|BlackBerry|Opera Mini|IEMobile/i.test(userAgent)) return 'mobile';
  return 'desktop';
}

// Turns a browser's /api/hit body into a Measurement Protocol payload, or null if nothing in it is allowed.
export function buildPayload(body, origin, userAgent) {
  if (!body || typeof body !== 'object') return null;
  const clientId = typeof body.cid === 'string' && /^\d{1,12}\.\d{9,11}$/.test(body.cid) ? body.cid : null;
  if (!clientId) return null;
  const sessionId = typeof body.sid === 'string' && /^\d{9,11}$/.test(body.sid) ? body.sid : null;
  const list = Array.isArray(body.events) ? body.events.slice(0, MAX_EVENTS) : [];
  const events = [];
  for (const e of list) {
    if (!e || typeof e !== 'object' || !Object.hasOwn(EVENTS, e.name)) continue;
    const allowed = EVENTS[e.name];
    const given = e.params && typeof e.params === 'object' ? e.params : {};
    const params = {};
    for (const [key, values] of Object.entries(allowed)) {
      if (typeof given[key] === 'string' && values.includes(given[key])) params[key] = given[key];
    }
    if (e.name === 'page_view') {
      if (!params.page) continue;
      const [path, title] = PAGES[params.page];
      params.page_location = `${origin}${path}${params.tab ? `/${params.tab}` : ''}`;
      params.page_title = title;
    }
    const ms = Number(e.ms);
    params.engagement_time_msec = Number.isFinite(ms) ? Math.min(Math.max(Math.round(ms), 1), 1800000) : 1;
    if (sessionId) params.session_id = sessionId;
    events.push({ name: e.name, params });
  }
  if (!events.length) return null;
  return {
    client_id: clientId,
    non_personalized_ads: true,
    device: { category: deviceCategory(userAgent) },
    events,
  };
}

// Sends one browser's events on to Google. Never throws: a problem with analytics must not touch the app.
export async function sendHit(env, body, origin, userAgent) {
  if (!analyticsEnabled(env)) return false;
  const payload = buildPayload(body, origin, userAgent);
  if (!payload) return false;
  const fetchImpl = env.fetchImpl || fetch;
  const url = `${COLLECT}?measurement_id=${encodeURIComponent(env.GA_MEASUREMENT_ID)}&api_secret=${encodeURIComponent(env.GA_API_SECRET)}`;
  try {
    const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    return res.ok;
  } catch (err) {
    console.error('analytics send failed', err && err.message);
    return false;
  }
}
