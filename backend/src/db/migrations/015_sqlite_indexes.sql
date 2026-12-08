-- Composite indexes for poller slot scheduling, empty/UP host rediscovery, and non-stale port queries

CREATE INDEX IF NOT EXISTS idx_hosts_poll_schedule
  ON hosts (is_archived, poll_interval_sec, id);

CREATE INDEX IF NOT EXISTS idx_hosts_active_status_discovery
  ON hosts (is_archived, status, last_discovery_at, id);

CREATE INDEX IF NOT EXISTS idx_interfaces_host_stale_order
  ON interfaces (host_id, is_stale, display_order, if_index);

CREATE INDEX IF NOT EXISTS idx_interface_poll_state_poll_ts
  ON interface_poll_state (last_poll_ts_ms, interface_id);
