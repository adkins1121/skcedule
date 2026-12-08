// Small shared helpers. Everything here runs on Web-standard APIs (Workers and Node 22).

export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  });
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function bytesToB64url(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
    out += B64URL[a >> 2];
    out += B64URL[((a & 3) << 4) | ((b ?? 0) >> 4)];
    if (i + 1 < bytes.length) out += B64URL[((b & 15) << 2) | ((c ?? 0) >> 6)];
    if (i + 2 < bytes.length) out += B64URL[c & 63];
  }
  return out;
}

export function b64urlToBytes(str) {
  const out = [];
  let buf = 0, bits = 0;
  for (const ch of str) {
    const v = B64URL.indexOf(ch);
    if (v < 0) continue;
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 255);
    }
  }
  return new Uint8Array(out);
}

export function randomBytes(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

export function randomToken(n = 32) {
  return bytesToB64url(randomBytes(n));
}

// Short lowercase id for rows (not a secret).
export function newId(prefix = '') {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  const b = randomBytes(12);
  let s = '';
  for (const x of b) s += alphabet[x % alphabet.length];
  return prefix + s;
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Fast non-cryptographic hash, used only to build stable feed UIDs.
export function cyrb53(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function cleanText(value, max) {
  if (value == null) return '';
  return String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}

export function parseCookies(header) {
  const out = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function directionsUrl(venue, address) {
  const q = [venue, address].filter(Boolean).join(', ');
  if (!q) return '';
  return 'https://www.google.com/maps/dir/?api=1&destination=' + encodeURIComponent(q);
}

export const EVENT_TYPES = {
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

export function emojiFor(type) {
  return (EVENT_TYPES[type] || EVENT_TYPES.other).emoji;
}

export function guessType(text) {
  const t = (text || '').toLowerCase();
  if (/basket|hoops/.test(t)) return 'basketball';
  if (/soccer|futbol|f[úu]tbol/.test(t)) return 'soccer';
  if (/lacrosse|\blax\b/.test(t)) return 'lacrosse';
  if (/volley/.test(t)) return 'volleyball';
  if (/practice|training|scrimmage/.test(t)) return 'practice';
  if (/recital|concert|performance|play\b|musical/.test(t)) return 'performance';
  if (/\bgame\b|\bvs\.?\b|\bmatch\b|tournament|\b@\s/.test(t)) return 'game';
  return 'other';
}
