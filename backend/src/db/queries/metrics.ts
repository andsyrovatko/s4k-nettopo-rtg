import type {
  HostStatusSpanDto,
  MetricResolution,
  MetricSeriesDto,
  MetricsResponseDto,
} from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../connection.js';
import { queryHostStatusSpans } from './statusSpans.js';

interface TierMeta {
  table: 'metrics_1m' | 'metrics_5m' | 'metrics_30m' | 'metrics_2h' | 'metrics_1d';
  stepSec: number;
  retentionSec: number;
}

export const TIER_ORDER: readonly MetricResolution[] = ['1m', '5m', '30m', '2h', '1d'];

export const TIER_META: Record<MetricResolution, TierMeta> = {
  '1m': { table: 'metrics_1m', stepSec: 60, retentionSec: 48 * 3600 },
  '5m': { table: 'metrics_5m', stepSec: 300, retentionSec: 14 * 86400 },
  '30m': { table: 'metrics_30m', stepSec: 1800, retentionSec: 60 * 86400 },
  '2h': { table: 'metrics_2h', stepSec: 7200, retentionSec: 400 * 86400 },
  '1d': { table: 'metrics_1d', stepSec: 86400, retentionSec: 5 * 365 * 86400 },
};

export function selectResolution(
  fromTs: number,
  toTs: number,
  nowSec: number = Math.floor(Date.now() / 1000),
): MetricResolution {
  const span = Math.max(1, toTs - fromTs);
  let tierBySpan: MetricResolution;
  if (span <= 24 * 3600) {
    tierBySpan = '1m';
  } else if (span <= 7 * 86400) {
    tierBySpan = '5m';
  } else if (span <= 45 * 86400) {
    tierBySpan = '30m';
  } else if (span <= 180 * 86400) {
    tierBySpan = '2h';
  } else {
    tierBySpan = '1d';
  }

  const age = Math.max(0, nowSec - fromTs);
  let finestCovering: MetricResolution;
  if (age <= TIER_META['1m'].retentionSec) {
    finestCovering = '1m';
  } else if (age <= TIER_META['5m'].retentionSec) {
    finestCovering = '5m';
  } else if (age <= TIER_META['30m'].retentionSec) {
    finestCovering = '30m';
  } else if (age <= TIER_META['2h'].retentionSec) {
    finestCovering = '2h';
  } else {
    finestCovering = '1d';
  }

  const idx = Math.max(TIER_ORDER.indexOf(tierBySpan), TIER_ORDER.indexOf(finestCovering));
  return TIER_ORDER[idx] ?? '1d';
}

function getEarliestMetricTs(db: SqliteDatabase, interfaceIds: number[]): number | null {
  if (interfaceIds.length === 0) {
    return null;
  }

  let earliest: number | null = null;
  const tables: Array<TierMeta['table']> = [
    'metrics_1d',
    'metrics_2h',
    'metrics_30m',
    'metrics_5m',
    'metrics_1m',
  ];

  // Query per interface_id using the clustered PK (interface_id, ts) -> O(1) leftmost leaf lookup
  for (const table of tables) {
    const stmt = db.prepare(`SELECT ts FROM ${table} WHERE interface_id = ? ORDER BY ts ASC LIMIT 1`);
    for (const ifId of interfaceIds) {
      const row = stmt.get(ifId) as { ts: number } | undefined;
      if (row && (earliest === null || row.ts < earliest)) {
        earliest = row.ts;
      }
    }
  }

  return earliest;
}

interface RawPointRow {
  ts: number;
  in_avg: number;
  in_max: number;
  out_avg: number;
  out_max: number;
}

interface CurrentPollRow {
  last_in_bps: number;
  last_out_bps: number;
}

