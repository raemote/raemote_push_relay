-- Canonical relay storage schema. Keep this file as the single schema source
-- for both the Cloudflare Worker and the Rust self-hosted server.
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  plan TEXT NOT NULL DEFAULT 'free',
  status TEXT NOT NULL DEFAULT 'active',
  valid_until INTEGER,
  suspended INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS servers (
  server_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  node TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  UNIQUE(account_id, node)
);

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  token_ciphertext BLOB NOT NULL,
  token_fingerprint TEXT NOT NULL,
  environment TEXT NOT NULL,
  topic TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  invalid INTEGER NOT NULL DEFAULT 0,
  UNIQUE(account_id, token_fingerprint)
);

CREATE TABLE IF NOT EXISTS bindings (
  server_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(server_id, device_id)
);

CREATE TABLE IF NOT EXISTS usage (
  account_id TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY(account_id, day)
);

CREATE TABLE IF NOT EXISTS nonces (
  server_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(server_id, nonce)
);

CREATE TABLE IF NOT EXISTS idempotency (
  server_id TEXT NOT NULL,
  id TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  response TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(server_id, id)
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_servers_account ON servers(account_id, revoked);
CREATE INDEX IF NOT EXISTS idx_devices_account ON devices(account_id, invalid);
CREATE INDEX IF NOT EXISTS idx_bindings_device ON bindings(device_id);
CREATE INDEX IF NOT EXISTS idx_bindings_server ON bindings(server_id);
CREATE INDEX IF NOT EXISTS idx_nonces_expiry ON nonces(expires_at);
CREATE INDEX IF NOT EXISTS idx_idempotency_created ON idempotency(created_at);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);
