// Test harness: runs the real request handler against an in-memory SQLite database
// wrapped in a D1-compatible shim, with a controllable clock and stubbed network.
import { readFileSync, readdirSync } from 'node:fs';
import { handleRequest } from '../src/app.js';
import { SqliteD1 } from '../src/sqlite-d1.js';

// Fresh in-memory database with the schema applied.
export class D1Shim extends SqliteD1 {
  constructor() {
    super(':memory:');
    const dir = new URL('../migrations/', import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      this.exec(readFileSync(new URL(file, dir), 'utf8'));
    }
  }
}

export const ORIGIN = 'https://skedule.test';
export const T0 = Date.UTC(2026, 11, 9, 17, 0, 0); // Wed Dec 9 2026, 12:00 PM in New York

export function makeEnv(overrides = {}) {
  const env = {
    DB: new D1Shim(),
    clock: T0,
    feeds: new Map(),      // url -> { status, body, headers } | function
    fetchLog: [],
    mail: [],
    mailStatus: 200,
    hosts: new Map(),      // hostname -> [ips]
    ASSETS: {
      fetch: async () => new Response('<html><link rel="manifest" href="/manifest.webmanifest"></html>', {
        headers: { 'content-type': 'text/html' },
      }),
    },
  };
  env.now = () => env.clock;
  env.resolveHost = async (host) => env.hosts.get(host) || ['93.184.216.34'];
  env.fetchImpl = async (url, init = {}) => {
    env.fetchLog.push(url);
    if (url === 'https://api.resend.com/emails') {
      const message = { ...JSON.parse(init.body), idempotencyKey: init.headers['idempotency-key'] };
      if (env.mailStatus >= 200 && env.mailStatus < 300) env.mail.push(message);
      return new Response('{}', { status: env.mailStatus });
    }
    let entry = env.feeds.get(url);
    if (typeof entry === 'function') entry = entry();
    if (!entry) return new Response('not found', { status: 404 });
    if (entry.throws) throw new Error('network down');
    return new Response(entry.body ?? '', { status: entry.status ?? 200, headers: entry.headers || {} });
  };
  return Object.assign(env, overrides);
}

// A tiny browser-like client that keeps cookies per path.
export class Client {
  constructor(env, { ip = '203.0.113.5' } = {}) {
    this.env = env;
    this.ip = ip;
    this.cookies = [];
  }
  _cookieHeader(path) {
    return this.cookies.filter((c) => path.startsWith(c.path) && c.value).map((c) => `${c.name}=${c.value}`).join('; ');
  }
  async request(method, path, body, headers = {}) {
    const init = {
      method,
      headers: { 'cf-connecting-ip': this.ip, origin: ORIGIN, ...headers },
    };
    const cookie = this._cookieHeader(path.split('?')[0]);
    if (cookie) init.headers.cookie = cookie;
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await handleRequest(new Request(ORIGIN + path, init), this.env, {});
    const set = res.headers.get('set-cookie');
    if (set) {
      const [pair, ...attrs] = set.split(';').map((s) => s.trim());
      const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
      const cpath = (attrs.find((a) => a.toLowerCase().startsWith('path=')) || 'Path=/').slice(5);
      this.cookies = this.cookies.filter((c) => !(c.name === name && c.path === cpath));
      this.cookies.push({ name, value, path: cpath, raw: set });
    }
    const type = res.headers.get('content-type') || '';
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: type.includes('json') ? JSON.parse(text) : null };
  }
  get(path) { return this.request('GET', path); }
  post(path, body = {}) { return this.request('POST', path, body); }
  put(path, body = {}) { return this.request('PUT', path, body); }
  patch(path, body = {}) { return this.request('PATCH', path, body); }
  del(path) { return this.request('DELETE', path); }
}

export async function createCalendar(env, fields = {}) {
  const client = new Client(env);
  const res = await client.post('/api/calendars', {
    name: 'Miller family', kids: ['Ava', 'Ben'], tz: 'America/New_York', password: 'go-tigers-2026', ...fields,
  });
  if (res.status !== 201) throw new Error('create failed: ' + res.text);
  return { client, key: res.json.key, recoveryCode: res.json.recoveryCode, api: `/api/c/${res.json.key}` };
}

export function icsFeed(events, extra = '') {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:Team', extra, ...events.flatMap((e) => [
    'BEGIN:VEVENT', ...e, 'END:VEVENT',
  ]), 'END:VCALENDAR'].filter(Boolean).join('\r\n');
}

// Unfold and split an .ics body into VEVENT property maps.
export function parseFeed(text) {
  const lines = text.replace(/\r\n[ \t]/g, '').split('\r\n');
  const events = [];
  let cur = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') cur = { _lines: [], alarms: 0 };
    else if (line === 'END:VEVENT') { events.push(cur); cur = null; }
    else if (cur) {
      cur._lines.push(line);
      if (line === 'BEGIN:VALARM') cur.alarms++;
      const i = line.indexOf(':');
      const name = line.slice(0, i).split(';')[0];
      if (!(name in cur)) cur[name] = line.slice(i + 1);
    }
  }
  return events;
}
