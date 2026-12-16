-- Ekta Deyal (একটা দেয়াল) — Cloudflare D1 SQLite Schema

CREATE TABLE IF NOT EXISTS artists (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  recovery_code_hash TEXT UNIQUE NOT NULL,
  token_hash TEXT NOT NULL,
  last_drew_date TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tiles (
  x INTEGER NOT NULL,
  y INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('empty', 'locked', 'filled')),
  locked_by TEXT REFERENCES artists(id),
  lock_expires_at TEXT,
  PRIMARY KEY (x, y)
);

CREATE TABLE IF NOT EXISTS drawings (
  id TEXT PRIMARY KEY,
  tile_x INTEGER NOT NULL,
  tile_y INTEGER NOT NULL,
  artist_id TEXT NOT NULL REFERENCES artists(id),
  image_url TEXT NOT NULL,
  is_hidden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (tile_x, tile_y)
);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  drawing_id TEXT NOT NULL REFERENCES drawings(id),
  reporter_id TEXT NOT NULL REFERENCES artists(id),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (drawing_id, reporter_id)
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS restore_attempts (
  id TEXT PRIMARY KEY,
  client_key TEXT NOT NULL,
  success INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tiles_status ON tiles(status);
CREATE INDEX IF NOT EXISTS idx_drawings_artist_id ON drawings(artist_id);
CREATE INDEX IF NOT EXISTS idx_drawings_created_at ON drawings(created_at);
CREATE INDEX IF NOT EXISTS idx_reports_drawing_id ON reports(drawing_id);
