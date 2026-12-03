-- Per-user UI preferences (grid columns, collapsed sidebar, peaks) and persistent start charts

ALTER TABLE users ADD COLUMN grid_columns INTEGER NOT NULL DEFAULT 2 CHECK (grid_columns IN (1, 2, 3));
ALTER TABLE users ADD COLUMN sidebar_collapsed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN show_peaks INTEGER NOT NULL DEFAULT 1;

CREATE TABLE user_start_charts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  interface_id  INTEGER NOT NULL REFERENCES interfaces(id) ON DELETE CASCADE,
  custom_title  TEXT,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  UNIQUE (user_id, interface_id)
);

CREATE INDEX idx_user_start_charts_user ON user_start_charts (user_id, sort_order, id);
