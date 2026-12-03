-- Initial schema: core entities, FTS5 trigram index, and WITHOUT ROWID metric tiers

CREATE TABLE users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  username       TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash  TEXT    NOT NULL,
  role           TEXT    NOT NULL CHECK (role IN ('superadmin', 'admin', 'operator')),
  theme          TEXT    NOT NULL DEFAULT 'system' CHECK (theme IN ('light', 'dark', 'system')),
  language       TEXT    NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'ru', 'uk')),
  token_version  INTEGER NOT NULL DEFAULT 1,
  is_active      INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  last_login_at  INTEGER
);

CREATE TABLE hosts (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  hostname               TEXT    NOT NULL,
  group_name             TEXT    NOT NULL,
  source_path            TEXT    NOT NULL UNIQUE,
  ip                     TEXT    NOT NULL,
  snmp_version           INTEGER NOT NULL DEFAULT 2 CHECK (snmp_version IN (1, 2)),
  snmp_community         TEXT    NOT NULL,
  snmp_counter_bits      INTEGER NOT NULL DEFAULT 32 CHECK (snmp_counter_bits IN (32, 64)),
  poll_interval_sec      INTEGER NOT NULL DEFAULT 60 CHECK (poll_interval_sec IN (30, 60)),
  contact_groups         TEXT,
  status                 TEXT    NOT NULL DEFAULT 'UNKNOWN' CHECK (status IN ('UP', 'DOWN', 'UNKNOWN')),
  status_changed_at      INTEGER,
  last_seen_at           INTEGER,
  latency_ms             REAL,
  sys_descr              TEXT,
  sys_uptime_ticks       INTEGER,
  sys_uptime_updated_at  INTEGER,
  last_discovery_at      INTEGER,
  last_poll_at           INTEGER,
  last_poll_error        TEXT,
  is_archived            INTEGER NOT NULL DEFAULT 0,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL
);

CREATE INDEX idx_hosts_active_group ON hosts (is_archived, group_name, hostname);
CREATE INDEX idx_hosts_ip ON hosts (ip);

CREATE TABLE interfaces (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  host_id        INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  if_index       INTEGER NOT NULL,
  if_descr       TEXT,
  if_name        TEXT,
  if_alias       TEXT,
  custom_alias   TEXT,
  if_type        INTEGER,
  speed_bps      INTEGER NOT NULL DEFAULT 0,
  admin_status   INTEGER,
  oper_status    INTEGER,
  is_hidden      INTEGER NOT NULL DEFAULT 0,
  is_stale       INTEGER NOT NULL DEFAULT 0,
  display_order  INTEGER NOT NULL DEFAULT 0,
  updated_at     INTEGER NOT NULL,
  UNIQUE (host_id, if_index)
);

CREATE INDEX idx_interfaces_host_list ON interfaces (host_id, is_hidden, is_stale, display_order, if_index);

CREATE VIRTUAL TABLE interfaces_fts USING fts5(
  if_alias,
  custom_alias,
  if_name,
  if_descr,
  content='interfaces',
  content_rowid='id',
  tokenize='trigram'
);

CREATE TRIGGER interfaces_ai AFTER INSERT ON interfaces BEGIN
  INSERT INTO interfaces_fts(rowid, if_alias, custom_alias, if_name, if_descr)
  VALUES (new.id, new.if_alias, new.custom_alias, new.if_name, new.if_descr);
END;

CREATE TRIGGER interfaces_ad AFTER DELETE ON interfaces BEGIN
  INSERT INTO interfaces_fts(interfaces_fts, rowid, if_alias, custom_alias, if_name, if_descr)
  VALUES ('delete', old.id, old.if_alias, old.custom_alias, old.if_name, old.if_descr);
END;

CREATE TRIGGER interfaces_au AFTER UPDATE OF if_alias, custom_alias, if_name, if_descr ON interfaces BEGIN
  INSERT INTO interfaces_fts(interfaces_fts, rowid, if_alias, custom_alias, if_name, if_descr)
  VALUES ('delete', old.id, old.if_alias, old.custom_alias, old.if_name, old.if_descr);
  INSERT INTO interfaces_fts(rowid, if_alias, custom_alias, if_name, if_descr)
  VALUES (new.id, new.if_alias, new.custom_alias, new.if_name, new.if_descr);
END;

CREATE TABLE interface_poll_state (
  interface_id           INTEGER PRIMARY KEY REFERENCES interfaces(id) ON DELETE CASCADE,
  last_poll_ts_ms        INTEGER NOT NULL,
  last_sys_uptime_ticks  INTEGER,
  last_in_octets         TEXT    NOT NULL,
  last_out_octets        TEXT    NOT NULL,
  last_in_bps            INTEGER NOT NULL DEFAULT 0,
  last_out_bps           INTEGER NOT NULL DEFAULT 0
);

-- Tier 1: Raw 1-minute samples (Retention: 48 hours)
CREATE TABLE metrics_1m (
  interface_id  INTEGER NOT NULL,
  ts            INTEGER NOT NULL,
  in_bps        INTEGER NOT NULL,
  out_bps       INTEGER NOT NULL,
  PRIMARY KEY (interface_id, ts)
) WITHOUT ROWID;

-- Tier 2: 5-minute rollups (Retention: 14 days)
CREATE TABLE metrics_5m (
  interface_id  INTEGER NOT NULL,
  ts            INTEGER NOT NULL,
  in_avg        INTEGER NOT NULL,
  in_max        INTEGER NOT NULL,
  out_avg       INTEGER NOT NULL,
  out_max       INTEGER NOT NULL,
  samples       INTEGER NOT NULL,
  PRIMARY KEY (interface_id, ts)
) WITHOUT ROWID;

-- Tier 3: 30-minute rollups (Retention: 60 days)
CREATE TABLE metrics_30m (
  interface_id  INTEGER NOT NULL,
  ts            INTEGER NOT NULL,
  in_avg        INTEGER NOT NULL,
  in_max        INTEGER NOT NULL,
  out_avg       INTEGER NOT NULL,
  out_max       INTEGER NOT NULL,
  samples       INTEGER NOT NULL,
  PRIMARY KEY (interface_id, ts)
) WITHOUT ROWID;

-- Tier 4: 2-hour rollups (Retention: 400 days)
CREATE TABLE metrics_2h (
  interface_id  INTEGER NOT NULL,
  ts            INTEGER NOT NULL,
  in_avg        INTEGER NOT NULL,
  in_max        INTEGER NOT NULL,
  out_avg       INTEGER NOT NULL,
  out_max       INTEGER NOT NULL,
  samples       INTEGER NOT NULL,
  PRIMARY KEY (interface_id, ts)
) WITHOUT ROWID;

-- Tier 5: 1-day rollups (Retention: 5 years)
CREATE TABLE metrics_1d (
  interface_id  INTEGER NOT NULL,
  ts            INTEGER NOT NULL,
  in_avg        INTEGER NOT NULL,
  in_max        INTEGER NOT NULL,
  out_avg       INTEGER NOT NULL,
  out_max       INTEGER NOT NULL,
  samples       INTEGER NOT NULL,
  PRIMARY KEY (interface_id, ts)
) WITHOUT ROWID;

CREATE TABLE rollup_state (
  tier            TEXT    PRIMARY KEY CHECK (tier IN ('5m', '30m', '2h', '1d')),
  last_bucket_ts  INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
