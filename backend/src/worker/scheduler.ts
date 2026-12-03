import type { SqliteDatabase } from '../db/connection.js';
import { getAutoRediscoveryInterval, getStaleInterfaceRetentionDays } from '../db/queries/settings.js';
import { runDemoPollTick } from '../demo/demoData.js';
import { getHostsDirSignature, syncHostConfigs, type ConfigSyncResult } from './configSync.js';
import { runIcmpCheck } from './icmpChecker.js';
import { discoverHostInterfaces, discoverHostsBatch, type DiscoveryResult } from './snmpDiscovery.js';
import { runSnmpPoll } from './snmpPoller.js';
import {
  ICMP_BATCH_TIMEOUT_MS,
  SLOT_WATCHDOG_TIMEOUT_MS,
  workerLogger,
} from './snmpUtils.js';
import {
  purgeStaleInterfacesAsync,
  runHourlyRollupsAndMaintenanceAsync,
  runRollup5mAsync,
} from './rollupEngine.js';
import type { WorkerTelemetry } from './ipc.js';

export const POLL_SLOT_COUNT = 12;
export const POLL_SLOT_STEP_MS = 4_000;
export const REDISCOVERY_CONCURRENCY = 2;
const MINUTE_MS = 60_000;

export interface ScheduledPollSlot {
  slot: number;
  scheduledSlotMs: number;
  nominalMinuteTs: number;
  delayMs: number;
}

/**
 * Computes the next clock-aligned 4s poll slot in [0s..44s] of a minute,
 * leaving a 16s safety margin before :00s so late slots never spill into minute + 1.
 */
export function computeNextPollSlot(nowMs: number): ScheduledPollSlot {
  const minuteStartMs = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  const nextGridMs = nowMs + (POLL_SLOT_STEP_MS - (nowMs % POLL_SLOT_STEP_MS));
  const gridSlot = Math.floor((nextGridMs - minuteStartMs) / POLL_SLOT_STEP_MS);

  if (gridSlot < POLL_SLOT_COUNT) {
    return {
      slot: gridSlot,
      scheduledSlotMs: nextGridMs,
      nominalMinuteTs: Math.floor(nextGridMs / MINUTE_MS) * 60,
      delayMs: nextGridMs - nowMs,
    };
  }

  const nextMinuteMs = minuteStartMs + MINUTE_MS;
  return {
    slot: 0,
    scheduledSlotMs: nextMinuteMs,
    nominalMinuteTs: Math.floor(nextMinuteMs / MINUTE_MS) * 60,
    delayMs: nextMinuteMs - nowMs,
  };
}

export interface SchedulerConfig {
  hostsDir: string;
  snmpConcurrency: number;
  demoMode?: boolean;
  slotWatchdogMs?: number;
  hostPollTimeoutMs?: number;
  icmpTimeoutMs?: number;
}

interface ActiveHostMarker {
  hostId: number;
  hostname: string;
  ip: string;
  phase: 'icmp' | 'snmp';
}

export interface SnmpPollHistoryEntry {
  tsMs: number;
  attempts: number;
  failed: number;
}

export class SnmpSuccessTracker {
  private readonly entries: SnmpPollHistoryEntry[] = [];
  private readonly windowMs: number;

  constructor(windowMs: number = 3_600_000) {
    this.windowMs = windowMs;
  }

  public record(attempts: number, failed: number, nowMs: number = Date.now()): void {
    this.prune(nowMs);
    if (attempts > 0) {
      this.entries.push({ tsMs: nowMs, attempts, failed: Math.max(0, Math.min(failed, attempts)) });
    }
  }

  public getSummary(nowMs: number = Date.now()): { successRate: number | null; failedPolls: number } {
    this.prune(nowMs);
    let totalAttempts = 0;
    let totalFailed = 0;
    for (const entry of this.entries) {
      totalAttempts += entry.attempts;
      totalFailed += entry.failed;
    }
    if (totalAttempts === 0) {
      return { successRate: null, failedPolls: 0 };
    }
    const rate = Math.round(((totalAttempts - totalFailed) / totalAttempts) * 1000) / 10;
    return { successRate: Math.max(0, Math.min(100, rate)), failedPolls: totalFailed };
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    while (this.entries.length > 0 && this.entries[0]!.tsMs < cutoff) {
      this.entries.shift();
    }
  }
}

