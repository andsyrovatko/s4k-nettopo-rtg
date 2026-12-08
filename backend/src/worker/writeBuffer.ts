import type Database from 'better-sqlite3';
import type { SqliteDatabase } from '../db/connection.js';
import { transitionHostStatusSpan, type HostHealthState } from '../db/queries/statusSpans.js';
import type {
  BufferedMetricPointDto,
  BufferedMetricsSnapshot,
  BufferedPollStateDto,
} from './ipc.js';

export const EVENT_STATE_FLUSH_INTERVAL_MS = 15_000;
export const WRITE_BUFFER_FLUSH_INTERVAL_MS = EVENT_STATE_FLUSH_INTERVAL_MS;
export const DEFAULT_METRICS_FLUSH_INTERVAL_MINUTES = 10;
export const DEFAULT_LAZY_STATE_FLUSH_INTERVAL_MS = 5 * 60_000;
export const VOLATILE_STATE_FLUSH_INTERVAL_MS = DEFAULT_LAZY_STATE_FLUSH_INTERVAL_MS;

/**
 * Resolves the lazy persistence interval (5–8 minutes) for `interface_poll_state`
 * and volatile `hosts` fields, staying safely under `MAX_POLL_GAP_SEC = 600s`.
 */
export function resolveLazyStateFlushIntervalMs(metricsFlushIntervalMinutes: number): number {
  const safeMin = Math.max(1, Math.min(15, Math.trunc(metricsFlushIntervalMinutes || DEFAULT_METRICS_FLUSH_INTERVAL_MINUTES)));
  const lazyMinutes = Math.max(5, Math.min(8, Math.ceil(safeMin / 2)));
  return lazyMinutes * 60_000;
}

export interface BufferedMetricPoint {
  ts: number;
  inBps: number;
  outBps: number;
  isBackfill: boolean;
}

export interface BufferedPollState {
  interfaceId: number;
  lastPollTsMs: number;
  lastSysUptimeTicks: number | null;
  lastInOctets: string;
  lastOutOctets: string;
  lastInBps: number;
  lastOutBps: number;
}

export interface BufferedHostError {
  hostId: number;
  lastPollError: string | null;
  updatedAt: number;
}

export interface BufferedHostVolatile {
  hostId: number;
  lastSeenAt?: number;
  latencyMs?: number | null;
  hasLatency?: boolean;
  lastPollAt?: number;
  sysUptimeTicks?: number | null;
  sysUptimeUpdatedAt?: number;
  updatedAt: number;
}

export interface BufferedSpanTransition {
  hostId: number;
  nextState: HostHealthState;
  atSec: number;
}

export interface FlushEventsResult {
  hostErrorsFlushed: number;
  spansFlushed: number;
}

export interface FlushMetricsResult {
  metricsFlushed: number;
  hostErrorsFlushed: number;
  spansFlushed: number;
  pollStatesFlushed: number;
  hostVolatilesFlushed: number;
}

export interface FlushLazyResult {
  pollStatesFlushed: number;
  hostVolatilesFlushed: number;
}

interface PreparedBufferStatements {
  insertMetric: Database.Statement;
  insertBackfillMetric: Database.Statement;
  upsertState: Database.Statement;
  updateHostError: Database.Statement;
  updateHostVolatile: Database.Statement;
}

export class PollWriteBuffer {
  private readonly metricsByInterface = new Map<number, Map<number, BufferedMetricPoint>>();
  private bufferedMetricCount = 0;
  private readonly pollStateCache = new Map<number, BufferedPollState>();
  private readonly dirtyPollStateIds = new Set<number>();
  private readonly hostErrorUpdates = new Map<number, BufferedHostError>();
  private readonly hostVolatileUpdates = new Map<number, BufferedHostVolatile>();
  private readonly knownSpanState = new Map<number, HostHealthState>();
  private readonly pendingSpanTransitions = new Map<number, BufferedSpanTransition>();
  private readonly stmtCache = new WeakMap<SqliteDatabase, PreparedBufferStatements>();

