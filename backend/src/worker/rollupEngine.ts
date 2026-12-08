import { getWalFileSizeBytes, type SqliteDatabase } from '../db/connection.js';
import { pruneOldSystemEvents } from '../db/queries/events.js';

export type RollupTier = '5m' | '30m' | '2h' | '1d';

export interface Buffered1mPointForRollup {
  ts: number;
  inBps: number;
  outBps: number;
}

export interface RollupChunkOptions {
  chunkSize?: number;
  chunkPauseMs?: number;
  pruneBatchSize?: number;
  prunePauseMs?: number;
  walCheckpointEveryBatches?: number;
  walCheckpointTriggerBytes?: number;
  shouldStop?: () => boolean;
  bufferedMetrics?: ReadonlyMap<number, ReadonlyMap<number, Buffered1mPointForRollup>>;
}

export interface Rollup5mRunStats {
  rolledBuckets: number;
  chunks: number;
  pausedMs: number;
}

const RETENTION_1M_SEC = 48 * 3600;
const RETENTION_5M_SEC = 14 * 86400;
const RETENTION_30M_SEC = 60 * 86400;
const RETENTION_2H_SEC = 400 * 86400;
const RETENTION_1D_SEC = 5 * 365 * 86400;

const INTERFACE_BATCH_SIZE = 50;
const PRUNE_MAX_DELETE_INTERFACES_PER_TX = 50;
const PRUNE_MAX_SKIP_PROBES_PER_YIELD = 500;
const INCREMENTAL_VACUUM_STEP_PAGES = 100;
const INCREMENTAL_VACUUM_STEPS = 5;
export const DEFAULT_ROLLUP_CHUNK_SIZE = 1500;
export const DEFAULT_ROLLUP_CHUNK_PAUSE_MS = 50;
export const DEFAULT_PRUNE_BATCH_SIZE = 3_000;
export const DEFAULT_PRUNE_PAUSE_MS = 75;
export const WAL_CHECKPOINT_BATCH_INTERVAL = 25;
export const WAL_PASSIVE_CHECKPOINT_TRIGGER_BYTES = 32 * 1024 * 1024;

type MetricTableName = 'metrics_1m' | 'metrics_5m' | 'metrics_30m' | 'metrics_2h' | 'metrics_1d';

const ALLOWED_METRIC_TABLES = new Set<string>([
  'metrics_1m',
  'metrics_5m',
  'metrics_30m',
  'metrics_2h',
  'metrics_1d',
]);

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function pauseBetweenChunks(pauseMs: number): Promise<number> {
  if (pauseMs > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, pauseMs));
    return pauseMs;
  }
  await yieldToEventLoop();
  return 0;
}

function clampBoundedInt(raw: number | undefined, fallback: number, min: number, max: number): number {
  const value = raw ?? fallback;
  return Math.max(min, Math.min(max, Math.trunc(Number.isFinite(value) ? value : fallback)));
}

interface NormalizedChunkOptions {
  chunkSize: number;
  chunkPauseMs: number;
  pruneBatchSize: number;
  prunePauseMs: number;
  walCheckpointEveryBatches: number;
  walCheckpointTriggerBytes: number;
  shouldStop: () => boolean;
}

function normalizeChunkOptions(options?: RollupChunkOptions): NormalizedChunkOptions {
  const chunkSize = clampBoundedInt(options?.chunkSize, DEFAULT_ROLLUP_CHUNK_SIZE, 100, 10_000);
  const chunkPauseMs = clampBoundedInt(options?.chunkPauseMs, DEFAULT_ROLLUP_CHUNK_PAUSE_MS, 0, 2_000);
  const pruneBatchSize = clampBoundedInt(options?.pruneBatchSize, DEFAULT_PRUNE_BATCH_SIZE, 100, 5_000);
  const prunePauseMs =
    options?.prunePauseMs !== undefined
      ? clampBoundedInt(options.prunePauseMs, DEFAULT_PRUNE_PAUSE_MS, 0, 2_000)
      : options?.chunkPauseMs !== undefined
        ? clampBoundedInt(Math.max(50, chunkPauseMs), DEFAULT_PRUNE_PAUSE_MS, 50, 2_000)
        : DEFAULT_PRUNE_PAUSE_MS;

  return {
    chunkSize,
    chunkPauseMs,
    pruneBatchSize,
    prunePauseMs,
    walCheckpointEveryBatches: clampBoundedInt(
      options?.walCheckpointEveryBatches,
      WAL_CHECKPOINT_BATCH_INTERVAL,
      1,
      100,
    ),
    walCheckpointTriggerBytes: clampBoundedInt(
      options?.walCheckpointTriggerBytes,
      WAL_PASSIVE_CHECKPOINT_TRIGGER_BYTES,
      1,
      128 * 1024 * 1024,
    ),
    shouldStop: options?.shouldStop ?? (() => false),
  };
}

interface MaintenanceTracker {
  writeBatchesSinceCheckpoint: number;
  passiveCheckpoints: number;
  rollupChunks: number;
  pruneBatches: number;
  pausedMs: number;
}

function createMaintenanceTracker(): MaintenanceTracker {
  return {
    writeBatchesSinceCheckpoint: 0,
    passiveCheckpoints: 0,
    rollupChunks: 0,
    pruneBatches: 0,
    pausedMs: 0,
  };
}

function maybeRunPassiveWalCheckpoint(
  db: SqliteDatabase,
  tracker: MaintenanceTracker,
  walCheckpointEveryBatches: number,
  walCheckpointTriggerBytes: number,
): boolean {
  if (
    tracker.writeBatchesSinceCheckpoint >= walCheckpointEveryBatches ||
    getWalFileSizeBytes(db) >= walCheckpointTriggerBytes
  ) {
    db.pragma('wal_checkpoint(PASSIVE)');
    tracker.writeBatchesSinceCheckpoint = 0;
    tracker.passiveCheckpoints += 1;
    return true;
  }
  return false;
}

