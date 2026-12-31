-- Owner sign-in with passkeys and one-time owner links. Mirrors the same tables
-- in internal/store/store.go. Only a hash of an owner link is stored.
CREATE TABLE IF NOT EXISTS passkeys (
  id              TEXT PRIMARY KEY,
  credential_id   TEXT NOT NULL UNIQUE,
  public_key      TEXT NOT NULL,
  rp_id           TEXT NOT NULL,
  label           TEXT NOT NULL,
  sign_count      INTEGER NOT NULL DEFAULT 0,
  backup_eligible INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  last_used_at    TEXT
);

CREATE TABLE IF NOT EXISTS passkey_challenges (
  session_id TEXT NOT NULL,
  purpose    TEXT NOT NULL,
  challenge  TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (session_id, purpose)
);
CREATE INDEX IF NOT EXISTS idx_passkey_challenges_expires ON passkey_challenges(expires_at);

CREATE TABLE IF NOT EXISTS owner_links (
  secret_hash TEXT PRIMARY KEY,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_owner_links_expires ON owner_links(expires_at);
