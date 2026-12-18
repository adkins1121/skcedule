// Weekly database backup for the Node server (Railway). Node only: the Worker has no disk.
//
// Once a week the server writes a clean, self-contained copy of the SQLite database with
// VACUUM INTO, keeps the newest few copies on the volume, and, when the BACKUP_S3_* variables
// are set, uploads a gzipped copy to S3-compatible storage (such as Cloudflare R2), so a copy
// survives even if the volume itself is lost.
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

export const BACKUP_EVERY_MS = 7 * 86400000;
export const KEEP_LOCAL = 4;
const NAME_RE = /^skedule-\d{4}-\d{2}-\d{2}T\d{6}Z\.db$/;

export function backupDir(dataDir) {
  return join(dataDir, 'backups');
}

function stamp(nowMs) {
  return new Date(nowMs).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
    .replace(/^(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
}

// Local copies, newest first.
export function listBackups(dataDir) {
  let names = [];
  try {
    names = readdirSync(backupDir(dataDir)).filter((n) => NAME_RE.test(n));
  } catch {
    return [];
  }
  return names.sort().reverse();
}

export function backupDue(dataDir, nowMs) {
  const newest = listBackups(dataDir)[0];
  if (!newest) return true;
  return nowMs - statSync(join(backupDir(dataDir), newest)).mtimeMs >= BACKUP_EVERY_MS;
}

export function offsiteConfig(env) {
  const { BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY } = env;
  if (!BACKUP_S3_ENDPOINT || !BACKUP_S3_BUCKET || !BACKUP_S3_ACCESS_KEY_ID || !BACKUP_S3_SECRET_ACCESS_KEY) return null;
  return {
    endpoint: BACKUP_S3_ENDPOINT.replace(/\/$/, ''),
    bucket: BACKUP_S3_BUCKET,
    accessKeyId: BACKUP_S3_ACCESS_KEY_ID,
    secretAccessKey: BACKUP_S3_SECRET_ACCESS_KEY,
    region: env.BACKUP_S3_REGION || 'auto',
  };
}

// Writes one local copy, prunes old ones, and uploads it when off-site storage is set up.
// `raw` is the node:sqlite DatabaseSync. Returns what happened, for the log.
export async function runBackup(raw, dataDir, env, nowMs, fetchFn = fetch) {
  const dir = backupDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const name = `skedule-${stamp(nowMs)}.db`;
  const file = join(dir, name);
  rmSync(file, { force: true });
  raw.prepare('VACUUM INTO ?').run(file);

  const result = { file: name, bytes: statSync(file).size, kept: 0, removed: 0, offsite: 'off' };
  const all = listBackups(dataDir);
  for (const old of all.slice(KEEP_LOCAL)) {
    rmSync(join(dir, old), { force: true });
    result.removed++;
  }
  result.kept = Math.min(all.length, KEEP_LOCAL);

  const cfg = offsiteConfig(env);
  if (cfg) {
    const body = gzipSync(readFileSync(file));
    const res = await putObject(cfg, `${name}.gz`, body, nowMs, fetchFn);
    if (!res.ok) throw new Error(`off-site upload failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    result.offsite = `${cfg.bucket}/${name}.gz`;
  }
  return result;
}

// ---- S3-compatible upload (AWS Signature Version 4), no SDK ----

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

function encodePath(path) {
  return path.split('/').map((p) => encodeURIComponent(p)).join('/');
}

// Signs a request and returns the Authorization header value. `headers` must include host,
// x-amz-date and x-amz-content-sha256; every header given is signed.
export function signV4({ method, path, headers, payloadHash, accessKeyId, secretAccessKey, region, service = 's3' }) {
  const amzDate = headers['x-amz-date'];
  const day = amzDate.slice(0, 8);
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const canonical = [
    method,
    encodePath(path),
    '',
    names.map((h) => `${h}:${lower[h]}\n`).join(''),
    names.join(';'),
    payloadHash,
  ].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
}

export async function putObject(cfg, key, body, nowMs, fetchFn = fetch) {
  const url = new URL(`${cfg.endpoint}/${cfg.bucket}/${key}`);
  const amzDate = new Date(nowMs).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const payloadHash = sha256(body);
  const headers = {
    host: url.host,
    'content-type': 'application/gzip',
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  const authorization = signV4({
    method: 'PUT', path: decodeURIComponent(url.pathname), headers, payloadHash,
    accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, region: cfg.region,
  });
  const { host, ...sent } = headers;
  return fetchFn(url, { method: 'PUT', headers: { ...sent, authorization }, body });
}
