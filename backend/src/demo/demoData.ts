import type { HostOutageStatus } from '@nettopo-rtg/shared';
import type { LanguageCode } from '@nettopo-rtg/shared';
import type { AppConfig } from '../config.js';
import type { SqliteDatabase } from '../db/connection.js';
import { hashPassword } from '../auth/password.js';
import { runHourlyRollupsAndMaintenance } from '../worker/rollupEngine.js';

interface DemoInterfaceSpec {
  ifIndex: number;
  ifName: string;
  ifDescr: string;
  ifAlias: string;
  ifType: number;
  speedBps: number;
  baseInRatio: number;
  baseOutRatio: number;
  profile: 'transit' | 'peering' | 'trunk' | 'pon' | 'subscriber' | 'office' | 'cctv';
  pinToStartCharts?: boolean;
  startChartTitle?: string;
}

interface DemoHostSpec {
  hostname: string;
  groupName: string;
  ip: string;
  sysDescr: string;
  latencyBaseMs: number;
  uptimeDays: number;
  hasOutageHistory?: boolean;
  interfaces: DemoInterfaceSpec[];
}

const DEMO_TOPOLOGY: DemoHostSpec[] = [
  {
    hostname: 'core-rtr-01',
    groupName: 'Core',
    ip: '10.0.0.1',
    sysDescr: 'Cisco IOS XR Software (ASR9K), Version 7.5.2, Core Border Router',
    latencyBaseMs: 0.8,
    uptimeDays: 142,
    interfaces: [
      {
        ifIndex: 1,
        ifName: 'TenGigE0/0/0/0',
        ifDescr: 'TenGigE0/0/0/0',
        ifAlias: 'Uplink: Tier-1 Transit [Cogent AS174]',
        ifType: 6,
        speedBps: 10_000_000_000,
        baseInRatio: 0.44,
        baseOutRatio: 0.21,
        profile: 'transit',
        pinToStartCharts: true,
        startChartTitle: 'Core Border — Tier-1 Transit Uplink',
      },
      {
        ifIndex: 2,
        ifName: 'TenGigE0/0/0/1',
        ifDescr: 'TenGigE0/0/0/1',
        ifAlias: 'Peering: IXP Exchange [DE-CIX]',
        ifType: 6,
        speedBps: 10_000_000_000,
        baseInRatio: 0.31,
        baseOutRatio: 0.16,
        profile: 'peering',
      },
      {
        ifIndex: 3,
        ifName: 'TenGigE0/0/0/2',
        ifDescr: 'TenGigE0/0/0/2',
        ifAlias: 'Trunk -> dist-sw-01 (DC North)',
        ifType: 6,
        speedBps: 10_000_000_000,
        baseInRatio: 0.26,
        baseOutRatio: 0.38,
        profile: 'trunk',
      },
      {
        ifIndex: 4,
        ifName: 'TenGigE0/0/0/3',
        ifDescr: 'TenGigE0/0/0/3',
        ifAlias: 'Trunk -> olt-gpon-01 (FTTH Sector A)',
        ifType: 6,
        speedBps: 10_000_000_000,
        baseInRatio: 0.12,
        baseOutRatio: 0.42,
        profile: 'pon',
      },
    ],
  },
  {
    hostname: 'dist-sw-01',
    groupName: 'Distribution',
    ip: '10.0.1.10',
    sysDescr: 'Arista Networks EOS version 4.29.2F running on DCS-7050SX3-48YC8',
    latencyBaseMs: 1.4,
    uptimeDays: 89,
    interfaces: [
      {
        ifIndex: 49,
        ifName: 'Ethernet49/1',
        ifDescr: 'Ethernet49/1',
        ifAlias: 'Uplink -> core-rtr-01 Te0/0/0/2',
        ifType: 6,
        speedBps: 10_000_000_000,
        baseInRatio: 0.38,
        baseOutRatio: 0.26,
        profile: 'trunk',
        pinToStartCharts: true,
        startChartTitle: 'DC North Distribution Uplink',
      },
      {
        ifIndex: 1,
        ifName: 'Ethernet1',
        ifDescr: 'Ethernet1',
        ifAlias: 'Trunk -> acc-sw-01 (Building A)',
        ifType: 6,
        speedBps: 1_000_000_000,
        baseInRatio: 0.24,
        baseOutRatio: 0.48,
        profile: 'office',
      },
      {
        ifIndex: 2,
        ifName: 'Ethernet2',
        ifDescr: 'Ethernet2',
        ifAlias: 'Trunk -> acc-sw-02 (Building B)',
        ifType: 6,
        speedBps: 1_000_000_000,
        baseInRatio: 0.19,
        baseOutRatio: 0.35,
        profile: 'office',
      },
      {
        ifIndex: 10,
        ifName: 'Ethernet10',
        ifDescr: 'Ethernet10',
        ifAlias: 'Server Cluster: Proxmox-HV01',
        ifType: 6,
        speedBps: 1_000_000_000,
        baseInRatio: 0.41,
        baseOutRatio: 0.56,
        profile: 'transit',
      },
    ],
  },
  {
    hostname: 'acc-sw-01',
    groupName: 'Access',
    ip: '10.0.10.21',
    sysDescr: 'D-Link DGS-3120-24SC Gigabit L2 Managed Switch Rev.B1',
    latencyBaseMs: 2.7,
    uptimeDays: 34,
    interfaces: [
      {
        ifIndex: 24,
        ifName: 'eth1/0/24',
        ifDescr: '1:24',
        ifAlias: 'Uplink -> dist-sw-01 Eth1',
        ifType: 6,
        speedBps: 1_000_000_000,
        baseInRatio: 0.48,
        baseOutRatio: 0.24,
        profile: 'office',
      },
      {
        ifIndex: 1,
        ifName: 'eth1/0/1',
        ifDescr: '1:1',
        ifAlias: 'Client: Office-Floor-1 [VLAN 110]',
        ifType: 6,
        speedBps: 1_000_000_000,
        baseInRatio: 0.16,
        baseOutRatio: 0.28,
        profile: 'office',
      },
      {
        ifIndex: 2,
        ifName: 'eth1/0/2',
        ifDescr: '1:2',
        ifAlias: 'Client: VoIP-PBX-Gateway [VLAN 120]',
        ifType: 6,
        speedBps: 1_000_000_000,
        baseInRatio: 0.08,
        baseOutRatio: 0.08,
        profile: 'office',
      },
      {
        ifIndex: 3,
        ifName: 'eth1/0/3',
        ifDescr: '1:3',
        ifAlias: 'CCTV-NVR-Entrance [VLAN 150]',
        ifType: 6,
        speedBps: 100_000_000,
        baseInRatio: 0.62,
        baseOutRatio: 0.06,
        profile: 'cctv',
      },
    ],
  },
  {
    hostname: 'acc-sw-02',
    groupName: 'Access',
    ip: '10.0.10.22',
    sysDescr: 'Huawei Versatile Routing Platform S5720-28X-LI-AC V200R019',
    latencyBaseMs: 3.9,
    uptimeDays: 0.125, // ~3 hours since recent outage recovery
    hasOutageHistory: true,
    interfaces: [
      {
        ifIndex: 25,
        ifName: 'XGigabitEthernet0/0/1',
        ifDescr: 'XGigabitEthernet0/0/1',
        ifAlias: 'Uplink -> dist-sw-01 Eth2',
        ifType: 6,
        speedBps: 1_000_000_000,
        baseInRatio: 0.35,
        baseOutRatio: 0.19,
        profile: 'office',
        pinToStartCharts: true,
        startChartTitle: 'Building B Access Uplink (Outage Demo)',
      },
      {
        ifIndex: 1,
        ifName: 'GigabitEthernet0/0/1',
        ifDescr: 'GigabitEthernet0/0/1',
        ifAlias: 'Client: Coworking-Space-B',
        ifType: 6,
        speedBps: 1_000_000_000,
        baseInRatio: 0.14,
        baseOutRatio: 0.25,
        profile: 'office',
      },
      {
        ifIndex: 2,
        ifName: 'GigabitEthernet0/0/2',
        ifDescr: 'GigabitEthernet0/0/2',
        ifAlias: 'Wi-Fi Controller AP-Pool',
        ifType: 6,
        speedBps: 100_000_000,
        baseInRatio: 0.28,
        baseOutRatio: 0.44,
        profile: 'office',
      },
    ],
  },
  {
    hostname: 'olt-gpon-01',
    groupName: 'OLT',
    ip: '10.0.20.1',
    sysDescr: 'ZTE ZXA10 C320 GPON OLT V2.1.0',
    latencyBaseMs: 1.9,
    uptimeDays: 210,
    interfaces: [
      {
        ifIndex: 100,
        ifName: 'xgei_1/3/1',
        ifDescr: 'xgei_1/3/1',
        ifAlias: 'Uplink -> core-rtr-01 Te0/0/0/3',
        ifType: 6,
        speedBps: 10_000_000_000,
        baseInRatio: 0.42,
        baseOutRatio: 0.12,
        profile: 'pon',
        pinToStartCharts: true,
        startChartTitle: 'GPON OLT Sector A — Aggregate Uplink',
      },
      {
        ifIndex: 101,
        ifName: 'gpon-olt_1/1/1',
        ifDescr: 'gpon-olt_1/1/1',
        ifAlias: 'PON Port 1/1/1 - Residential District North (48 ONUs)',
        ifType: 250,
        speedBps: 2_500_000_000,
        baseInRatio: 0.18,
        baseOutRatio: 0.54,
        profile: 'pon',
      },
      {
        ifIndex: 102,
        ifName: 'gpon-olt_1/1/2',
        ifDescr: 'gpon-olt_1/1/2',
        ifAlias: 'PON Port 1/1/2 - Residential District South (52 ONUs)',
        ifType: 250,
        speedBps: 2_500_000_000,
        baseInRatio: 0.15,
        baseOutRatio: 0.49,
        profile: 'pon',
      },
      {
        ifIndex: 1001,
        ifName: 'gpon-onu_1/1/1:1',
        ifDescr: 'gpon-onu_1/1/1:1',
        ifAlias: 'Subscriber: Main St 14, Apt 42 [FTTH-1G]',
        ifType: 250,
        speedBps: 1_000_000_000,
        baseInRatio: 0.04,
        baseOutRatio: 0.18,
        profile: 'subscriber',
      },
      {
        ifIndex: 1002,
        ifName: 'gpon-onu_1/1/1:2',
        ifDescr: 'gpon-onu_1/1/1:2',
        ifAlias: 'Subscriber: Oak Ave 8, Business Fiber',
        ifType: 250,
        speedBps: 1_000_000_000,
        baseInRatio: 0.09,
        baseOutRatio: 0.22,
        profile: 'office',
      },
    ],
  },
];

