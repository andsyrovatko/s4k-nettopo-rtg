import type {
  EmptyHostDto,
  HostDetailDto,
  HostDto,
  HostStatus,
  InterfaceDto,
  PortWithHostDto,
} from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../connection.js';

interface DbHostRow {
  id: number;
  hostname: string;
  group_name: string;
  ip: string;
  snmp_version: 1 | 2;
  snmp_community: string;
  snmp_counter_bits: 32 | 64;
  poll_interval_sec: 30 | 60;
  status: HostStatus;
  status_changed_at: number | null;
  last_seen_at: number | null;
  latency_ms: number | null;
  sys_descr: string | null;
  sys_uptime_ticks: number | null;
  sys_uptime_updated_at: number | null;
  last_discovery_at: number | null;
  last_poll_at: number | null;
  last_poll_error: string | null;
  is_archived: number;
}

interface DbInterfaceRow {
  id: number;
  host_id: number;
  if_index: number;
  if_descr: string | null;
  if_name: string | null;
  if_alias: string | null;
  custom_alias: string | null;
  if_type: number | null;
  speed_bps: number;
  admin_status: number | null;
  oper_status: number | null;
  is_hidden: number;
  is_stale: number;
  display_order: number;
  updated_at: number;
}

function mapHostDto(row: DbHostRow, includeCommunity: boolean): HostDto {
  const dto: HostDto = {
    id: row.id,
    hostname: row.hostname,
    groupName: row.group_name,
    ip: row.ip,
    snmpVersion: row.snmp_version,
    snmpCounterBits: row.snmp_counter_bits,
    pollIntervalSec: row.poll_interval_sec,
    status: row.status,
    statusChangedAt: row.status_changed_at,
    lastSeenAt: row.last_seen_at,
    latencyMs: row.latency_ms,
    lastPollAt: row.last_poll_at,
    lastPollError: row.last_poll_error,
    isArchived: row.is_archived === 1,
  };
  if (includeCommunity) {
    dto.snmpCommunity = row.snmp_community;
  }
  return dto;
}

function mapInterfaceDto(row: DbInterfaceRow): InterfaceDto {
  return {
    id: row.id,
    hostId: row.host_id,
    ifIndex: row.if_index,
    ifDescr: row.if_descr,
    ifName: row.if_name,
    ifAlias: row.if_alias || null,
    customAlias: null,
    ifType: row.if_type,
    speedBps: row.speed_bps,
    adminStatus: row.admin_status,
    operStatus: row.oper_status,
    isHidden: row.is_hidden === 1,
    isStale: row.is_stale === 1,
    displayOrder: row.display_order,
    updatedAt: row.updated_at,
  };
}

export function listActiveHosts(db: SqliteDatabase, includeCommunity: boolean): HostDto[] {
  const rows = db
    .prepare(
      `SELECT id, hostname, group_name, ip, snmp_version, snmp_community, snmp_counter_bits,
              poll_interval_sec, status, status_changed_at, last_seen_at, latency_ms,
              last_poll_at, last_poll_error, is_archived
       FROM hosts
       WHERE is_archived = 0
       ORDER BY group_name ASC, hostname ASC`,
    )
    .all() as DbHostRow[];
  return rows.map((row) => mapHostDto(row, includeCommunity));
}

export function listEmptyUpHosts(db: SqliteDatabase): EmptyHostDto[] {
  const rows = db
    .prepare(
      `SELECT
         h.id,
         h.hostname,
         h.ip,
         h.group_name,
         h.latency_ms,
         h.last_discovery_at,
         h.last_poll_error
       FROM hosts h
       WHERE h.is_archived = 0
         AND h.status = 'UP'
         AND NOT EXISTS (
           SELECT 1
           FROM interfaces i
           WHERE i.host_id = h.id
             AND i.is_hidden = 0
             AND i.is_stale = 0
         )
       ORDER BY h.group_name ASC, h.hostname ASC`,
    )
    .all() as Array<{
    id: number;
    hostname: string;
    ip: string;
    group_name: string;
    latency_ms: number | null;
    last_discovery_at: number | null;
    last_poll_error: string | null;
  }>;

  return rows.map((row) => ({
    id: row.id,
    hostname: row.hostname,
    ip: row.ip,
    groupName: row.group_name,
    pingMs: row.latency_ms,
    lastDiscoveryAt: row.last_discovery_at,
    lastPollError: row.last_poll_error,
  }));
}