/**
 * Loose index skip-scan over WITHOUT ROWID PRIMARY KEY (interface_id, ts).
 * Uses O(K log N) B-tree probes instead of scanning tens of millions of rows.
 */
export function getDistinctInterfaces(db: SqliteDatabase, tableName: string): number[] {
  if (!ALLOWED_METRIC_TABLES.has(tableName)) {
    throw new Error(`Invalid metrics table name: ${tableName}`);
  }
  const rows = db
    .prepare(
      `WITH RECURSIVE distinct_if(interface_id) AS (
         SELECT MIN(interface_id) FROM ${tableName}
         UNION ALL
         SELECT (SELECT MIN(m.interface_id) FROM ${tableName} m WHERE m.interface_id > d.interface_id)
         FROM distinct_if d
         WHERE d.interface_id IS NOT NULL
       )
       SELECT interface_id FROM distinct_if WHERE interface_id IS NOT NULL`,
    )
    .all() as { interface_id: number }[];
  return rows.map((row) => row.interface_id);
}

/**
 * Finds the earliest timestamp across `interfaceIds` via O(1) leftmost PK leaf probes per interface,
 * avoiding a full B-tree scan on `MIN(ts)`.
 */
function getMinMetricTsForInterfaces(
  db: SqliteDatabase,
  tableName: 'metrics_1m' | 'metrics_5m' | 'metrics_30m' | 'metrics_2h',
  interfaceIds: readonly number[],
): number | null {
  if (interfaceIds.length === 0) {
    return null;
  }
  const stmt = db.prepare(`SELECT ts FROM ${tableName} WHERE interface_id = ? ORDER BY ts ASC LIMIT 1`);
  let earliest: number | null = null;
  for (const ifId of interfaceIds) {
    const row = stmt.get(ifId) as { ts: number } | undefined;
    if (row && (earliest === null || row.ts < earliest)) {
      earliest = row.ts;
    }
  }
  return earliest;
}

function getLastRollupBucket(db: SqliteDatabase, tier: RollupTier): number | null {
  const row = db
    .prepare('SELECT last_bucket_ts FROM rollup_state WHERE tier = ?')
    .get(tier) as { last_bucket_ts: number } | undefined;
  return row ? row.last_bucket_ts : null;
}

function setLastRollupBucket(db: SqliteDatabase, tier: RollupTier, bucketTs: number, nowSec: number): void {
  db.prepare(
    `INSERT INTO rollup_state (tier, last_bucket_ts, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(tier) DO UPDATE SET
       last_bucket_ts = excluded.last_bucket_ts,
       updated_at = excluded.updated_at`,
  ).run(tier, bucketTs, nowSec);
}

function resolveTierPlan(
  db: SqliteDatabase,
  params: {
    sourceTable: 'metrics_1m' | 'metrics_5m' | 'metrics_30m' | 'metrics_2h';
    tier: RollupTier;
    stepSec: number;
    nowSec: number;
  },
  bufferedMetrics?: ReadonlyMap<number, ReadonlyMap<number, Buffered1mPointForRollup>>,
): { startTs: number; endTs: number; interfaceIds: number[] } | null {
  const endTs = Math.floor(params.nowSec / params.stepSec) * params.stepSec;
  const lastBucket = getLastRollupBucket(db, params.tier);

  const sqlInterfaceIds = getDistinctInterfaces(db, params.sourceTable);
  let interfaceIds: number[];
  if (params.sourceTable === 'metrics_1m' && bufferedMetrics && bufferedMetrics.size > 0) {
    const union = new Set<number>(sqlInterfaceIds);
    for (const [ifId, byTs] of bufferedMetrics.entries()) {
      if (byTs.size > 0) {
        union.add(ifId);
      }
    }
    interfaceIds = Array.from(union).sort((a, b) => a - b);
  } else {
    interfaceIds = sqlInterfaceIds;
  }

  if (interfaceIds.length === 0) {
    return null;
  }

  let startTs: number;
  if (lastBucket !== null) {
    startTs = lastBucket + params.stepSec;
  } else {
    let minTs = getMinMetricTsForInterfaces(db, params.sourceTable, interfaceIds);
    if (params.sourceTable === 'metrics_1m' && bufferedMetrics && bufferedMetrics.size > 0) {
      for (const byTs of bufferedMetrics.values()) {
        for (const pt of byTs.values()) {
          if (minTs === null || pt.ts < minTs) {
            minTs = pt.ts;
          }
        }
      }
    }
    if (minTs === null) {
      return null;
    }
    startTs = Math.floor(minTs / params.stepSec) * params.stepSec;
  }

  if (startTs >= endTs) {
    return null;
  }

  return { startTs, endTs, interfaceIds };
}

function prepareSingleBucket5mStmt(db: SqliteDatabase) {
  return db.prepare(`
    INSERT INTO metrics_5m (interface_id, ts, in_avg, in_max, out_avg, out_max, samples)
    SELECT
      interface_id,
      ? AS bucket_ts,
      CAST(ROUND(AVG(in_bps)) AS INTEGER),
      MAX(in_bps),
      CAST(ROUND(AVG(out_bps)) AS INTEGER),
      MAX(out_bps),
      COUNT(*)
    FROM metrics_1m
    WHERE interface_id = ? AND ts >= ? AND ts < ?
    GROUP BY interface_id
    ON CONFLICT(interface_id, ts) DO UPDATE SET
      in_avg = excluded.in_avg,
      in_max = excluded.in_max,
      out_avg = excluded.out_avg,
      out_max = excluded.out_max,
      samples = excluded.samples
  `);
}

