import type { SystemEventDto, SystemEventSeverity } from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../connection.js';

interface DbSystemEventRow {
  id: number;
  event_type: string;
  severity: SystemEventSeverity;
  message: string;
  details_json: string | null;
  created_at: number;
}

export function recordSystemEvent(
  db: SqliteDatabase,
  params: {
    eventType: string;
    severity: SystemEventSeverity;
    message: string;
    details?: Record<string, unknown>;
    createdAt?: number;
  },
): void {
  const now = params.createdAt ?? Math.floor(Date.now() / 1000);
  const detailsJson = params.details ? JSON.stringify(params.details) : null;
  db.prepare(
    `INSERT INTO system_events (event_type, severity, message, details_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(params.eventType, params.severity, params.message, detailsJson, now);
}

export function listSystemEvents(db: SqliteDatabase, limit: number = 100): SystemEventDto[] {
  const rows = db
    .prepare(
      `SELECT id, event_type, severity, message, details_json, created_at
       FROM system_events
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
    .all(limit) as DbSystemEventRow[];

  return rows.map((row) => {
    let details: Record<string, unknown> | null = null;
    if (row.details_json) {
      try {
        details = JSON.parse(row.details_json) as Record<string, unknown>;
      } catch {
        details = null;
      }
    }
    return {
      id: row.id,
      eventType: row.event_type,
      severity: row.severity,
      message: row.message,
      details,
      createdAt: row.created_at,
    };
  });
}

export function pruneOldSystemEvents(
  db: SqliteDatabase,
  maxAgeSec: number = 90 * 86400,
  nowSec: number = Math.floor(Date.now() / 1000),
): number {
  const cutoff = nowSec - maxAgeSec;
  return db.prepare('DELETE FROM system_events WHERE created_at < ?').run(cutoff).changes;
}

export function clearSystemEvents(db: SqliteDatabase): number {
  return db.prepare('DELETE FROM system_events').run().changes;
}