  constructor(db?: SqliteDatabase) {
    if (db) {
      this.seedKnownSpanStates(db);
    }
  }

  public seedKnownSpanStates(db: SqliteDatabase): void {
    try {
      const openSpans = db
        .prepare(
          `SELECT host_id, status
           FROM host_status_spans
           WHERE ended_at IS NULL
           ORDER BY id ASC`,
        )
        .all() as Array<{ host_id: number; status: HostHealthState }>;

      for (const row of openSpans) {
        this.knownSpanState.set(row.host_id, row.status);
      }
    } catch {
      // Table may not exist yet in synthetic tests before migrations run
    }
  }

  private getStatements(db: SqliteDatabase): PreparedBufferStatements {
    let cached = this.stmtCache.get(db);
    if (cached) {
      return cached;
    }

    cached = {
      insertMetric: db.prepare(`
        INSERT INTO metrics_1m (interface_id, ts, in_bps, out_bps)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(interface_id, ts) DO UPDATE SET
          in_bps = excluded.in_bps,
          out_bps = excluded.out_bps
      `),
      insertBackfillMetric: db.prepare(`
        INSERT OR IGNORE INTO metrics_1m (interface_id, ts, in_bps, out_bps)
        VALUES (?, ?, ?, ?)
      `),
      upsertState: db.prepare(`
        INSERT INTO interface_poll_state (
          interface_id, last_poll_ts_ms, last_sys_uptime_ticks,
          last_in_octets, last_out_octets, last_in_bps, last_out_bps
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(interface_id) DO UPDATE SET
          last_poll_ts_ms = excluded.last_poll_ts_ms,
          last_sys_uptime_ticks = excluded.last_sys_uptime_ticks,
          last_in_octets = excluded.last_in_octets,
          last_out_octets = excluded.last_out_octets,
          last_in_bps = CASE WHEN excluded.last_in_bps >= 0 THEN excluded.last_in_bps ELSE interface_poll_state.last_in_bps END,
          last_out_bps = CASE WHEN excluded.last_out_bps >= 0 THEN excluded.last_out_bps ELSE interface_poll_state.last_out_bps END
      `),
      updateHostError: db.prepare(`
        UPDATE hosts SET
          last_poll_error = ?,
          updated_at = MAX(updated_at, ?)
        WHERE id = ?
      `),
      updateHostVolatile: db.prepare(`
        UPDATE hosts SET
          last_seen_at = COALESCE(?, last_seen_at),
          latency_ms = CASE WHEN ? = 1 THEN ? ELSE latency_ms END,
          last_poll_at = COALESCE(?, last_poll_at),
          sys_uptime_ticks = COALESCE(?, sys_uptime_ticks),
          sys_uptime_updated_at = COALESCE(?, sys_uptime_updated_at),
          updated_at = MAX(updated_at, ?)
        WHERE id = ?
      `),
    };

    this.stmtCache.set(db, cached);
    return cached;
  }

  public enqueueMetric(
    interfaceId: number,
    ts: number,
    inBps: number,
    outBps: number,
    isBackfill: boolean = false,
  ): void {
    let byTs = this.metricsByInterface.get(interfaceId);
    if (!byTs) {
      byTs = new Map<number, BufferedMetricPoint>();
      this.metricsByInterface.set(interfaceId, byTs);
    }

    const existing = byTs.get(ts);
    if (isBackfill && existing) {
      // Never overwrite a fresh direct sample (or earlier queued point) with a synthetic backfill point
      return;
    }

    if (!existing) {
      this.bufferedMetricCount += 1;
    }
    byTs.set(ts, { ts, inBps, outBps, isBackfill });
  }