function prepareSingleBucketCascadeStmt(
  db: SqliteDatabase,
  sourceTable: 'metrics_5m' | 'metrics_30m' | 'metrics_2h',
  targetTable: 'metrics_30m' | 'metrics_2h' | 'metrics_1d',
) {
  return db.prepare(`
    INSERT INTO ${targetTable} (interface_id, ts, in_avg, in_max, out_avg, out_max, samples)
    SELECT
      interface_id,
      ? AS bucket_ts,
      CAST(ROUND(SUM(in_avg * samples) * 1.0 / SUM(samples)) AS INTEGER),
      MAX(in_max),
      CAST(ROUND(SUM(out_avg * samples) * 1.0 / SUM(samples)) AS INTEGER),
      MAX(out_max),
      SUM(samples)
    FROM ${sourceTable}
    WHERE interface_id = ? AND ts >= ? AND ts < ?
    GROUP BY interface_id
    ON CONFLICT(interface_id, ts) DO UPDATE SET
      in_avg = excluded.in_avg,
      in_max = excluded.in_max,
      out_avg = excluded.out_avg,
      out_max = excluded.out_max,
      samples = excluded.samples
  `);
}

/**
 * Aggregates completed 5-minute buckets from `metrics_1m` into `metrics_5m`.
 */
export function runRollup5m(
  db: SqliteDatabase,
  nowSec: number = Math.floor(Date.now() / 1000),
): number {
  const step = 300;
  const plan = resolveTierPlan(db, {
    sourceTable: 'metrics_1m',
    tier: '5m',
    stepSec: step,
    nowSec,
  });
  if (!plan) {
    return 0;
  }

  const aggregateStmt = prepareSingleBucket5mStmt(db);
  let totalBuckets = 0;

  for (let bucketTs = plan.startTs; bucketTs < plan.endTs; bucketTs += step) {
    const bucketEndTs = bucketTs + step;
    for (let i = 0; i < plan.interfaceIds.length; i += INTERFACE_BATCH_SIZE) {
      const batch = plan.interfaceIds.slice(i, i + INTERFACE_BATCH_SIZE);
      const tx = db.transaction(() => {
        for (const ifId of batch) {
          totalBuckets += aggregateStmt.run(bucketTs, ifId, bucketTs, bucketEndTs).changes;
        }
      });
      tx();
    }
    setLastRollupBucket(db, '5m', bucketTs, nowSec);
  }

  return totalBuckets;
}

function cascadeAggregateTier(
  db: SqliteDatabase,
  params: {
    sourceTable: 'metrics_5m' | 'metrics_30m' | 'metrics_2h';
    targetTable: 'metrics_30m' | 'metrics_2h' | 'metrics_1d';
    tier: '30m' | '2h' | '1d';
    stepSec: number;
    nowSec: number;
  },
): number {
  const plan = resolveTierPlan(db, {
    sourceTable: params.sourceTable,
    tier: params.tier,
    stepSec: params.stepSec,
    nowSec: params.nowSec,
  });
  if (!plan) {
    return 0;
  }

  const stmt = prepareSingleBucketCascadeStmt(db, params.sourceTable, params.targetTable);
  let totalBuckets = 0;

  for (let bucketTs = plan.startTs; bucketTs < plan.endTs; bucketTs += params.stepSec) {
    const bucketEndTs = bucketTs + params.stepSec;
    for (let i = 0; i < plan.interfaceIds.length; i += INTERFACE_BATCH_SIZE) {
      const batch = plan.interfaceIds.slice(i, i + INTERFACE_BATCH_SIZE);
      const tx = db.transaction(() => {
        for (const ifId of batch) {
          totalBuckets += stmt.run(bucketTs, ifId, bucketTs, bucketEndTs).changes;
        }
      });
      tx();
    }
    setLastRollupBucket(db, params.tier, bucketTs, params.nowSec);
  }

  return totalBuckets;
}

function pruneTableRetention(
  db: SqliteDatabase,
  tableName: 'metrics_1m' | 'metrics_5m' | 'metrics_30m' | 'metrics_2h' | 'metrics_1d',
  cutoffTs: number,
): number {
  const interfaceIds = getDistinctInterfaces(db, tableName);
  if (interfaceIds.length === 0) {
    return 0;
  }

  const deleteStmt = db.prepare(`DELETE FROM ${tableName} WHERE interface_id = ? AND ts < ?`);
  let deleted = 0;

  for (let i = 0; i < interfaceIds.length; i += INTERFACE_BATCH_SIZE) {
    const batch = interfaceIds.slice(i, i + INTERFACE_BATCH_SIZE);
    const tx = db.transaction(() => {
      for (const ifId of batch) {
        deleted += deleteStmt.run(ifId, cutoffTs).changes;
      }
    });
    tx();
  }

  return deleted;
}

export interface HourlyMaintenanceResult {
  rolled5m?: number;
  rolled30m: number;
  rolled2h: number;
  rolled1d: number;
  prunedRows: number;
  rollupChunks?: number;
  pruneBatches?: number;
  passiveCheckpoints?: number;
  pausedMs?: number;
}

