-- Application-level settings (e.g. live ignored-interface regex patterns)

CREATE TABLE app_settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

INSERT INTO app_settings (key, value, updated_at)
VALUES (
  'ignored_interface_patterns',
  '["^System","^802\\.1","^Null0$","^Loopback","^StackPort","^lo$"]',
  0
);
