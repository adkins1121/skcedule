// Shared browser helpers: escaping, API calls, device storage, formatting, dialog and toast.

export const TYPES = {
  basketball: { label: 'Basketball', emoji: '🏀' },
  soccer: { label: 'Soccer', emoji: '⚽' },
  lacrosse: { label: 'Lacrosse', emoji: '🥍' },
  volleyball: { label: 'Volleyball', emoji: '🏐' },
  game: { label: 'Game', emoji: '🏆' },
  practice: { label: 'Practice', emoji: '👟' },
  performance: { label: 'Performance', emoji: '🎭' },
  school: { label: 'School', emoji: '🏫' },
  gathering: { label: 'Family gathering', emoji: '🎉' },
  other: { label: 'Other', emoji: '📅' },
};

export const typeOf = (t) => TYPES[t] || TYPES.other;

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export class ApiError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status;
    this.data = data || {};
  }
}

export async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'Can’t reach skcedule. Check your internet connection and try again.');
  }
  let data = null;
  try { data = await res.json(); } catch { /* not json */ }
  if (!res.ok) {
    throw new ApiError(res.status, (data && data.error) || 'Something went wrong. Please try again.', data);
  }
  return data;
}

// Device-only storage (checklists, recent calendars). Never holds passwords.
export const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem('skedule:' + key);
      return v == null ? fallback : JSON.parse(v);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('skedule:' + key, JSON.stringify(value)); } catch { /* private mode */ }
  },
};

// ---- dates ----

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

const dateOnly = (dateStr, opts) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...opts }).format(new Date(Date.UTC(y, m - 1, d, 12)));
};

export const dayShort = (dateStr) => dateOnly(dateStr, { weekday: 'short', month: 'short', day: 'numeric' });
export const dayLong = (dateStr) => dateOnly(dateStr, { weekday: 'long', month: 'long', day: 'numeric' });
export const monthLong = (dateStr) => dateOnly(dateStr, { month: 'long', year: 'numeric' });

export function zoneTools(tz) {
  const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  const stampFmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const weekdayFmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' });
  const dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'long', day: 'numeric' });
  let label = tz;
  try {
    label = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'long' }).formatToParts(new Date())
      .find((p) => p.type === 'timeZoneName')?.value || tz;
  } catch { /* keep id */ }
  return {
    date: (ms) => dateFmt.format(new Date(ms)),
    time: (ms) => timeFmt.format(new Date(ms)),
    stamp: (ms) => stampFmt.format(new Date(ms)),
    // "Tuesday" within the last week, otherwise "December 3".
    day: (ms, now = Date.now()) => (now - ms < 6 * 86400000 ? weekdayFmt : dayFmt).format(new Date(ms)),
    label,
  };
}

export function ago(ms, now) {
  const mins = Math.max(0, Math.round((now - ms) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

export function directionsUrl(venue, address) {
  const q = [venue, address].filter(Boolean).join(', ');
  return q ? 'https://www.google.com/maps/dir/?api=1&destination=' + encodeURIComponent(q) : '';
}

// ---- toast ----

let toastTimer;
export function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 4200);
}

export async function copyText(text, done = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    // Fallback for browsers that block the clipboard API.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    toast(ok ? done : 'Couldn’t copy — press and hold the text to copy it.');
  }
}

export const canReadClipboard = () => !!(navigator.clipboard && navigator.clipboard.readText);

// Reads a link from the clipboard after a tap. Returns { link } or { reason } —
// browsers may ask first (iPhone shows its own “Paste” bubble) or refuse.
export async function readClipboardLink() {
  if (!canReadClipboard()) return { reason: 'blocked' };
  let text;
  try { text = await navigator.clipboard.readText(); } catch { return { reason: 'blocked' }; }
  text = String(text || '').trim();
  if (!text) return { reason: 'empty' };
  const m = /(?:webcals?|https?):\/\/[^\s<>"']+/i.exec(text);
  if (m) return { link: m[0] };
  if (text.length < 2000 && /^[^\s]+\.[^\s]+$/.test(text)) return { link: text };
  return { reason: 'not-link' };
}

export function clipboardProblem(reason) {
  if (reason === 'empty') return 'Nothing is copied yet. Copy the link in your team’s calendar app, then paste it here.';
  if (reason === 'not-link') return 'What you copied isn’t a link. Copy the iCal or sharing link, then paste it here.';
  return 'We couldn’t read the copied link on this device. Paste it into the box instead.';
}

export function downloadText(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---- dialog ----

let lastFocus = null;
let onCloseHook = null;

export function openDialog(html, { onClose } = {}) {
  const dlg = $('#dialog');
  if (!dlg.open) lastFocus = document.activeElement;
  onCloseHook = onClose || null;
  dlg.innerHTML = html;
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
  const first = $('[autofocus]', dlg) || $('h2', dlg);
  if (first) first.focus();
}

export function closeDialog() {
  const dlg = $('#dialog');
  if (dlg.open) dlg.close();
}

export function initDialog() {
  const dlg = $('#dialog');
  dlg.addEventListener('close', () => {
    dlg.innerHTML = '';
    const hook = onCloseHook;
    onCloseHook = null;
    if (hook) hook();
    if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
  });
  // Tap outside the sheet to dismiss.
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) dlg.close();
  });
}

let errorScope = null;
export function setErrorScope(root) {
  errorScope = root;
}

export function dialogError(message) {
  const el = (errorScope && document.contains(errorScope) && $('.form-error', errorScope)) || $('#dialog .form-error') || $('.form-error');
  if (el) {
    el.textContent = message;
    el.hidden = false;
    el.scrollIntoView({ block: 'nearest' });
  } else {
    toast(message);
  }
}

export function isIos() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function isIosSafari() {
  return isIos() && !/crios|fxios|edgios|opios/i.test(navigator.userAgent);
}

export function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}
