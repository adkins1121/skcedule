-- Optional owner email, so a lost viewing link can be sent again.
-- One address per calendar; it is used only after its owner confirms it.
CREATE TABLE IF NOT EXISTS link_emails (
  cal_id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  status TEXT NOT NULL,            -- 'pending' | 'active'
  confirm_hash TEXT,
  confirm_expires INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS link_emails_email ON link_emails (email);