export function runHourlyRollupsAndMaintenance(
  db: SqliteDatabase,
  nowSec: number = Math.floor(Date.now() / 1000),
): HourlyMaintenanceResult {
  // Ensure 5m is caught up before cascading
  runRollup5m(db, nowSec);

  const rolled30m = cascadeAggregateTier(db, {
    sourceTable: 'metrics_5m',
    targetTable: 'metrics_30m',
    tier: '30m',
    stepSec: 1800,
    nowSec,
  });

  const rolled2h = cascadeAggregateTier(db, {
    sourceTable: 'metrics_30m',
    targetTable: 'metrics_2h',
    tier: '2h',
    stepSec: 7200,
    nowSec,
  });

  const rolled1d = cascadeAggregateTier(db, {
    sourceTable: 'metrics_2h',
    targetTable: 'metrics_1d',
    tier: '1d',
    stepSec: 86400,
    nowSec,
  });

  const prunedRows =
    pruneTableRetention(db, 'metrics_1m', nowSec - RETENTION_1M_SEC) +
    pruneTableRetention(db, 'metrics_5m', nowSec - RETENTION_5M_SEC) +
    pruneTableRetention(db, 'metrics_30m', nowSec - RETENTION_30M_SEC) +
    pruneTableRetention(db, 'metrics_2h', nowSec - RETENTION_2H_SEC) +
    pruneTableRetention(db, 'metrics_1d', nowSec - RETENTION_1D_SEC) +
    pruneOldSystemEvents(db, 90 * 86400, nowSec);

  db.pragma('incremental_vacuum(500)');
  db.pragma('wal_checkpoint(PASSIVE)');
  db.pragma('optimize');

  return {
    rolled30m,
    rolled2h,
    rolled1d,
    prunedRows,
  };
}

export function purgeStaleInterfaces(
  db: SqliteDatabase,
  retentionDays: number = 30,
  nowSec: number = Math.floor(Date.now() / 1000),
): number {
  const safeDays = Math.max(1, Math.trunc(retentionDays));
  const cutoffTs = nowSec - safeDays * 86400;

  const staleRows = db
    .prepare(
      `SELECT id
       FROM interfaces
       WHERE is_stale = 1 AND stale_since IS NOT NULL AND stale_since < ?`,
    )
    .all(cutoffTs) as Array<{ id: number }>;

  if (staleRows.length === 0) {
    return 0;
  }

  const del1m = db.prepare('DELETE FROM metrics_1m WHERE interface_id = ?');
  const del5m = db.prepare('DELETE FROM metrics_5m WHERE interface_id = ?');
  const del30m = db.prepare('DELETE FROM metrics_30m WHERE interface_id = ?');
  const del2h = db.prepare('DELETE FROM metrics_2h WHERE interface_id = ?');
  const del1d = db.prepare('DELETE FROM metrics_1d WHERE interface_id = ?');
  const delPollState = db.prepare('DELETE FROM interface_poll_state WHERE interface_id = ?');
  const delInterface = db.prepare('DELETE FROM interfaces WHERE id = ?');

  let purged = 0;
  for (let i = 0; i < staleRows.length; i += INTERFACE_BATCH_SIZE) {
    const batch = staleRows.slice(i, i + INTERFACE_BATCH_SIZE);
    const tx = db.transaction(() => {
      for (const row of batch) {
        del1m.run(row.id);
        del5m.run(row.id);
        del30m.run(row.id);
        del2h.run(row.id);
        del1d.run(row.id);
        delPollState.run(row.id);
        purged += delInterface.run(row.id).changes;
      }
    });
    tx();
  }

  return purged;
}

/**
 * Chunked non-blocking 5m rollup returning detailed chunk & pause telemetry.
 * Commits bounded chunks (default 1,500 rows/tx) with async pauses (default 50ms)
 * to eliminate SATA write stalls while preserving exact 5-minute bucket aggregation.
 */
export async function runRollup5mDetailedAsync(
  db: SqliteDatabase,
  nowSec: number = Math.floor(Date.now() / 1000),
  options?: RollupChunkOptions,
): Promise<Rollup5mRunStats> {
  return runRollup5mInternalAsync(db, nowSec, options);
}

