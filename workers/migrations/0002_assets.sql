-- Immutable files a page can reference: images, fonts, data, 3D models,
-- media, and scripts. Mirrors the assets table in internal/store/store.go.
-- Each asset is capped at 1,500,000 bytes to stay inside D1's 2,000,000-byte
-- row limit.
CREATE TABLE IF NOT EXISTS assets (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  content_type TEXT NOT NULL,
  data         BLOB NOT NULL,
  sha256       TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_assets_created ON assets(created_at);
CREATE INDEX IF NOT EXISTS idx_assets_expires ON assets(expires_at);
