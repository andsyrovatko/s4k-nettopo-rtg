import '../testEnv.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import snmp from 'net-snmp';
import { closeDb, openDatabase } from '../db/connection.js';
import { runMigrations } from '../db/migrate.js';
import { syncHostConfigs } from './configSync.js';
import { parseFpingStderr, runIcmpCheck } from './icmpChecker.js';
import {
  normalizeInterfaceName,
  resolveInterfaceAlias,
  shouldAutoHideInterface,
} from './snmpDiscovery.js';
import {
  computeRateBps,
  GETBULK_MAX_REPETITIONS,
  HOST_POLL_TIMEOUT_MS,
  isSysUptimeReboot,
  LARGE_OLT_HOST_POLL_TIMEOUT_MS,
  MAX_OIDS_PER_PDU,
  resolveHostPollTimeoutMs,
  SLOT_WATCHDOG_TIMEOUT_MS,
  SMALL_BATCH_OIDS_PER_PDU,
  SNMP_POLL_RETRIES,
  SNMP_POLL_TIMEOUT_MS,
  snmpSubtree,
} from './snmpUtils.js';
import {
  DEFAULT_PRUNE_BATCH_SIZE,
  DEFAULT_PRUNE_PAUSE_MS,
  purgeStaleInterfaces,
  purgeStaleInterfacesAsync,
  runHourlyRollupsAndMaintenance,
  runHourlyRollupsAndMaintenanceAsync,
  runRollup5m,
  runRollup5mDetailedAsync,
  WAL_CHECKPOINT_BATCH_INTERVAL,
} from './rollupEngine.js';
import {
  computeNextPollSlot,
  getWalFileSizeBytes,
  POLL_SLOT_STEP_MS,
  PollerScheduler,
  REDISCOVERY_CONCURRENCY,
  runManagedWalCheckpoint,
  SnmpSuccessTracker,
} from './scheduler.js';
import { PollWriteBuffer } from './writeBuffer.js';
import {
  chunkArray,
  clearHostSnmpCapabilities,
  computeOnuBackfillBucketTs,
  getHostSnmpBackoffState,
  getHostSnmpCapabilities,
  isBackgroundOnuWalkInFlight,
  isVirtualOnuInterface,
  MAX_ONU_BACKFILL_BUCKETS,
  pollSingleHost,
  resetHostSnmpBackoff,
  resolvePollBucketTs,
  runSnmpPoll,
  type PollHostRow,
  type PollInterfaceRow,
  type SnmpPollTransportFactory,
} from './snmpPoller.js';

