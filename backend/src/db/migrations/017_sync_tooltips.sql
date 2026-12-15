-- Per-user preference to show hover tooltips on all synchronized charts (0 = active chart only, 1 = all synced charts)

ALTER TABLE users ADD COLUMN sync_tooltips INTEGER NOT NULL DEFAULT 0;
