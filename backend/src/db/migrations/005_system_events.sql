-- System events log for poller collection gaps, slow cycles, and SNMP anomalies

CREATE TABLE system_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type    TEXT    NOT NULL,
  severity      TEXT    NOT NULL CHECK (severity IN ('info', 'warn', 'error')),
  message       TEXT    NOT NULL,
  details_json  TEXT,
  created_at    INTEGER NOT NULL
);

CREATE INDEX idx_system_events_created ON system_events (created_at DESC, id DESC);
