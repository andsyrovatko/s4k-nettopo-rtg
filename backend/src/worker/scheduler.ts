import type { RuntimeTuningSettingsDto } from '@nettopo-rtg/shared';
import { applySqliteCacheSizeMb, getWalFileSizeBytes, type SqliteDatabase } from '../db/connection.js';
import {
  getAutoRediscoveryInterval,
  getRuntimeTuningSettings,
  getStaleInterfaceRetentionDays,
} from '../db/queries/settings.js';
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
  runRollup5mDetailedAsync,
} from './rollupEngine.js';
import {
  EVENT_STATE_FLUSH_INTERVAL_MS,
  PollWriteBuffer,
  resolveLazyStateFlushIntervalMs,
} from './writeBuffer.js';
import type { BufferedMetricsSnapshot, WorkerTelemetry } from './ipc.js';

export const POLL_SLOT_COUNT = 12;
export const POLL_SLOT_STEP_MS = 4_000;
export const REDISCOVERY_CONCURRENCY = 2;
export const WAL_CHECKPOINT_INTERVAL_MS = 150_000;
export const WAL_TRUNCATE_THRESHOLD_BYTES = 128 * 1024 * 1024;
const MINUTE_MS = 60_000;

export interface ManagedWalCheckpointOptions {
  truncateThresholdBytes?: number;
  onBeforeTruncate?: () => void;
  onAfterTruncate?: () => void;
}

export interface ManagedWalCheckpointResult {
  mode: 'passive' | 'truncate';
  walBytesBefore: number;
  walBytesAfter: number;
  durationMs: number;
  busy: number;
  log: number;
  checkpointed: number;
}

export { getWalFileSizeBytes };