async function runRollup5mInternalAsync(
  db: SqliteDatabase,
  nowSec: number,
  options?: RollupChunkOptions,
  tracker?: MaintenanceTracker,
): Promise<Rollup5mRunStats> {
  const step = 300;
  const bufferedMetrics = options?.bufferedMetrics;
  const plan = resolveTierPlan(
    db,
    {
      sourceTable: 'metrics_1m',
      tier: '5m',
      stepSec: step,
      nowSec,
    },
    bufferedMetrics,
  );
  if (!plan) {
    return { rolledBuckets: 0, chunks: 0, pausedMs: 0 };
  }

  const {
    chunkSize,
    chunkPauseMs,
    walCheckpointEveryBatches,
    walCheckpointTriggerBytes,
    shouldStop,
  } = normalizeChunkOptions(options);
  const maxInterfaceSeeks = chunkSize * 2;
  const aggregateStmt = prepareSingleBucket5mStmt(db);
  const hasAnyBuffered = Boolean(bufferedMetrics && bufferedMetrics.size > 0);
  const select1mRangeStmt = hasAnyBuffered
    ? db.prepare('SELECT ts, in_bps, out_bps FROM metrics_1m WHERE interface_id = ? AND ts >= ? AND ts < ?')
    : null;
  const upsert5mStmt = hasAnyBuffered
    ? db.prepare(`
        INSERT INTO metrics_5m (interface_id, ts, in_avg, in_max, out_avg, out_max, samples)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(interface_id, ts) DO UPDATE SET
          in_avg = excluded.in_avg,
          in_max = excluded.in_max,
          out_avg = excluded.out_avg,
          out_max = excluded.out_max,
          samples = excluded.samples
      `)
    : null;

  const rollupInterfaceBucket = (ifId: number, bucketTs: number, bucketEndTs: number): number => {
    const ifBuf = bufferedMetrics?.get(ifId);
    let hasBufInBucket = false;
    if (ifBuf && ifBuf.size > 0) {
      for (const pt of ifBuf.values()) {
        if (pt.ts >= bucketTs && pt.ts < bucketEndTs) {
          hasBufInBucket = true;
          break;
        }
      }
    }

    if (!hasBufInBucket || !select1mRangeStmt || !upsert5mStmt) {
      return aggregateStmt.run(bucketTs, ifId, bucketTs, bucketEndTs).changes;
    }

    const merged = new Map<number, { inBps: number; outBps: number }>();
    const sqlRows = select1mRangeStmt.all(ifId, bucketTs, bucketEndTs) as Array<{
      ts: number;
      in_bps: number;
      out_bps: number;
    }>;
    for (const r of sqlRows) {
      merged.set(r.ts, { inBps: r.in_bps, outBps: r.out_bps });
    }
    for (const pt of ifBuf!.values()) {
      if (pt.ts >= bucketTs && pt.ts < bucketEndTs) {
        merged.set(pt.ts, { inBps: pt.inBps, outBps: pt.outBps });
      }
    }

    if (merged.size === 0) {
      return 0;
    }

    let inSum = 0;
    let inMax = 0;
    let outSum = 0;
    let outMax = 0;
    for (const pt of merged.values()) {
      inSum += pt.inBps;
      if (pt.inBps > inMax) inMax = pt.inBps;
      outSum += pt.outBps;
      if (pt.outBps > outMax) outMax = pt.outBps;
    }
    const count = merged.size;
    return upsert5mStmt.run(
      ifId,
      bucketTs,
      Math.round(inSum / count),
      inMax,
      Math.round(outSum / count),
      outMax,
      count,
    ).changes;
  };

  await yieldToEventLoop();

  let rolledBuckets = 0;
  let chunks = 0;
  let pausedMs = 0;

  const bucketStarts: number[] = [];
  for (let bTs = plan.startTs; bTs < plan.endTs; bTs += step) {
    bucketStarts.push(bTs);
  }

  const recordChunkCommit = (txWritten: number): void => {
    chunks += 1;
    if (!tracker) {
      return;
    }
    tracker.rollupChunks += 1;
    if (txWritten > 0) {
      tracker.writeBatchesSinceCheckpoint += 1;
      maybeRunPassiveWalCheckpoint(db, tracker, walCheckpointEveryBatches, walCheckpointTriggerBytes);
    }
  };

  const pauseAndRecord = async (): Promise<void> => {
    const slept = await pauseBetweenChunks(chunkPauseMs);
    pausedMs += slept;
    if (tracker) {
      tracker.pausedMs += slept;
    }
  };

  // When rolling up a normal 10–15m window (<= 6 buckets), write all buckets for the same
  // interface_id consecutively so they hit the same clustered 4KB metrics_5m B-tree page.
  if (bucketStarts.length <= 6 && bucketStarts.length > 0) {
    let idx = 0;
    let completedAll = true;

    while (idx < plan.interfaceIds.length) {
      if (shouldStop()) {
        completedAll = false;
        break;
      }

      let txWritten = 0;
      let txChecked = 0;

      const tx = db.transaction(() => {
        while (
          idx < plan.interfaceIds.length &&
          txWritten < chunkSize &&
          txChecked < maxInterfaceSeeks
        ) {
          const ifId = plan.interfaceIds[idx]!;
          for (const bucketTs of bucketStarts) {
            const changes = rollupInterfaceBucket(ifId, bucketTs, bucketTs + step);
            txWritten += changes;
            rolledBuckets += changes;
          }
          txChecked += 1;
          idx += 1;
        }
      });

      tx();
      recordChunkCommit(txWritten);

      if (idx < plan.interfaceIds.length && !shouldStop()) {
        await pauseAndRecord();
      }
    }

    if (completedAll) {
      setLastRollupBucket(db, '5m', bucketStarts[bucketStarts.length - 1]!, nowSec);
    }

    return { rolledBuckets, chunks, pausedMs };
  }

  for (const bucketTs of bucketStarts) {
    if (shouldStop()) {
      break;
    }

    const bucketEndTs = bucketTs + step;
    let idx = 0;
    let completedBucket = true;

    while (idx < plan.interfaceIds.length) {
      if (shouldStop()) {
        completedBucket = false;
        break;
      }

      let txWritten = 0;
      let txChecked = 0;

      const tx = db.transaction(() => {
        while (
          idx < plan.interfaceIds.length &&
          txWritten < chunkSize &&
          txChecked < maxInterfaceSeeks
        ) {
          const ifId = plan.interfaceIds[idx]!;
          const changes = rollupInterfaceBucket(ifId, bucketTs, bucketEndTs);
          txWritten += changes;
          rolledBuckets += changes;
          txChecked += 1;
          idx += 1;
        }
      });

      tx();
      recordChunkCommit(txWritten);

      const hasMoreWork = idx < plan.interfaceIds.length || bucketTs + step < plan.endTs;
      if (hasMoreWork && !shouldStop()) {
        await pauseAndRecord();
      }
    }

    if (completedBucket) {
      setLastRollupBucket(db, '5m', bucketTs, nowSec);
    } else {
      break;
    }
  }

  return { rolledBuckets, chunks, pausedMs };
}

/**
 * Chunked async variant of `runRollup5m` that yields with a bounded pause between
 * transactions so SATA write queues and active SNMP poll timers are never stalled.
 */
export async function runRollup5mAsync(
  db: SqliteDatabase,
  nowSec: number = Math.floor(Date.now() / 1000),
  options?: RollupChunkOptions,
): Promise<number> {
  const stats = await runRollup5mDetailedAsync(db, nowSec, options);
  return stats.rolledBuckets;
}