export function queryMetricsForInterfaces(
  db: SqliteDatabase,
  params: {
    interfaceIds: number[];
    fromTs: number;
    toTs: number;
    nowSec?: number;
  },
): MetricsResponseDto {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const targetInterfaceIds = params.interfaceIds;

  // Map each interface to its host_id and fetch overlapping host outage spans
  const interfaceHostMap = new Map<number, number>();
  const hostSpansMap = new Map<number, HostStatusSpanDto[]>();
  if (targetInterfaceIds.length > 0) {
    const placeholders = targetInterfaceIds.map(() => '?').join(',');
    const ifRows = db
      .prepare(`SELECT id, host_id FROM interfaces WHERE id IN (${placeholders})`)
      .all(...targetInterfaceIds) as Array<{ id: number; host_id: number }>;
    for (const r of ifRows) {
      interfaceHostMap.set(r.id, r.host_id);
      if (!hostSpansMap.has(r.host_id)) {
        hostSpansMap.set(
          r.host_id,
          queryHostStatusSpans(db, r.host_id, params.fromTs, params.toTs, nowSec),
        );
      }
    }
  }

  const earliestTs = getEarliestMetricTs(db, targetInterfaceIds);

  const isUltraShort = params.toTs - params.fromTs <= 180;
  let effectiveFrom = params.fromTs;
  let clampedFrom: number | undefined;
  if (earliestTs !== null && params.fromTs < earliestTs) {
    effectiveFrom = earliestTs;
    clampedFrom = earliestTs;
  }

  if (earliestTs === null || (isUltraShort ? effectiveFrom > params.toTs : effectiveFrom >= params.toTs)) {
    const fallbackRes = selectResolution(params.fromTs, params.toTs, nowSec);
    const emptySeries: Record<string, MetricSeriesDto> = {};
    for (const ifId of targetInterfaceIds) {
      const hostId = interfaceHostMap.get(ifId);
      const spans = hostId !== undefined ? hostSpansMap.get(hostId) : undefined;
      if (spans && spans.length > 0) {
        emptySeries[String(ifId)] = {
          ts: [],
          inAvg: [],
          inMax: [],
          outAvg: [],
          outMax: [],
          stats: {
            inMax: 0,
            inAvg: 0,
            inCurrent: 0,
            outMax: 0,
            outAvg: 0,
            outCurrent: 0,
          },
          statusSpans: spans,
        };
      }
    }
    return {
      resolution: fallbackRes,
      stepSec: TIER_META[fallbackRes].stepSec,
      from: effectiveFrom,
      to: params.toTs,
      clampedFrom,
      series: emptySeries,
    };
  }

  const resolution = selectResolution(effectiveFrom, params.toTs, nowSec);
  const meta = TIER_META[resolution];

  const selectSeries =
    resolution === '1m'
      ? db.prepare(
          `SELECT ts, in_bps AS in_avg, in_bps AS in_max, out_bps AS out_avg, out_bps AS out_max
           FROM metrics_1m
           WHERE interface_id = ? AND ts >= ? AND ts <= ?
           ORDER BY ts ASC`,
        )
      : db.prepare(
          `SELECT ts, in_avg, in_max, out_avg, out_max
           FROM ${meta.table}
           WHERE interface_id = ? AND ts >= ? AND ts <= ?
           ORDER BY ts ASC`,
        );

  const selectTailFrom1m = db.prepare(
    `SELECT
       (ts / ?) * ? AS ts,
       CAST(ROUND(AVG(in_bps)) AS INTEGER) AS in_avg,
       MAX(in_bps) AS in_max,
       CAST(ROUND(AVG(out_bps)) AS INTEGER) AS out_avg,
       MAX(out_bps) AS out_max
     FROM metrics_1m
     WHERE interface_id = ? AND ts >= ? AND ts <= ?
     GROUP BY (ts / ?) * ?
     ORDER BY ts ASC`,
  );

  const selectTailFrom5m = db.prepare(
    `SELECT
       (ts / ?) * ? AS ts,
       CAST(ROUND(SUM(in_avg * samples) * 1.0 / SUM(samples)) AS INTEGER) AS in_avg,
       MAX(in_max) AS in_max,
       CAST(ROUND(SUM(out_avg * samples) * 1.0 / SUM(samples)) AS INTEGER) AS out_avg,
       MAX(out_max) AS out_max
     FROM metrics_5m
     WHERE interface_id = ? AND ts >= ? AND ts <= ?
     GROUP BY (ts / ?) * ?
     ORDER BY ts ASC`,
  );

  const selectCurrent = db.prepare(
    'SELECT last_in_bps, last_out_bps FROM interface_poll_state WHERE interface_id = ?',
  );

  const series: Record<string, MetricSeriesDto> = {};

  const queryFrom = isUltraShort ? Math.max(0, effectiveFrom - 60) : effectiveFrom;

  for (const ifId of targetInterfaceIds) {
    const rows = selectSeries.all(ifId, queryFrom, params.toTs) as RawPointRow[];

    // Append tail buckets strictly in the same `meta.stepSec` bucket size when querying near `now`
    if (resolution !== '1m' && params.toTs >= nowSec - meta.stepSec) {
      const lastRowTs = rows.length > 0 ? rows[rows.length - 1]!.ts : null;
      const tailStart =
        lastRowTs !== null
          ? lastRowTs + meta.stepSec
          : Math.floor(Math.max(effectiveFrom, nowSec - meta.stepSec) / meta.stepSec) * meta.stepSec;

      if (tailStart <= params.toTs) {
        const canUse1m = resolution === '5m' || nowSec - tailStart <= TIER_META['1m'].retentionSec;
        const tailRows = canUse1m
          ? (selectTailFrom1m.all(
              meta.stepSec,
              meta.stepSec,
              ifId,
              tailStart,
              params.toTs,
              meta.stepSec,
              meta.stepSec,
            ) as RawPointRow[])
          : (selectTailFrom5m.all(
              meta.stepSec,
              meta.stepSec,
              ifId,
              tailStart,
              params.toTs,
              meta.stepSec,
              meta.stepSec,
            ) as RawPointRow[]);

        for (const tRow of tailRows) {
          if (lastRowTs === null || tRow.ts > lastRowTs) {
            rows.push(tRow);
          }
        }
      }
    }

    const tsArr: number[] = [];
    const inAvgArr: (number | null)[] = [];
    const inMaxArr: (number | null)[] = [];
    const outAvgArr: (number | null)[] = [];
    const outMaxArr: (number | null)[] = [];

    let prevTs: number | null = null;
    let inMax = 0;
    let outMax = 0;
    let inSum = 0;
    let outSum = 0;
    let count = 0;
    let lastInVal = 0;
    let lastOutVal = 0;

    // For 1m resolution, also expose single-minute gaps (> 90s) as null so UI can interpolate cleanly
    const gapThreshold = resolution === '1m' ? 90 : 2 * meta.stepSec;

    for (const row of rows) {
      if (prevTs !== null && row.ts - prevTs > gapThreshold) {
        tsArr.push(prevTs + meta.stepSec);
        inAvgArr.push(null);
        inMaxArr.push(null);
        outAvgArr.push(null);
        outMaxArr.push(null);
      }

      tsArr.push(row.ts);
      inAvgArr.push(row.in_avg);
      inMaxArr.push(row.in_max);
      outAvgArr.push(row.out_avg);
      outMaxArr.push(row.out_max);

      if (row.in_max > inMax) {
        inMax = row.in_max;
      }
      if (row.out_max > outMax) {
        outMax = row.out_max;
      }
      inSum += row.in_avg;
      outSum += row.out_avg;
      count += 1;
      lastInVal = row.in_avg;
      lastOutVal = row.out_avg;
      prevTs = row.ts;
    }

    const currRow = selectCurrent.get(ifId) as CurrentPollRow | undefined;
    const hostId = interfaceHostMap.get(ifId);
    const spans = hostId !== undefined ? hostSpansMap.get(hostId) : undefined;

    series[String(ifId)] = {
      ts: tsArr,
      inAvg: inAvgArr,
      inMax: inMaxArr,
      outAvg: outAvgArr,
      outMax: outMaxArr,
      stats: {
        inMax,
        inAvg: count > 0 ? Math.round(inSum / count) : 0,
        inCurrent: currRow ? currRow.last_in_bps : lastInVal,
        outMax,
        outAvg: count > 0 ? Math.round(outSum / count) : 0,
        outCurrent: currRow ? currRow.last_out_bps : lastOutVal,
      },
      ...(spans && spans.length > 0 ? { statusSpans: spans } : {}),
    };
  }

  return {
    resolution,
    stepSec: meta.stepSec,
    from: effectiveFrom,
    to: params.toTs,
    clampedFrom,
    series,
  };
}

export function queryHostMetrics(
  db: SqliteDatabase,
  params: {
    hostId: number;
    fromTs: number;
    toTs: number;
    interfaceIds?: number[];
    nowSec?: number;
  },
): MetricsResponseDto {
  let targetInterfaceIds: number[];
  if (params.interfaceIds && params.interfaceIds.length > 0) {
    const placeholders = params.interfaceIds.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id FROM interfaces
         WHERE host_id = ? AND is_stale = 0 AND id IN (${placeholders})
         ORDER BY display_order ASC, if_index ASC`,
      )
      .all(params.hostId, ...params.interfaceIds) as { id: number }[];
    targetInterfaceIds = rows.map((r) => r.id);
  } else {
    const rows = db
      .prepare(
        `SELECT id FROM interfaces
         WHERE host_id = ? AND is_hidden = 0 AND is_stale = 0
         ORDER BY display_order ASC, if_index ASC`,
      )
      .all(params.hostId) as { id: number }[];
    targetInterfaceIds = rows.map((r) => r.id);
  }

  return queryMetricsForInterfaces(db, {
    interfaceIds: targetInterfaceIds,
    fromTs: params.fromTs,
    toTs: params.toTs,
    nowSec: params.nowSec,
  });
}
