import type { HostDto, HostStatus, InterfaceDto, StartChartDto } from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../connection.js';

interface JoinedStartChartRow {
  sc_id: number;
  sc_interface_id: number;
  sc_custom_title: string | null;
  sc_sort_order: number;
  sc_created_at: number;

  i_id: number;
  i_host_id: number;
  i_if_index: number;
  i_if_descr: string | null;
  i_if_name: string | null;
  i_if_alias: string | null;
  i_custom_alias: string | null;
  i_if_type: number | null;
  i_speed_bps: number;
  i_admin_status: number | null;
  i_oper_status: number | null;
  i_is_hidden: number;
  i_is_stale: number;
  i_display_order: number;
  i_updated_at: number;

  h_id: number;
  h_hostname: string;
  h_group_name: string;
  h_ip: string;
  h_snmp_version: 1 | 2;
  h_snmp_community: string;
  h_snmp_counter_bits: 32 | 64;
  h_poll_interval_sec: 30 | 60;
  h_status: HostStatus;
  h_status_changed_at: number | null;
  h_last_seen_at: number | null;
  h_latency_ms: number | null;
  h_last_poll_at: number | null;
  h_last_poll_error: string | null;
  h_is_archived: number;
}

function mapStartChartRow(row: JoinedStartChartRow, includeCommunity: boolean): StartChartDto {
  const iface: InterfaceDto = {
    id: row.i_id,
    hostId: row.i_host_id,
    ifIndex: row.i_if_index,
    ifDescr: row.i_if_descr,
    ifName: row.i_if_name,
    ifAlias: row.i_if_alias || null,
    customAlias: null,
    ifType: row.i_if_type,
    speedBps: row.i_speed_bps,
    adminStatus: row.i_admin_status,
    operStatus: row.i_oper_status,
    isHidden: row.i_is_hidden === 1,
    isStale: row.i_is_stale === 1,
    displayOrder: row.i_display_order,
    updatedAt: row.i_updated_at,
  };

  const host: HostDto = {
    id: row.h_id,
    hostname: row.h_hostname,
    groupName: row.h_group_name,
    ip: row.h_ip,
    snmpVersion: row.h_snmp_version,
    snmpCounterBits: row.h_snmp_counter_bits,
    pollIntervalSec: row.h_poll_interval_sec,
    status: row.h_status,
    statusChangedAt: row.h_status_changed_at,
    lastSeenAt: row.h_last_seen_at,
    latencyMs: row.h_latency_ms,
    lastPollAt: row.h_last_poll_at,
    lastPollError: row.h_last_poll_error,
    isArchived: row.h_is_archived === 1,
  };

  if (includeCommunity) {
    host.snmpCommunity = row.h_snmp_community;
  }

  return {
    id: row.sc_id,
    interfaceId: row.sc_interface_id,
    customTitle: row.sc_custom_title,
    sortOrder: row.sc_sort_order,
    createdAt: row.sc_created_at,
    interface: iface,
    host,
  };
}

export function listUserStartCharts(
  db: SqliteDatabase,
  userId: number,
  includeHidden: boolean,
  includeCommunity: boolean,
): StartChartDto[] {
  const hiddenFilter = includeHidden ? '' : 'AND i.is_hidden = 0';
  const rows = db
    .prepare(
      `SELECT
         sc.id AS sc_id, sc.interface_id AS sc_interface_id, sc.custom_title AS sc_custom_title,
         sc.sort_order AS sc_sort_order, sc.created_at AS sc_created_at,
         i.id AS i_id, i.host_id AS i_host_id, i.if_index AS i_if_index, i.if_descr AS i_if_descr,
         i.if_name AS i_if_name, i.if_alias AS i_if_alias, i.custom_alias AS i_custom_alias,
         i.if_type AS i_if_type, i.speed_bps AS i_speed_bps, i.admin_status AS i_admin_status,
         i.oper_status AS i_oper_status, i.is_hidden AS i_is_hidden, i.is_stale AS i_is_stale,
         i.display_order AS i_display_order, i.updated_at AS i_updated_at,
         h.id AS h_id, h.hostname AS h_hostname, h.group_name AS h_group_name, h.ip AS h_ip,
         h.snmp_version AS h_snmp_version, h.snmp_community AS h_snmp_community,
         h.snmp_counter_bits AS h_snmp_counter_bits, h.poll_interval_sec AS h_poll_interval_sec,
         h.status AS h_status, h.status_changed_at AS h_status_changed_at,
         h.last_seen_at AS h_last_seen_at, h.latency_ms AS h_latency_ms,
         h.last_poll_at AS h_last_poll_at, h.last_poll_error AS h_last_poll_error,
         h.is_archived AS h_is_archived
       FROM user_start_charts sc
       JOIN interfaces i ON i.id = sc.interface_id
       JOIN hosts h ON h.id = i.host_id
       WHERE sc.user_id = ? AND h.is_archived = 0 AND i.is_stale = 0 ${hiddenFilter}
       ORDER BY sc.sort_order ASC, sc.id ASC`,
    )
    .all(userId) as JoinedStartChartRow[];

  return rows.map((row) => mapStartChartRow(row, includeCommunity));
}
