import type { SqliteDatabase } from '../db/connection.js';
import { pruneOldSystemEvents } from '../db/queries/events.js';

export type RollupTier = '5m' | '30m' | '2h' | '1d';

const RETENTION_1M_SEC = 48 * 3600;
const RETENTION_5M_SEC = 14 * 86400;
const RETENTION_30M_SEC = 60 * 86400;
const RETENTION_2H_SEC = 400 * 86400;
const RETENTION_1D_SEC = 5 * 365 * 86400;

const INTERFACE_BATCH_SIZE = 50;
const ASYNC_INTERFACE_BATCH_SIZE = 20;
const DELETE_BATCH_SIZE = 5_000;
const ALLOWED_METRIC_TABLES = new Set([
  'metrics_1m',
  'metrics_5m',
  'metrics_30m',
  'metrics_2h',
  'metrics_1d',
]);

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function getDistinctInterfaces(db: SqliteDatabase, tableName: string): number[] {
  if (!ALLOWED_METRIC_TABLES.has(tableName)) {
    throw new Error(`Invalid metrics table name: ${tableName}`);
  }
  const rows = db.prepare(`SELECT DISTINCT interface_id FROM ${tableName}`).all() as {
    interface_id: number;
  }[];
  return rows.map((row) => row.interface_id);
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

/**
 * Aggregates completed 5-minute buckets from `metrics_1m` into `metrics_5m`.
 */
export function runRollup5m(
  db: SqliteDatabase,
  nowSec: number = Math.floor(Date.now() / 1000),
): number {
  const step = 300;
  const endTs = Math.floor(nowSec / step) * step;
  const lastBucket = getLastRollupBucket(db, '5m');

  let startTs: number;
  if (lastBucket !== null) {
    startTs = lastBucket + step;
  } else {
    const minRow = db.prepare('SELECT MIN(ts) AS min_ts FROM metrics_1m').get() as {
      min_ts: number | null;
    };
    if (minRow.min_ts === null) {
      return 0;
    }
    startTs = Math.floor(minRow.min_ts / step) * step;
  }

  if (startTs >= endTs) {
    return 0;
  }

  const interfaceIds = getDistinctInterfaces(db, 'metrics_1m');
  if (interfaceIds.length === 0) {
    return 0;
  }

  const aggregateStmt = db.prepare(`
    INSERT INTO metrics_5m (interface_id, ts, in_avg, in_max, out_avg, out_max, samples)
    SELECT
      interface_id,
      (ts / 300) * 300 AS bucket_ts,
      CAST(ROUND(AVG(in_bps)) AS INTEGER),
      MAX(in_bps),
      CAST(ROUND(AVG(out_bps)) AS INTEGER),
      MAX(out_bps),
      COUNT(*)
    FROM metrics_1m
    WHERE interface_id = ? AND ts >= ? AND ts < ?
    GROUP BY bucket_ts
    ON CONFLICT(interface_id, ts) DO UPDATE SET
      in_avg = excluded.in_avg,
      in_max = excluded.in_max,
      out_avg = excluded.out_avg,
      out_max = excluded.out_max,
      samples = excluded.samples
  `);

  let totalBuckets = 0;
  for (let i = 0; i < interfaceIds.length; i += INTERFACE_BATCH_SIZE) {
    const batch = interfaceIds.slice(i, i + INTERFACE_BATCH_SIZE);
    const tx = db.transaction(() => {
      for (const ifId of batch) {
        const info = aggregateStmt.run(ifId, startTs, endTs);
        totalBuckets += info.changes;
      }
    });
    tx();
  }

  setLastRollupBucket(db, '5m', endTs - step, nowSec);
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
  const endTs = Math.floor(params.nowSec / params.stepSec) * params.stepSec;
  const lastBucket = getLastRollupBucket(db, params.tier);

  let startTs: number;
  if (lastBucket !== null) {
    startTs = lastBucket + params.stepSec;
  } else {
    const minRow = db
      .prepare(`SELECT MIN(ts) AS min_ts FROM ${params.sourceTable}`)
      .get() as { min_ts: number | null };
    if (minRow.min_ts === null) {
      return 0;
    }
    startTs = Math.floor(minRow.min_ts / params.stepSec) * params.stepSec;
  }

  if (startTs >= endTs) {
    return 0;
  }

  const interfaceIds = getDistinctInterfaces(db, params.sourceTable);
  if (interfaceIds.length === 0) {
    return 0;
  }

  const stmt = db.prepare(`
    INSERT INTO ${params.targetTable} (interface_id, ts, in_avg, in_max, out_avg, out_max, samples)
    SELECT
      interface_id,
      (ts / ${params.stepSec}) * ${params.stepSec} AS bucket_ts,
      CAST(ROUND(SUM(in_avg * samples) * 1.0 / SUM(samples)) AS INTEGER),
      MAX(in_max),
      CAST(ROUND(SUM(out_avg * samples) * 1.0 / SUM(samples)) AS INTEGER),
      MAX(out_max),
      SUM(samples)
    FROM ${params.sourceTable}
    WHERE interface_id = ? AND ts >= ? AND ts < ?
    GROUP BY bucket_ts
    ON CONFLICT(interface_id, ts) DO UPDATE SET
      in_avg = excluded.in_avg,
      in_max = excluded.in_max,
      out_avg = excluded.out_avg,
      out_max = excluded.out_max,
      samples = excluded.samples
  `);

  let totalBuckets = 0;
  for (let i = 0; i < interfaceIds.length; i += INTERFACE_BATCH_SIZE) {
    const batch = interfaceIds.slice(i, i + INTERFACE_BATCH_SIZE);
    const tx = db.transaction(() => {
      for (const ifId of batch) {
        const info = stmt.run(ifId, startTs, endTs);
        totalBuckets += info.changes;
      }
    });
    tx();
  }

  setLastRollupBucket(db, params.tier, endTs - params.stepSec, params.nowSec);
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
  rolled30m: number;
  rolled2h: number;
  rolled1d: number;
  prunedRows: number;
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
  db.pragma('wal_checkpoint(TRUNCATE)');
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

function resolveRollup5mPlan(
  db: SqliteDatabase,
  nowSec: number,
): { startTs: number; endTs: number; interfaceIds: number[] } | null {
  const step = 300;
  const endTs = Math.floor(nowSec / step) * step;
  const lastBucket = getLastRollupBucket(db, '5m');

  let startTs: number;
  if (lastBucket !== null) {
    startTs = lastBucket + step;
  } else {
    const minRow = db.prepare('SELECT MIN(ts) AS min_ts FROM metrics_1m').get() as {
      min_ts: number | null;
    };
    if (minRow.min_ts === null) {
      return null;
    }
    startTs = Math.floor(minRow.min_ts / step) * step;
  }

  if (startTs >= endTs) {
    return null;
  }

  const interfaceIds = getDistinctInterfaces(db, 'metrics_1m');
  if (interfaceIds.length === 0) {
    return null;
  }

  return { startTs, endTs, interfaceIds };
}

function prepareRollup5mStmt(db: SqliteDatabase) {
  return db.prepare(`
    INSERT INTO metrics_5m (interface_id, ts, in_avg, in_max, out_avg, out_max, samples)
    SELECT
      interface_id,
      (ts / 300) * 300 AS bucket_ts,
      CAST(ROUND(AVG(in_bps)) AS INTEGER),
      MAX(in_bps),
      CAST(ROUND(AVG(out_bps)) AS INTEGER),
      MAX(out_bps),
      COUNT(*)
    FROM metrics_1m
    WHERE interface_id = ? AND ts >= ? AND ts < ?
    GROUP BY bucket_ts
    ON CONFLICT(interface_id, ts) DO UPDATE SET
      in_avg = excluded.in_avg,
      in_max = excluded.in_max,
      out_avg = excluded.out_avg,
      out_max = excluded.out_max,
      samples = excluded.samples
  `);
}

/**
 * Chunked async variant of `runRollup5m` that yields to the event loop between
 * small interface batches so active SNMP poll timers are never stalled.
 */
export async function runRollup5mAsync(
  db: SqliteDatabase,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<number> {
  const plan = resolveRollup5mPlan(db, nowSec);
  if (!plan) {
    return 0;
  }
  await yieldToEventLoop();

  const aggregateStmt = prepareRollup5mStmt(db);
  let totalBuckets = 0;
  for (let i = 0; i < plan.interfaceIds.length; i += ASYNC_INTERFACE_BATCH_SIZE) {
    const batch = plan.interfaceIds.slice(i, i + ASYNC_INTERFACE_BATCH_SIZE);
    const tx = db.transaction(() => {
      for (const ifId of batch) {
        totalBuckets += aggregateStmt.run(ifId, plan.startTs, plan.endTs).changes;
      }
    });
    tx();
    await yieldToEventLoop();
  }

  setLastRollupBucket(db, '5m', plan.endTs - 300, nowSec);
  return totalBuckets;
}

async function cascadeAggregateTierAsync(
  db: SqliteDatabase,
  params: {
    sourceTable: 'metrics_5m' | 'metrics_30m' | 'metrics_2h';
    targetTable: 'metrics_30m' | 'metrics_2h' | 'metrics_1d';
    tier: '30m' | '2h' | '1d';
    stepSec: number;
    nowSec: number;
  },
): Promise<number> {
  const endTs = Math.floor(params.nowSec / params.stepSec) * params.stepSec;
  const lastBucket = getLastRollupBucket(db, params.tier);

  let startTs: number;
  if (lastBucket !== null) {
    startTs = lastBucket + params.stepSec;
  } else {
    const minRow = db
      .prepare(`SELECT MIN(ts) AS min_ts FROM ${params.sourceTable}`)
      .get() as { min_ts: number | null };
    if (minRow.min_ts === null) {
      return 0;
    }
    startTs = Math.floor(minRow.min_ts / params.stepSec) * params.stepSec;
  }

  if (startTs >= endTs) {
    return 0;
  }

  const interfaceIds = getDistinctInterfaces(db, params.sourceTable);
  if (interfaceIds.length === 0) {
    return 0;
  }
  await yieldToEventLoop();

  const stmt = db.prepare(`
    INSERT INTO ${params.targetTable} (interface_id, ts, in_avg, in_max, out_avg, out_max, samples)
    SELECT
      interface_id,
      (ts / ${params.stepSec}) * ${params.stepSec} AS bucket_ts,
      CAST(ROUND(SUM(in_avg * samples) * 1.0 / SUM(samples)) AS INTEGER),
      MAX(in_max),
      CAST(ROUND(SUM(out_avg * samples) * 1.0 / SUM(samples)) AS INTEGER),
      MAX(out_max),
      SUM(samples)
    FROM ${params.sourceTable}
    WHERE interface_id = ? AND ts >= ? AND ts < ?
    GROUP BY bucket_ts
    ON CONFLICT(interface_id, ts) DO UPDATE SET
      in_avg = excluded.in_avg,
      in_max = excluded.in_max,
      out_avg = excluded.out_avg,
      out_max = excluded.out_max,
      samples = excluded.samples
  `);

  let totalBuckets = 0;
  for (let i = 0; i < interfaceIds.length; i += ASYNC_INTERFACE_BATCH_SIZE) {
    const batch = interfaceIds.slice(i, i + ASYNC_INTERFACE_BATCH_SIZE);
    const tx = db.transaction(() => {
      for (const ifId of batch) {
        totalBuckets += stmt.run(ifId, startTs, endTs).changes;
      }
    });
    tx();
    await yieldToEventLoop();
  }

  setLastRollupBucket(db, params.tier, endTs - params.stepSec, params.nowSec);
  return totalBuckets;
}

async function pruneTableRetentionAsync(
  db: SqliteDatabase,
  tableName: 'metrics_1m' | 'metrics_5m' | 'metrics_30m' | 'metrics_2h' | 'metrics_1d',
  cutoffTs: number,
): Promise<number> {
  const interfaceIds = getDistinctInterfaces(db, tableName);
  if (interfaceIds.length === 0) {
    return 0;
  }
  await yieldToEventLoop();

  const deleteChunkStmt = db.prepare(
    `DELETE FROM ${tableName}
     WHERE (interface_id, ts) IN (
       SELECT interface_id, ts
       FROM ${tableName}
       WHERE interface_id = ? AND ts < ?
       LIMIT ?
     )`,
  );

  let deleted = 0;
  let idx = 0;

  while (idx < interfaceIds.length) {
    let txDeleted = 0;
    let txInterfaces = 0;

    const tx = db.transaction(() => {
      while (idx < interfaceIds.length && txDeleted < DELETE_BATCH_SIZE && txInterfaces < ASYNC_INTERFACE_BATCH_SIZE) {
        const ifId = interfaceIds[idx]!;
        const remainingBudget = Math.max(1, DELETE_BATCH_SIZE - txDeleted);
        const changes = deleteChunkStmt.run(ifId, cutoffTs, remainingBudget).changes;
        txDeleted += changes;
        deleted += changes;
        // Only advance to the next interface when this interface has no more expired rows
        if (changes < remainingBudget) {
          idx += 1;
          txInterfaces += 1;
        }
      }
    });
    tx();
    await yieldToEventLoop();
  }

  return deleted;
}

async function pruneOldSystemEventsAsync(
  db: SqliteDatabase,
  maxAgeSec: number = 90 * 86400,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<number> {
  const cutoff = nowSec - maxAgeSec;
  const deleteChunkStmt = db.prepare(
    `DELETE FROM system_events
     WHERE id IN (
       SELECT id FROM system_events WHERE created_at < ? LIMIT ?
     )`,
  );

  let deleted = 0;
  while (true) {
    const changes = deleteChunkStmt.run(cutoff, DELETE_BATCH_SIZE).changes;
    deleted += changes;
    if (changes < DELETE_BATCH_SIZE) {
      break;
    }
    await yieldToEventLoop();
  }
  return deleted;
}

/**
 * Chunked async hourly maintenance: cascades 5m->30m->2h->1d rollups,
 * prunes expired rows in bounded 5,000-row batches with `setImmediate` yields,
 * and performs incremental vacuum + passive WAL checkpoint without blocking the event loop.
 */
export async function runHourlyRollupsAndMaintenanceAsync(
  db: SqliteDatabase,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<HourlyMaintenanceResult> {
  await runRollup5mAsync(db, nowSec);

  const rolled30m = await cascadeAggregateTierAsync(db, {
    sourceTable: 'metrics_5m',
    targetTable: 'metrics_30m',
    tier: '30m',
    stepSec: 1800,
    nowSec,
  });

  const rolled2h = await cascadeAggregateTierAsync(db, {
    sourceTable: 'metrics_30m',
    targetTable: 'metrics_2h',
    tier: '2h',
    stepSec: 7200,
    nowSec,
  });

  const rolled1d = await cascadeAggregateTierAsync(db, {
    sourceTable: 'metrics_2h',
    targetTable: 'metrics_1d',
    tier: '1d',
    stepSec: 86400,
    nowSec,
  });

  const prunedRows =
    (await pruneTableRetentionAsync(db, 'metrics_1m', nowSec - RETENTION_1M_SEC)) +
    (await pruneTableRetentionAsync(db, 'metrics_5m', nowSec - RETENTION_5M_SEC)) +
    (await pruneTableRetentionAsync(db, 'metrics_30m', nowSec - RETENTION_30M_SEC)) +
    (await pruneTableRetentionAsync(db, 'metrics_2h', nowSec - RETENTION_2H_SEC)) +
    (await pruneTableRetentionAsync(db, 'metrics_1d', nowSec - RETENTION_1D_SEC)) +
    (await pruneOldSystemEventsAsync(db, 90 * 86400, nowSec));

  await yieldToEventLoop();
  db.pragma('incremental_vacuum(500)');
  await yieldToEventLoop();
  db.pragma('wal_checkpoint(PASSIVE)');
  await yieldToEventLoop();
  db.pragma('optimize');

  return {
    rolled30m,
    rolled2h,
    rolled1d,
    prunedRows,
  };
}

/**
 * Chunked async variant of `purgeStaleInterfaces` that yields between small interface batches.
 */
export async function purgeStaleInterfacesAsync(
  db: SqliteDatabase,
  retentionDays: number = 30,
  nowSec: number = Math.floor(Date.now() / 1000),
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
  await yieldToEventLoop();

  const del1m = db.prepare('DELETE FROM metrics_1m WHERE interface_id = ?');
  const del5m = db.prepare('DELETE FROM metrics_5m WHERE interface_id = ?');
  const del30m = db.prepare('DELETE FROM metrics_30m WHERE interface_id = ?');
  const del2h = db.prepare('DELETE FROM metrics_2h WHERE interface_id = ?');
  const del1d = db.prepare('DELETE FROM metrics_1d WHERE interface_id = ?');
  const delPollState = db.prepare('DELETE FROM interface_poll_state WHERE interface_id = ?');
  const delInterface = db.prepare('DELETE FROM interfaces WHERE id = ?');

  let purged = 0;
  for (let i = 0; i < staleRows.length; i += ASYNC_INTERFACE_BATCH_SIZE) {
    const batch = staleRows.slice(i, i + ASYNC_INTERFACE_BATCH_SIZE);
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
    await yieldToEventLoop();
  }

  return purged;
}
