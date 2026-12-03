import type { HostOutageStatus, HostStatusSpanDto } from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../connection.js';

export type HostHealthState = 'up' | 'host_down' | 'snmp_down';

interface OpenSpanRow {
  id: number;
  status: HostOutageStatus;
  started_at: number;
}

export function transitionHostStatusSpan(
  db: SqliteDatabase,
  hostId: number,
  nextState: HostHealthState,
  atSec: number,
): void {
  const openSpan = db
    .prepare(
      `SELECT id, status, started_at
       FROM host_status_spans
       WHERE host_id = ? AND ended_at IS NULL
       ORDER BY id DESC
       LIMIT 1`,
    )
    .get(hostId) as OpenSpanRow | undefined;

  if (nextState === 'up') {
    if (openSpan) {
      const endTs = Math.max(openSpan.started_at, atSec);
      db.prepare('UPDATE host_status_spans SET ended_at = ? WHERE id = ?').run(endTs, openSpan.id);
    }
    return;
  }

  if (openSpan && openSpan.status === nextState) {
    return;
  }

  if (openSpan) {
    const endTs = Math.max(openSpan.started_at, atSec);
    db.prepare('UPDATE host_status_spans SET ended_at = ? WHERE id = ?').run(endTs, openSpan.id);
  }

  db.prepare(
    'INSERT INTO host_status_spans (host_id, status, started_at, ended_at) VALUES (?, ?, ?, NULL)',
  ).run(hostId, nextState, atSec);
}

export function closeHostDownSpan(db: SqliteDatabase, hostId: number, atSec: number): void {
  const openDown = db
    .prepare(
      `SELECT id, started_at
       FROM host_status_spans
       WHERE host_id = ? AND status = 'host_down' AND ended_at IS NULL
       ORDER BY id DESC
       LIMIT 1`,
    )
    .get(hostId) as { id: number; started_at: number } | undefined;

  if (openDown) {
    const endTs = Math.max(openDown.started_at, atSec);
    db.prepare('UPDATE host_status_spans SET ended_at = ? WHERE id = ?').run(endTs, openDown.id);
  }
}

export function queryHostStatusSpans(
  db: SqliteDatabase,
  hostId: number,
  fromTs: number,
  toTs: number,
  nowSec: number,
): HostStatusSpanDto[] {
  const rows = db
    .prepare(
      `SELECT status, started_at, ended_at
       FROM host_status_spans
       WHERE host_id = ?
         AND started_at <= ?
         AND (ended_at IS NULL OR ended_at >= ?)
       ORDER BY started_at ASC`,
    )
    .all(hostId, toTs, fromTs) as Array<{
    status: HostOutageStatus;
    started_at: number;
    ended_at: number | null;
  }>;

  const spans: HostStatusSpanDto[] = [];
  for (const row of rows) {
    const from = Math.max(fromTs, row.started_at);
    const to = Math.min(toTs, row.ended_at ?? nowSec);
    if (to >= from) {
      spans.push({ status: row.status, from, to });
    }
  }
  return spans;
}