export function runManagedWalCheckpoint(
  db: SqliteDatabase,
  options?: ManagedWalCheckpointOptions,
): ManagedWalCheckpointResult {
  const startedAt = Date.now();
  const thresholdBytes = options?.truncateThresholdBytes ?? WAL_TRUNCATE_THRESHOLD_BYTES;
  const walBytesBefore = getWalFileSizeBytes(db);

  const rows = db.pragma('wal_checkpoint(PASSIVE)') as
    | Array<{ busy?: number; log?: number; checkpointed?: number }>
    | undefined;
  const busy = rows?.[0]?.busy ?? 0;
  const log = rows?.[0]?.log ?? 0;
  const checkpointed = rows?.[0]?.checkpointed ?? 0;

  const walBytesAfterPassive = getWalFileSizeBytes(db);
  if (walBytesAfterPassive > thresholdBytes) {
    options?.onBeforeTruncate?.();
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      options?.onAfterTruncate?.();
    }
    const walBytesFinal = getWalFileSizeBytes(db);
    const durationMs = Date.now() - startedAt;
    workerLogger.warn(
      {
        walBytesBefore,
        walBytesAfterPassive,
        walBytesFinal,
        thresholdBytes,
        durationMs,
        busy,
        log,
        checkpointed,
      },
      `WAL size (${walBytesAfterPassive} bytes) exceeded threshold (${thresholdBytes} bytes); executed TRUNCATE safety valve (final ${walBytesFinal} bytes)`,
    );
    return {
      mode: 'truncate',
      walBytesBefore,
      walBytesAfter: walBytesFinal,
      durationMs,
      busy,
      log,
      checkpointed,
    };
  }

  const durationMs = Date.now() - startedAt;
  if (durationMs > 1000) {
    workerLogger.warn(
      {
        durationMs,
        walBytesBefore,
        walBytesAfter: walBytesAfterPassive,
        busy,
        log,
        checkpointed,
      },
      `WAL checkpoint (PASSIVE) took ${durationMs}ms (>1000ms)`,
    );
  }

  return {
    mode: 'passive',
    walBytesBefore,
    walBytesAfter: walBytesAfterPassive,
    durationMs,
    busy,
    log,
    checkpointed,
  };
}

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
  runtimeTuning?: Partial<RuntimeTuningSettingsDto>;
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
  private readonly slotAbortControllers = new Map<number, AbortController>();
  private isRollup5mRunning = false;
  private isHourlyRunning = false;
  private isDiscoveryRunning = false;
  private isMaintenanceRunning = false;
  private isWalTruncating = false;
  private isFlushingBuffer = false;
  private pending5mRollup = false;
  private pendingWalCheckpoint = false;
  private pendingHourlyMaintenance = false;
  private pendingDailyStalePurge = false;
  private oldestPendingMaintenanceMs: number | null = null;
  private lastFullRediscoveryAtMs = Date.now();
  private lastMetricsFlushAtMs = Date.now();
  private lastLazyFlushAtMs = Date.now();
  private last5mRollupAtMs = Date.now();
  private lastHostsDirSignature = '';
  private activePromises = new Set<Promise<unknown>>();
  private readonly snmpSuccessTracker = new SnmpSuccessTracker();
  private readonly writeBuffer: PollWriteBuffer;

  constructor(
    db: SqliteDatabase,
    config: SchedulerConfig,
    onTelemetry: (telemetry: WorkerTelemetry) => void,
  ) {
    this.db = db;
    this.config = config;
    this.onTelemetry = onTelemetry;
    this.writeBuffer = new PollWriteBuffer(db);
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

  public getBufferedMetricsSnapshot(
    interfaceIds: readonly number[],
    fromTs: number,
    toTs: number,
  ): BufferedMetricsSnapshot {
    return this.writeBuffer.getBufferedSnapshot(interfaceIds, fromTs, toTs);
  }

  public flushAllBufferedWrites(): ReturnType<PollWriteBuffer['flushAll']> {
    return this.writeBuffer.flushAll(this.db);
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
      const startNowMs = Date.now();
      this.lastFullRediscoveryAtMs = startNowMs;
      this.lastMetricsFlushAtMs = startNowMs;
      this.lastLazyFlushAtMs = startNowMs;
      this.last5mRollupAtMs = startNowMs;
      this.scheduleNextPollSlot();

      // 15s: event flush (errors/spans) + 10–15m coalesced metrics_1m flush + 5–8m lazy state flush
      this.timers.push(
        setInterval(() => {
          this.flushWriteBufferCycle();
        }, EVENT_STATE_FLUSH_INTERVAL_MS),
      );

      // 24h: daily stale virtual interface cleanup (queued between poll cycles)
      this.timers.push(
        setInterval(() => {
          this.markPendingMaintenance('daily');
        }, 24 * 60 * 60_000),
      );
    }

    // 5m: host config sync (in non-demo mode) + 5m rollup when aligned with metrics flush window
    this.timers.push(
      setInterval(() => {
        if (!this.config.demoMode) {
          void this.track(this.triggerSyncHosts());
        }
        const tuning = this.getRuntimeTuning();
        const rollupCadenceMs = this.config.demoMode
          ? 5 * 60_000
          : Math.max(5, tuning.metricsFlushIntervalMinutes) * 60_000;
        if (Date.now() - this.last5mRollupAtMs >= rollupCadenceMs - 5_000) {
          this.markPendingMaintenance('5m');
        }
      }, 5 * 60_000),
    );

    // 2.5m: periodic passive WAL checkpoint + >128MB TRUNCATE safety valve (queued between poll cycles)
    this.timers.push(
      setInterval(() => {
        if (!this.stopped) {
          this.markPendingMaintenance('wal');
        }
      }, WAL_CHECKPOINT_INTERVAL_MS),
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

  public async stop(timeoutMs: number = 2500): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.timers) {
      clearInterval(timer);
    }
    this.timers = [];

    for (const controller of this.slotAbortControllers.values()) {
      controller.abort(new Error('PollerScheduler shutting down'));
    }

    if (this.activePromises.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this.activePromises)),
        new Promise((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }

    if (!this.config.demoMode) {
      try {
        this.writeBuffer.flushAll(this.db);
        this.runWalCheckpoint();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/database connection is not open/i.test(msg)) {
          console.error('[pollerWorker] Final write buffer flush error:', err);
        }
      }
    }
  }

  private flushWriteBufferCycle(): void {
    if (this.stopped || this.isWalTruncating || this.isFlushingBuffer) {
      return;
    }
    this.isFlushingBuffer = true;
    try {
      this.writeBuffer.flushEvents(this.db);
      const nowMs = Date.now();
      const tuning = this.getRuntimeTuning();
      const metricsFlushMs = tuning.metricsFlushIntervalMinutes * 60_000;
      const lazyStateFlushMs = resolveLazyStateFlushIntervalMs(tuning.metricsFlushIntervalMinutes);

      const metricsDue = nowMs - this.lastMetricsFlushAtMs >= metricsFlushMs;
      const lazyDue = nowMs - this.lastLazyFlushAtMs >= lazyStateFlushMs;

      if (metricsDue) {
        this.writeBuffer.flushMetrics(this.db, { includeLazyState: lazyDue });
        this.lastMetricsFlushAtMs = nowMs;
        if (lazyDue) {
          this.lastLazyFlushAtMs = nowMs;
        }
        this.markPendingMaintenance('wal');
        if (nowMs - this.last5mRollupAtMs >= 5 * 60_000 - 5_000) {
          this.markPendingMaintenance('5m');
        }
      } else if (lazyDue) {
        this.writeBuffer.flushLazy(this.db);
        this.lastLazyFlushAtMs = nowMs;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/database connection is not open/i.test(msg)) {
        console.error('[pollerWorker] Write buffer flush error:', err);
      }
    } finally {
      this.isFlushingBuffer = false;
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
    work: (activeHosts: Map<number, ActiveHostMarker>, signal: AbortSignal) => Promise<void>,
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
    const abortController = new AbortController();
    this.runningSlots.add(slot);
    this.slotActiveHosts.set(slot, activeHosts);
    this.slotAbortControllers.set(slot, abortController);

    let released = false;
    let timedOut = false;
    let watchdogTimer: NodeJS.Timeout | null = null;

    const releaseSlot = (): void => {
      if (released) return;
      released = true;
      this.runningSlots.delete(slot);
      this.slotActiveHosts.delete(slot);
      this.slotAbortControllers.delete(slot);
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
          'Slot watchdog timeout exceeded; aborting stuck poll work and releasing slot lock',
        );
        abortController.abort(new Error(`Slot ${slot} watchdog timeout exceeded (${slotWatchdogMs}ms)`));
        releaseSlot();
        resolve();
      }, slotWatchdogMs);
    });

    const guardedWork = (async () => {
      try {
        await work(activeHosts, abortController.signal);
      } catch (err) {
        if (!abortController.signal.aborted) {
          console.error(`[pollerWorker] Poll slot ${slot} error:`, err);
        }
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

  public reloadRuntimeTuning(): RuntimeTuningSettingsDto {
    const tuning = getRuntimeTuningSettings(this.db, this.config.runtimeTuning);
    applySqliteCacheSizeMb(this.db, tuning.sqliteCacheSizeMb);
    return tuning;
  }

  private getRuntimeTuning(): RuntimeTuningSettingsDto {
    return getRuntimeTuningSettings(this.db, this.config.runtimeTuning);
  }

  private getRediscoveryConcurrency(): number {
    const tuning = this.getRuntimeTuning();
    return Math.max(1, Math.min(tuning.autoRediscoveryConcurrency, this.config.snmpConcurrency));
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
      runManagedWalCheckpoint(this.db, {
        truncateThresholdBytes: WAL_TRUNCATE_THRESHOLD_BYTES,
        onBeforeTruncate: () => {
          this.isWalTruncating = true;
        },
        onAfterTruncate: () => {
          this.isWalTruncating = false;
        },
      });
    } catch (err) {
      this.isWalTruncating = false;
      console.error('[pollerWorker] WAL checkpoint error:', err);
    }
  }

  private async runPacedEmptyHostRediscovery(): Promise<void> {
    if (this.stopped || this.isDiscoveryRunning) {
      return;
    }
    const tuning = this.getRuntimeTuning();
    const { intervalSec } = getAutoRediscoveryInterval(this.db);
    const effectiveIntervalSec = Math.max(intervalSec, tuning.autoRediscoveryIntervalHours * 3600);
    const nowSec = Math.floor(Date.now() / 1000);
    const cutoffSec = nowSec - effectiveIntervalSec;
    const concurrency = this.getRediscoveryConcurrency();
    const dueEmptyHosts = this.db
      .prepare(
        `SELECT h.id
         FROM hosts h
         WHERE h.is_archived = 0
           AND h.status = 'UP'
           AND (h.last_discovery_at IS NULL OR h.last_discovery_at <= ?)
           AND NOT EXISTS (
             SELECT 1 FROM interfaces i
             WHERE i.host_id = h.id AND i.is_hidden = 0 AND i.is_stale = 0
           )
         ORDER BY h.last_discovery_at ASC
         LIMIT ?`,
      )
      .all(cutoffSec, concurrency) as { id: number }[];

    if (dueEmptyHosts.length === 0) {
      return;
    }

    this.isDiscoveryRunning = true;
    const startedAt = Date.now();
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
    await this.runPollSlotWithWatchdog(slot, async (activeHosts, signal) => {
      // Detect on-the-fly host config file edits once per minute (slot 0)
      if (slot === 0 && !signal.aborted) {
        const currentSignature = getHostsDirSignature(this.config.hostsDir);
        if (currentSignature !== this.lastHostsDirSignature && !this.stopped && !signal.aborted) {
          await this.triggerSyncHosts();
        }
      }

      if (this.stopped || signal.aborted) {
        return;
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

      if (slotHosts.length > 0 && !this.stopped && !signal.aborted) {
        const slotHostIds = slotHosts.map((h) => h.id);
        for (const h of slotHosts) {
          activeHosts.set(h.id, { hostId: h.id, hostname: h.hostname, ip: h.ip, phase: 'icmp' });
        }
        let icmp;
        try {
          icmp = await runIcmpCheck(this.db, slotHostIds, {
            slot,
            timeoutMs: this.config.icmpTimeoutMs ?? ICMP_BATCH_TIMEOUT_MS,
            signal,
            writeBuffer: this.writeBuffer,
          });
        } finally {
          activeHosts.clear();
        }
        this.telemetry.lastPingDurationMs = icmp.durationMs;

        if (!this.stopped && !signal.aborted && icmp.upHostIds.length > 0) {
          // Immediately discover any UP hosts in this slot that are still Pending discovery
          if (!this.isDiscoveryRunning) {
            const placeholders = icmp.upHostIds.map(() => '?').join(',');
            const pendingHosts = this.db
              .prepare(
                `SELECT id FROM hosts
                 WHERE is_archived = 0 AND id IN (${placeholders}) AND last_discovery_at IS NULL`,
              )
              .all(...icmp.upHostIds) as { id: number }[];
            if (pendingHosts.length > 0 && !this.stopped && !signal.aborted) {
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

          if (!this.stopped && !signal.aborted) {
            const tuning = this.getRuntimeTuning();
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
                backoffThreshold: tuning.snmpBackoffThreshold,
                backoffMinutes: tuning.snmpBackoffMinutes,
                signal,
                writeBuffer: this.writeBuffer,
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
      const tuning = this.getRuntimeTuning();
      if (Date.now() - this.lastFullRediscoveryAtMs >= tuning.autoRediscoveryIntervalHours * 3_600_000) {
        this.lastFullRediscoveryAtMs = Date.now();
        void this.track(this.triggerDiscoverAll());
      } else {
        void this.track(this.runPacedEmptyHostRediscovery());
      }
    }
  }

  private async run5mRollup(): Promise<void> {
    if (this.stopped || this.isRollup5mRunning) {
      return;
    }
    this.isRollup5mRunning = true;
    const startedAt = Date.now();
    try {
      const tuning = this.getRuntimeTuning();
      const stats = await runRollup5mDetailedAsync(this.db, Math.floor(Date.now() / 1000), {
        chunkSize: tuning.rollupChunkSize,
        chunkPauseMs: tuning.rollupChunkPauseMs,
        shouldStop: () => this.stopped,
        bufferedMetrics: this.writeBuffer.getBufferedMetricsMap(),
      });
      this.last5mRollupAtMs = Date.now();
      this.telemetry.lastRollup5mAt = Math.floor(Date.now() / 1000);
      if (!this.stopped && this.runningSlots.size === 0 && getWalFileSizeBytes(this.db) > 32 * 1024 * 1024) {
        this.runWalCheckpoint();
      }
      const durationMs = Date.now() - startedAt;
      const activeMs = Math.max(0, durationMs - stats.pausedMs);
      if (activeMs > 1000) {
        workerLogger.warn(
          {
            durationMs,
            activeMs,
            pausedMs: stats.pausedMs,
            chunks: stats.chunks,
            rolled5m: stats.rolledBuckets,
          },
          `5m rollup active DB work took ${activeMs}ms (>1000ms; total ${durationMs}ms across ${stats.chunks} chunks)`,
        );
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
      const tuning = this.getRuntimeTuning();
      const result = await runHourlyRollupsAndMaintenanceAsync(
        this.db,
        Math.floor(Date.now() / 1000),
        {
          chunkSize: tuning.rollupChunkSize,
          chunkPauseMs: tuning.rollupChunkPauseMs,
          shouldStop: () => this.stopped,
          bufferedMetrics: this.writeBuffer.getBufferedMetricsMap(),
        },
      );
      const finishedMs = Date.now();
      const finishedSec = Math.floor(finishedMs / 1000);
      this.last5mRollupAtMs = finishedMs;
      this.telemetry.lastRollup5mAt = finishedSec;
      this.telemetry.lastRollupHourlyAt = finishedSec;
      const durationMs = finishedMs - startedAt;
      const pausedMs = result.pausedMs ?? 0;
      const activeMs = Math.max(0, durationMs - pausedMs);
      if (activeMs > 1000) {
        workerLogger.warn(
          { durationMs, activeMs, ...result },
          `Hourly maintenance active DB work took ${activeMs}ms (>1000ms; total ${durationMs}ms across ${result.rollupChunks ?? 0} rollup chunks, ${result.pruneBatches ?? 0} prune batches, ${result.passiveCheckpoints ?? 0} passive WAL checkpoints)`,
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
