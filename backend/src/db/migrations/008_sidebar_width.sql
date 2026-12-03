-- Per-user sidebar width preference in pixels (nullable = default 288px)

ALTER TABLE users ADD COLUMN sidebar_width INTEGER;