  public enqueuePollState(entry: BufferedPollState): void {
    const prev = this.pollStateCache.get(entry.interfaceId);
    const resolvedInBps =
      entry.lastInBps >= 0 ? entry.lastInBps : (prev && prev.lastInBps >= 0 ? prev.lastInBps : entry.lastInBps);
    const resolvedOutBps =
      entry.lastOutBps >= 0 ? entry.lastOutBps : (prev && prev.lastOutBps >= 0 ? prev.lastOutBps : entry.lastOutBps);

    this.pollStateCache.set(entry.interfaceId, {
      interfaceId: entry.interfaceId,
      lastPollTsMs: entry.lastPollTsMs,
      lastSysUptimeTicks: entry.lastSysUptimeTicks,
      lastInOctets: entry.lastInOctets,
      lastOutOctets: entry.lastOutOctets,
      lastInBps: resolvedInBps,
      lastOutBps: resolvedOutBps,
    });
    this.dirtyPollStateIds.add(entry.interfaceId);
  }

  public getPollState(interfaceId: number): BufferedPollState | undefined {
    return this.pollStateCache.get(interfaceId);
  }

  public getBufferedMetricsMap(): ReadonlyMap<number, ReadonlyMap<number, BufferedMetricPoint>> {
    return this.metricsByInterface;
  }

  public getBufferedSnapshot(
    interfaceIds: readonly number[],
    fromTs: number,
    toTs: number,
  ): BufferedMetricsSnapshot {
    const metricsByInterface: Record<number, BufferedMetricPointDto[]> = {};
    const pollStateByInterface: Record<number, BufferedPollStateDto> = {};

    for (const ifId of interfaceIds) {
      const byTs = this.metricsByInterface.get(ifId);
      if (byTs && byTs.size > 0) {
        const points: BufferedMetricPointDto[] = [];
        for (const pt of byTs.values()) {
          if (pt.ts >= fromTs && pt.ts <= toTs) {
            points.push({ ts: pt.ts, inBps: pt.inBps, outBps: pt.outBps });
          }
        }
        if (points.length > 0) {
          points.sort((a, b) => a.ts - b.ts);
          metricsByInterface[ifId] = points;
        }
      }

      const pollState = this.pollStateCache.get(ifId);
      if (pollState && pollState.lastInBps >= 0 && pollState.lastOutBps >= 0) {
        pollStateByInterface[ifId] = {
          lastPollTsMs: pollState.lastPollTsMs,
          lastInBps: pollState.lastInBps,
          lastOutBps: pollState.lastOutBps,
        };
      }
    }

    return { metricsByInterface, pollStateByInterface };
  }

  public enqueueHostPollError(hostId: number, lastPollError: string | null, updatedAt: number): void {
    this.hostErrorUpdates.set(hostId, { hostId, lastPollError, updatedAt });
  }

  public enqueueHostVolatile(patch: BufferedHostVolatile): void {
    const existing = this.hostVolatileUpdates.get(patch.hostId);
    if (!existing) {
      this.hostVolatileUpdates.set(patch.hostId, { ...patch });
      return;
    }

    if (patch.lastSeenAt !== undefined) {
      existing.lastSeenAt = patch.lastSeenAt;
    }
    if (patch.hasLatency) {
      existing.hasLatency = true;
      existing.latencyMs = patch.latencyMs ?? null;
    }
    if (patch.lastPollAt !== undefined) {
      existing.lastPollAt = patch.lastPollAt;
    }
    if (patch.sysUptimeTicks !== undefined && patch.sysUptimeTicks !== null) {
      existing.sysUptimeTicks = patch.sysUptimeTicks;
      if (patch.sysUptimeUpdatedAt !== undefined) {
        existing.sysUptimeUpdatedAt = patch.sysUptimeUpdatedAt;
      }
    }
    existing.updatedAt = Math.max(existing.updatedAt, patch.updatedAt);
  }

  public notifyHostStatusChanged(hostId: number, nextState: HostHealthState): void {
    this.knownSpanState.set(hostId, nextState);
    this.pendingSpanTransitions.delete(hostId);
  }

  public recordHostSpanState(hostId: number, nextState: HostHealthState, atSec: number): void {
    const known = this.knownSpanState.get(hostId) ?? 'up';
    if (known === nextState) {
      return;
    }
    this.knownSpanState.set(hostId, nextState);
    this.pendingSpanTransitions.set(hostId, { hostId, nextState, atSec });
  }

