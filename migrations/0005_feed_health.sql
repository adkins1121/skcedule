-- Team feed health, so a broken link is noticed before a game is missed (issue #18).
-- One row per iCal source, written by every refresh. A separate table keeps this migration
-- idempotent: every migration runs at each start, and ALTER TABLE ADD COLUMN can't repeat.
CREATE TABLE IF NOT EXISTS source_health (
  source_id TEXT PRIMARY KEY,
  fail_kind TEXT,                          -- 'dead' | 'flaky' while failing, else NULL
  fail_count INTEGER NOT NULL DEFAULT 0,   -- failed refreshes in a row
  first_fail_at INTEGER,                   -- start of the current run of failures
  notified_at INTEGER,                     -- when the calendar's owner was emailed that it stopped working
  fixed_pending INTEGER NOT NULL DEFAULT 0, -- 1 once it works again after that email, until the "working again" note goes
  last_event_count INTEGER,                -- upcoming events at the last good refresh
  empty_since INTEGER                      -- feed went from 5+ upcoming events to none (tracked, never emailed)
);

-- Addresses that hard-bounced or marked mail as spam. Nothing is sent to them again.
CREATE TABLE IF NOT EXISTS mail_suppressions (
  email TEXT PRIMARY KEY,
  reason TEXT NOT NULL,                    -- 'bounced' | 'complained'
  created_at INTEGER NOT NULL
);

-- Delivery events from the Resend webhook, for the 7-day bounce and complaint rates.
-- Keyed by the webhook message id so a retried delivery counts once. No addresses are kept here.
CREATE TABLE IF NOT EXISTS mail_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                      -- 'delivered' | 'bounced' | 'soft_bounced' | 'complained'
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mail_events_at ON mail_events (at);
