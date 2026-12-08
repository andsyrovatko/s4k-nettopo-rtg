-- Drop unused secondary index on interface_poll_state that amplified writes on every SNMP poll cycle
DROP INDEX IF EXISTS idx_interface_poll_state_poll_ts;
