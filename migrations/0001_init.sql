-- skedule schema
CREATE TABLE IF NOT EXISTS calendars (
  id TEXT PRIMARY KEY,
  view_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kids TEXT NOT NULL DEFAULT '[]',
  tz TEXT NOT NULL,
  pw_hash TEXT NOT NULL,
  pw_salt TEXT NOT NULL,
  pw_iter INTEGER NOT NULL,
  recovery_hash TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  cal_id TEXT NOT NULL,
  title TEXT NOT NULL,
  child TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'other',
  date TEXT NOT NULL,
  start TEXT NOT NULL,
  end TEXT,
  venue TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  cancelled INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_cal_date ON events (cal_id, date);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  cal_id TEXT NOT NULL,
  kind TEXT NOT NULL,              -- 'ical' | 'family'
  name TEXT NOT NULL,
  child TEXT NOT NULL DEFAULT '',
  url TEXT,                        -- private feed URL (ical only); never sent to viewers
  family_cal_id TEXT,              -- included family calendar (family only)
  last_attempt_at INTEGER,
  last_ok_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sources_cal ON sources (cal_id);

CREATE TABLE IF NOT EXISTS source_events (
  source_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  title TEXT NOT NULL,
  type TEXT NOT NULL,
  all_day INTEGER NOT NULL DEFAULT 0,
  start_ms INTEGER,
  end_ms INTEGER,
  date TEXT,
  end_date TEXT,
  location TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  cancelled INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (source_id, uid)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  cal_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_cal ON sessions (cal_id);

CREATE TABLE IF NOT EXISTS rate_limits (
  k TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS email_subs (
  id TEXT PRIMARY KEY,
  cal_id TEXT NOT NULL,
  email TEXT NOT NULL,
  status TEXT NOT NULL,            -- 'pending' | 'active'
  confirm_hash TEXT,
  confirm_expires INTEGER,
  unsub_token TEXT NOT NULL,
  last_sent_week TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (cal_id, email)
);