export function getHostDetail(
  db: SqliteDatabase,
  hostId: number,
  includeHidden: boolean,
  includeCommunity: boolean,
): HostDetailDto | null {
  const host = db
    .prepare(
      `SELECT id, hostname, group_name, ip, snmp_version, snmp_community, snmp_counter_bits,
              poll_interval_sec, status, status_changed_at, last_seen_at, latency_ms,
              sys_descr, sys_uptime_ticks, sys_uptime_updated_at, last_discovery_at,
              last_poll_at, last_poll_error, is_archived
       FROM hosts
       WHERE id = ? AND is_archived = 0`,
    )
    .get(hostId) as DbHostRow | undefined;

  if (!host) {
    return null;
  }

  const hiddenFilter = includeHidden ? '' : 'AND is_hidden = 0';
  const interfaces = db
    .prepare(
      `SELECT id, host_id, if_index, if_descr, if_name, if_alias, custom_alias, if_type,
              speed_bps, admin_status, oper_status, is_hidden, is_stale, display_order, updated_at
       FROM interfaces
       WHERE host_id = ? AND is_stale = 0 ${hiddenFilter}
       ORDER BY display_order ASC, if_index ASC`,
    )
    .all(hostId) as DbInterfaceRow[];

  return {
    ...mapHostDto(host, includeCommunity),
    sysDescr: host.sys_descr,
    sysUptimeTicks: host.sys_uptime_ticks,
    sysUptimeUpdatedAt: host.sys_uptime_updated_at,
    lastDiscoveryAt: host.last_discovery_at,
    interfaces: interfaces.map(mapInterfaceDto),
  };
}

export function getInterfaceById(db: SqliteDatabase, interfaceId: number): InterfaceDto | null {
  const row = db
    .prepare(
      `SELECT id, host_id, if_index, if_descr, if_name, if_alias, custom_alias, if_type,
              speed_bps, admin_status, oper_status, is_hidden, is_stale, display_order, updated_at
       FROM interfaces WHERE id = ?`,
    )
    .get(interfaceId) as DbInterfaceRow | undefined;
  return row ? mapInterfaceDto(row) : null;
}

export function getPortsByIds(
  db: SqliteDatabase,
  portIds: number[],
  includeHidden: boolean,
  includeCommunity: boolean,
): PortWithHostDto[] {
  if (portIds.length === 0) {
    return [];
  }
  const placeholders = portIds.map(() => '?').join(',');
  const hiddenFilter = includeHidden ? '' : 'AND i.is_hidden = 0';

  type JoinedRow = DbInterfaceRow & {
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
  };

  const rows = db
    .prepare(
      `SELECT
         i.id, i.host_id, i.if_index, i.if_descr, i.if_name, i.if_alias, i.custom_alias, i.if_type,
         i.speed_bps, i.admin_status, i.oper_status, i.is_hidden, i.is_stale, i.display_order, i.updated_at,
         h.id AS h_id, h.hostname AS h_hostname, h.group_name AS h_group_name, h.ip AS h_ip,
         h.snmp_version AS h_snmp_version, h.snmp_community AS h_snmp_community,
         h.snmp_counter_bits AS h_snmp_counter_bits, h.poll_interval_sec AS h_poll_interval_sec,
         h.status AS h_status, h.status_changed_at AS h_status_changed_at,
         h.last_seen_at AS h_last_seen_at, h.latency_ms AS h_latency_ms,
         h.last_poll_at AS h_last_poll_at, h.last_poll_error AS h_last_poll_error,
         h.is_archived AS h_is_archived
       FROM interfaces i
       JOIN hosts h ON h.id = i.host_id
       WHERE i.id IN (${placeholders}) AND h.is_archived = 0 AND i.is_stale = 0 ${hiddenFilter}
       ORDER BY h.hostname ASC, i.display_order ASC, i.if_index ASC`,
    )
    .all(...portIds) as JoinedRow[];

  return rows.map((row) => ({
    interface: mapInterfaceDto(row),
    host: mapHostDto(
      {
        id: row.h_id,
        hostname: row.h_hostname,
        group_name: row.h_group_name,
        ip: row.h_ip,
        snmp_version: row.h_snmp_version,
        snmp_community: row.h_snmp_community,
        snmp_counter_bits: row.h_snmp_counter_bits,
        poll_interval_sec: row.h_poll_interval_sec,
        status: row.h_status,
        status_changed_at: row.h_status_changed_at,
        last_seen_at: row.h_last_seen_at,
        latency_ms: row.h_latency_ms,
        sys_descr: null,
        sys_uptime_ticks: null,
        sys_uptime_updated_at: null,
        last_discovery_at: null,
        last_poll_at: row.h_last_poll_at,
        last_poll_error: row.h_last_poll_error,
        is_archived: row.h_is_archived,
      },
      includeCommunity,
    ),
  }));
}