async function cascadeAggregateTierAsync(
  db: SqliteDatabase,
  params: {
    sourceTable: 'metrics_5m' | 'metrics_30m' | 'metrics_2h';
    targetTable: 'metrics_30m' | 'metrics_2h' | 'metrics_1d';
    tier: '30m' | '2h' | '1d';
    stepSec: number;
    nowSec: number;
    options?: RollupChunkOptions;
    tracker?: MaintenanceTracker;
  },
): Promise<Rollup5mRunStats> {
  const plan = resolveTierPlan(db, {
    sourceTable: params.sourceTable,
    tier: params.tier,
    stepSec: params.stepSec,
    nowSec: params.nowSec,
  });
  if (!plan) {
    return { rolledBuckets: 0, chunks: 0, pausedMs: 0 };
  }

  const {
    chunkSize,
    chunkPauseMs,
    walCheckpointEveryBatches,
    walCheckpointTriggerBytes,
    shouldStop,
  } = normalizeChunkOptions(params.options);
  const maxInterfaceSeeks = chunkSize * 2;
  const stmt = prepareSingleBucketCascadeStmt(db, params.sourceTable, params.targetTable);

  await yieldToEventLoop();

  let rolledBuckets = 0;
  let chunks = 0;
  let pausedMs = 0;

  const bucketStarts: number[] = [];
  for (let bTs = plan.startTs; bTs < plan.endTs; bTs += params.stepSec) {
    bucketStarts.push(bTs);
  }

  const recordChunkCommit = (txWritten: number): void => {
    chunks += 1;
    if (!params.tracker) {
      return;
    }
    params.tracker.rollupChunks += 1;
    if (txWritten > 0) {
      params.tracker.writeBatchesSinceCheckpoint += 1;
      maybeRunPassiveWalCheckpoint(db, params.tracker, walCheckpointEveryBatches, walCheckpointTriggerBytes);
    }
  };

  const pauseAndRecord = async (): Promise<void> => {
    const slept = await pauseBetweenChunks(chunkPauseMs);
    pausedMs += slept;
    if (params.tracker) {
      params.tracker.pausedMs += slept;
    }
  };

  // Match 5m rollup leaf-page locality when catching up <= 6 buckets (normal hourly 30m/2h/1d run)
  if (bucketStarts.length <= 6 && bucketStarts.length > 0) {
    let idx = 0;
    let completedAll = true;

    while (idx < plan.interfaceIds.length) {
      if (shouldStop()) {
        completedAll = false;
        break;
      }

      let txWritten = 0;
      let txChecked = 0;

      const tx = db.transaction(() => {
        while (
          idx < plan.interfaceIds.length &&
          txWritten < chunkSize &&
          txChecked < maxInterfaceSeeks
        ) {
          const ifId = plan.interfaceIds[idx]!;
          for (const bucketTs of bucketStarts) {
            const changes = stmt.run(bucketTs, ifId, bucketTs, bucketTs + params.stepSec).changes;
            txWritten += changes;
            rolledBuckets += changes;
          }
          txChecked += 1;
          idx += 1;
        }
      });

      tx();
      recordChunkCommit(txWritten);

      if (idx < plan.interfaceIds.length && !shouldStop()) {
        await pauseAndRecord();
      }
    }

    if (completedAll) {
      setLastRollupBucket(db, params.tier, bucketStarts[bucketStarts.length - 1]!, params.nowSec);
    }

    return { rolledBuckets, chunks, pausedMs };
  }

  for (const bucketTs of bucketStarts) {
    if (shouldStop()) {
      break;
    }
    const bucketEndTs = bucketTs + params.stepSec;
    let idx = 0;
    let completedBucket = true;

    while (idx < plan.interfaceIds.length) {
      if (shouldStop()) {
        completedBucket = false;
        break;
      }

      let txWritten = 0;
      let txChecked = 0;

      const tx = db.transaction(() => {
        while (
          idx < plan.interfaceIds.length &&
          txWritten < chunkSize &&
          txChecked < maxInterfaceSeeks
        ) {
          const ifId = plan.interfaceIds[idx]!;
          const changes = stmt.run(bucketTs, ifId, bucketTs, bucketEndTs).changes;
          txWritten += changes;
          rolledBuckets += changes;
          txChecked += 1;
          idx += 1;
        }
      });

      tx();
      recordChunkCommit(txWritten);

      const hasMoreWork = idx < plan.interfaceIds.length || bucketTs + params.stepSec < plan.endTs;
      if (hasMoreWork && !shouldStop()) {
        await pauseAndRecord();
      }
    }

    if (completedBucket) {
      setLastRollupBucket(db, params.tier, bucketTs, params.nowSec);
    } else {
      break;
    }
  }

  return { rolledBuckets, chunks, pausedMs };
}

/**
 * Index-aligned chunked retention pruning over WITHOUT ROWID PRIMARY KEY (interface_id, ts).
 * Fast-skips interfaces without expired data without opening write transactions, bounds each
 * DELETE transaction to `pruneBatchSize` rows, yields between batches, and runs periodic
 * PASSIVE WAL checkpoints so WAL stays well under 128 MB during large prunes.
 */
