-- Social & viral features: optional captions on drawings + emoji reactions
ALTER TABLE drawings ADD COLUMN title TEXT;

CREATE TABLE IF NOT EXISTS reactions (
  drawing_id TEXT NOT NULL REFERENCES drawings(id),
  artist_id TEXT NOT NULL REFERENCES artists(id),
  emoji TEXT NOT NULL CHECK (emoji IN ('love', 'fire', 'haha')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (drawing_id, artist_id)
);

CREATE INDEX IF NOT EXISTS idx_reactions_drawing_id ON reactions(drawing_id);
