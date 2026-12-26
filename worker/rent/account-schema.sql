-- Rental authentication is separate from site accounts and device tokens.
CREATE TABLE IF NOT EXISTS rent_accounts (
  email TEXT PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0
 );
CREATE TABLE IF NOT EXISTS rent_account_sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
 );
CREATE INDEX IF NOT EXISTS idx_rent_account_sessions_id ON rent_account_sessions(account_id);
CREATE INDEX IF NOT EXISTS idx_rent_account_sessions_exp ON rent_account_sessions(expires_at);
CREATE TABLE IF NOT EXISTS rent_account_resets (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL
 );
CREATE INDEX IF NOT EXISTS idx_rent_account_resets_email ON rent_account_resets(email);
CREATE INDEX IF NOT EXISTS idx_rent_account_resets_exp ON rent_account_resets(expires_at);
CREATE TABLE IF NOT EXISTS rent_account_limits (
  bucket TEXT PRIMARY KEY,
  hits INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
 );
CREATE INDEX IF NOT EXISTS idx_rent_account_limits_exp ON rent_account_limits(expires_at);
CREATE TABLE IF NOT EXISTS rent_account_orders (
  account_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, order_id)
 );
CREATE INDEX IF NOT EXISTS idx_rent_accounts_legacy ON orders(lower(trim(email)), created_at DESC, id DESC);