export class PollerScheduler {
  private readonly db: SqliteDatabase;
  private readonly config: SchedulerConfig;
  private readonly onTelemetry: (telemetry: WorkerTelemetry) => void;

  private readonly telemetry: WorkerTelemetry;
  private timers: NodeJS.Timeout[] = [];
  private pollTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  private isSyncRunning = false;
  private readonly runningSlots = new Set<number>();
  private readonly slotActiveHosts = new Map<number, Map<number, ActiveHostMarker>>();
  private isRollup5mRunning = false;
  private isHourlyRunning = false;
  private isDiscoveryRunning = false;
  private isMaintenanceRunning = false;
  private pending5mRollup = false;
  private pendingWalCheckpoint = false;
  private pendingHourlyMaintenance = false;
  private pendingDailyStalePurge = false;
  private oldestPendingMaintenanceMs: number | null = null;
  private lastHostsDirSignature = '';
  private activePromises = new Set<Promise<unknown>>();
  private readonly snmpSuccessTracker = new SnmpSuccessTracker();

  constructor(
    db: SqliteDatabase,
    config: SchedulerConfig,
    onTelemetry: (telemetry: WorkerTelemetry) => void,
  ) {
    this.db = db;
    this.config = config;
    this.onTelemetry = onTelemetry;
    const now = Math.floor(Date.now() / 1000);
    this.telemetry = {
      startedAt: now,
      lastHeartbeatAt: now,
      lastPingDurationMs: null,
      lastSnmpDurationMs: null,
      lastSyncAt: null,
      lastRollup5mAt: null,
      lastRollupHourlyAt: null,
      anomaliesDetected: 0,
      snmpSuccessRate1h: null,
      snmpFailedPolls1h: 0,
    };
  }

  public getTelemetry(): WorkerTelemetry {
    const summary = this.snmpSuccessTracker.getSummary();
    this.telemetry.snmpSuccessRate1h = summary.successRate;
    this.telemetry.snmpFailedPolls1h = summary.failedPolls;
    return { ...this.telemetry };
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.activePromises.add(promise);
    void promise.finally(() => {
      this.activePromises.delete(promise);
    });
    return promise;
  }

