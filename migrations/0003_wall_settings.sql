-- Global wall settings (such as realistic wall theme controlled via Admin Panel)
CREATE TABLE IF NOT EXISTS wall_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
