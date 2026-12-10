-- Connections from AI assistants (Claude, ChatGPT) to one calendar, made on the approve screen.
-- Tokens and codes are stored hashed, like editing sessions.
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT NOT NULL,     -- JSON array; every entry is on the server's allowlist
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  cal_id TEXT NOT NULL,
  app TEXT NOT NULL,
  scope TEXT NOT NULL,
  challenge TEXT NOT NULL,         -- PKCE S256 challenge
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_connections (
  id TEXT PRIMARY KEY,
  cal_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  app TEXT NOT NULL,               -- 'Claude' | 'ChatGPT' | 'a desktop app'
  scope TEXT NOT NULL,             -- 'calendar.view'
  access_hash TEXT NOT NULL,
  access_expires INTEGER NOT NULL,
  refresh_hash TEXT NOT NULL,
  refresh_expires INTEGER NOT NULL,
  prev_refresh_hash TEXT,          -- the refresh token just replaced; seeing it again ends the connection
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS ai_connections_cal ON ai_connections (cal_id);
CREATE UNIQUE INDEX IF NOT EXISTS ai_connections_access ON ai_connections (access_hash);
CREATE UNIQUE INDEX IF NOT EXISTS ai_connections_refresh ON ai_connections (refresh_hash);
CREATE INDEX IF NOT EXISTS ai_connections_prev ON ai_connections (prev_refresh_hash);