  private scheduleNextPollSlot(referenceNowMs: number = Date.now()): void {
    if (this.stopped) {
      return;
    }
    const next = computeNextPollSlot(referenceNowMs);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (this.stopped) {
        return;
      }
      // Schedule next slot using max(now, scheduledSlotMs) so early timer wakeups never re-fire the same slot
      this.scheduleNextPollSlot(Math.max(Date.now(), next.scheduledSlotMs));
      void this.track(this.runPollTick(next.slot, next.scheduledSlotMs, next.nominalMinuteTs));
    }, next.delayMs);
  }

  private runDemoTickAndTelemetry(): void {
    if (this.stopped) {
      return;
    }
    try {
      const res = runDemoPollTick(this.db);
      this.telemetry.lastPingDurationMs = res.pingDurationMs;
      this.telemetry.lastSnmpDurationMs = res.snmpDurationMs;
      this.telemetry.lastHeartbeatAt = Math.floor(Date.now() / 1000);
      this.snmpSuccessTracker.record(res.hostsPolled, 0);
      this.onTelemetry(this.getTelemetry());
    } catch (err) {
      console.error('[pollerWorker] Demo poll tick error:', err);
    }
  }

  public async start(): Promise<void> {
    if (this.config.demoMode) {
      // Synthetic demo poller: skip real host config sync, ICMP, and SNMP completely
      this.runDemoTickAndTelemetry();
      this.timers.push(
        setInterval(() => {
          this.runDemoTickAndTelemetry();
        }, 60_000),
      );
    } else {
      // Initial startup sync (non-blocking if hostsDir isn't mounted yet)
      await this.triggerSyncHosts();

      // Self-correcting clock-aligned 4s slot scheduling (12 slots in 0s..44s, 16s margin before :00s)
      this.scheduleNextPollSlot();

      // 6h: SNMP interface rediscovery across all UP hosts
      this.timers.push(
        setInterval(() => {
          void this.track(this.triggerDiscoverAll());
        }, 6 * 60 * 60_000),
      );

      // 24h: daily stale virtual interface cleanup (queued between poll cycles)
      this.timers.push(
        setInterval(() => {
          this.markPendingMaintenance('daily');
        }, 24 * 60 * 60_000),
      );
    }

    // 5m: host config sync (in non-demo mode) + 5m rollup (queued between poll cycles)
    this.timers.push(
      setInterval(() => {
        if (!this.config.demoMode) {
          void this.track(this.triggerSyncHosts());
        }
        this.markPendingMaintenance('5m');
      }, 5 * 60_000),
    );

    // 15m: periodic passive WAL checkpoint (queued between poll cycles)
    this.timers.push(
      setInterval(() => {
        if (!this.stopped) {
          this.markPendingMaintenance('wal');
        }
      }, 15 * 60_000),
    );

    // 1h: cascading 30m/2h/1d rollups + retention pruning + vacuum (queued between poll cycles)
    this.timers.push(
      setInterval(() => {
        this.markPendingMaintenance('hourly');
      }, 60 * 60_000),
    );

    // 10s: heartbeat telemetry to main thread
    this.timers.push(
      setInterval(() => {
        this.telemetry.lastHeartbeatAt = Math.floor(Date.now() / 1000);
        this.onTelemetry(this.getTelemetry());
      }, 10_000),
    );
  }

  public async stop(timeoutMs: number = 4000): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.timers) {
      clearInterval(timer);
    }
    this.timers = [];

    if (this.activePromises.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this.activePromises)),
        new Promise((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }
  }

  public async triggerSyncHosts(): Promise<ConfigSyncResult> {
    if (this.config.demoMode) {
      return {
        aborted: true,
        reason: 'Host config sync is disabled in Demo Mode',
        groupsScanned: 0,
        filesScanned: 0,
        included: 0,
        skippedDisabled: 0,
        skippedInvalid: 0,
        archived: 0,
        newlyActivatedHostIds: [],
        configChangedHostIds: [],
      };
    }
    if (this.isSyncRunning) {
      return {
        aborted: true,
        reason: 'Sync already in progress',
        groupsScanned: 0,
        filesScanned: 0,
        included: 0,
        skippedDisabled: 0,
        skippedInvalid: 0,
        archived: 0,
        newlyActivatedHostIds: [],
        configChangedHostIds: [],
      };
    }

    this.isSyncRunning = true;
    try {
      const result = syncHostConfigs(this.db, this.config.hostsDir);
      this.lastHostsDirSignature = getHostsDirSignature(this.config.hostsDir);
      this.telemetry.lastSyncAt = Math.floor(Date.now() / 1000);

      const rediscoverIds = Array.from(
        new Set([...result.newlyActivatedHostIds, ...result.configChangedHostIds]),
      );
      if (!result.aborted && rediscoverIds.length > 0 && !this.stopped) {
        await discoverHostsBatch(this.db, rediscoverIds, this.getRediscoveryConcurrency());
      }

      return result;
    } finally {
      this.isSyncRunning = false;
    }
  }

  public async triggerDiscoverHost(hostId: number): Promise<DiscoveryResult> {
    if (this.config.demoMode) {
      return {
        hostId,
        ok: false,
        discoveredCount: 0,
        error: 'SNMP discovery is disabled in Demo Mode',
      };
    }
    return discoverHostInterfaces(this.db, hostId);
  }

  public async triggerDiscoverAll(): Promise<DiscoveryResult[]> {
    if (this.config.demoMode || this.isDiscoveryRunning) {
      return [];
    }
    this.isDiscoveryRunning = true;
    const startedAt = Date.now();
    try {
      const upHosts = this.db
        .prepare("SELECT id FROM hosts WHERE is_archived = 0 AND status = 'UP'")
        .all() as { id: number }[];
      const ids = upHosts.map((h) => h.id);
      const results = await discoverHostsBatch(this.db, ids, this.getRediscoveryConcurrency());
      const durationMs = Date.now() - startedAt;
      if (durationMs > 1000) {
        workerLogger.warn(
          { durationMs, hostCount: ids.length, concurrency: this.getRediscoveryConcurrency() },
          `Auto-rediscovery (all UP hosts) took ${durationMs}ms (>1000ms)`,
        );
      }
      return results;
    } finally {
      this.isDiscoveryRunning = false;
    }
  }

  public getRunningSlots(): number[] {
    return Array.from(this.runningSlots).sort((a, b) => a - b);
  }

  public async runPollSlotWithWatchdog(
    slot: number,
    work: (activeHosts: Map<number, ActiveHostMarker>) => Promise<void>,
  ): Promise<{ skipped: boolean; timedOut: boolean }> {
    if (this.stopped || this.runningSlots.has(slot)) {
      if (!this.stopped) {
        const active = Array.from(this.slotActiveHosts.get(slot)?.values() ?? []);
        workerLogger.warn(
          { slot, activeHosts: active },
          'Skipping poll slot because previous execution is still locked',
        );
      }
      return { skipped: true, timedOut: false };
    }

    const slotWatchdogMs = this.config.slotWatchdogMs ?? SLOT_WATCHDOG_TIMEOUT_MS;
    const activeHosts = new Map<number, ActiveHostMarker>();
    this.runningSlots.add(slot);
    this.slotActiveHosts.set(slot, activeHosts);

    let released = false;
    let timedOut = false;
    let watchdogTimer: NodeJS.Timeout | null = null;

    const releaseSlot = (): void => {
      if (released) return;
      released = true;
      this.runningSlots.delete(slot);
      this.slotActiveHosts.delete(slot);
    };

    const watchdogPromise = new Promise<void>((resolve) => {
      watchdogTimer = setTimeout(() => {
        if (released) {
          resolve();
          return;
        }
        timedOut = true;
        const stuckHosts = Array.from(activeHosts.values());
        workerLogger.warn(
          {
            slot,
            timeoutMs: slotWatchdogMs,
            stuckHosts,
          },
          'Slot watchdog timeout exceeded; force-releasing slot lock',
        );
        releaseSlot();
        resolve();
      }, slotWatchdogMs);
    });

    const guardedWork = (async () => {
      try {
        await work(activeHosts);
      } catch (err) {
        console.error(`[pollerWorker] Poll slot ${slot} error:`, err);
      }
    })();

    try {
      await Promise.race([guardedWork, watchdogPromise]);
      return { skipped: false, timedOut };
    } finally {
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
      releaseSlot();
    }
  }

  private getRediscoveryConcurrency(): number {
    return Math.max(1, Math.min(REDISCOVERY_CONCURRENCY, this.config.snmpConcurrency));
  }

  public markPendingMaintenance(kind: '5m' | 'wal' | 'hourly' | 'daily'): void {
    if (this.stopped) {
      return;
    }
    switch (kind) {
      case '5m':
        this.pending5mRollup = true;
        break;
      case 'wal':
        this.pendingWalCheckpoint = true;
        break;
      case 'hourly':
        this.pendingHourlyMaintenance = true;
        break;
      case 'daily':
        this.pendingDailyStalePurge = true;
        break;
    }
    this.oldestPendingMaintenanceMs ??= Date.now();

    // In demo mode there are no SNMP poll slots, so run maintenance right away.
    if (this.config.demoMode && this.runningSlots.size === 0) {
      void this.track(this.drainPendingMaintenance());
    }
  }

  private hasPendingMaintenance(): boolean {
    return (
      this.pendingHourlyMaintenance ||
      this.pending5mRollup ||
      this.pendingDailyStalePurge ||
      this.pendingWalCheckpoint
    );
  }

  public async drainPendingMaintenance(): Promise<void> {
    if (this.stopped || this.isMaintenanceRunning || this.runningSlots.size > 0 || !this.hasPendingMaintenance()) {
      return;
    }
    this.isMaintenanceRunning = true;
    try {
      if (this.pendingHourlyMaintenance && !this.stopped && this.runningSlots.size === 0) {
        this.pendingHourlyMaintenance = false;
        this.pending5mRollup = false;
        this.pendingWalCheckpoint = false;
        await this.runHourlyMaintenance();
      } else if (this.pending5mRollup && !this.stopped && this.runningSlots.size === 0) {
        this.pending5mRollup = false;
        await this.run5mRollup();
      }

      if (this.pendingDailyStalePurge && !this.stopped && this.runningSlots.size === 0) {
        this.pendingDailyStalePurge = false;
        await this.runDailyStalePurge();
      }

      if (this.pendingWalCheckpoint && !this.stopped && this.runningSlots.size === 0) {
        this.pendingWalCheckpoint = false;
        this.runWalCheckpoint();
      }
    } finally {
      this.oldestPendingMaintenanceMs = this.hasPendingMaintenance() ? Date.now() : null;
      this.isMaintenanceRunning = false;
    }
  }

  private runWalCheckpoint(): void {
    try {
      const startedAt = Date.now();
      this.db.pragma('wal_checkpoint(PASSIVE)');
      const durationMs = Date.now() - startedAt;
      if (durationMs > 1000) {
        workerLogger.warn({ durationMs }, `WAL checkpoint (PASSIVE) took ${durationMs}ms (>1000ms)`);
      }
    } catch (err) {
      console.error('[pollerWorker] WAL checkpoint error:', err);
    }
  }

  private async runPacedEmptyHostRediscovery(): Promise<void> {
    if (this.stopped || this.isDiscoveryRunning) {
      return;
    }
    const { intervalSec } = getAutoRediscoveryInterval(this.db);
    const nowSec = Math.floor(Date.now() / 1000);
    const dueEmptyHosts = this.db
      .prepare(
        `SELECT h.id
         FROM hosts h
         WHERE h.is_archived = 0
           AND h.status = 'UP'
           AND (h.last_discovery_at IS NULL OR (? - h.last_discovery_at) >= ?)
           AND NOT EXISTS (
             SELECT 1 FROM interfaces i
             WHERE i.host_id = h.id AND i.is_hidden = 0 AND i.is_stale = 0
           )
         ORDER BY COALESCE(h.last_discovery_at, 0) ASC
         LIMIT 2`,
      )
      .all(nowSec, intervalSec) as { id: number }[];

    if (dueEmptyHosts.length === 0) {
      return;
    }

    this.isDiscoveryRunning = true;
    const startedAt = Date.now();
    const concurrency = this.getRediscoveryConcurrency();
    try {
      await discoverHostsBatch(
        this.db,
        dueEmptyHosts.map((h) => h.id),
        concurrency,
      );
      const durationMs = Date.now() - startedAt;
      if (durationMs > 1000) {
        workerLogger.warn(
          { durationMs, hostCount: dueEmptyHosts.length, concurrency },
          `Auto-rediscovery (empty hosts) took ${durationMs}ms (>1000ms)`,
        );
      }
    } catch (err) {
      console.error('[pollerWorker] Background rediscovery error:', err);
    } finally {
      this.isDiscoveryRunning = false;
    }
  }

  private async runPollTick(slot: number, scheduledSlotMs: number, nominalMinuteTs: number): Promise<void> {
    await this.runPollSlotWithWatchdog(slot, async (activeHosts) => {
      // Detect on-the-fly host config file edits once per minute (slot 0)
      if (slot === 0) {
        const currentSignature = getHostsDirSignature(this.config.hostsDir);
        if (currentSignature !== this.lastHostsDirSignature && !this.stopped) {
          await this.triggerSyncHosts();
        }
      }

      const slotHosts = this.db
        .prepare(
          `SELECT id, hostname, ip
           FROM hosts
           WHERE is_archived = 0
             AND (
               (poll_interval_sec = 60 AND (id % 12) = ?)
               OR
               (poll_interval_sec = 30 AND (id % 6) = ?)
             )`,
        )
        .all(slot, slot % 6) as Array<{ id: number; hostname: string; ip: string }>;

      if (slotHosts.length > 0 && !this.stopped) {
        const slotHostIds = slotHosts.map((h) => h.id);
        for (const h of slotHosts) {
          activeHosts.set(h.id, { hostId: h.id, hostname: h.hostname, ip: h.ip, phase: 'icmp' });
        }
        let icmp;
        try {
          icmp = await runIcmpCheck(this.db, slotHostIds, {
            slot,
            timeoutMs: this.config.icmpTimeoutMs ?? ICMP_BATCH_TIMEOUT_MS,
          });
        } finally {
          activeHosts.clear();
        }
        this.telemetry.lastPingDurationMs = icmp.durationMs;

        if (!this.stopped && icmp.upHostIds.length > 0) {
          // Immediately discover any UP hosts in this slot that are still Pending discovery
          if (!this.isDiscoveryRunning) {
            const placeholders = icmp.upHostIds.map(() => '?').join(',');
            const pendingHosts = this.db
              .prepare(
                `SELECT id FROM hosts
                 WHERE is_archived = 0 AND id IN (${placeholders}) AND last_discovery_at IS NULL`,
              )
              .all(...icmp.upHostIds) as { id: number }[];
            if (pendingHosts.length > 0) {
              this.isDiscoveryRunning = true;
              try {
                await discoverHostsBatch(
                  this.db,
                  pendingHosts.map((h) => h.id),
                  this.config.snmpConcurrency,
                );
              } finally {
                this.isDiscoveryRunning = false;
              }
            }
          }

          if (!this.stopped) {
            const snmpResult = await runSnmpPoll(
              this.db,
              icmp.upHostIds,
              this.config.snmpConcurrency,
              undefined,
              scheduledSlotMs,
              nominalMinuteTs,
              undefined,
              {
                slot,
                hostTimeoutMs: this.config.hostPollTimeoutMs,
                onHostStart: (host) => {
                  activeHosts.set(host.id, {
                    hostId: host.id,
                    hostname: host.hostname ?? `host#${host.id}`,
                    ip: host.ip,
                    phase: 'snmp',
                  });
                },
                onHostEnd: (hostId) => {
                  activeHosts.delete(hostId);
                },
              },
            );
            this.telemetry.lastSnmpDurationMs = snmpResult.durationMs;
            this.telemetry.anomaliesDetected += snmpResult.anomalies;
            this.snmpSuccessTracker.record(snmpResult.snmpEnabledHosts, snmpResult.failedSnmpHosts);
            const summary = this.snmpSuccessTracker.getSummary();
            this.telemetry.snmpSuccessRate1h = summary.successRate;
            this.telemetry.snmpFailedPolls1h = summary.failedPolls;
          }
        }
      }

      this.onTelemetry(this.getTelemetry());
    });

    const isCycleEnd = slot === POLL_SLOT_COUNT - 1;
    const hasStalePending =
      this.oldestPendingMaintenanceMs !== null && Date.now() - this.oldestPendingMaintenanceMs >= 65_000;

    // Schedule DB maintenance strictly between completed SNMP poll cycles (zero active slots)
    if (!this.stopped && this.runningSlots.size === 0 && (isCycleEnd || hasStalePending)) {
      void this.track(this.drainPendingMaintenance());
    }

    // Isolate background auto-rediscovery to the inter-cycle window once per minute, outside the slot lock
    if (!this.stopped && isCycleEnd && !this.isDiscoveryRunning) {
      void this.track(this.runPacedEmptyHostRediscovery());
    }
  }

  private async run5mRollup(): Promise<void> {
    if (this.stopped || this.isRollup5mRunning) {
      return;
    }
    this.isRollup5mRunning = true;
    const startedAt = Date.now();
    try {
      const rolled5m = await runRollup5mAsync(this.db);
      this.telemetry.lastRollup5mAt = Math.floor(Date.now() / 1000);
      const durationMs = Date.now() - startedAt;
      if (durationMs > 1000) {
        workerLogger.warn({ durationMs, rolled5m }, `5m rollup took ${durationMs}ms (>1000ms)`);
      }
    } catch (err) {
      console.error('[pollerWorker] 5m rollup error:', err);
    } finally {
      this.isRollup5mRunning = false;
    }
  }

  private async runHourlyMaintenance(): Promise<void> {
    if (this.stopped || this.isHourlyRunning) {
      return;
    }
    this.isHourlyRunning = true;
    const startedAt = Date.now();
    try {
      const result = await runHourlyRollupsAndMaintenanceAsync(this.db);
      this.telemetry.lastRollupHourlyAt = Math.floor(Date.now() / 1000);
      const durationMs = Date.now() - startedAt;
      if (durationMs > 1000) {
        workerLogger.warn(
          { durationMs, ...result },
          `Hourly maintenance took ${durationMs}ms (>1000ms)`,
        );
      }
    } catch (err) {
      console.error('[pollerWorker] Hourly maintenance error:', err);
    } finally {
      this.isHourlyRunning = false;
    }
  }

  private async runDailyStalePurge(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const startedAt = Date.now();
    try {
      const retentionDays = getStaleInterfaceRetentionDays(this.db);
      const purged = await purgeStaleInterfacesAsync(this.db, retentionDays);
      if (purged > 0) {
        console.log(`[pollerWorker] Purged ${purged} stale interface(s) older than ${retentionDays}d`);
      }
      const durationMs = Date.now() - startedAt;
      if (durationMs > 1000) {
        workerLogger.warn(
          { durationMs, purged },
          `Daily stale interface cleanup took ${durationMs}ms (>1000ms)`,
        );
      }
    } catch (err) {
      console.error('[pollerWorker] Daily stale interface cleanup error:', err);
    }
  }
}