async function runWorkerVerification(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-rtg-worker-verify-'));
  const dbPath = path.join(tempDir, 'verify.sqlite');
  const hostsDir = path.join(tempDir, 'hosts');
  fs.mkdirSync(hostsDir, { recursive: true });

  const db = openDatabase(dbPath);
  try {
    runMigrations(db);

    // 1. Mount safety guard: 0 *_switches directories
    const guardResult = syncHostConfigs(db, hostsDir);
    assert.equal(guardResult.aborted, true, 'Config sync must abort when 0 *_switches dirs exist');

    // 2. Host config parsing & DISABLE_INTERFACE_INFO_VIA_SNMP filtering
    const corpDir = path.join(hostsDir, 'corporate_switches');
    const studDir = path.join(hostsDir, 'studnet_switches');
    fs.mkdirSync(corpDir, { recursive: true });
    fs.mkdirSync(studDir, { recursive: true });

    fs.writeFileSync(
      path.join(corpDir, 'sw-disabled'),
      [
        'HOST_IP=192.0.2.10',
        'HOST_SNMP_COMMUNITY=publicro',
        'DISABLE_INTERFACE_INFO_VIA_SNMP=YES',
      ].join('\n'),
    );

    fs.writeFileSync(
      path.join(corpDir, 'sw-enabled-no'),
      [
        'HOST_IP=192.0.2.11',
        'HOST_CONFIG_DOWNLOAD_USERNAME=admin',
        'HOST_CONFIG_DOWNLOAD_PASSWORD=secret',
        'HOST_SNMP_COMMUNITY=publicro',
        'HOST_SNMP_COUNTER_BITS=64',
        'HOST_SNMP_VERSION=2',
        'DISABLE_INTERFACE_INFO_VIA_SNMP=no',
      ].join('\n'),
    );

    fs.writeFileSync(
      path.join(studDir, 'sw-missing-flag'),
      [
        'HOST_IP=192.0.2.12',
        'HOST_SNMP_COMMUNITY=studro',
        'HOST_SNMP_COUNTER_BITS=32',
        'HOST_SNMP_VERSION=1',
      ].join('\n'),
    );

    const sync1 = syncHostConfigs(db, hostsDir);
    assert.equal(sync1.aborted, false);
    assert.equal(sync1.included, 2);
    assert.equal(sync1.skippedDisabled, 1);
    assert.equal(sync1.newlyActivatedHostIds.length, 2);

    const activeHosts = db
      .prepare('SELECT hostname, group_name, snmp_counter_bits, is_archived FROM hosts ORDER BY hostname')
      .all() as Array<{
        hostname: string;
        group_name: string;
        snmp_counter_bits: number;
        is_archived: number;
      }>;
    assert.equal(activeHosts.length, 2, 'Disabled host must not be inserted');
    assert.equal(activeHosts[0]?.hostname, 'sw-enabled-no');
    assert.equal(activeHosts[0]?.snmp_counter_bits, 64);
    assert.equal(activeHosts[1]?.hostname, 'sw-missing-flag');
    assert.equal(activeHosts[1]?.group_name, 'studnet');

    // Flip sw-enabled-no to DISABLE_INTERFACE_INFO_VIA_SNMP=yes -> should archive
    fs.writeFileSync(
      path.join(corpDir, 'sw-enabled-no'),
      ['HOST_IP=192.0.2.11', 'HOST_SNMP_COMMUNITY=publicro', 'DISABLE_INTERFACE_INFO_VIA_SNMP=yes'].join(
        '\n',
      ),
    );
    const sync2 = syncHostConfigs(db, hostsDir);
    assert.equal(sync2.archived, 1);
    const archivedRow = db
      .prepare('SELECT is_archived FROM hosts WHERE hostname = ?')
      .get('sw-enabled-no') as { is_archived: number };
    assert.equal(archivedRow.is_archived, 1);

    // 3. fping stderr parser
    const pingMap = parseFpingStderr(
      [
        '192.0.2.11 : xmt/rcv/%loss = 1/1/0%, min/avg/max = 1.42/1.42/1.42',
        '192.0.2.12 : xmt/rcv/%loss = 1/0/100%',
      ].join('\n'),
    );
    assert.equal(pingMap.get('192.0.2.11')?.up, true);
    assert.equal(pingMap.get('192.0.2.11')?.latencyMs, 1.42);
    assert.equal(pingMap.get('192.0.2.12')?.up, false);
    assert.equal(pingMap.get('192.0.2.12')?.latencyMs, null);

    // 4. 32-bit & 64-bit counter wrap math + sysUpTime reboot & spike rejection
    const rate32 = computeRateBps({
      prevOctets: 4_294_967_000n,
      currOctets: 1_000_296n,
      bits: 32,
      deltaSec: 60,
      speedBps: 1_000_000_000,
      prevUptimeTicks: 100_000,
      currUptimeTicks: 106_000,
    });
    assert.deepEqual(rate32, { valid: true, bps: 133_412 });

    const rate64 = computeRateBps({
      prevOctets: (1n << 64n) - 500n,
      currOctets: 1500n,
      bits: 64,
      deltaSec: 60,
      speedBps: 10_000_000_000,
      prevUptimeTicks: 100_000,
      currUptimeTicks: 106_000,
    });
    assert.deepEqual(rate64, { valid: true, bps: 267 });

    const rebootRate = computeRateBps({
      prevOctets: 500_000n,
      currOctets: 100_000n,
      bits: 32,
      deltaSec: 60,
      speedBps: 1_000_000_000,
      prevUptimeTicks: 500_000,
      currUptimeTicks: 1_200,
    });
    assert.deepEqual(rebootRate, { valid: false, reason: 'reboot' });

    assert.equal(
      isSysUptimeReboot(4_293_000_000, 3_000_000, 60),
      false,
      '497-day TimeTicks wrap must not be treated as reboot',
    );

    const spikeRate = computeRateBps({
      prevOctets: 1000n,
      currOctets: 2_000_000_000n,
      bits: 32,
      deltaSec: 60,
      speedBps: 100_000_000, // 100 Mbps port
      prevUptimeTicks: 100_000,
      currUptimeTicks: 106_000,
    });
    assert.deepEqual(spikeRate, { valid: false, reason: 'spike' });

    // 5. Auto-hide interface rules (PON ONU sub-interfaces must never be auto-hidden)
    assert.equal(shouldAutoHideInterface(24, 'lo0'), true);
    assert.equal(shouldAutoHideInterface(1, 'Null0'), true);
    assert.equal(shouldAutoHideInterface(6, 'GigabitEthernet0/1'), false);
    assert.equal(shouldAutoHideInterface(53, 'Vlan10'), false);
    assert.equal(shouldAutoHideInterface(53, 'GPON0/1:2', 'GPON0/1:2'), false);
    assert.equal(shouldAutoHideInterface(250, 'EPON0/2:11', 'EPON0/2:11'), false);
    assert.equal(shouldAutoHideInterface(135, '802.1Q Encapsulation Tag 0001'), true);
    assert.equal(shouldAutoHideInterface(53, 'rif0(System)', 'rif0(System)'), true);
    assert.equal(shouldAutoHideInterface(53, 'rif0'), true);
    assert.equal(shouldAutoHideInterface(6, 'D-Link DES-3200-18 R1.83 Port 1', '1'), false);

    assert.equal(
      normalizeInterfaceName(null, 'D-Link DES-3200-18 R1.83 Port 1', true),
      '1',
    );
    assert.equal(
      normalizeInterfaceName('', 'D-Link DES-3200-18 R1.83 Port 17 on Unit 1', true),
      '17',
    );
    assert.equal(
      normalizeInterfaceName(null, 'D-Link DES-3200-18 R1.83 Port 17 (F)', true),
      '17(F)',
    );
    assert.equal(
      normalizeInterfaceName(null, 'D-Link DGS-3120-24SC R3.00 Port 1/24', true),
      '1/24',
    );
    assert.equal(normalizeInterfaceName('1/1', 'D-Link DGS-3000-28X Port 1/1', true), '1/1');
    assert.equal(normalizeInterfaceName('GPON0/1:5', 'GPON0/1:5', false), 'GPON0/1:5');

    assert.equal(resolveInterfaceAlias('Uplink-Core', 'IgnoredFallback'), 'Uplink-Core');
    assert.equal(resolveInterfaceAlias('', 'Fiber Uplink (F)'), 'Fiber Uplink (F)');
    assert.equal(
      resolveInterfaceAlias('Ethernet Interface Port 17', 'Fiber Uplink (F)'),
      'Fiber Uplink (F)',
    );
    assert.equal(resolveInterfaceAlias('', null), null);
    assert.equal(resolveInterfaceAlias('Ethernet Interface Port 1', null), null);
    // ZTE-style ifDescr suffix extraction after ifName
    assert.equal(
      resolveInterfaceAlias('', null, 'xgei_2/2', 'xgei_2/2 up_to_zte5128e-gagarina7-vpn_p25'),
      'up_to_zte5128e-gagarina7-vpn_p25',
    );
    assert.equal(
      resolveInterfaceAlias('', null, 'gei_1/15', 'gei_1/15 hamster_vpn'),
      'hamster_vpn',
    );
    assert.equal(
      resolveInterfaceAlias('', null, 'smartgroup1', 'smartgroup1 sprinter_vpn'),
      'sprinter_vpn',
    );
    assert.equal(
      resolveInterfaceAlias('', null, 'xgei_2/2', 'XGEI_2/2   uplink_core'),
      'uplink_core',
    );
    assert.equal(resolveInterfaceAlias('', null, 'gei_1/1', 'gei_1/1'), null);
    assert.equal(resolveInterfaceAlias('', null, 'gei_1/1', 'gei_1/1   '), null);
    assert.equal(resolveInterfaceAlias('', null, 'gei_1/1', 'gei_1/10 foo'), null);
    assert.equal(
      resolveInterfaceAlias('', null, 'gei_1/1', 'gei_1/1 Ethernet Interface Port 1'),
      null,
    );
    assert.equal(
      resolveInterfaceAlias('Existing-Alias', null, 'xgei_2/2', 'xgei_2/2 ignored'),
      'Existing-Alias',
    );
    assert.equal(
      resolveInterfaceAlias('', 'Fiber Uplink (F)', 'xgei_2/2', 'xgei_2/2 ignored'),
      'Fiber Uplink (F)',
    );
    assert.equal(
      resolveInterfaceAlias('Ethernet Interface Port 17', null, 'gei_1/15', 'gei_1/15 hamster_vpn'),
      'hamster_vpn',
    );

    // 6. Rollup 1m -> 5m -> 30m weighted average + retention pruning
    const hostRow = db.prepare('SELECT id FROM hosts WHERE hostname = ?').get('sw-missing-flag') as {
      id: number;
    };
    const now = Math.floor(Date.now() / 1000);
    const ifInsert = db
      .prepare(
        `INSERT INTO interfaces (host_id, if_index, if_descr, speed_bps, updated_at)
         VALUES (?, 1, 'Gi0/1', 1000000000, ?)`,
      )
      .run(hostRow.id, now);
    const ifId = Number(ifInsert.lastInsertRowid);

    // Align baseTs to a 30-minute boundary at least 2 hours ago
    const baseTs = Math.floor((now - 7200) / 1800) * 1800;
    const insert1m = db.prepare(
      'INSERT INTO metrics_1m (interface_id, ts, in_bps, out_bps) VALUES (?, ?, ?, ?)',
    );
    // Bucket 1: baseTs .. baseTs + 240 (5 samples: in = 100, 200, 300, 400, 500 -> avg 300, max 500)
    for (let i = 0; i < 5; i += 1) {
      insert1m.run(ifId, baseTs + i * 60, (i + 1) * 100, (i + 1) * 50);
    }
    // Bucket 2: baseTs + 300 .. baseTs + 420 (3 samples: in = 700, 800, 900 -> avg 800, max 900)
    for (let i = 0; i < 3; i += 1) {
      insert1m.run(ifId, baseTs + 300 + i * 60, (i + 7) * 100, (i + 7) * 50);
    }

    const rolled5m = runRollup5m(db, baseTs + 600);
    assert.equal(rolled5m, 2, 'Should roll up 2 completed 5m buckets');

    // Stale 1m row older than 48h to test pruning during hourly maintenance
    insert1m.run(ifId, now - 49 * 3600, 111, 222);

    // Run hourly maintenance at baseTs + 1800 (so the 30m bucket [baseTs, baseTs+1800) is complete)
    const maint = runHourlyRollupsAndMaintenance(db, Math.max(now, baseTs + 1800));
    assert.ok(maint.rolled30m >= 1, 'Should roll up at least 1 30m bucket');
    assert.ok(maint.prunedRows >= 1, 'Should prune stale >48h 1m sample');

    const row30m = db
      .prepare('SELECT in_avg, in_max, out_avg, out_max, samples FROM metrics_30m WHERE interface_id = ? AND ts = ?')
      .get(ifId, baseTs) as
      | { in_avg: number; in_max: number; out_avg: number; out_max: number; samples: number }
      | undefined;

    // Weighted average: (300*5 + 800*3) / 8 = 3900 / 8 = 487.5 -> 488
    assert.ok(row30m, '30m rollup row must exist');
    assert.equal(row30m.samples, 8);
    assert.equal(row30m.in_avg, 488);
    assert.equal(row30m.in_max, 900);
    assert.equal(row30m.out_avg, 244);
    assert.equal(row30m.out_max, 450);

    // 7. Clock-aligned 4s slot scheduling (12 slots in 0s..44s + 16s safety margin) & OID chunking
    const baseMinMs = 1_700_000_040_000; // exact minute boundary (divisible by 60_000)
    const slot1 = computeNextPollSlot(baseMinMs + 150);
    assert.equal(slot1.slot, 1);
    assert.equal(slot1.scheduledSlotMs, baseMinMs + 4_000);
    assert.equal(slot1.delayMs, POLL_SLOT_STEP_MS - ((baseMinMs + 150) % POLL_SLOT_STEP_MS));
    assert.equal(slot1.nominalMinuteTs, baseMinMs / 1000);

    const slot11 = computeNextPollSlot(baseMinMs + 40_000);
    assert.equal(slot11.slot, 11);
    assert.equal(slot11.scheduledSlotMs, baseMinMs + 44_000);
    assert.equal(slot11.nominalMinuteTs, baseMinMs / 1000);

    // After slot 11 (:44s), next slot wraps to slot 0 at :00s of the next minute (16s margin)
    const nextMinSlot0 = computeNextPollSlot(baseMinMs + 44_000);
    assert.equal(nextMinSlot0.slot, 0);
    assert.equal(nextMinSlot0.scheduledSlotMs, baseMinMs + 60_000);
    assert.equal(nextMinSlot0.delayMs, 16_000);
    assert.equal(nextMinSlot0.nominalMinuteTs, baseMinMs / 1000 + 60);

    // Bucket timestamp uses scheduled nominal minute even for late slot 11
    assert.equal(resolvePollBucketTs(slot11.scheduledSlotMs, 60, slot11.nominalMinuteTs), baseMinMs / 1000);

    // Multi-port OID batching (MAX_OIDS_PER_PDU = 12): 48-port switch (96 OIDs) -> 8 batches of 12; 28-port (56 OIDs) -> [12, 12, 12, 12, 8]
    assert.equal(HOST_POLL_TIMEOUT_MS, 20_000);
    assert.equal(SLOT_WATCHDOG_TIMEOUT_MS, 45_000);
    const chunks48 = chunkArray(Array.from({ length: 96 }, (_, i) => `oid.${i}`), MAX_OIDS_PER_PDU);
    assert.deepEqual(chunks48.map((c) => c.length), [12, 12, 12, 12, 12, 12, 12, 12]);
    const chunks28 = chunkArray(Array.from({ length: 56 }, (_, i) => `oid.${i}`), MAX_OIDS_PER_PDU);
    assert.deepEqual(chunks28.map((c) => c.length), [12, 12, 12, 12, 8]);

    // 8. DES-3200 / Legacy switch SNMP counter fallback, small-batch caching, wrap-around, and snmp_down on 0 samples
    clearHostSnmpCapabilities();

    // 8a. Counter32 wrap-around at exact max 4294967295 and 64-bit -> 32-bit baseline reset guard
    const wrapAtMax = computeRateBps({
      prevOctets: 4_294_967_295n,
      currOctets: 1_000n,
      bits: 32,
      deltaSec: 60,
      speedBps: 100_000_000,
      prevUptimeTicks: 100_000,
      currUptimeTicks: 106_000,
    });
    assert.deepEqual(wrapAtMax, { valid: true, bps: 133 });

    const downgradeBaselineReset = computeRateBps({
      prevOctets: 5_000_000_000n,
      currOctets: 1_000n,
      bits: 32,
      deltaSec: 60,
      speedBps: 1_000_000_000,
      prevUptimeTicks: 100_000,
      currUptimeTicks: 106_000,
    });
    assert.deepEqual(downgradeBaselineReset, { valid: false, reason: 'no_baseline' });

    const makeMockInterfaces = (count: number, lastPollMs: number | null): PollInterfaceRow[] =>
      Array.from({ length: count }, (_, idx) => ({
        interface_id: 1000 + idx,
        if_index: idx + 1,
        if_name: `eth0/${idx + 1}`,
        if_descr: `Port ${idx + 1}`,
        speed_bps: 100_000_000,
        last_poll_ts_ms: lastPollMs,
        last_sys_uptime_ticks: lastPollMs !== null ? 100_000 : null,
        last_in_octets: lastPollMs !== null ? '1000' : null,
        last_out_octets: lastPollMs !== null ? '2000' : null,
      }));

    // 8b. Poll session options (timeout: 1000ms, retries: 2) + 64-bit NoSuchObject fallback & caching
    const hostFallback64: PollHostRow = {
      id: 9001,
      ip: '198.51.100.10',
      snmp_version: 2,
      snmp_community: 'publicro',
      snmp_counter_bits: 64,
      poll_interval_sec: 60,
      last_discovery_at: now,
    };

    const recordedOptions: Array<{ timeoutMs: number; retries: number }> = [];
    const requestedOidsPerCall: string[][] = [];
    const fallbackTransport: SnmpPollTransportFactory = (_host, options) => {
      recordedOptions.push(options);
      return {
        get: async (oids) => {
          requestedOidsPerCall.push(oids);
          return oids.map((oid) => {
            if (oid === '1.3.6.1.2.1.1.3.0') {
              return { oid, type: snmp.ObjectType.TimeTicks, value: 106_000 };
            }
            if (oid.startsWith('1.3.6.1.2.1.31.1.1.1.')) {
              return { oid, type: snmp.ObjectType.NoSuchObject, value: null };
            }
            return { oid, type: snmp.ObjectType.Counter, value: 16_000 };
          });
        },
        close: () => { },
      };
    };

    const slotMs = Date.now();
    const minTs = Math.floor(slotMs / 60_000) * 60;
    const outcome8b1 = await pollSingleHost(
      hostFallback64,
      makeMockInterfaces(2, slotMs - 60_000),
      slotMs,
      minTs,
      fallbackTransport,
    );
    assert.deepEqual(recordedOptions[0], { timeoutMs: SNMP_POLL_TIMEOUT_MS, retries: SNMP_POLL_RETRIES });
    assert.equal(recordedOptions[0]?.timeoutMs, 1000);
    assert.equal(recordedOptions[0]?.retries, 2);
    assert.equal(outcome8b1.error, null);
    assert.equal(outcome8b1.samples.length, 2);
    assert.equal(getHostSnmpCapabilities(9001).prefer32Bit, true);

    // Second poll must go straight to 32-bit OIDs without requesting 64-bit OIDs
    requestedOidsPerCall.length = 0;
    const outcome8b2 = await pollSingleHost(
      hostFallback64,
      makeMockInterfaces(2, slotMs - 60_000),
      slotMs,
      minTs,
      fallbackTransport,
    );
    assert.equal(outcome8b2.samples.length, 2);
    assert.equal(
      requestedOidsPerCall.flat().some((oid) => oid.startsWith('1.3.6.1.2.1.31.1.1.1.')),
      false,
      'Cached prefer32Bit host must skip 64-bit OIDs on subsequent polls',
    );

    // 8c. Combined DES-3200-10 scenario: TooBig/GeneralError on 24-OID batch + NoSuchInstance on 64-bit OIDs
    const hostDes3200: PollHostRow = {
      id: 9002,
      ip: '198.51.100.20',
      snmp_version: 2,
      snmp_community: 'publicro',
      snmp_counter_bits: 64,
      poll_interval_sec: 60,
      last_discovery_at: now,
    };

    const des3200BatchSizes: number[] = [];
    const des3200Oids: string[][] = [];
    const des3200Transport: SnmpPollTransportFactory = () => ({
      get: async (oids) => {
        des3200Oids.push(oids);
        if (oids.length === 1 && oids[0] === '1.3.6.1.2.1.1.3.0') {
          return [{ oid: oids[0], type: snmp.ObjectType.TimeTicks, value: 106_000 }];
        }
        des3200BatchSizes.push(oids.length);
        if (oids.length > SMALL_BATCH_OIDS_PER_PDU) {
          const err = new Error('TooBig') as Error & { status: number };
          err.status = snmp.ErrorStatus.TooBig;
          throw err;
        }
        return oids.map((oid) => {
          if (oid.startsWith('1.3.6.1.2.1.31.1.1.1.')) {
            return { oid, type: snmp.ObjectType.NoSuchInstance, value: null };
          }
          return { oid, type: snmp.ObjectType.Counter, value: 25_000 };
        });
      },
      close: () => { },
    });

    const outcome8c1 = await pollSingleHost(
      hostDes3200,
      makeMockInterfaces(12, slotMs - 60_000),
      slotMs,
      minTs,
      des3200Transport,
    );
    assert.equal(outcome8c1.error, null);
    assert.equal(outcome8c1.samples.length, 12);
    assert.deepEqual(getHostSnmpCapabilities(9002), {
      prefer32Bit: true,
      smallBatch: true,
      prefer32BitInterfaceIds: [],
    });

    // Next poll must immediately use 32-bit chunks of <= 4 OIDs: [4, 4, 4, 4, 4, 4] for 12 interfaces (24 OIDs)
    des3200BatchSizes.length = 0;
    des3200Oids.length = 0;
    const outcome8c2 = await pollSingleHost(
      hostDes3200,
      makeMockInterfaces(12, slotMs - 60_000),
      slotMs,
      minTs,
      des3200Transport,
    );
    assert.equal(outcome8c2.samples.length, 12);
    assert.deepEqual(des3200BatchSizes, [4, 4, 4, 4, 4, 4]);
    assert.equal(
      des3200Oids.flat().some((oid) => oid.startsWith('1.3.6.1.2.1.31.1.1.1.')),
      false,
    );

    // 8e. High-port-count OLT (> 24 interfaces): uses SNMPv2c GETBULK (subtree maxRepetitions=20) with 32-bit fallback
    const hostOltBulk: PollHostRow = {
      id: 9006,
      hostname: 'olt-gpon-verify',
      ip: '198.51.100.60',
      snmp_version: 2,
      snmp_community: 'publicro',
      snmp_counter_bits: 64,
      poll_interval_sec: 60,
      last_discovery_at: now,
    };
    const bulkCalls: Array<{ baseOid: string; maxRep: number | undefined }> = [];
    const oltGetOids: string[][] = [];
    let inFlightBulk = 0;
    let maxInFlightBulk = 0;
    const oltIfaces = makeMockInterfaces(60, slotMs - 60_000);
    const oltBulkTransport: SnmpPollTransportFactory = () => ({
      get: async (oids) => {
        oltGetOids.push(oids);
        if (oids.length === 1 && oids[0] === '1.3.6.1.2.1.1.3.0') {
          return [{ oid: oids[0], type: snmp.ObjectType.TimeTicks, value: 106_000 }];
        }
        throw new Error('Per-OID GET must not be called when GETBULK succeeds');
      },
      subtree: async (baseOid, maxRepetitions) => {
        inFlightBulk += 1;
        maxInFlightBulk = Math.max(maxInFlightBulk, inFlightBulk);
        try {
          await new Promise((r) => setTimeout(r, 5));
          bulkCalls.push({ baseOid, maxRep: maxRepetitions });
          // Simulate 64-bit empty walk -> automatic 32-bit GETBULK fallback
          if (baseOid.startsWith('1.3.6.1.2.1.31.1.1.1.')) {
            return [];
          }
          return oltIfaces.map((iface) => ({
            oid: `${baseOid}.${iface.if_index}`,
            type: snmp.ObjectType.Counter,
            value: 45_000,
          }));
        } finally {
          inFlightBulk -= 1;
        }
      },
      close: () => { },
    });

    const oltOutcome = await pollSingleHost(hostOltBulk, oltIfaces, slotMs, minTs, oltBulkTransport);
    assert.equal(oltOutcome.error, null);
    assert.equal(oltOutcome.samples.length, 60);
    assert.deepEqual(oltGetOids, [['1.3.6.1.2.1.1.3.0']]);
    assert.equal(bulkCalls.length, 4, 'Must run 64-bit in/out bulk walks then 32-bit in/out bulk walks');
    assert.equal(maxInFlightBulk, 1, 'GETBULK walks must be strictly sequential single-flight');
    assert.ok(bulkCalls.every((c) => c.maxRep === GETBULK_MAX_REPETITIONS && c.maxRep === 10));
    assert.equal(getHostSnmpCapabilities(9006).prefer32Bit, true);

    // 8c-quater. Large OLT (>100 interfaces) must use timeout=2500ms, retries=2
    const largeOltIfaces = makeMockInterfaces(105, slotMs - 60_000);
    let capturedLargeOltOpts: { timeoutMs?: number; retries?: number } | undefined;
    const largeOltTransport: SnmpPollTransportFactory = (_host, opts) => {
      capturedLargeOltOpts = opts;
      return {
        get: async (oids) => [{ oid: oids[0]!, type: snmp.ObjectType.TimeTicks, value: 106_000 }],
        subtree: async (baseOid) =>
          largeOltIfaces.map((iface) => ({
            oid: `${baseOid}.${iface.if_index}`,
            type: snmp.ObjectType.Counter64,
            value: 50_000n,
          })),
        close: () => { },
      };
    };
    const largeOltHost: PollHostRow = { ...hostOltBulk, id: 9007 };
    const largeOltOutcome = await pollSingleHost(
      largeOltHost,
      largeOltIfaces,
      slotMs,
      minTs,
      largeOltTransport,
    );
    assert.equal(largeOltOutcome.error, null);
    assert.equal(largeOltOutcome.samples.length, 105);
    assert.deepEqual(capturedLargeOltOpts, { timeoutMs: 2500, retries: 2 });

    // 8c-quinquies. Partial GETBULK timeout must preserve & commit collected samples + pacing=30ms
    const partialIfaces = makeMockInterfaces(110, slotMs - 60_000);
    let capturedPacingMs: number | undefined;
    const partialBulkTransport: SnmpPollTransportFactory = () => ({
      get: async (oids) => [{ oid: oids[0]!, type: snmp.ObjectType.TimeTicks, value: 106_000 }],
      subtree: async (baseOid, _maxRep, subOpts) => {
        capturedPacingMs = subOpts?.pacingMs;
        // Deliver first 10 interfaces via onVarbind, then hang past hostTimeoutMs
        for (let i = 0; i < 10; i += 1) {
          subOpts?.onVarbind?.({
            oid: `${baseOid}.${partialIfaces[i]!.if_index}`,
            type: snmp.ObjectType.Counter64,
            value: 60_000n,
          });
        }
        if (baseOid === '1.3.6.1.2.1.31.1.1.1.10') {
          await new Promise<void>(() => { });
        }
        return [];
      },
      close: () => { },
    });
    const partialOutcome = await pollSingleHost(
      { ...hostOltBulk, id: 9008 },
      partialIfaces,
      slotMs,
      minTs,
      partialBulkTransport,
      { hostTimeoutMs: 60 },
    );
    assert.equal(capturedPacingMs, 30, 'Hosts >100 interfaces must use 30ms GETBULK pacing');
    assert.equal(partialOutcome.error, null, 'Partial collected samples must clear error');
    assert.equal(partialOutcome.samples.length, 10, 'Partial samples collected before timeout must be preserved');

    // 8c-sexies. Heavy OLT (>150 interfaces): 60s physical GETs + non-blocking 300s background ONU walk
    assert.equal(isVirtualOnuInterface({ if_name: 'GPON0/1:12', if_descr: null }), true);
    assert.equal(isVirtualOnuInterface({ if_name: 'GPON0/1', if_descr: null }), false);
    assert.equal(isVirtualOnuInterface({ if_name: 'TGigaEthernet0/1', if_descr: null }), false);

    const heavyOltInsert = db
      .prepare(
        `INSERT INTO hosts (hostname, ip, group_name, source_path, snmp_version, snmp_community, snmp_counter_bits, poll_interval_sec, status, last_discovery_at, created_at, updated_at)
         VALUES ('bdcom-heavy-test', '198.51.100.88', 'access', 'access/bdcom-heavy-test.cfg', 2, 'publicro', 64, 60, 'UP', ?, ?, ?)`,
      )
      .run(now, now, now);
    const heavyOltId = Number(heavyOltInsert.lastInsertRowid);
    const insertHeavyIface = db.prepare(
      `INSERT INTO interfaces (host_id, if_index, if_name, if_descr, speed_bps, is_hidden, is_stale, updated_at)
       VALUES (?, ?, ?, ?, 1000000000, 0, 0, ?)`,
    );
    for (let i = 1; i <= 4; i += 1) {
      insertHeavyIface.run(heavyOltId, i, `GPON0/${i}`, `GPON0/${i}`, now);
    }
    for (let i = 1; i <= 152; i += 1) {
      insertHeavyIface.run(heavyOltId, 100 + i, `GPON0/1:${i}`, `GPON0/1:${i}`, now);
    }

    let bgOnuWalkCalls = 0;
    let releaseBgWalk!: () => void;
    const bgWalkGate = new Promise<void>((r) => {
      releaseBgWalk = r;
    });
    const heavyTransport: SnmpPollTransportFactory = () => ({
      get: async (oids) =>
        oids.map((oid) =>
          oid === '1.3.6.1.2.1.1.3.0'
            ? { oid, type: snmp.ObjectType.TimeTicks, value: 110_000 }
            : { oid, type: snmp.ObjectType.Counter64, value: 75_000n },
        ),
      subtree: async (baseOid) => {
        bgOnuWalkCalls += 1;
        await bgWalkGate;
        const rows: Array<{ oid: string; type: number; value: bigint }> = [];
        for (let i = 1; i <= 152; i += 1) {
          rows.push({
            oid: `${baseOid}.${100 + i}`,
            type: snmp.ObjectType.Counter64,
            value: 80_000n,
          });
        }
        return rows;
      },
      close: () => { },
    });

    const heavyCycle1 = await runSnmpPoll(
      db,
      [heavyOltId],
      4,
      undefined,
      slotMs,
      minTs,
      heavyTransport,
    );
    assert.equal(heavyCycle1.failedSnmpHosts, 0, 'Physical ports succeeded so host must not be snmp_down');
    assert.equal(isBackgroundOnuWalkInFlight(heavyOltId), true, 'ONU walk must run asynchronously in background');

    // Second immediate poll while ONU walk is still in flight must NOT stack another walk
    await runSnmpPoll(db, [heavyOltId], 4, undefined, slotMs + 60_000, minTs + 60, heavyTransport);
    releaseBgWalk();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(isBackgroundOnuWalkInFlight(heavyOltId), false);
    assert.equal(bgOnuWalkCalls, 2, 'Only one 64-bit in+out background ONU walk must have run');

    const heavySpan = db
      .prepare('SELECT status FROM host_status_spans WHERE host_id = ? ORDER BY id DESC LIMIT 1')
      .get(heavyOltId) as { status: string } | undefined;
    assert.equal(heavySpan, undefined, 'Heavy OLT with passing physical ports must not open snmp_down');

    // 8c-septies. Background 5-minute ONU walk backfills up to 5 1m buckets without overwriting existing ones
    assert.equal(MAX_ONU_BACKFILL_BUCKETS, 5);
    assert.deepEqual(computeOnuBackfillBucketTs(1_700_000_400, 60), [1_700_000_400]);
    assert.deepEqual(computeOnuBackfillBucketTs(1_700_000_400, 90), [1_700_000_400]);
    assert.deepEqual(computeOnuBackfillBucketTs(1_700_000_400, 120), [1_700_000_400, 1_700_000_340]);
    assert.deepEqual(computeOnuBackfillBucketTs(1_700_000_400, 300), [
      1_700_000_400,
      1_700_000_340,
      1_700_000_280,
      1_700_000_220,
      1_700_000_160,
    ]);
    assert.equal(computeOnuBackfillBucketTs(1_700_000_400, 480).length, 5);

    const onu1Row = db
      .prepare('SELECT id FROM interfaces WHERE host_id = ? AND if_index = 101')
      .get(heavyOltId) as { id: number };
    const onu2Row = db
      .prepare('SELECT id FROM interfaces WHERE host_id = ? AND if_index = 102')
      .get(heavyOltId) as { id: number };

    db.prepare(
      `UPDATE interface_poll_state
       SET last_poll_ts_ms = ?, last_sys_uptime_ticks = 80000
       WHERE interface_id IN (SELECT id FROM interfaces WHERE host_id = ? AND if_index >= 101)`,
    ).run(Date.now() - 300_000, heavyOltId);

    insert1m.run(onu2Row.id, minTs + 60, 12_345, 54_321);

    const heavyTransport2: SnmpPollTransportFactory = () => ({
      get: async (oids) =>
        oids.map((oid) =>
          oid === '1.3.6.1.2.1.1.3.0'
            ? { oid, type: snmp.ObjectType.TimeTicks, value: 110_000 }
            : { oid, type: snmp.ObjectType.Counter64, value: 100_000n },
        ),
      subtree: async (baseOid) => {
        const rows: Array<{ oid: string; type: number; value: bigint }> = [];
        for (let i = 1; i <= 152; i += 1) {
          rows.push({
            oid: `${baseOid}.${100 + i}`,
            type: snmp.ObjectType.Counter64,
            value: 380_000n,
          });
        }
        return rows;
      },
      close: () => { },
    });

    await runSnmpPoll(
      db,
      [heavyOltId],
      4,
      undefined,
      slotMs + 300_000,
      minTs + 300,
      heavyTransport2,
      { onuWalkIntervalMs: 0 },
    );

    for (let wait = 0; wait < 20 && isBackgroundOnuWalkInFlight(heavyOltId); wait += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(isBackgroundOnuWalkInFlight(heavyOltId), false);

    const onu1Metrics = db
      .prepare('SELECT ts, in_bps, out_bps FROM metrics_1m WHERE interface_id = ? ORDER BY ts ASC')
      .all(onu1Row.id) as Array<{ ts: number; in_bps: number; out_bps: number }>;
    assert.deepEqual(
      onu1Metrics.map((m) => m.ts),
      [minTs + 60, minTs + 120, minTs + 180, minTs + 240, minTs + 300],
      '5m ONU walk must backfill 5 consecutive 1m buckets',
    );
    assert.ok(
      onu1Metrics.every(
        (m) =>
          m.in_bps === onu1Metrics[0]!.in_bps &&
          m.out_bps === onu1Metrics[0]!.out_bps &&
          m.in_bps > 7000 &&
          m.in_bps < 9000,
      ),
      'Backfilled 1m buckets must carry the interval average bps',
    );

    const onu2Metrics = db
      .prepare('SELECT ts, in_bps, out_bps FROM metrics_1m WHERE interface_id = ? ORDER BY ts ASC')
      .all(onu2Row.id) as Array<{ ts: number; in_bps: number; out_bps: number }>;
    assert.equal(onu2Metrics.length, 5);
    assert.deepEqual(
      onu2Metrics[0],
      { ts: minTs + 60, in_bps: 12_345, out_bps: 54_321 },
      'Backfill must not overwrite existing 1m bucket',
    );
    assert.ok(
      onu2Metrics.slice(1).every((m) => m.in_bps > 7000 && m.in_bps < 9000),
      'Remaining 4 buckets on onu2 must be backfilled with new average bps',
    );

    // 8c-ter. Hybrid per-interface 32-bit fallback + caching (e.g. BDCOM GP3600 / C2960 mixed 64/32-bit ports)
    const hostHybrid: PollHostRow = {
      id: 9004,
      ip: '198.51.100.40',
      snmp_version: 2,
      snmp_community: 'publicro',
      snmp_counter_bits: 64,
      poll_interval_sec: 60,
      last_discovery_at: now,
    };
    const hybridOids: string[][] = [];
    const hybridTransport: SnmpPollTransportFactory = () => ({
      get: async (oids) => {
        hybridOids.push(oids);
        return oids.map((oid) => {
          if (oid === '1.3.6.1.2.1.1.3.0') {
            return { oid, type: snmp.ObjectType.TimeTicks, value: 106_000 };
          }
          // ifIndex 3 lacks 64-bit counters (returns NoSuchInstance)
          if (oid.startsWith('1.3.6.1.2.1.31.1.1.1.') && oid.endsWith('.3')) {
            return { oid, type: snmp.ObjectType.NoSuchInstance, value: null };
          }
          if (oid.startsWith('1.3.6.1.2.1.31.1.1.1.')) {
            return { oid, type: snmp.ObjectType.Counter64, value: 50_000n };
          }
          return { oid, type: snmp.ObjectType.Counter, value: 40_000 };
        });
      },
      close: () => { },
    });
    const outcomeHybrid1 = await pollSingleHost(
      hostHybrid,
      makeMockInterfaces(4, slotMs - 60_000),
      slotMs,
      minTs,
      hybridTransport,
    );
    assert.equal(outcomeHybrid1.error, null);
    assert.equal(outcomeHybrid1.samples.length, 4);
    assert.deepEqual(getHostSnmpCapabilities(9004), {
      prefer32Bit: false,
      smallBatch: false,
      prefer32BitInterfaceIds: [1002],
    });

    // Next poll must query ifIndex 3 directly via 32-bit without requesting its 64-bit OIDs
    hybridOids.length = 0;
    const outcomeHybrid2 = await pollSingleHost(
      hostHybrid,
      makeMockInterfaces(4, slotMs - 60_000),
      slotMs,
      minTs,
      hybridTransport,
    );
    assert.equal(outcomeHybrid2.samples.length, 4);
    assert.equal(
      hybridOids.flat().some((oid) => oid.startsWith('1.3.6.1.2.1.31.1.1.1.') && oid.endsWith('.3')),
      false,
      'Cached per-interface prefer32Bit must skip 64-bit OIDs on subsequent polls',
    );

    // 8c-bis. Per-port isolation: one bad interface OID in a 12-OID batch must not drop healthy ports
    const hostPartialFault: PollHostRow = {
      id: 9003,
      ip: '198.51.100.25',
      snmp_version: 2,
      snmp_community: 'publicro',
      snmp_counter_bits: 32,
      poll_interval_sec: 60,
      last_discovery_at: now,
    };
    const partialFaultTransport: SnmpPollTransportFactory = () => ({
      get: async (oids) => {
        if (oids.length === 1 && oids[0] === '1.3.6.1.2.1.1.3.0') {
          return [{ oid: oids[0], type: snmp.ObjectType.TimeTicks, value: 106_000 }];
        }
        // Fail any multi-OID batch containing ifIndex 3 (1.3.6.1.2.1.2.2.1.*.3)
        if (oids.some((o) => o.endsWith('.3'))) {
          const err = new Error('GeneralError') as Error & { status: number };
          err.status = snmp.ErrorStatus.GeneralError;
          throw err;
        }
        return oids.map((oid) => ({ oid, type: snmp.ObjectType.Counter, value: 30_000 }));
      },
      close: () => { },
    });
    const outcomePartial = await pollSingleHost(
      hostPartialFault,
      makeMockInterfaces(6, slotMs - 60_000),
      slotMs,
      minTs,
      partialFaultTransport,
    );
    assert.equal(outcomePartial.error, null);
    assert.equal(outcomePartial.samples.length, 5, '5 healthy ports must still succeed when 1 port fails');

    // 8d. End-to-end runSnmpPoll: UP host with visible interfaces returning 0 valid samples -> snmp_down span, then recovery -> closed span
    const desInsert = db
      .prepare(
        `INSERT INTO hosts (
          hostname, group_name, source_path, ip, snmp_version, snmp_community,
          snmp_counter_bits, status, poll_interval_sec, last_discovery_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 2, 'publicro', 32, 'UP', 60, ?, ?, ?)`,
      )
      .run('des3200-10-verify', 'studnet', 'studnet_switches/des3200-10-verify', '198.51.100.30', now, now, now);
    const desHostId = Number(desInsert.lastInsertRowid);
    db.prepare(
      `INSERT INTO interfaces (host_id, if_index, if_descr, speed_bps, is_hidden, is_stale, updated_at)
       VALUES (?, 1, 'Port 1', 100000000, 0, 0, ?), (?, 2, 'Port 2', 100000000, 0, 0, ?)`,
    ).run(desHostId, now, desHostId, now);

    const zeroSampleTransport: SnmpPollTransportFactory = () => ({
      get: async (oids) =>
        oids.map((oid) =>
          oid === '1.3.6.1.2.1.1.3.0'
            ? { oid, type: snmp.ObjectType.TimeTicks, value: 100_000 }
            : { oid, type: snmp.ObjectType.EndOfMibView, value: null },
        ),
      close: () => { },
    });

    await runSnmpPoll(db, [desHostId], 4, undefined, slotMs, minTs, zeroSampleTransport);

    const openSnmpDownSpan = db
      .prepare(
        `SELECT status, ended_at FROM host_status_spans
         WHERE host_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(desHostId) as { status: string; ended_at: number | null } | undefined;
    assert.equal(openSnmpDownSpan?.status, 'snmp_down');
    assert.equal(openSnmpDownSpan?.ended_at, null);

    const hostAfterZero = db
      .prepare('SELECT last_poll_error FROM hosts WHERE id = ?')
      .get(desHostId) as { last_poll_error: string | null };
    assert.ok(hostAfterZero.last_poll_error, 'Zero-sample reachable poll must record last_poll_error');

    const zeroSampleEvent = db
      .prepare("SELECT event_type, severity, message FROM system_events WHERE event_type = 'snmp_zero_samples' ORDER BY id DESC LIMIT 1")
      .get() as { event_type: string; severity: string; message: string } | undefined;
    assert.equal(zeroSampleEvent?.event_type, 'snmp_zero_samples');
    assert.equal(zeroSampleEvent?.severity, 'warn');

    const healthyTransport: SnmpPollTransportFactory = () => ({
      get: async (oids) =>
        oids.map((oid) =>
          oid === '1.3.6.1.2.1.1.3.0'
            ? { oid, type: snmp.ObjectType.TimeTicks, value: 106_000 }
            : { oid, type: snmp.ObjectType.Counter, value: 123_456 },
        ),
      close: () => { },
    });

    await runSnmpPoll(db, [desHostId], 4, undefined, slotMs + 60_000, minTs + 60, healthyTransport);

    const closedSpan = db
      .prepare(
        `SELECT status, ended_at FROM host_status_spans
         WHERE host_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(desHostId) as { status: string; ended_at: number | null } | undefined;
    assert.equal(closedSpan?.status, 'snmp_down');
    assert.notEqual(closedSpan?.ended_at, null, 'Healthy poll must close snmp_down span');

    const hostAfterRecovery = db
      .prepare('SELECT last_poll_error FROM hosts WHERE id = ?')
      .get(desHostId) as { last_poll_error: string | null };
    assert.equal(hostAfterRecovery.last_poll_error, null);

    // 9. Per-host timeout guard, session cleanup, and per-slot watchdog recovery
    // 9a. pollSingleHost must abort a hanging net-snmp callback within hostTimeoutMs and close transport
    let hangingClosed = false;
    const hangingTransport: SnmpPollTransportFactory = () => ({
      get: () => new Promise(() => { }),
      close: () => {
        hangingClosed = true;
      },
    });
    const tStart = Date.now();
    const hangingOutcome = await pollSingleHost(
      {
        id: 9005,
        hostname: 'sw-hanging-test',
        ip: '198.51.100.50',
        snmp_version: 2,
        snmp_community: 'publicro',
        snmp_counter_bits: 64,
        poll_interval_sec: 60,
        last_discovery_at: now,
      },
      makeMockInterfaces(2, slotMs - 60_000),
      slotMs,
      minTs,
      hangingTransport,
      { slot: 2, hostTimeoutMs: 80 },
    );
    const tElapsed = Date.now() - tStart;
    assert.ok(tElapsed < 1000, `Hanging host poll must resolve rapidly, took ${tElapsed}ms`);
    assert.ok(hangingOutcome.error?.includes('timed out'), 'Timeout outcome must report timeout error');
    assert.equal(hangingOutcome.samples.length, 0);
    assert.equal(hangingClosed, true, 'Transport session.close() must be called on timeout');

    // 9b. Per-slot isolation & 45s slot watchdog recovery (slot 1 must never block slot 2; wedged slot must self-heal)
    const scheduler = new PollerScheduler(
      db,
      { hostsDir, snmpConcurrency: 4, slotWatchdogMs: 120 },
      () => { },
    );
    let slot1Entered = false;
    let slot2ExecutedWhileSlot1Running = false;
    let releaseSlot1!: () => void;
    const slot1Gate = new Promise<void>((resolve) => {
      releaseSlot1 = resolve;
    });

    const slot1Promise = scheduler.runPollSlotWithWatchdog(1, async () => {
      slot1Entered = true;
      await slot1Gate;
    });
    // Wait a microtask for slot 1 to enter
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(slot1Entered, true);

    const slot2Result = await scheduler.runPollSlotWithWatchdog(2, async () => {
      slot2ExecutedWhileSlot1Running = true;
    });
    assert.equal(slot2Result.skipped, false, 'Slot 1 running must not block Slot 2');
    assert.equal(slot2Result.timedOut, false);
    assert.equal(slot2ExecutedWhileSlot1Running, true);

    releaseSlot1();
    await slot1Promise;

    // Wedged slot 2 must hit watchdog and force-release lock so the next slot 2 cycle runs normally
    const wedgedResult = await scheduler.runPollSlotWithWatchdog(2, async (activeHosts) => {
      activeHosts.set(2, {
        hostId: 2,
        hostname: 'sw-wedged-02',
        ip: '198.51.100.51',
        phase: 'snmp',
      });
      await new Promise<void>(() => { });
    });
    assert.equal(wedgedResult.skipped, false);
    assert.equal(wedgedResult.timedOut, true);
    assert.equal(
      scheduler.getRunningSlots().includes(2),
      false,
      'Watchdog must force-release wedged slot lock',
    );

    const nextSlot2Result = await scheduler.runPollSlotWithWatchdog(2, async () => { });
    assert.equal(nextSlot2Result.skipped, false, 'Slot 2 must execute on next cycle after watchdog release');
    assert.equal(nextSlot2Result.timedOut, false);

    // 10. Stale virtual interface auto-purge (30-day retention)
    const oldStaleInsert = db
      .prepare(
        `INSERT INTO interfaces (host_id, if_index, if_descr, speed_bps, is_hidden, is_stale, stale_since, updated_at)
         VALUES (?, 999, 'GPON0/1:99', 0, 0, 1, ?, ?)`,
      )
      .run(hostRow.id, now - 31 * 86400, now - 31 * 86400);
    const oldStaleId = Number(oldStaleInsert.lastInsertRowid);
    insert1m.run(oldStaleId, now - 3600, 100, 200);
    const purgedStale = purgeStaleInterfaces(db, 30, now);
    assert.equal(purgedStale, 1, 'Stale interface older than 30d must be purged');
    const oldStaleRow = db.prepare('SELECT id FROM interfaces WHERE id = ?').get(oldStaleId);
    assert.equal(oldStaleRow, undefined);
    const oldStaleMetric = db.prepare('SELECT interface_id FROM metrics_1m WHERE interface_id = ?').get(oldStaleId);
    assert.equal(oldStaleMetric, undefined, 'Purged stale interface metrics must be deleted');

    // 11. Dynamic OLT host timeout + rolling 1h SNMP success rate tracker
    assert.equal(resolveHostPollTimeoutMs(24), HOST_POLL_TIMEOUT_MS);
    assert.equal(resolveHostPollTimeoutMs(100), HOST_POLL_TIMEOUT_MS);
    assert.equal(resolveHostPollTimeoutMs(101), LARGE_OLT_HOST_POLL_TIMEOUT_MS);
    assert.equal(resolveHostPollTimeoutMs(250, 12_345), 12_345);

    const tracker = new SnmpSuccessTracker(3_600_000);
    const t0 = 1_700_000_000_000;
    assert.deepEqual(tracker.getSummary(t0), { successRate: null, failedPolls: 0 });
    tracker.record(10, 2, t0);
    tracker.record(10, 0, t0 + 60_000);
    assert.deepEqual(tracker.getSummary(t0 + 60_000), { successRate: 90, failedPolls: 2 });
    // After 1h + 1ms from t0, the first entry is pruned, leaving 10/10 = 100%
    assert.deepEqual(tracker.getSummary(t0 + 3_600_001), { successRate: 100, failedPolls: 0 });

    // 12. Nested getBulk array flattening & malformed varbind guards (no startsWith on undefined)
    const mockBulkSession = {
      getBulk: (
        oids: string[],
        _nonRepeaters: number,
        _maxReps: number,
        cb: (err: unknown, vbs?: unknown[]) => void,
      ) => {
        if (oids[0] === '1.3.6.1.2.1.31.1.1.1.6') {
          cb(null, [
            [
              { oid: '1.3.6.1.2.1.31.1.1.1.6.1', type: snmp.ObjectType.Counter64, value: 1234n },
              { type: snmp.ObjectType.Counter64, value: 5678n },
              undefined,
              { oid: '1.3.6.1.2.1.31.1.1.1.7.1', type: snmp.ObjectType.EndOfMibView, value: null },
            ],
          ]);
          return;
        }
        cb(null, [[]]);
      },
    } as unknown as snmp.Session;

    const subtreeVbs = await snmpSubtree(mockBulkSession, '1.3.6.1.2.1.31.1.1.1.6', 10, {
      pacingMs: 1,
    });
    assert.equal(subtreeVbs.length, 1);
    assert.equal(subtreeVbs[0]?.oid, '1.3.6.1.2.1.31.1.1.1.6.1');

    const malformedGetTransport: SnmpPollTransportFactory = () => ({
      get: async (oids) => {
        if (oids.length === 1 && oids[0] === '1.3.6.1.2.1.1.3.0') {
          return [{ oid: oids[0], type: snmp.ObjectType.TimeTicks, value: 106_000 }];
        }
        return [
          undefined as unknown as { oid: string; type: number; value: unknown },
          { type: snmp.ObjectType.Counter, value: 999 } as unknown as {
            oid: string;
            type: number;
            value: unknown;
          },
          ...oids.map((oid) => ({ oid, type: snmp.ObjectType.Counter, value: 50_000 })),
        ];
      },
      close: () => { },
    });
    const malformedOutcome = await pollSingleHost(
      {
        id: 9010,
        ip: '198.51.100.70',
        snmp_version: 2,
        snmp_community: 'publicro',
        snmp_counter_bits: 32,
        poll_interval_sec: 60,
        last_discovery_at: now,
      },
      makeMockInterfaces(2, slotMs - 60_000),
      slotMs,
      minTs,
      malformedGetTransport,
    );
    assert.equal(malformedOutcome.error, null);
    assert.equal(malformedOutcome.samples.length, 2);

    // 13. Chunked async hourly maintenance (>5,000-row delete batching) & decoupled poll-slot guard
    assert.ok(REDISCOVERY_CONCURRENCY >= 1 && REDISCOVERY_CONCURRENCY <= 3, 'Rediscovery concurrency must stay low (2-3)');
    const bulkDeleteIfInsert = db
      .prepare(
        `INSERT INTO interfaces (host_id, if_index, if_descr, speed_bps, updated_at)
         VALUES (?, 1001, 'Gi0/24', 1000000000, ?)`,
      )
      .run(hostRow.id, now);
    const bulkDeleteIfId = Number(bulkDeleteIfInsert.lastInsertRowid);
    const insertOld1mTx = db.transaction(() => {
      for (let i = 0; i < 6_200; i += 1) {
        insert1m.run(bulkDeleteIfId, now - 49 * 3600 - i * 60, 100, 200);
      }
    });
    insertOld1mTx();

    const asyncMaint = await runHourlyRollupsAndMaintenanceAsync(db, now);
    assert.ok(asyncMaint.prunedRows >= 6_200, 'Chunked async maintenance must prune all >48h rows');
    const remainingOldRows = db
      .prepare('SELECT COUNT(*) AS cnt FROM metrics_1m WHERE interface_id = ? AND ts < ?')
      .get(bulkDeleteIfId, now - 48 * 3600) as { cnt: number };
    assert.equal(remainingOldRows.cnt, 0, 'Zero expired 1m rows should remain after chunked pruning');

    const asyncStaleInsert = db
      .prepare(
        `INSERT INTO interfaces (host_id, if_index, if_descr, speed_bps, is_hidden, is_stale, stale_since, updated_at)
         VALUES (?, 1002, 'GPON0/1:102', 0, 0, 1, ?, ?)`,
      )
      .run(hostRow.id, now - 31 * 86400, now - 31 * 86400);
    const asyncStaleId = Number(asyncStaleInsert.lastInsertRowid);
    const asyncPurged = await purgeStaleInterfacesAsync(db, 30, now);
    assert.equal(asyncPurged, 1, 'Async stale interface purge must remove expired stale interface');
    assert.equal(db.prepare('SELECT id FROM interfaces WHERE id = ?').get(asyncStaleId), undefined);

    scheduler.markPendingMaintenance('hourly');
    assert.equal(scheduler.getTelemetry().lastRollupHourlyAt, null);
    await scheduler.runPollSlotWithWatchdog(3, async () => {
      // Attempting to drain maintenance while a poll slot is in-flight must be a no-op
      await scheduler.drainPendingMaintenance();
      assert.equal(
        scheduler.getTelemetry().lastRollupHourlyAt,
        null,
        'Hourly maintenance must not run while an SNMP poll slot is active',
      );
    });
    await scheduler.drainPendingMaintenance();
    assert.ok(
      scheduler.getTelemetry().lastRollupHourlyAt !== null,
      'Hourly maintenance must run once poll slots are idle',
    );

    // 14. Chunked non-blocking 5m rollup across multiple interfaces with inter-chunk pause
    const chunkIfIds: number[] = [];
    const chunkBaseTs = Math.floor((now - 900) / 300) * 300;
    const insertChunkIf = db.prepare(
      `INSERT INTO interfaces (host_id, if_index, if_descr, speed_bps, updated_at)
       VALUES (?, ?, ?, 1000000000, ?)`,
    );
    const insertChunkTx = db.transaction(() => {
      for (let idx = 0; idx < 250; idx += 1) {
        const resIf = insertChunkIf.run(hostRow.id, 2000 + idx, `Gi1/${idx}`, now);
        const cIfId = Number(resIf.lastInsertRowid);
        chunkIfIds.push(cIfId);
        insert1m.run(cIfId, chunkBaseTs, 1000 + idx, 500 + idx);
        insert1m.run(cIfId, chunkBaseTs + 60, 2000 + idx, 1000 + idx);
      }
    });
    insertChunkTx();

    db.prepare("DELETE FROM rollup_state WHERE tier = '5m'").run();
    const chunkedStats = await runRollup5mDetailedAsync(db, chunkBaseTs + 300, {
      chunkSize: 100,
      chunkPauseMs: 5,
    });
    assert.ok(chunkedStats.rolledBuckets >= 250, 'Chunked 5m rollup must aggregate all 250 interfaces');
    assert.ok(chunkedStats.chunks >= 3, `Expected >= 3 chunks for 250 interfaces at chunkSize=100, got ${chunkedStats.chunks}`);
    assert.ok(chunkedStats.pausedMs >= 10, `Expected inter-chunk pause >= 10ms, got ${chunkedStats.pausedMs}`);
    const checkChunkRow = db
      .prepare('SELECT in_avg, in_max, samples FROM metrics_5m WHERE interface_id = ? AND ts = ?')
      .get(chunkIfIds[0]!, chunkBaseTs) as { in_avg: number; in_max: number; samples: number } | undefined;
    assert.deepEqual(checkChunkRow, { in_avg: 1500, in_max: 2000, samples: 2 });

    // 15. Smart SNMP host backoff (cooldown on consecutive full timeouts, reset on recovery)
    resetHostSnmpBackoff();
    const backoffHostId = Number(
      db
        .prepare(
          `INSERT INTO hosts (hostname, group_name, source_path, ip, snmp_version, snmp_community, snmp_counter_bits, status, created_at, updated_at)
           VALUES ('timeout-sw-01', 'access', 'access_switches/timeout-sw-01', '198.51.100.250', 2, 'publicro', 64, 'UP', ?, ?)`,
        )
        .run(now, now).lastInsertRowid,
    );
    const backoffIfId = Number(
      db
        .prepare(
          `INSERT INTO interfaces (host_id, if_index, if_descr, if_name, speed_bps, updated_at)
           VALUES (?, 1, 'Gi0/1', 'Gi0/1', 1000000000, ?)`,
        )
        .run(backoffHostId, now).lastInsertRowid,
    );

    let transportCalls = 0;
    let shouldTimeout = true;
    const backoffTransportFactory: SnmpPollTransportFactory = () => {
      transportCalls += 1;
      return {
        get: async (oids) => {
          if (shouldTimeout) {
            throw new Error('RequestTimedOutError: Request timed out');
          }
          if (oids.length === 1 && oids[0] === '1.3.6.1.2.1.1.3.0') {
            return [{ oid: oids[0], type: snmp.ObjectType.TimeTicks, value: 200_000 }];
          }
          return oids.map((oid) => ({ oid, type: snmp.ObjectType.Counter64, value: 1_000_000n }));
        },
        close: () => { },
      };
    };

    const tStartMs = now * 1000;
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await runSnmpPoll(
        db,
        [backoffHostId],
        1,
        undefined,
        tStartMs + cycle * 60_000,
        now + cycle * 60,
        backoffTransportFactory,
        { hostTimeoutMs: 1000, backoffThreshold: 3, backoffMinutes: 5 },
      );
    }
    assert.equal(transportCalls, 3, 'First 3 consecutive timeouts should attempt SNMP');
    assert.equal(getHostSnmpBackoffState(backoffHostId).consecutiveTimeouts, 3);
    assert.ok(getHostSnmpBackoffState(backoffHostId).backoffUntilMs !== null);

    // Next 4 minutes must be skipped without calling transport
    for (let cycle = 3; cycle <= 6; cycle += 1) {
      const skippedRes = await runSnmpPoll(
        db,
        [backoffHostId],
        1,
        undefined,
        tStartMs + cycle * 60_000,
        now + cycle * 60,
        backoffTransportFactory,
        { hostTimeoutMs: 1000, backoffThreshold: 3, backoffMinutes: 5 },
      );
      assert.equal(skippedRes.backedOffHosts, 1);
    }
    assert.equal(transportCalls, 3, 'Host in cooldown must not invoke SNMP transport');

    // At +5m after cooldown started (cycle 2 + 5m = minute 7), host retries and recovers
    shouldTimeout = false;
    await runSnmpPoll(
      db,
      [backoffHostId],
      1,
      undefined,
      tStartMs + 7 * 60_000,
      now + 7 * 60,
      backoffTransportFactory,
      { hostTimeoutMs: 1000, backoffThreshold: 3, backoffMinutes: 5 },
    );
    assert.equal(transportCalls, 4, 'Host must retry once backoff cooldown expires');
    assert.equal(getHostSnmpBackoffState(backoffHostId).consecutiveTimeouts, 0, 'Successful poll must reset backoff');
    assert.ok(
      db.prepare('SELECT last_in_octets FROM interface_poll_state WHERE interface_id = ?').get(backoffIfId),
    );

    // 16. PollWriteBuffer batching, coalescing & in-memory baseline continuity
    const bufHostId = Number(
      db
        .prepare(
          `INSERT INTO hosts (hostname, group_name, source_path, ip, snmp_version, snmp_community, snmp_counter_bits, status, created_at, updated_at)
           VALUES ('buf-sw-01', 'access', 'access_switches/buf-sw-01', '198.51.100.251', 2, 'publicro', 64, 'UP', ?, ?)`,
        )
        .run(now, now).lastInsertRowid,
    );
    const bufIfId = Number(
      db
        .prepare(
          `INSERT INTO interfaces (host_id, if_index, if_descr, if_name, speed_bps, updated_at)
           VALUES (?, 1, 'Gi0/1', 'Gi0/1', 1000000000, ?)`,
        )
        .run(bufHostId, now).lastInsertRowid,
    );

    const writeBuffer = new PollWriteBuffer(db);
    let octetsCounter = 1_000n;
    const bufferedTransportFactory: SnmpPollTransportFactory = () => ({
      get: async (oids) => {
        if (oids.length === 1 && oids[0] === '1.3.6.1.2.1.1.3.0') {
          return [{ oid: oids[0], type: snmp.ObjectType.TimeTicks, value: 300_000 }];
        }
        return oids.map((oid) => ({ oid, type: snmp.ObjectType.Counter64, value: octetsCounter }));
      },
      close: () => { },
    });

    const bufBaseSlotMs = (now + 600) * 1000;
    const bufBaseMinTs = now + 600;
    // Poll 1 establishes baseline in PollWriteBuffer memory (NOT yet flushed to DB)
    await runSnmpPoll(
      db,
      [bufHostId],
      1,
      undefined,
      bufBaseSlotMs,
      bufBaseMinTs,
      bufferedTransportFactory,
      { hostTimeoutMs: 1000, writeBuffer },
    );
    assert.equal(
      db.prepare('SELECT interface_id FROM interface_poll_state WHERE interface_id = ?').get(bufIfId),
      undefined,
      'PollWriteBuffer must defer interface_poll_state writes until lazy flush',
    );
    assert.ok(
      writeBuffer.getPollState(bufIfId),
      'PollWriteBuffer must keep latest counter baseline in memory',
    );

    // Poll 2 (+1,000 octets after 25ms -> ~320 kbps < 1 Gbps) must compute rate using in-memory baseline before flushLazy!
    await new Promise((r) => setTimeout(r, 25));
    octetsCounter = 2_000n;
    const bufRes2 = await runSnmpPoll(
      db,
      [bufHostId],
      1,
      undefined,
      bufBaseSlotMs + 60_000,
      bufBaseMinTs + 60,
      bufferedTransportFactory,
      { hostTimeoutMs: 1000, writeBuffer },
    );
    assert.equal(bufRes2.samplesWritten, 1, 'Second poll must compute valid sample from in-memory pollStateCache');
    assert.deepEqual(
      db.prepare('SELECT COUNT(*) AS cnt FROM metrics_1m WHERE interface_id = ?').get(bufIfId),
      { cnt: 0 },
      'Metrics must remain buffered until flushPending runs',
    );

    const pendingRes = writeBuffer.flushPending(db);
    assert.equal(pendingRes.metricsFlushed, 1, 'flushPending must persist buffered metrics_1m in one batch');
    assert.equal(
      db.prepare('SELECT interface_id FROM interface_poll_state WHERE interface_id = ?').get(bufIfId),
      undefined,
      'flushPending must not flush lazy interface_poll_state yet',
    );
    const metricRowBuf = db
      .prepare('SELECT in_bps, out_bps FROM metrics_1m WHERE interface_id = ?')
      .get(bufIfId) as { in_bps: number; out_bps: number } | undefined;
    assert.ok(metricRowBuf && metricRowBuf.in_bps > 0, 'Flushed buffered metric must have positive bps');

    // Enqueue volatile ICMP fields and coalesce with SNMP volatile fields, then verify flushLazy persists all
    writeBuffer.enqueueHostVolatile({
      hostId: bufHostId,
      lastSeenAt: bufBaseMinTs + 60,
      latencyMs: 3.5,
      hasLatency: true,
      updatedAt: bufBaseMinTs + 60,
    });
    const lazyRes = writeBuffer.flushLazy(db);
    assert.equal(lazyRes.pollStatesFlushed, 1);
    assert.equal(lazyRes.hostVolatilesFlushed, 1);

    const flushedState = db
      .prepare('SELECT last_in_octets, last_in_bps FROM interface_poll_state WHERE interface_id = ?')
      .get(bufIfId) as { last_in_octets: string; last_in_bps: number } | undefined;
    assert.equal(flushedState?.last_in_octets, '2000');
    assert.ok((flushedState?.last_in_bps ?? 0) > 0);
    const flushedHost = db
      .prepare('SELECT latency_ms, last_poll_at FROM hosts WHERE id = ?')
      .get(bufHostId) as { latency_ms: number | null; last_poll_at: number | null };
    assert.equal(flushedHost.latency_ms, 3.5);
    assert.ok(flushedHost.last_poll_at !== null);

    // 17. Merged 5m rollup across SQLite metrics_1m + unflushed RAM buffer (and RAM-only new interface)
    const rollupMergeBaseTs = Math.floor((now - 1800) / 300) * 300;
    const mergedIf1 = Number(
      db
        .prepare(
          `INSERT INTO interfaces (host_id, if_index, if_descr, speed_bps, updated_at)
           VALUES (?, 9101, 'MergedSQLAndRAM', 1000000000, ?)`,
        )
        .run(bufHostId, now).lastInsertRowid,
    );
    const mergedIf2 = Number(
      db
        .prepare(
          `INSERT INTO interfaces (host_id, if_index, if_descr, speed_bps, updated_at)
           VALUES (?, 9102, 'RAMOnlyNewIf', 1000000000, ?)`,
        )
        .run(bufHostId, now).lastInsertRowid,
    );

    // 2 points in SQLite + overlapping point at +60 + 2 newer points in RAM buffer -> avg (1000 + 2000 + 3000 + 4000) / 4 = 2500
    insert1m.run(mergedIf1, rollupMergeBaseTs, 1000, 500);
    insert1m.run(mergedIf1, rollupMergeBaseTs + 60, 99999, 99999);

    const rollupBuffer = new PollWriteBuffer(db);
    rollupBuffer.enqueueMetric(mergedIf1, rollupMergeBaseTs + 60, 2000, 1000, false);
    rollupBuffer.enqueueMetric(mergedIf1, rollupMergeBaseTs + 120, 3000, 1500, false);
    rollupBuffer.enqueueMetric(mergedIf1, rollupMergeBaseTs + 180, 4000, 2000, false);
    rollupBuffer.enqueueMetric(mergedIf2, rollupMergeBaseTs, 6000, 3000, false);
    rollupBuffer.enqueueMetric(mergedIf2, rollupMergeBaseTs + 60, 8000, 4000, false);

    // Verify getBufferedSnapshot returns sorted slice + pollState
    rollupBuffer.enqueuePollState({
      interfaceId: mergedIf2,
      lastPollTsMs: (rollupMergeBaseTs + 60) * 1000,
      lastSysUptimeTicks: 123_456,
      lastInOctets: '5000',
      lastOutOctets: '2500',
      lastInBps: 8000,
      lastOutBps: 4000,
    });
    const snap = rollupBuffer.getBufferedSnapshot([mergedIf1, mergedIf2], rollupMergeBaseTs, rollupMergeBaseTs + 180);
    assert.deepEqual(
      snap.metricsByInterface[mergedIf1]?.map((p) => p.ts),
      [rollupMergeBaseTs + 60, rollupMergeBaseTs + 120, rollupMergeBaseTs + 180],
    );
    assert.equal(snap.pollStateByInterface[mergedIf2]?.lastInBps, 8000);

    // Set rollup_state just before rollupMergeBaseTs so only [rollupMergeBaseTs, rollupMergeBaseTs + 300) runs
    db.prepare(
      `INSERT INTO rollup_state (tier, last_bucket_ts, updated_at)
       VALUES ('5m', ?, ?)
       ON CONFLICT(tier) DO UPDATE SET last_bucket_ts = excluded.last_bucket_ts`,
    ).run(rollupMergeBaseTs - 300, now);

    const mergedRollupStats = await runRollup5mDetailedAsync(db, rollupMergeBaseTs + 300, {
      chunkSize: 100,
      chunkPauseMs: 0,
      bufferedMetrics: rollupBuffer.getBufferedMetricsMap(),
    });
    assert.ok(mergedRollupStats.rolledBuckets >= 2);
    const rolledMerged1 = db
      .prepare('SELECT in_avg, in_max, out_avg, out_max, samples FROM metrics_5m WHERE interface_id = ? AND ts = ?')
      .get(mergedIf1, rollupMergeBaseTs) as {
        in_avg: number;
        in_max: number;
        out_avg: number;
        out_max: number;
        samples: number;
      };
    assert.deepEqual(rolledMerged1, {
      in_avg: 2500,
      in_max: 4000,
      out_avg: 1250,
      out_max: 2000,
      samples: 4,
    });
    const rolledMerged2 = db
      .prepare('SELECT in_avg, in_max, out_avg, out_max, samples FROM metrics_5m WHERE interface_id = ? AND ts = ?')
      .get(mergedIf2, rollupMergeBaseTs) as {
        in_avg: number;
        in_max: number;
        out_avg: number;
        out_max: number;
        samples: number;
      };
    assert.deepEqual(rolledMerged2, {
      in_avg: 7000,
      in_max: 8000,
      out_avg: 3500,
      out_max: 4000,
      samples: 2,
    });

    // 18. Graceful shutdown (PollerScheduler.stop()) flushes both metrics_1m AND interface_poll_state
    const shutdownScheduler = new PollerScheduler(
      db,
      { hostsDir, snmpConcurrency: 1, demoMode: false },
      () => { },
    );
    await shutdownScheduler.runPollSlotWithWatchdog(5, async () => {
      // Simulate direct poller buffering into shutdownScheduler's internal PollWriteBuffer via flush test
      // by inspecting flushMetrics/flushAll after enqueueing through runSnmpPoll:
    });
    // Use internal scheduler buffer via getBufferedMetricsSnapshot after running a poll against scheduler's writeBuffer
    // Trigger stop() on a scheduler whose writeBuffer has queued metrics + pollState
    const internalBuffer = (shutdownScheduler as unknown as { writeBuffer: PollWriteBuffer }).writeBuffer;
    const shutdownTs = rollupMergeBaseTs + 900;
    internalBuffer.enqueueMetric(mergedIf2, shutdownTs, 11_111, 22_222, false);
    internalBuffer.enqueuePollState({
      interfaceId: mergedIf2,
      lastPollTsMs: shutdownTs * 1000,
      lastSysUptimeTicks: 999_000,
      lastInOctets: '999999',
      lastOutOctets: '888888',
      lastInBps: 11_111,
      lastOutBps: 22_222,
    });
    assert.equal(
      db.prepare('SELECT in_bps FROM metrics_1m WHERE interface_id = ? AND ts = ?').get(mergedIf2, shutdownTs),
      undefined,
    );
    await shutdownScheduler.stop();
    const afterShutdownMetric = db
      .prepare('SELECT in_bps, out_bps FROM metrics_1m WHERE interface_id = ? AND ts = ?')
      .get(mergedIf2, shutdownTs) as { in_bps: number; out_bps: number } | undefined;
    assert.deepEqual(afterShutdownMetric, { in_bps: 11_111, out_bps: 22_222 });
    const afterShutdownState = db
      .prepare('SELECT last_in_octets, last_in_bps FROM interface_poll_state WHERE interface_id = ?')
      .get(mergedIf2) as { last_in_octets: string; last_in_bps: number } | undefined;
    assert.deepEqual(afterShutdownState, { last_in_octets: '999999', last_in_bps: 11_111 });

    // 19. Slot watchdog AbortSignal actually cancels stuck SNMP transports and ICMP checks
    let closedByWatchdog = false;
    let startedQueuedHosts = 0;
    const watchdogAbortScheduler = new PollerScheduler(
      db,
      { hostsDir, snmpConcurrency: 1, slotWatchdogMs: 80 },
      () => { },
    );
    const watchdogResult = await watchdogAbortScheduler.runPollSlotWithWatchdog(4, async (_activeHosts, signal) => {
      await runSnmpPoll(
        db,
        [bufHostId],
        1,
        undefined,
        bufBaseSlotMs + 120_000,
        bufBaseMinTs + 120,
        () => {
          startedQueuedHosts += 1;
          return {
            get: () => new Promise(() => { }),
            close: () => {
              closedByWatchdog = true;
            },
          };
        },
        { hostTimeoutMs: 10_000, signal, writeBuffer },
      );
    });
    assert.equal(watchdogResult.timedOut, true);
    assert.equal(startedQueuedHosts, 1);
    assert.equal(closedByWatchdog, true, 'Watchdog AbortSignal must close active SNMP transport');

    const preAbortedController = new AbortController();
    preAbortedController.abort(new Error('pre-aborted'));
    const abortedIcmp = await runIcmpCheck(db, [bufHostId], { signal: preAbortedController.signal });
    assert.equal(abortedIcmp.timedOut, true, 'Pre-aborted ICMP check must abort immediately');
    assert.deepEqual(abortedIcmp.upHostIds, []);

    // 18. Managed WAL checkpoint & > threshold TRUNCATE safety valve
    assert.ok(getWalFileSizeBytes(db) > 0, 'WAL file should be non-empty after writes with wal_autocheckpoint=0');
    const safetyValveRes = runManagedWalCheckpoint(db, { truncateThresholdBytes: 1 });
    assert.equal(safetyValveRes.mode, 'truncate', 'Safety valve must escalate to TRUNCATE when WAL exceeds threshold');
    assert.equal(safetyValveRes.walBytesAfter, 0, 'TRUNCATE safety valve must reset WAL file size to 0 bytes');

    // 20. Non-blocking chunked hourly maintenance (30m/2h/1d rollups + 70k+ row retention prune + WAL checkpoints)
    assert.ok(
      DEFAULT_PRUNE_BATCH_SIZE >= 2000 && DEFAULT_PRUNE_BATCH_SIZE <= 5000,
      'DEFAULT_PRUNE_BATCH_SIZE must be within 2,000–5,000 rows',
    );
    assert.ok(
      DEFAULT_PRUNE_PAUSE_MS >= 50 && DEFAULT_PRUNE_PAUSE_MS <= 100,
      'DEFAULT_PRUNE_PAUSE_MS must be within 50–100ms',
    );
    assert.ok(
      WAL_CHECKPOINT_BATCH_INTERVAL >= 20 && WAL_CHECKPOINT_BATCH_INTERVAL <= 30,
      'WAL_CHECKPOINT_BATCH_INTERVAL must be within 20–30 batches',
    );

    const maintNow = Math.ceil((now + 7200) / 86400) * 86400 + 86400;
    const cascadeIfIds: number[] = [];
    const insert5mSeed = db.prepare(
      'INSERT OR REPLACE INTO metrics_5m (interface_id, ts, in_avg, in_max, out_avg, out_max, samples) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const insert30mSeed = db.prepare(
      'INSERT OR REPLACE INTO metrics_30m (interface_id, ts, in_avg, in_max, out_avg, out_max, samples) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const insert2hSeed = db.prepare(
      'INSERT OR REPLACE INTO metrics_2h (interface_id, ts, in_avg, in_max, out_avg, out_max, samples) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );

    let singleBulkIfId = 0;
    const seedHourlyTx = db.transaction(() => {
      for (let i = 0; i < 150; i += 1) {
        const resIf = insertChunkIf.run(hostRow.id, 5000 + i, `Te0/${i}`, now);
        const cIfId = Number(resIf.lastInsertRowid);
        cascadeIfIds.push(cIfId);
        // 2 completed 30m buckets: [maintNow - 3600, maintNow - 1800) and [maintNow - 1800, maintNow)
        insert5mSeed.run(cIfId, maintNow - 3600, 1000, 1200, 500, 600, 5);
        insert5mSeed.run(cIfId, maintNow - 1800, 2000, 2400, 1000, 1200, 5);
        // 1 completed 2h bucket: [maintNow - 7200, maintNow)
        insert30mSeed.run(cIfId, maintNow - 7200, 1500, 2400, 750, 1200, 10);
        // 1 completed 1d bucket: [maintNow - 86400, maintNow)
        insert2hSeed.run(cIfId, maintNow - 86400, 1500, 2400, 750, 1200, 20);
      }

      // 20 interfaces * 3,000 expired 1m rows = 60,000 rows (+ 5 fresh rows each)
      for (let i = 0; i < 20; i += 1) {
        const pIfId = cascadeIfIds[i]!;
        for (let j = 0; j < 3_000; j += 1) {
          insert1m.run(pIfId, maintNow - 49 * 3600 - j * 60, 500 + i, 250 + i);
        }
        for (let k = 0; k < 5; k += 1) {
          insert1m.run(pIfId, maintNow - 600 + k * 60, 9000 + k, 4500 + k);
        }
      }

      // Single interface with 10,500 expired rows + 3 fresh rows to verify multi-batch boundary pruning
      singleBulkIfId = Number(insertChunkIf.run(hostRow.id, 6000, 'Te1/0', now).lastInsertRowid);
      for (let j = 0; j < 10_500; j += 1) {
        insert1m.run(singleBulkIfId, maintNow - 49 * 3600 - j * 60, 777, 333);
      }
      for (let k = 0; k < 3; k += 1) {
        insert1m.run(singleBulkIfId, maintNow - 300 + k * 60, 8888, 4444);
      }
    });
    seedHourlyTx();

    const setRollupStateStmt = db.prepare(
      `INSERT INTO rollup_state (tier, last_bucket_ts, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(tier) DO UPDATE SET last_bucket_ts = excluded.last_bucket_ts`,
    );
    setRollupStateStmt.run('5m', maintNow - 600, now);
    setRollupStateStmt.run('30m', maintNow - 5400, now);
    setRollupStateStmt.run('2h', maintNow - 14400, now);
    setRollupStateStmt.run('1d', maintNow - 2 * 86400, now);

    let tickCount = 0;
    let maxTickGapMs = 0;
    let lastTickAt = Date.now();
    const tickTimer = setInterval(() => {
      const nowTick = Date.now();
      maxTickGapMs = Math.max(maxTickGapMs, nowTick - lastTickAt);
      lastTickAt = nowTick;
      tickCount += 1;
    }, 20);

    let largeMaint;
    try {
      largeMaint = await runHourlyRollupsAndMaintenanceAsync(db, maintNow, {
        chunkSize: 100,
        chunkPauseMs: 15,
        pruneBatchSize: 2000,
        prunePauseMs: 20,
        walCheckpointEveryBatches: 10,
        walCheckpointTriggerBytes: 4 * 1024 * 1024,
      });
    } finally {
      clearInterval(tickTimer);
    }

    assert.ok(
      largeMaint.prunedRows >= 70_500,
      `Expected >= 70,500 pruned rows across 21 interfaces, got ${largeMaint.prunedRows}`,
    );
    assert.ok(largeMaint.rolled30m >= 300, `Expected >= 300 30m buckets, got ${largeMaint.rolled30m}`);
    assert.ok(largeMaint.rolled2h >= 150, `Expected >= 150 2h buckets, got ${largeMaint.rolled2h}`);
    assert.ok(largeMaint.rolled1d >= 150, `Expected >= 150 1d buckets, got ${largeMaint.rolled1d}`);
    assert.ok((largeMaint.rollupChunks ?? 0) >= 6, `Expected >= 6 rollup chunks, got ${largeMaint.rollupChunks}`);
    assert.ok((largeMaint.pruneBatches ?? 0) >= 35, `Expected >= 35 prune batches, got ${largeMaint.pruneBatches}`);
    assert.ok(
      (largeMaint.passiveCheckpoints ?? 0) >= 3,
      `Expected >= 3 passive WAL checkpoints during large prune, got ${largeMaint.passiveCheckpoints}`,
    );
    assert.ok((largeMaint.pausedMs ?? 0) >= 500, `Expected >= 500ms total chunk/prune pauses, got ${largeMaint.pausedMs}`);
    assert.ok(tickCount >= 10, `Concurrent 20ms timer must fire >= 10 times during maintenance, got ${tickCount}`);
    assert.ok(maxTickGapMs < 500, `Concurrent timer must not stall (>500ms); max gap was ${maxTickGapMs}ms`);
    assert.ok(
      getWalFileSizeBytes(db) < 128 * 1024 * 1024,
      `WAL size must remain well under 128 MB, got ${getWalFileSizeBytes(db)} bytes`,
    );

    // Verify all expired rows deleted and all fresh rows preserved on multi-interface & single-interface targets
    const cutoff1m = maintNow - 48 * 3600;
    for (let i = 0; i < 20; i += 1) {
      const pIfId = cascadeIfIds[i]!;
      const expCount = (
        db.prepare('SELECT COUNT(*) AS cnt FROM metrics_1m WHERE interface_id = ? AND ts < ?').get(pIfId, cutoff1m) as {
          cnt: number;
        }
      ).cnt;
      assert.equal(expCount, 0, `Interface ${pIfId} must have 0 expired rows`);
      const freshCount = (
        db.prepare('SELECT COUNT(*) AS cnt FROM metrics_1m WHERE interface_id = ? AND ts >= ?').get(pIfId, cutoff1m) as {
          cnt: number;
        }
      ).cnt;
      assert.equal(freshCount, 5, `Interface ${pIfId} must retain all 5 fresh rows`);
    }
    const singleExpCount = (
      db
        .prepare('SELECT COUNT(*) AS cnt FROM metrics_1m WHERE interface_id = ? AND ts < ?')
        .get(singleBulkIfId, cutoff1m) as { cnt: number }
    ).cnt;
    assert.equal(singleExpCount, 0, 'Single bulk interface must have 0 expired rows');
    const singleFreshCount = (
      db
        .prepare('SELECT COUNT(*) AS cnt FROM metrics_1m WHERE interface_id = ? AND ts >= ?')
        .get(singleBulkIfId, cutoff1m) as { cnt: number }
    ).cnt;
    assert.equal(singleFreshCount, 3, 'Single bulk interface must retain all 3 fresh rows');

    console.log('Phase 2 worker verification PASSED:', {
      configSync: 'ok',
      fpingParser: 'ok',
      counterWrapAndRebootMath: 'ok',
      autoHide: 'ok',
      slotSchedulingAndBatching: 'ok',
      des3200FallbackAndSnmpDownSpan: 'ok',
      slotWatchdogAndTimeoutGuards: 'ok',
      rollupWeightedAvg: row30m,
      prunedRows: maint.prunedRows,
    });
  } finally {
    clearHostSnmpCapabilities();
    closeDb(db);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runWorkerVerification().catch((err) => {
  console.error('Worker verification FAILED:', err);
  process.exit(1);
});
