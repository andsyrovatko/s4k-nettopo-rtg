import type { HostStatus, SearchMatchDto } from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../connection.js';

interface DbSearchRow {
  host_id: number;
  hostname: string;
  group_name: string;
  ip: string;
  host_status: HostStatus;
  interface_id: number;
  if_index: number;
  if_name: string | null;
  if_descr: string | null;
  if_alias: string | null;
  custom_alias: string | null;
  speed_bps: number;
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}

export function searchInterfaces(
  db: SqliteDatabase,
  rawQuery: string,
  limit: number = 50,
): SearchMatchDto[] {
  const query = rawQuery.trim();
  if (!query) {
    return [];
  }

  let rows: DbSearchRow[];

  if (query.length >= 3) {
    const ftsMatch = `"${query.replace(/"/g, '""')}"`;
    rows = db
      .prepare(
        `SELECT
           h.id AS host_id,
           h.hostname,
           h.group_name,
           h.ip,
           h.status AS host_status,
           i.id AS interface_id,
           i.if_index,
           i.if_name,
           i.if_descr,
           i.if_alias,
           i.custom_alias,
           i.speed_bps
         FROM interfaces_fts f
         JOIN interfaces i ON i.id = f.rowid
         JOIN hosts h ON h.id = i.host_id
         WHERE interfaces_fts MATCH ?
           AND h.is_archived = 0
           AND i.is_hidden = 0
           AND i.is_stale = 0
         ORDER BY h.hostname ASC, i.display_order ASC, i.if_index ASC
         LIMIT ?`,
      )
      .all(ftsMatch, limit) as DbSearchRow[];
  } else {
    const likePattern = `%${escapeLikePattern(query)}%`;
    rows = db
      .prepare(
        `SELECT
           h.id AS host_id,
           h.hostname,
           h.group_name,
           h.ip,
           h.status AS host_status,
           i.id AS interface_id,
           i.if_index,
           i.if_name,
           i.if_descr,
           i.if_alias,
           i.custom_alias,
           i.speed_bps
         FROM interfaces i
         JOIN hosts h ON h.id = i.host_id
         WHERE h.is_archived = 0
           AND i.is_hidden = 0
           AND i.is_stale = 0
           AND (
             i.if_alias LIKE ? ESCAPE '\\'
             OR i.custom_alias LIKE ? ESCAPE '\\'
             OR i.if_name LIKE ? ESCAPE '\\'
             OR i.if_descr LIKE ? ESCAPE '\\'
           )
         ORDER BY h.hostname ASC, i.display_order ASC, i.if_index ASC
         LIMIT ?`,
      )
      .all(likePattern, likePattern, likePattern, likePattern, limit) as DbSearchRow[];
  }

  return rows.map((row) => ({
    hostId: row.host_id,
    hostname: row.hostname,
    groupName: row.group_name,
    ip: row.ip,
    hostStatus: row.host_status,
    interfaceId: row.interface_id,
    ifIndex: row.if_index,
    ifName: row.if_name,
    ifDescr: row.if_descr,
    ifAlias: row.if_alias,
    customAlias: row.custom_alias,
    speedBps: row.speed_bps,
  }));
}