interface OutageWindow {
  status: HostOutageStatus;
  from: number;
  to: number;
}

function pseudoNoise(seed: number, ts: number): number {
  const x = Math.sin(seed * 12.9898 + ts * 0.01731) * 43758.5453;
  return x - Math.floor(x);
}

export interface SyntheticSample {
  inAvg: number;
  inMax: number;
  outAvg: number;
  outMax: number;
}

export function computeSyntheticSample(
  spec: Pick<DemoInterfaceSpec, 'speedBps' | 'baseInRatio' | 'baseOutRatio' | 'profile'>,
  interfaceSeed: number,
  tsSec: number,
): SyntheticSample {
  const daySec = ((tsSec % 86400) + 86400) % 86400;
  const hour = daySec / 3600;

  let diurnal: number;
  switch (spec.profile) {
    case 'cctv':
      // Constant bitrate video streams with slight motion fluctuation
      diurnal = 0.92 + 0.08 * Math.sin((hour / 24) * Math.PI * 2);
      break;
    case 'office': {
      // Peaks during business hours (09:00 - 18:00), quiet at night
      const workWave = Math.exp(-Math.pow((hour - 13.5) / 4.2, 2));
      diurnal = 0.18 + 0.85 * workWave;
      break;
    }
    case 'pon':
    case 'subscriber': {
      // Residential evening prime time peak (19:00 - 23:00)
      const eveningPeak = Math.exp(-Math.pow((hour - 20.5) / 3.8, 2));
      const dayBase = 0.25 + 0.22 * Math.exp(-Math.pow((hour - 13) / 5, 2));
      diurnal = dayBase + 0.72 * eveningPeak;
      break;
    }
    case 'peering':
    case 'transit':
    case 'trunk':
    default: {
      // Blended ISP traffic: morning ramp + evening peak
      const morning = 0.35 * Math.exp(-Math.pow((hour - 12.5) / 4.5, 2));
      const evening = 0.65 * Math.exp(-Math.pow((hour - 20.0) / 4.2, 2));
      diurnal = 0.28 + morning + evening;
      break;
    }
  }

  const ripple = 0.09 * Math.sin(tsSec / 420 + interfaceSeed * 0.7) +
    0.05 * Math.cos(tsSec / 137 + interfaceSeed * 1.9);
  const n1 = pseudoNoise(interfaceSeed, tsSec);
  const n2 = pseudoNoise(interfaceSeed + 97, tsSec);

  // Occasional micro-burst spikes (~4% of intervals)
  const spikeMultiplier = n1 > 0.96 ? 1.38 + (n1 - 0.96) * 8 : 1.0;

  const maxBps = spec.speedBps * 0.95;
  const inFactor = Math.max(0.03, diurnal + ripple + (n1 - 0.5) * 0.14);
  const outFactor = Math.max(0.03, diurnal + ripple * 0.8 + (n2 - 0.5) * 0.14);

  const inAvg = Math.min(maxBps, Math.round(spec.speedBps * spec.baseInRatio * inFactor));
  const outAvg = Math.min(maxBps, Math.round(spec.speedBps * spec.baseOutRatio * outFactor));

  const inMax = Math.min(
    maxBps,
    Math.round(inAvg * (1.06 + n2 * 0.16) * spikeMultiplier),
  );
  const outMax = Math.min(
    maxBps,
    Math.round(outAvg * (1.05 + n1 * 0.15) * (n2 > 0.965 ? 1.35 : 1.0)),
  );

  return { inAvg, inMax: Math.max(inAvg, inMax), outAvg, outMax: Math.max(outAvg, outMax) };
}

