-- Track when an interface became stale for configurable retention auto-purge
ALTER TABLE interfaces ADD COLUMN stale_since INTEGER;

CREATE INDEX IF NOT EXISTS idx_interfaces_stale_since ON interfaces (is_stale, stale_since);

UPDATE interfaces SET stale_since = updated_at WHERE is_stale = 1 AND stale_since IS NULL;