  public getPendingCounts(): {
    metrics1m: number;
    pollStates: number;
    hostErrors: number;
    hostVolatiles: number;
    spanTransitions: number;
  } {
    return {
      metrics1m: this.bufferedMetricCount,
      pollStates: this.dirtyPollStateIds.size,
      hostErrors: this.hostErrorUpdates.size,
      hostVolatiles: this.hostVolatileUpdates.size,
      spanTransitions: this.pendingSpanTransitions.size,
    };
  }

  /**
   * Flushes urgent error/outage transitions on a 15s cadence (zero SQLite transactions in steady state).
   */
  public flushEvents(db: SqliteDatabase): FlushEventsResult {
    if (this.hostErrorUpdates.size === 0 && this.pendingSpanTransitions.size === 0) {
      return { hostErrorsFlushed: 0, spansFlushed: 0 };
    }

    const errorsBatch = Array.from(this.hostErrorUpdates.values()).sort(
      (a, b) => a.hostId - b.hostId,
    );
    const spansBatch = Array.from(this.pendingSpanTransitions.values()).sort(
      (a, b) => a.hostId - b.hostId,
    );

    const stmts = this.getStatements(db);

    const tx = db.transaction(() => {
      for (const errRow of errorsBatch) {
        stmts.updateHostError.run(errRow.lastPollError, errRow.updatedAt, errRow.hostId);
      }

      for (const span of spansBatch) {
        transitionHostStatusSpan(db, span.hostId, span.nextState, span.atSec);
      }
    });

    tx();

    this.hostErrorUpdates.clear();
    this.pendingSpanTransitions.clear();

    return {
      hostErrorsFlushed: errorsBatch.length,
      spansFlushed: spansBatch.length,
    };
  }

  /**
   * Flushes buffered `metrics_1m` samples sorted by `(interface_id, ts)` so all
   * 10–15 samples per interface hit the same clustered 4KB B-tree leaf page in one write.
   * Optionally piggybacks dirty `interface_poll_state` and volatile `hosts` updates
   * into the same single SQLite transaction.
   */
  public flushMetrics(
    db: SqliteDatabase,
    options?: { includeLazyState?: boolean },
  ): FlushMetricsResult {
    const includeLazyState = options?.includeLazyState ?? false;
    const hasMetrics = this.bufferedMetricCount > 0;
    const hasEvents = this.hostErrorUpdates.size > 0 || this.pendingSpanTransitions.size > 0;
    const hasLazy =
      includeLazyState && (this.dirtyPollStateIds.size > 0 || this.hostVolatileUpdates.size > 0);

    if (!hasMetrics && !hasEvents && !hasLazy) {
      return {
        metricsFlushed: 0,
        hostErrorsFlushed: 0,
        spansFlushed: 0,
        pollStatesFlushed: 0,
        hostVolatilesFlushed: 0,
      };
    }

    const sortedInterfaceIds = hasMetrics
      ? Array.from(this.metricsByInterface.keys()).sort((a, b) => a - b)
      : [];
    const errorsBatch = Array.from(this.hostErrorUpdates.values()).sort(
      (a, b) => a.hostId - b.hostId,
    );
    const spansBatch = Array.from(this.pendingSpanTransitions.values()).sort(
      (a, b) => a.hostId - b.hostId,
    );
    const stateIds = hasLazy ? Array.from(this.dirtyPollStateIds).sort((a, b) => a - b) : [];
    const volatileBatch = hasLazy
      ? Array.from(this.hostVolatileUpdates.values()).sort((a, b) => a.hostId - b.hostId)
      : [];

    const stmts = this.getStatements(db);
    let metricsFlushed = 0;

    const tx = db.transaction(() => {
      for (const ifId of sortedInterfaceIds) {
        const byTs = this.metricsByInterface.get(ifId);
        if (!byTs || byTs.size === 0) continue;
        const points = Array.from(byTs.values()).sort((a, b) => a.ts - b.ts);
        for (const m of points) {
          if (m.isBackfill) {
            stmts.insertBackfillMetric.run(ifId, m.ts, m.inBps, m.outBps);
          } else {
            stmts.insertMetric.run(ifId, m.ts, m.inBps, m.outBps);
          }
          metricsFlushed += 1;
        }
      }

      for (const errRow of errorsBatch) {
        stmts.updateHostError.run(errRow.lastPollError, errRow.updatedAt, errRow.hostId);
      }

      for (const span of spansBatch) {
        transitionHostStatusSpan(db, span.hostId, span.nextState, span.atSec);
      }

      if (hasLazy) {
        for (const ifId of stateIds) {
          const state = this.pollStateCache.get(ifId);
          if (!state) continue;
          stmts.upsertState.run(
            state.interfaceId,
            state.lastPollTsMs,
            state.lastSysUptimeTicks,
            state.lastInOctets,
            state.lastOutOctets,
            state.lastInBps,
            state.lastOutBps,
          );
        }

        for (const hv of volatileBatch) {
          stmts.updateHostVolatile.run(
            hv.lastSeenAt ?? null,
            hv.hasLatency ? 1 : 0,
            hv.hasLatency ? (hv.latencyMs ?? null) : null,
            hv.lastPollAt ?? null,
            hv.sysUptimeTicks ?? null,
            hv.sysUptimeUpdatedAt ?? null,
            hv.updatedAt,
            hv.hostId,
          );
        }
      }
    });

    tx();

    if (hasMetrics) {
      this.metricsByInterface.clear();
      this.bufferedMetricCount = 0;
    }
    this.hostErrorUpdates.clear();
    this.pendingSpanTransitions.clear();
    if (hasLazy) {
      this.dirtyPollStateIds.clear();
      this.hostVolatileUpdates.clear();
    }

    return {
      metricsFlushed,
      hostErrorsFlushed: errorsBatch.length,
      spansFlushed: spansBatch.length,
      pollStatesFlushed: stateIds.length,
      hostVolatilesFlushed: volatileBatch.length,
    };
  }