function getDemoSpecLookup(): Map<string, DemoInterfaceSpec> {
  const map = new Map<string, DemoInterfaceSpec>();
  for (const host of DEMO_TOPOLOGY) {
    for (const iface of host.interfaces) {
      map.set(`${host.hostname}:${iface.ifIndex}`, iface);
    }
  }
  return map;
}

const DEMO_SPEC_BY_KEY = getDemoSpecLookup();

function inferSpecFromRow(row: {
  hostname: string;
  if_index: number;
  speed_bps: number;
}): Pick<DemoInterfaceSpec, 'speedBps' | 'baseInRatio' | 'baseOutRatio' | 'profile'> {
  const known = DEMO_SPEC_BY_KEY.get(`${row.hostname}:${row.if_index}`);
  if (known) {
    return known;
  }
  return {
    speedBps: row.speed_bps > 0 ? row.speed_bps : 1_000_000_000,
    baseInRatio: 0.25,
    baseOutRatio: 0.18,
    profile: 'trunk',
  };
}

async function upsertDemoUser(
  db: SqliteDatabase,
  opts: {
    username: 'superadmin' | 'viewer';
    fullName: string;
    password: string;
    role: 'superadmin' | 'operator';
    startChartsLocked: 0 | 1;
    defaultLanguage: LanguageCode;
  },
  nowSec: number,
): Promise<void> {
  const passwordHash = await hashPassword(opts.password);
  const existing = db
    .prepare('SELECT id FROM users WHERE LOWER(username) = ?')
    .get(opts.username) as { id: number } | undefined;

  if (existing) {
    db.prepare(
      `UPDATE users
       SET username = ?,
           full_name = ?,
           password_hash = ?,
           role = ?,
           can_change_password = 0,
           start_charts_locked = ?,
           full_name_locked = 1,
           is_active = 1,
           failed_login_attempts = 0,
           last_failed_login_at = NULL,
           locked_until = NULL,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      opts.username,
      opts.fullName,
      passwordHash,
      opts.role,
      opts.startChartsLocked,
      nowSec,
      existing.id,
    );
    return;
  }

  db.prepare(
    `INSERT INTO users (
      username, full_name, password_hash, role, theme, language,
      can_change_password, start_charts_locked, full_name_locked,
      token_version, is_active, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'system', ?, 0, ?, 1, 1, 1, ?, ?)`,
  ).run(
    opts.username,
    opts.fullName,
    passwordHash,
    opts.role,
    opts.defaultLanguage,
    opts.startChartsLocked,
    nowSec,
    nowSec,
  );
}

async function ensureDemoUsers(
  db: SqliteDatabase,
  config: AppConfig,
  nowSec: number,
): Promise<void> {
  if (!config.demoMode) {
    return;
  }

  await upsertDemoUser(
    db,
    {
      username: 'superadmin',
      fullName: 'Demo SuperAdmin',
      password: 'superadmin',
      role: 'superadmin',
      startChartsLocked: 0,
      defaultLanguage: config.defaultLanguage,
    },
    nowSec,
  );

  await upsertDemoUser(
    db,
    {
      username: 'viewer',
      fullName: 'Demo Viewer',
      password: 'viewer',
      role: 'operator',
      startChartsLocked: 1,
      defaultLanguage: config.defaultLanguage,
    },
    nowSec,
  );
}

function seedDemoStartChartsForUsers(
  db: SqliteDatabase,
  candidates: Array<{ interfaceId: number; title: string }>,
  nowSec: number,
): void {
  if (candidates.length === 0) return;

  const demoUsers = db
    .prepare("SELECT id FROM users WHERE LOWER(username) IN ('superadmin', 'viewer')")
    .all() as Array<{ id: number }>;

  const countStmt = db.prepare('SELECT COUNT(*) AS count FROM user_start_charts WHERE user_id = ?');
  const insertStartStmt = db.prepare(`
    INSERT OR IGNORE INTO user_start_charts (user_id, interface_id, custom_title, sort_order, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);

  for (const userRow of demoUsers) {
    const existing = countStmt.get(userRow.id) as { count: number };
    if (existing.count === 0) {
      candidates.forEach((item, order) => {
        insertStartStmt.run(userRow.id, item.interfaceId, item.title, order, nowSec);
      });
    }
  }
}

export async function seedDemoDataIfEmpty(
  db: SqliteDatabase,
  config: AppConfig,
): Promise<{ seeded: boolean; hostsCount: number; interfacesCount: number }> {
  if (!config.demoMode) {
    return { seeded: false, hostsCount: 0, interfacesCount: 0 };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  await ensureDemoUsers(db, config, nowSec);

  const existingHosts = db.prepare('SELECT COUNT(*) AS count FROM hosts').get() as { count: number };
  if (existingHosts.count > 0) {
    const existingCandidates: Array<{ interfaceId: number; title: string }> = [];
    for (const hostSpec of DEMO_TOPOLOGY) {
      for (const ifSpec of hostSpec.interfaces) {
        if (!ifSpec.pinToStartCharts) continue;
        const row = db
          .prepare(
            `SELECT i.id AS interface_id
             FROM interfaces i
             JOIN hosts h ON h.id = i.host_id
             WHERE h.hostname = ? AND i.if_index = ?
             LIMIT 1`,
          )
          .get(hostSpec.hostname, ifSpec.ifIndex) as { interface_id: number } | undefined;
        if (row) {
          existingCandidates.push({
            interfaceId: row.interface_id,
            title: ifSpec.startChartTitle ?? `${hostSpec.hostname} · ${ifSpec.ifName}`,
          });
        }
      }
    }
    seedDemoStartChartsForUsers(db, existingCandidates, nowSec);
    return { seeded: false, hostsCount: existingHosts.count, interfacesCount: 0 };
  }

  const nowAligned = Math.floor(nowSec / 60) * 60;

  const outageWindows: OutageWindow[] = [
    {
      status: 'snmp_down',
      from: nowAligned - 7 * 3600 - 10 * 60,
      to: nowAligned - 7 * 3600,
    },
    {
      status: 'host_down',
      from: nowAligned - 3 * 3600 - 18 * 60,
      to: nowAligned - 3 * 3600,
    },
  ];

  const isInsideOutage = (ts: number): boolean =>
    outageWindows.some((w) => ts >= w.from && ts < w.to);

  let hostsCount = 0;
  let interfacesCount = 0;

  const insertHostStmt = db.prepare(`
    INSERT INTO hosts (
      hostname, group_name, source_path, ip, snmp_version, snmp_community,
      snmp_counter_bits, poll_interval_sec, status, status_changed_at,
      last_seen_at, latency_ms, sys_descr, sys_uptime_ticks, sys_uptime_updated_at,
      last_discovery_at, last_poll_at, last_poll_error, is_archived, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 2, 'public', 64, 60, 'UP', ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
  `);

  const insertIfStmt = db.prepare(`
    INSERT INTO interfaces (
      host_id, if_index, if_descr, if_name, if_alias, custom_alias,
      if_type, speed_bps, admin_status, oper_status, is_hidden, is_stale,
      display_order, updated_at
    ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1, 1, 0, 0, ?, ?)
  `);

  const insertPollStateStmt = db.prepare(`
    INSERT INTO interface_poll_state (
      interface_id, last_poll_ts_ms, last_sys_uptime_ticks,
      last_in_octets, last_out_octets, last_in_bps, last_out_bps
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const insert1mStmt = db.prepare(`
    INSERT INTO metrics_1m (interface_id, ts, in_bps, out_bps)
    VALUES (?, ?, ?, ?)
  `);

  const insert5mStmt = db.prepare(`
    INSERT INTO metrics_5m (interface_id, ts, in_avg, in_max, out_avg, out_max, samples)
    VALUES (?, ?, ?, ?, ?, ?, 5)
  `);

  const insert30mStmt = db.prepare(`
    INSERT INTO metrics_30m (interface_id, ts, in_avg, in_max, out_avg, out_max, samples)
    VALUES (?, ?, ?, ?, ?, ?, 30)
  `);

  const insert2hStmt = db.prepare(`
    INSERT INTO metrics_2h (interface_id, ts, in_avg, in_max, out_avg, out_max, samples)
    VALUES (?, ?, ?, ?, ?, ?, 120)
  `);

  const insertSpanStmt = db.prepare(`
    INSERT INTO host_status_spans (host_id, status, started_at, ended_at)
    VALUES (?, ?, ?, ?)
  `);

  const insertEventStmt = db.prepare(`
    INSERT INTO system_events (event_type, severity, message, details_json, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);

  const startChartCandidates: Array<{ interfaceId: number; title: string }> = [];
  let outageHostId: number | null = null;

  const tx = db.transaction(() => {
    const from1m = nowAligned - 24 * 3600;
    const from5m = Math.floor((nowAligned - 7 * 86400) / 300) * 300;
    const to5m = Math.floor(from1m / 300) * 300;
    const from30m = Math.floor((nowAligned - 30 * 86400) / 1800) * 1800;
    const to30m = Math.floor(from5m / 1800) * 1800;
    const from2h = Math.floor((nowAligned - 90 * 86400) / 7200) * 7200;
    const to2h = Math.floor(from30m / 7200) * 7200;

    for (const hostSpec of DEMO_TOPOLOGY) {
      const uptimeTicks = Math.round(hostSpec.uptimeDays * 86400 * 100);
      const statusChangedAt = hostSpec.hasOutageHistory
        ? outageWindows[1]!.to
        : nowSec - Math.round(hostSpec.uptimeDays * 86400);

      const hostInfo = insertHostStmt.run(
        hostSpec.hostname,
        hostSpec.groupName,
        `demo://${hostSpec.groupName}/${hostSpec.hostname}`,
        hostSpec.ip,
        statusChangedAt,
        nowSec,
        hostSpec.latencyBaseMs,
        hostSpec.sysDescr,
        uptimeTicks,
        nowSec,
        nowSec - 3600,
        nowSec,
        nowSec - 90 * 86400,
        nowSec,
      );
      const hostId = Number(hostInfo.lastInsertRowid);
      hostsCount += 1;

      if (hostSpec.hasOutageHistory) {
        outageHostId = hostId;
        for (const w of outageWindows) {
          insertSpanStmt.run(hostId, w.status, w.from, w.to);
        }
      }

      hostSpec.interfaces.forEach((ifSpec, idx) => {
        const ifInfo = insertIfStmt.run(
          hostId,
          ifSpec.ifIndex,
          ifSpec.ifDescr,
          ifSpec.ifName,
          ifSpec.ifAlias,
          ifSpec.ifType,
          ifSpec.speedBps,
          idx,
          nowSec,
        );
        const interfaceId = Number(ifInfo.lastInsertRowid);
        interfacesCount += 1;

        if (ifSpec.pinToStartCharts) {
          startChartCandidates.push({
            interfaceId,
            title: ifSpec.startChartTitle ?? `${hostSpec.hostname} · ${ifSpec.ifName}`,
          });
        }

        const seed = hostId * 131 + ifSpec.ifIndex * 17 + idx;

        // 1m raw series (last 24h)
        let latestSample: SyntheticSample = { inAvg: 0, inMax: 0, outAvg: 0, outMax: 0 };
        for (let ts = from1m; ts <= nowAligned; ts += 60) {
          if (hostSpec.hasOutageHistory && isInsideOutage(ts)) {
            continue;
          }
          const sample = computeSyntheticSample(ifSpec, seed, ts);
          insert1mStmt.run(interfaceId, ts, sample.inAvg, sample.outAvg);
          latestSample = sample;
        }

        // 5m historical series (7d .. 24h ago)
        for (let ts = from5m; ts < to5m; ts += 300) {
          const sample = computeSyntheticSample(ifSpec, seed, ts);
          insert5mStmt.run(interfaceId, ts, sample.inAvg, sample.inMax, sample.outAvg, sample.outMax);
        }

        // 30m historical series (30d .. 7d ago)
        for (let ts = from30m; ts < to30m; ts += 1800) {
          const sample = computeSyntheticSample(ifSpec, seed, ts);
          insert30mStmt.run(interfaceId, ts, sample.inAvg, sample.inMax, sample.outAvg, sample.outMax);
        }

        // 2h historical series (90d .. 30d ago)
        for (let ts = from2h; ts < to2h; ts += 7200) {
          const sample = computeSyntheticSample(ifSpec, seed, ts);
          insert2hStmt.run(interfaceId, ts, sample.inAvg, sample.inMax, sample.outAvg, sample.outMax);
        }

        // Initial interface_poll_state for MRTG "Current" legend & smooth live progression
        const initialInOctets = BigInt(Math.round(latestSample.inAvg / 8) * 3600 + interfaceId * 1_000_000);
        const initialOutOctets = BigInt(Math.round(latestSample.outAvg / 8) * 3600 + interfaceId * 1_000_000);
        insertPollStateStmt.run(
          interfaceId,
          nowAligned * 1000,
          uptimeTicks,
          initialInOctets.toString(),
          initialOutOctets.toString(),
          latestSample.inAvg,
          latestSample.outAvg,
        );
      });
    }

    // Seed Start Charts for demo SuperAdmin and Viewer accounts
    seedDemoStartChartsForUsers(db, startChartCandidates, nowSec);

    // Seed realistic system events
    insertEventStmt.run(
      'demo_seed',
      'info',
      'Demo mode initialized with synthetic network topology (5 hosts, 20 interfaces)',
      JSON.stringify({ hostsCount, interfacesCount }),
      nowSec - 120,
    );
    if (outageHostId !== null) {
      insertEventStmt.run(
        'host_recovered',
        'info',
        'Host acc-sw-02 (10.0.10.22) recovered after 18m ICMP outage',
        JSON.stringify({ hostId: outageHostId, durationSec: 1080 }),
        outageWindows[1]!.to,
      );
      insertEventStmt.run(
        'host_down',
        'error',
        'Host acc-sw-02 (10.0.10.22) unreachable via ICMP',
        JSON.stringify({ hostId: outageHostId }),
        outageWindows[1]!.from,
      );
      insertEventStmt.run(
        'snmp_recovered',
        'warn',
        'SNMP polling recovered for acc-sw-02 (10.0.10.22) after 10m timeout',
        JSON.stringify({ hostId: outageHostId, durationSec: 600 }),
        outageWindows[0]!.to,
      );
    }
  });

  tx();

  // Cascade rollups from the seeded 1m/5m/30m/2h tiers so 5m/30m/2h/1d and rollup_state are aligned
  runHourlyRollupsAndMaintenance(db, nowSec);

  return { seeded: true, hostsCount, interfacesCount };
}

export interface DemoPollTickResult {
  hostsPolled: number;
  interfacesPolled: number;
  pingDurationMs: number;
  snmpDurationMs: number;
}

export function runDemoPollTick(
  db: SqliteDatabase,
  nowSec: number = Math.floor(Date.now() / 1000),
): DemoPollTickResult {
  const nominalMinuteTs = Math.floor(nowSec / 60) * 60;
  const nowMs = nowSec * 1000;

  const hosts = db
    .prepare(
      `SELECT id, hostname, latency_ms, sys_uptime_ticks
       FROM hosts
       WHERE is_archived = 0`,
    )
    .all() as Array<{
    id: number;
    hostname: string;
    latency_ms: number | null;
    sys_uptime_ticks: number | null;
  }>;

  const interfaces = db
    .prepare(
      `SELECT i.id, i.host_id, i.if_index, i.speed_bps, h.hostname,
              p.last_in_octets, p.last_out_octets
       FROM interfaces i
       JOIN hosts h ON h.id = i.host_id
       LEFT JOIN interface_poll_state p ON p.interface_id = i.id
       WHERE h.is_archived = 0 AND i.is_hidden = 0 AND i.is_stale = 0`,
    )
    .all() as Array<{
    id: number;
    host_id: number;
    if_index: number;
    speed_bps: number;
    hostname: string;
    last_in_octets: string | null;
    last_out_octets: string | null;
  }>;

  const upsert1mStmt = db.prepare(`
    INSERT INTO metrics_1m (interface_id, ts, in_bps, out_bps)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(interface_id, ts) DO UPDATE SET
      in_bps = excluded.in_bps,
      out_bps = excluded.out_bps
  `);

  const upsertPollStateStmt = db.prepare(`
    INSERT INTO interface_poll_state (
      interface_id, last_poll_ts_ms, last_sys_uptime_ticks,
      last_in_octets, last_out_octets, last_in_bps, last_out_bps
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(interface_id) DO UPDATE SET
      last_poll_ts_ms = excluded.last_poll_ts_ms,
      last_sys_uptime_ticks = excluded.last_sys_uptime_ticks,
      last_in_octets = excluded.last_in_octets,
      last_out_octets = excluded.last_out_octets,
      last_in_bps = excluded.last_in_bps,
      last_out_bps = excluded.last_out_bps
  `);

  const updateHostStmt = db.prepare(`
    UPDATE hosts
    SET status = 'UP',
        last_seen_at = ?,
        last_poll_at = ?,
        last_poll_error = NULL,
        latency_ms = ?,
        sys_uptime_ticks = ?,
        sys_uptime_updated_at = ?,
        updated_at = ?
    WHERE id = ?
  `);

  const hostUptimeMap = new Map<number, number>();

  const tx = db.transaction(() => {
    for (const host of hosts) {
      const baseLatency = host.latency_ms ?? 1.5;
      const jitter = (pseudoNoise(host.id * 31, nominalMinuteTs) - 0.5) * 0.4;
      const nextLatency = Math.max(0.3, Math.round((baseLatency + jitter) * 100) / 100);
      const nextUptime = (host.sys_uptime_ticks ?? 8640000) + 6000;
      hostUptimeMap.set(host.id, nextUptime);

      updateHostStmt.run(nowSec, nowSec, nextLatency, nextUptime, nowSec, nowSec, host.id);
    }

    for (const iface of interfaces) {
      const spec = inferSpecFromRow(iface);
      const seed = iface.host_id * 131 + iface.if_index * 17;
      const sample = computeSyntheticSample(spec, seed, nominalMinuteTs);

      upsert1mStmt.run(iface.id, nominalMinuteTs, sample.inAvg, sample.outAvg);

      const prevIn = iface.last_in_octets ? BigInt(iface.last_in_octets) : 0n;
      const prevOut = iface.last_out_octets ? BigInt(iface.last_out_octets) : 0n;
      const deltaIn = BigInt(Math.round((sample.inAvg / 8) * 60));
      const deltaOut = BigInt(Math.round((sample.outAvg / 8) * 60));

      upsertPollStateStmt.run(
        iface.id,
        nowMs,
        hostUptimeMap.get(iface.host_id) ?? null,
        (prevIn + deltaIn).toString(),
        (prevOut + deltaOut).toString(),
        sample.inAvg,
        sample.outAvg,
      );
    }
  });

  tx();

  return {
    hostsPolled: hosts.length,
    interfacesPolled: interfaces.length,
    pingDurationMs: 12,
    snmpDurationMs: 38,
  };
}
