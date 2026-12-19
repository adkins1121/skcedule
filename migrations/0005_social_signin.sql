-- Google / Apple sign-in for editors: the short-lived state of a sign-in in progress.
-- The provider's verified email must match the calendar's confirmed address.
CREATE TABLE IF NOT EXISTS social_logins (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL,          -- 'google' | 'apple'
  cal_id TEXT NOT NULL,
  verifier TEXT NOT NULL,          -- PKCE code verifier
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