async function pruneTableRetentionAsync(
  db: SqliteDatabase,
  tableName: MetricTableName,
  cutoffTs: number,
  options?: RollupChunkOptions,
  tracker?: MaintenanceTracker,
): Promise<number> {
  const interfaceIds = getDistinctInterfaces(db, tableName);
  if (interfaceIds.length === 0) {
    return 0;
  }

  const {
    pruneBatchSize,
    prunePauseMs,
    walCheckpointEveryBatches,
    walCheckpointTriggerBytes,
    shouldStop,
  } = normalizeChunkOptions(options);
  await yieldToEventLoop();

  const minTsStmt = db.prepare(`SELECT ts FROM ${tableName} WHERE interface_id = ? ORDER BY ts ASC LIMIT 1`);
  const boundaryTsStmt = db.prepare(
    `SELECT ts FROM ${tableName} WHERE interface_id = ? AND ts < ? ORDER BY ts ASC LIMIT 1 OFFSET ?`,
  );
  const deleteRangeLtStmt = db.prepare(`DELETE FROM ${tableName} WHERE interface_id = ? AND ts < ?`);
  const deleteRangeLteStmt = db.prepare(`DELETE FROM ${tableName} WHERE interface_id = ? AND ts <= ?`);

  let deleted = 0;
  let idx = 0;

  while (idx < interfaceIds.length) {
    if (shouldStop()) {
      break;
    }

    // Fast-skip non-expired interfaces via O(1) leftmost PK leaf probe without starting a write tx
    let skipped = 0;
    while (idx < interfaceIds.length && skipped < PRUNE_MAX_SKIP_PROBES_PER_YIELD) {
      const ifId = interfaceIds[idx]!;
      const earliest = minTsStmt.get(ifId) as { ts: number } | undefined;
      if (earliest && earliest.ts < cutoffTs) {
        break;
      }
      idx += 1;
      skipped += 1;
    }

    if (idx >= interfaceIds.length) {
      break;
    }
    if (skipped >= PRUNE_MAX_SKIP_PROBES_PER_YIELD) {
      await yieldToEventLoop();
      continue;
    }

    let txDeleted = 0;
    let txInterfacesTouched = 0;

    const tx = db.transaction(() => {
      while (
        idx < interfaceIds.length &&
        txDeleted < pruneBatchSize &&
        txInterfacesTouched < PRUNE_MAX_DELETE_INTERFACES_PER_TX
      ) {
        const ifId = interfaceIds[idx]!;
        const earliest = minTsStmt.get(ifId) as { ts: number } | undefined;
        if (!earliest || earliest.ts >= cutoffTs) {
          idx += 1;
          txInterfacesTouched += 1;
          continue;
        }

        const remainingBudget = Math.max(1, pruneBatchSize - txDeleted);
        const boundary = boundaryTsStmt.get(ifId, cutoffTs, remainingBudget - 1) as { ts: number } | undefined;
        if (boundary) {
          const changes = deleteRangeLteStmt.run(ifId, boundary.ts).changes;
          txDeleted += changes;
          deleted += changes;
          txInterfacesTouched += 1;
          // Guard against zero-progress loop if no rows matched defensively
          if (changes === 0) {
            idx += 1;
          }
          break;
        }

        const changes = deleteRangeLtStmt.run(ifId, cutoffTs).changes;
        txDeleted += changes;
        deleted += changes;
        idx += 1;
        txInterfacesTouched += 1;
      }
    });
    tx();

    if (txDeleted > 0 && tracker) {
      tracker.pruneBatches += 1;
      tracker.writeBatchesSinceCheckpoint += 1;
      maybeRunPassiveWalCheckpoint(db, tracker, walCheckpointEveryBatches, walCheckpointTriggerBytes);
    }

    if (idx < interfaceIds.length && !shouldStop()) {
      if (txDeleted > 0) {
        const slept = await pauseBetweenChunks(prunePauseMs);
        if (tracker) {
          tracker.pausedMs += slept;
        }
      } else {
        await yieldToEventLoop();
      }
    }
  }

  return deleted;
}

async function pruneOldSystemEventsAsync(
  db: SqliteDatabase,
  maxAgeSec: number = 90 * 86400,
  nowSec: number = Math.floor(Date.now() / 1000),
  options?: RollupChunkOptions,
  tracker?: MaintenanceTracker,
): Promise<number> {
  const {
    pruneBatchSize,
    prunePauseMs,
    walCheckpointEveryBatches,
    walCheckpointTriggerBytes,
    shouldStop,
  } = normalizeChunkOptions(options);
  const cutoff = nowSec - maxAgeSec;
  const deleteChunkStmt = db.prepare(
    `DELETE FROM system_events
     WHERE id IN (
       SELECT id FROM system_events WHERE created_at < ? LIMIT ?
     )`,
  );

  let deleted = 0;
  while (!shouldStop()) {
    const changes = deleteChunkStmt.run(cutoff, pruneBatchSize).changes;
    deleted += changes;
    if (changes > 0 && tracker) {
      tracker.pruneBatches += 1;
      tracker.writeBatchesSinceCheckpoint += 1;
      maybeRunPassiveWalCheckpoint(db, tracker, walCheckpointEveryBatches, walCheckpointTriggerBytes);
    }
    if (changes < pruneBatchSize || shouldStop()) {
      break;
    }
    const slept = await pauseBetweenChunks(prunePauseMs);
    if (tracker) {
      tracker.pausedMs += slept;
    }
  }
  return deleted;
}

/**
 * Chunked async hourly maintenance: cascades 5m->30m->2h->1d rollups,
 * prunes expired rows via index-aligned bounded batches with async pauses,
 * runs periodic PASSIVE WAL checkpoints, and steps incremental_vacuum cleanly.
 */