  public flushPending(db: SqliteDatabase): FlushMetricsResult {
    return this.flushMetrics(db, { includeLazyState: false });
  }

  public flushLazy(db: SqliteDatabase): FlushLazyResult {
    if (this.dirtyPollStateIds.size === 0 && this.hostVolatileUpdates.size === 0) {
      return { pollStatesFlushed: 0, hostVolatilesFlushed: 0 };
    }

    const stateIds = Array.from(this.dirtyPollStateIds).sort((a, b) => a - b);
    const volatileBatch = Array.from(this.hostVolatileUpdates.values()).sort(
      (a, b) => a.hostId - b.hostId,
    );

    const stmts = this.getStatements(db);

    const tx = db.transaction(() => {
      for (const ifId of stateIds) {
        const state = this.pollStateCache.get(ifId);
        if (!state) continue;
        stmts.upsertState.run(
          state.interfaceId,
          state.lastPollTsMs,
          state.lastSysUptimeTicks,
          state.lastInOctets,
          state.lastOutOctets,
          state.lastInBps,
          state.lastOutBps,
        );
      }

      for (const hv of volatileBatch) {
        stmts.updateHostVolatile.run(
          hv.lastSeenAt ?? null,
          hv.hasLatency ? 1 : 0,
          hv.hasLatency ? (hv.latencyMs ?? null) : null,
          hv.lastPollAt ?? null,
          hv.sysUptimeTicks ?? null,
          hv.sysUptimeUpdatedAt ?? null,
          hv.updatedAt,
          hv.hostId,
        );
      }
    });

    tx();

    this.dirtyPollStateIds.clear();
    this.hostVolatileUpdates.clear();

    return {
      pollStatesFlushed: stateIds.length,
      hostVolatilesFlushed: volatileBatch.length,
    };
  }

  public flushAll(db: SqliteDatabase): FlushMetricsResult {
    return this.flushMetrics(db, { includeLazyState: true });
  }
}
