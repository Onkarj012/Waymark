-- One-time invites that connect a computer. Mirrors the same table in
-- internal/store/store.go. Only a hash of an invite's secret is stored.
CREATE TABLE IF NOT EXISTS invites (
  id           TEXT PRIMARY KEY,
  secret_hash  TEXT NOT NULL UNIQUE,
  device_label TEXT NOT NULL,
  scopes       TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invites_expires ON invites(expires_at);
