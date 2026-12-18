-- Comments on filled drawings
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  drawing_id TEXT NOT NULL REFERENCES drawings(id),
  artist_id TEXT NOT NULL REFERENCES artists(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_comments_drawing_id ON comments(drawing_id, created_at);
