-- Per-user preference to show/hide orange interpolated point markers on 1m charts

ALTER TABLE users ADD COLUMN show_interpolated_points INTEGER NOT NULL DEFAULT 1;
