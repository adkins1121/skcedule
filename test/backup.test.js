import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { backupDue, backupDir, listBackups, runBackup, signV4, KEEP_LOCAL } from '../src/backup.js';

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'skbackup-'));
  const raw = new DatabaseSync(join(dir, 'skedule.db'));
  raw.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('hello');");
  return { dir, raw };
}

test('signV4 matches the AWS S3 documentation example (GET object)', () => {
  const auth = signV4({
    method: 'GET',
    path: '/test.txt',
    headers: {
      host: 'examplebucket.s3.amazonaws.com',
      range: 'bytes=0-9',
      'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      'x-amz-date': '20130524T000000Z',
    },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
  });
  assert.equal(auth, 'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, '
    + 'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, '
    + 'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

test('a backup is a working copy of the database, due again after a week, and old copies are pruned', async () => {
  const { dir, raw } = tempDb();
  try {
    assert.equal(backupDue(dir, Date.now()), true);
    const start = Date.UTC(2026, 11, 1);
    for (let i = 0; i < KEEP_LOCAL + 2; i++) {
      const r = await runBackup(raw, dir, {}, start + i * 7 * 86400000);
      assert.equal(r.offsite, 'off');
    }
    const kept = listBackups(dir);
    assert.equal(kept.length, KEEP_LOCAL);
    const copy = new DatabaseSync(join(backupDir(dir), kept[0]), { readOnly: true });
    assert.equal(copy.prepare('SELECT v FROM t').get().v, 'hello');
    copy.close();

    assert.equal(backupDue(dir, Date.now()), false); // the newest file was just written
    const old = (Date.now() - 8 * 86400000) / 1000;
    for (const n of kept) utimesSync(join(backupDir(dir), n), old, old);
    assert.equal(backupDue(dir, Date.now()), true);
  } finally {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('with off-site settings, the gzipped copy is uploaded with a signed PUT', async () => {
  const { dir, raw } = tempDb();
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const env = {
      BACKUP_S3_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
      BACKUP_S3_BUCKET: 'skcedule-backups',
      BACKUP_S3_ACCESS_KEY_ID: 'id',
      BACKUP_S3_SECRET_ACCESS_KEY: 'secret',
    };
    const r = await runBackup(raw, dir, env, Date.UTC(2026, 11, 17, 6, 30));
    assert.equal(r.offsite, 'skcedule-backups/skedule-2026-12-17T063000Z.db.gz');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'PUT');
    assert.equal(seen[0].url, '/skcedule-backups/skedule-2026-12-17T063000Z.db.gz');
    assert.match(seen[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=id\/20261217\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    assert.equal(gunzipSync(seen[0].body).subarray(0, 15).toString(), 'SQLite format 3');
  } finally {
    server.close();
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed upload is reported, and the local copy is still kept', async () => {
  const { dir, raw } = tempDb();
  try {
    const env = { BACKUP_S3_ENDPOINT: 'http://x', BACKUP_S3_BUCKET: 'b', BACKUP_S3_ACCESS_KEY_ID: 'i', BACKUP_S3_SECRET_ACCESS_KEY: 's' };
    const fakeFetch = async () => new Response('denied', { status: 403 });
    await assert.rejects(runBackup(raw, dir, env, Date.now(), fakeFetch), /HTTP 403 denied/);
    assert.equal(listBackups(dir).length, 1);
  } finally {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
