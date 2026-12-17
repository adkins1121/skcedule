-- One-time sign-in links for editors, emailed to the calendar's confirmed address.
-- Stored hashed; each works once, for 15 minutes, and only while that address is still the confirmed one.
CREATE TABLE IF NOT EXISTS signin_links (
  token_hash TEXT PRIMARY KEY,
  cal_id TEXT NOT NULL,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS signin_links_cal ON signin_links (cal_id);