export async function runHourlyRollupsAndMaintenanceAsync(
  db: SqliteDatabase,
  nowSec: number = Math.floor(Date.now() / 1000),
  options?: RollupChunkOptions,
): Promise<HourlyMaintenanceResult> {
  const { prunePauseMs, shouldStop } = normalizeChunkOptions(options);
  const tracker = createMaintenanceTracker();

  const stats5m = await runRollup5mInternalAsync(db, nowSec, options, tracker);

  const stats30m = shouldStop()
    ? { rolledBuckets: 0, chunks: 0, pausedMs: 0 }
    : await cascadeAggregateTierAsync(db, {
        sourceTable: 'metrics_5m',
        targetTable: 'metrics_30m',
        tier: '30m',
        stepSec: 1800,
        nowSec,
        options,
        tracker,
      });

  const stats2h = shouldStop()
    ? { rolledBuckets: 0, chunks: 0, pausedMs: 0 }
    : await cascadeAggregateTierAsync(db, {
        sourceTable: 'metrics_30m',
        targetTable: 'metrics_2h',
        tier: '2h',
        stepSec: 7200,
        nowSec,
        options,
        tracker,
      });

  const stats1d = shouldStop()
    ? { rolledBuckets: 0, chunks: 0, pausedMs: 0 }
    : await cascadeAggregateTierAsync(db, {
        sourceTable: 'metrics_2h',
        targetTable: 'metrics_1d',
        tier: '1d',
        stepSec: 86400,
        nowSec,
        options,
        tracker,
      });

  let prunedRows = 0;
  const retentionTargets: Array<{ table: MetricTableName; cutoffTs: number }> = [
    { table: 'metrics_1m', cutoffTs: nowSec - RETENTION_1M_SEC },
    { table: 'metrics_5m', cutoffTs: nowSec - RETENTION_5M_SEC },
    { table: 'metrics_30m', cutoffTs: nowSec - RETENTION_30M_SEC },
    { table: 'metrics_2h', cutoffTs: nowSec - RETENTION_2H_SEC },
    { table: 'metrics_1d', cutoffTs: nowSec - RETENTION_1D_SEC },
  ];

  for (const target of retentionTargets) {
    if (shouldStop()) {
      break;
    }
    prunedRows += await pruneTableRetentionAsync(db, target.table, target.cutoffTs, options, tracker);
  }

  if (!shouldStop()) {
    prunedRows += await pruneOldSystemEventsAsync(db, 90 * 86400, nowSec, options, tracker);
  }

  if (!shouldStop()) {
    await yieldToEventLoop();
    const vacuumPauseMs = Math.min(prunePauseMs, 50);
    for (let step = 0; step < INCREMENTAL_VACUUM_STEPS; step += 1) {
      if (shouldStop()) {
        break;
      }
      db.pragma(`incremental_vacuum(${INCREMENTAL_VACUUM_STEP_PAGES})`);
      if (step + 1 < INCREMENTAL_VACUUM_STEPS && !shouldStop()) {
        tracker.pausedMs += await pauseBetweenChunks(vacuumPauseMs);
      }
    }
    if (!shouldStop()) {
      db.pragma('wal_checkpoint(PASSIVE)');
      tracker.passiveCheckpoints += 1;
      await yieldToEventLoop();
      db.pragma('optimize');
    }
  }

  return {
    rolled5m: stats5m.rolledBuckets,
    rolled30m: stats30m.rolledBuckets,
    rolled2h: stats2h.rolledBuckets,
    rolled1d: stats1d.rolledBuckets,
    prunedRows,
    rollupChunks: tracker.rollupChunks,
    pruneBatches: tracker.pruneBatches,
    passiveCheckpoints: tracker.passiveCheckpoints,
    pausedMs: tracker.pausedMs,
  };
}

/**
 * Chunked async variant of `purgeStaleInterfaces` that deletes per-interface metrics
 * in bounded batches with periodic PASSIVE WAL checkpoints and event-loop yields.
 */
export async function purgeStaleInterfacesAsync(
  db: SqliteDatabase,
  retentionDays: number = 30,
  nowSec: number = Math.floor(Date.now() / 1000),
  options?: RollupChunkOptions,
): Promise<number> {
  const safeDays = Math.max(1, Math.trunc(retentionDays));
  const cutoffTs = nowSec - safeDays * 86400;

  const staleRows = db
    .prepare(
      `SELECT id
       FROM interfaces
       WHERE is_stale = 1 AND stale_since IS NOT NULL AND stale_since < ?`,
    )
    .all(cutoffTs) as Array<{ id: number }>;

  if (staleRows.length === 0) {
    return 0;
  }

  const {
    pruneBatchSize,
    prunePauseMs,
    walCheckpointEveryBatches,
    walCheckpointTriggerBytes,
    shouldStop,
  } = normalizeChunkOptions(options);
  const tracker = createMaintenanceTracker();
  await yieldToEventLoop();

  const metricTables: MetricTableName[] = [
    'metrics_1m',
    'metrics_5m',
    'metrics_30m',
    'metrics_2h',
    'metrics_1d',
  ];
  const metricStmts = metricTables.map((tableName) => ({
    boundary: db.prepare(`SELECT ts FROM ${tableName} WHERE interface_id = ? ORDER BY ts ASC LIMIT 1 OFFSET ?`),
    deleteLte: db.prepare(`DELETE FROM ${tableName} WHERE interface_id = ? AND ts <= ?`),
    deleteAll: db.prepare(`DELETE FROM ${tableName} WHERE interface_id = ?`),
  }));
  const delPollState = db.prepare('DELETE FROM interface_poll_state WHERE interface_id = ?');
  const delInterface = db.prepare('DELETE FROM interfaces WHERE id = ?');

  let purged = 0;
  for (let rowIdx = 0; rowIdx < staleRows.length; rowIdx += 1) {
    if (shouldStop()) {
      break;
    }
    const ifId = staleRows[rowIdx]!.id;

    for (const stmtSet of metricStmts) {
      while (!shouldStop()) {
        const boundary = stmtSet.boundary.get(ifId, pruneBatchSize - 1) as { ts: number } | undefined;
        let deletedInBatch = 0;
        if (boundary) {
          deletedInBatch = stmtSet.deleteLte.run(ifId, boundary.ts).changes;
        } else {
          deletedInBatch = stmtSet.deleteAll.run(ifId).changes;
        }

        if (deletedInBatch > 0) {
          tracker.writeBatchesSinceCheckpoint += 1;
          maybeRunPassiveWalCheckpoint(db, tracker, walCheckpointEveryBatches, walCheckpointTriggerBytes);
        }

        if (!boundary || deletedInBatch === 0 || shouldStop()) {
          break;
        }
        await pauseBetweenChunks(prunePauseMs);
      }
    }

    if (shouldStop()) {
      break;
    }

    const tx = db.transaction(() => {
      delPollState.run(ifId);
      purged += delInterface.run(ifId).changes;
    });
    tx();

    if (rowIdx + 1 < staleRows.length && !shouldStop()) {
      await yieldToEventLoop();
    }
  }

  return purged;
}
