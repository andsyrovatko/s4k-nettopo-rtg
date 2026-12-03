-- Host-level outage intervals for Host DOWN (no ping) and SNMP No Data (ping UP, SNMP failed)

CREATE TABLE host_status_spans (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id     INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  status      TEXT    NOT NULL CHECK (status IN ('host_down', 'snmp_down')),
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER
);

CREATE INDEX idx_host_status_spans_lookup
  ON host_status_spans (host_id, started_at, ended_at);

CREATE INDEX idx_host_status_spans_open
  ON host_status_spans (host_id, ended_at) WHERE ended_at IS NULL;
