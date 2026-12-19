// A D1-shaped wrapper around Node's built-in SQLite, so the same request handler runs on a
// plain Node server (Railway, a VPS, the test suite) as on Cloudflare Workers.
import { DatabaseSync } from 'node:sqlite';

class Statement {
  constructor(owner, sql, args = []) {
    this.owner = owner;
    this.sql = sql;
    this.args = args;
  }
  bind(...args) {
    return new Statement(this.owner, this.sql, args.map((a) => (a === undefined ? null : a)));
  }
  async first() {
    return this.owner.statement(this.sql).get(...this.args) ?? null;
  }
  async all() {
    return { results: this.owner.statement(this.sql).all(...this.args) };
  }
  runSync() {
    const info = this.owner.statement(this.sql).run(...this.args);
    return { meta: { changes: Number(info.changes) } };
  }
  async run() {
    return this.runSync();
  }
}

export class SqliteD1 {
  // `file` is a path on disk, or ':memory:' for a throwaway database.
  constructor(file = ':memory:') {
    this.raw = new DatabaseSync(file);
    this.cache = new Map();
    if (file !== ':memory:') {
      this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    }
  }
  statement(sql) {
    let stmt = this.cache.get(sql);
    if (!stmt) {
      stmt = this.raw.prepare(sql);
      if (this.cache.size < 500) this.cache.set(sql, stmt);
    }
    return stmt;
  }
  exec(sql) {
    this.raw.exec(sql);
  }
  prepare(sql) {
    return new Statement(this, sql);
  }
  // Statements run synchronously, with no await between BEGIN and COMMIT, so another batch
  // (for example a second feed refreshing at the same time) can't interleave inside the transaction.
  async batch(stmts) {
    this.raw.exec('BEGIN');
    try {
      const out = [];
      for (const s of stmts) out.push(s.runSync());
      this.raw.exec('COMMIT');
      return out;
    } catch (err) {
      this.raw.exec('ROLLBACK');
      throw err;
    }
  }
  close() {
    this.cache.clear();
    this.raw.close();
  }
}
