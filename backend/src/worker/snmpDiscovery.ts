import type { SqliteDatabase } from '../db/connection.js';
import { transitionHostStatusSpan } from '../db/queries/statusSpans.js';
import {
  compileIgnoredRegexes,
  getIgnoredInterfacePatterns,
  matchesIgnoredPattern,
} from '../db/queries/settings.js';
import { resetHostSnmpBackoff } from './snmpPoller.js';
import {
  createSnmpSession,
  isVarbindValid,
  runWithConcurrency,
  snmpGet,
  snmpSubtree,
  varbindToNumber,
  varbindToString,
  type SnmpVarbind,
} from './snmpUtils.js';

const OID_SYS_DESCR = '1.3.6.1.2.1.1.1.0';
const OID_SYS_OBJECT_ID = '1.3.6.1.2.1.1.2.0';
const OID_SYS_UPTIME = '1.3.6.1.2.1.1.3.0';
const OID_IF_DESCR = '1.3.6.1.2.1.2.2.1.2';
const OID_IF_TYPE = '1.3.6.1.2.1.2.2.1.3';
const OID_IF_SPEED = '1.3.6.1.2.1.2.2.1.5';
const OID_IF_ADMIN_STATUS = '1.3.6.1.2.1.2.2.1.7';
const OID_IF_OPER_STATUS = '1.3.6.1.2.1.2.2.1.8';
const OID_IF_NAME = '1.3.6.1.2.1.31.1.1.1.1';
const OID_IF_HIGH_SPEED = '1.3.6.1.2.1.31.1.1.1.15';
const OID_IF_ALIAS = '1.3.6.1.2.1.31.1.1.1.18';
const OID_DLINK_L2_PORT_DESC = '1.3.6.1.4.1.171.12.11.1.8.1.3';
const OID_DLINK_DGS1100_PORT_DESC = '1.3.6.1.4.1.171.11.134.1.1.2.1.2';
const OID_DLINK_DGS1100ME_PORT_DESC = '1.3.6.1.4.1.171.10.134.2.1.1.100.2.1.3';

interface HostTargetRow {
  id: number;
  hostname: string;
  ip: string;
  snmp_version: 1 | 2;
  snmp_community: string;
}

interface DiscoveredInterface {
  ifIndex: number;
  ifDescr: string | null;
  ifName: string | null;
  ifAlias: string | null;
  ifType: number | null;
  speedBps: number;
  adminStatus: number | null;
  operStatus: number | null;
}

export interface DiscoveryResult {
  hostId: number;
  ok: boolean;
  discoveredCount: number;
  error?: string;
}

const DISCOVERY_MAX_REPETITIONS = 10;
const DISCOVERY_RETRIES = 2;

function extractIfIndex(oid: unknown, baseOid: string): number | null {
  if (typeof oid !== 'string') {
    return null;
  }
  const prefix = `${baseOid}.`;
  if (!oid.startsWith(prefix)) {
    return null;
  }
  const idx = Number.parseInt(oid.slice(prefix.length), 10);
  return Number.isFinite(idx) && idx > 0 ? idx : null;
}

interface SubtreeWalkResult {
  varbinds: SnmpVarbind[];
  error: string | null;
}

function unwrapSettledSubtree(result: PromiseSettledResult<SnmpVarbind[]>): SubtreeWalkResult {
  if (result.status === 'fulfilled') {
    return { varbinds: result.value, error: null };
  }
  return {
    varbinds: [],
    error: result.reason instanceof Error ? result.reason.message : String(result.reason),
  };
}

export function isPonOnuInterface(ifName?: string | null, ifDescr?: string | null): boolean {
  const check = (val?: string | null): boolean =>
    Boolean(val && /\b(?:gpon|epon)\d+(?:\/\d+)*:\d+\b/i.test(val.trim()));
  return check(ifName) || check(ifDescr);
}

const GENERIC_INTERFACE_ALIAS_RE = /^Ethernet Interface Port\b/i;
const VERBOSE_DLINK_PORT_RE = /^(?:D-Link\b.*?|Ethernet\s+Interface\s+)\bPort\s+(\d+(?:\/\d+)*(?:\s*\([A-Za-z0-9]+\))?)/i;
const SIMPLE_DLINK_PORT_RE = /^Port\s+(\d+(?:\/\d+)*(?:\s*\([A-Za-z0-9]+\))?)$/i;
const DLINK_ENCAP_TAG_RE = /^802\.1Q\s+Encapsulation\s+Tag\b/i;
const DLINK_RIF_RE = /^rif\d+\s*(?:\(|$)/i;

export function normalizeInterfaceName(
  rawName: string | null | undefined,
  rawDescr: string | null | undefined,
  isDlink: boolean,
): string | null {
  const name = rawName?.trim() || '';
  const descr = rawDescr?.trim() || '';

  const isVerboseName = Boolean(name && VERBOSE_DLINK_PORT_RE.test(name));
  if (name && !isVerboseName) {
    return name;
  }

  const candidate = name || descr;
  if (!candidate) {
    return null;
  }

  const verboseMatch = VERBOSE_DLINK_PORT_RE.exec(candidate);
  if (verboseMatch?.[1]) {
    return verboseMatch[1].replace(/\s+\(/g, '(');
  }

  if (isDlink && !name) {
    const simpleMatch = SIMPLE_DLINK_PORT_RE.exec(candidate);
    if (simpleMatch?.[1]) {
      return simpleMatch[1].replace(/\s+\(/g, '(');
    }
  }

  return candidate;
}

export function resolveInterfaceAlias(
  stdAliasRaw: string | null | undefined,
  enterpriseAliasRaw?: string | null | undefined,
  ifNameRaw?: string | null | undefined,
  ifDescrRaw?: string | null | undefined,
): string | null {
  const stdAlias = stdAliasRaw?.trim() || '';
  if (stdAlias && !GENERIC_INTERFACE_ALIAS_RE.test(stdAlias)) {
    return stdAlias;
  }

  const enterpriseAlias = enterpriseAliasRaw?.trim() || '';
  if (enterpriseAlias && !GENERIC_INTERFACE_ALIAS_RE.test(enterpriseAlias)) {
    return enterpriseAlias;
  }

  const ifName = ifNameRaw?.trim() || '';
  const ifDescr = ifDescrRaw?.trim() || '';
  if (
    ifName &&
    ifDescr.length > ifName.length &&
    ifDescr.slice(0, ifName.length).toLowerCase() === ifName.toLowerCase() &&
    /\s/.test(ifDescr.charAt(ifName.length))
  ) {
    const suffix = ifDescr.slice(ifName.length).trim();
    if (suffix && !GENERIC_INTERFACE_ALIAS_RE.test(suffix)) {
      return suffix;
    }
  }

  return null;
}

export function shouldAutoHideInterface(
  ifType: number | null,
  ifDescr: string | null,
  ifName?: string | null,
): boolean {
  if (isPonOnuInterface(ifName, ifDescr)) {
    return false;
  }
  if (ifType === 24) {
    return true;
  }
  const trimmedDescr = ifDescr?.trim() || '';
  const trimmedName = ifName?.trim() || '';
  if (trimmedDescr && /^(lo|null|cpu)/i.test(trimmedDescr)) {
    return true;
  }
  if (
    (trimmedDescr && (DLINK_ENCAP_TAG_RE.test(trimmedDescr) || DLINK_RIF_RE.test(trimmedDescr))) ||
    (trimmedName && (DLINK_ENCAP_TAG_RE.test(trimmedName) || DLINK_RIF_RE.test(trimmedName)))
  ) {
    return true;
  }
  return false;
}

export async function discoverHostInterfaces(
  db: SqliteDatabase,
  hostId: number,
): Promise<DiscoveryResult> {
  const host = db
    .prepare(
      'SELECT id, hostname, ip, snmp_version, snmp_community FROM hosts WHERE id = ? AND is_archived = 0',
    )
    .get(hostId) as HostTargetRow | undefined;

  if (!host) {
    return { hostId, ok: false, discoveredCount: 0, error: 'Host not found or archived' };
  }

  const session = createSnmpSession(
    {
      ip: host.ip,
      snmpVersion: host.snmp_version,
      snmpCommunity: host.snmp_community,
    },
    { retries: DISCOVERY_RETRIES },
  );

  const recordDiscoveryFailure = (errorMsg: string): void => {
    const now = Math.floor(Date.now() / 1000);
    db.prepare(
      'UPDATE hosts SET last_discovery_at = ?, last_poll_error = ?, updated_at = ? WHERE id = ?',
    ).run(now, errorMsg, now, hostId);
    const row = db
      .prepare('SELECT status FROM hosts WHERE id = ?')
      .get(hostId) as { status: string } | undefined;
    if (row?.status === 'UP') {
      transitionHostStatusSpan(db, hostId, 'snmp_down', now);
    }
  };

  try {
    let sysDescr: string | null = null;
    let sysUptimeTicks: number | null = null;
    let sysObjectId: string | null = null;
    try {
      const sysVars = await snmpGet(session, [OID_SYS_DESCR, OID_SYS_UPTIME, OID_SYS_OBJECT_ID]);
      sysDescr = isVarbindValid(sysVars[0]) ? varbindToString(sysVars[0].value) : null;
      sysUptimeTicks = isVarbindValid(sysVars[1]) ? varbindToNumber(sysVars[1].value) : null;
      sysObjectId = isVarbindValid(sysVars[2]) ? varbindToString(sysVars[2].value) : null;
    } catch {
      // Non-fatal: continue with interface subtree walks
    }

    const isDlink =
      Boolean(sysObjectId && sysObjectId.startsWith('1.3.6.1.4.1.171')) ||
      /^(dgs|des|dxs)/i.test(host.hostname.trim()) ||
      /\b(?:d-?link|des-?\d|dgs-?\d|dxs-?\d)\b/i.test(sysDescr ?? '');

    const walkTasks = [
      snmpSubtree(session, OID_IF_DESCR, DISCOVERY_MAX_REPETITIONS),
      snmpSubtree(session, OID_IF_TYPE, DISCOVERY_MAX_REPETITIONS),
      snmpSubtree(session, OID_IF_SPEED, DISCOVERY_MAX_REPETITIONS),
      snmpSubtree(session, OID_IF_ADMIN_STATUS, DISCOVERY_MAX_REPETITIONS),
      snmpSubtree(session, OID_IF_OPER_STATUS, DISCOVERY_MAX_REPETITIONS),
      snmpSubtree(session, OID_IF_NAME, DISCOVERY_MAX_REPETITIONS),
      snmpSubtree(session, OID_IF_ALIAS, DISCOVERY_MAX_REPETITIONS),
    ];

    if (host.snmp_version === 2) {
      walkTasks.push(snmpSubtree(session, OID_IF_HIGH_SPEED, DISCOVERY_MAX_REPETITIONS));
    }

    const settled = await Promise.allSettled(walkTasks);
    const descrWalk = unwrapSettledSubtree(settled[0]!);
    const typeWalk = unwrapSettledSubtree(settled[1]!);
    const speedWalk = unwrapSettledSubtree(settled[2]!);
    const adminWalk = unwrapSettledSubtree(settled[3]!);
    const operWalk = unwrapSettledSubtree(settled[4]!);
    const nameWalk = unwrapSettledSubtree(settled[5]!);
    let aliasWalk = unwrapSettledSubtree(settled[6]!);
    const highSpeedWalk =
      host.snmp_version === 2
        ? unwrapSettledSubtree(settled[7]!)
        : { varbinds: [], error: null };

    const ifDescrMap = new Map<number, string>();
    for (const vb of descrWalk.varbinds) {
      const idx = extractIfIndex(vb.oid, OID_IF_DESCR);
      const val = varbindToString(vb.value);
      if (idx !== null && val) {
        ifDescrMap.set(idx, val);
      }
    }

    const ifNameMap = new Map<number, string>();
    for (const vb of nameWalk.varbinds) {
      const idx = extractIfIndex(vb.oid, OID_IF_NAME);
      const val = varbindToString(vb.value);
      if (idx !== null && val) {
        ifNameMap.set(idx, val);
      }
    }

    // Only fail discovery when BOTH ifName and ifDescr return 0 entries
    if (ifDescrMap.size === 0 && ifNameMap.size === 0) {
      const errorMsg =
        descrWalk.error ||
        nameWalk.error ||
        'SNMP discovery returned 0 interfaces (ifName and ifDescr empty)';
      recordDiscoveryFailure(errorMsg);
      return {
        hostId,
        ok: false,
        discoveredCount: 0,
        error: errorMsg,
      };
    }

    const ifTypeMap = new Map<number, number>();
    for (const vb of typeWalk.varbinds) {
      const idx = extractIfIndex(vb.oid, OID_IF_TYPE);
      const val = varbindToNumber(vb.value);
      if (idx !== null && val !== null) {
        ifTypeMap.set(idx, val);
      }
    }

    const ifSpeedMap = new Map<number, number>();
    for (const vb of speedWalk.varbinds) {
      const idx = extractIfIndex(vb.oid, OID_IF_SPEED);
      const val = varbindToNumber(vb.value);
      if (idx !== null && val !== null && val > 0) {
        ifSpeedMap.set(idx, val);
      }
    }

    const ifHighSpeedMap = new Map<number, number>();
    for (const vb of highSpeedWalk.varbinds) {
      const idx = extractIfIndex(vb.oid, OID_IF_HIGH_SPEED);
      const val = varbindToNumber(vb.value);
      if (idx !== null && val !== null && val > 0) {
        ifHighSpeedMap.set(idx, val);
      }
    }

    const ifAdminMap = new Map<number, number>();
    for (const vb of adminWalk.varbinds) {
      const idx = extractIfIndex(vb.oid, OID_IF_ADMIN_STATUS);
      const val = varbindToNumber(vb.value);
      if (idx !== null && val !== null) {
        ifAdminMap.set(idx, val);
      }
    }

    const ifOperMap = new Map<number, number>();
    for (const vb of operWalk.varbinds) {
      const idx = extractIfIndex(vb.oid, OID_IF_OPER_STATUS);
      const val = varbindToNumber(vb.value);
      if (idx !== null && val !== null) {
        ifOperMap.set(idx, val);
      }
    }

    if (isDlink && ifDescrMap.size > 0 && (aliasWalk.error !== null || aliasWalk.varbinds.length === 0)) {
      try {
        const retryVarbinds = await snmpSubtree(session, OID_IF_ALIAS, 5);
        aliasWalk = { varbinds: retryVarbinds, error: null };
      } catch {
        // Keep original aliasWalk error if device does not respond to sequential retry
      }
    }

    const aliasWalkSucceeded = aliasWalk.error === null;

    const ifAliasMap = new Map<number, string>();
    for (const vb of aliasWalk.varbinds) {
      const idx = extractIfIndex(vb.oid, OID_IF_ALIAS);
      const val = varbindToString(vb.value);
      if (idx !== null && val !== null) {
        ifAliasMap.set(idx, val);
      }
    }

    // D-Link combo ports: disabled fiber (F) ports store their description under enterprise MIBs
    // indexed by (<portIndex>, mediumType=2), while standard ifAlias returns "" or default copper text.
    const fiberAliasMap = new Map<number, string>();
    const copperFallbackMap = new Map<number, string>();
    if (isDlink) {
      const dlinkSettled = await Promise.allSettled([
        snmpSubtree(session, OID_DLINK_DGS1100ME_PORT_DESC, DISCOVERY_MAX_REPETITIONS),
        snmpSubtree(session, OID_DLINK_L2_PORT_DESC, DISCOVERY_MAX_REPETITIONS),
        snmpSubtree(session, OID_DLINK_DGS1100_PORT_DESC, DISCOVERY_MAX_REPETITIONS),
      ]);
      for (const item of dlinkSettled) {
        const walk = unwrapSettledSubtree(item);
        for (const vb of walk.varbinds) {
          const val = varbindToString(vb.value);
          if (!val || GENERIC_INTERFACE_ALIAS_RE.test(val)) {
            continue;
          }
          // Match trailing .<ifIndex>.<mediumType> (mediumType 2 = fiber, 1 = copper)
          const m = /\.(\d+)\.(\d+)$/.exec(vb.oid);
          if (m && m[1] && m[2]) {
            const idx = Number.parseInt(m[1], 10);
            const mediumType = Number.parseInt(m[2], 10);
            if (Number.isFinite(idx) && idx > 0) {
              if (mediumType === 2 && !fiberAliasMap.has(idx)) {
                fiberAliasMap.set(idx, val);
              } else if (mediumType === 1 && !copperFallbackMap.has(idx)) {
                copperFallbackMap.set(idx, val);
              }
            }
          }
        }
      }
    }

    // Master interface list = union of all ifIndex keys from ifName and ifDescr
    const unionIndices = new Set<number>([...ifDescrMap.keys(), ...ifNameMap.keys()]);
    const byIndex = new Map<number, DiscoveredInterface>();
    for (const idx of unionIndices) {
      const rawDescr = ifDescrMap.get(idx) ?? null;
      const rawName = ifNameMap.get(idx) ?? null;
      const resolvedDescr = rawDescr || rawName || `if-${idx}`;
      const resolvedName = normalizeInterfaceName(rawName, rawDescr, isDlink);
      const highMbps = ifHighSpeedMap.get(idx) ?? 0;
      const speedBps = highMbps > 0 ? highMbps * 1_000_000 : (ifSpeedMap.get(idx) ?? 0);
      const enterpriseAlias = fiberAliasMap.get(idx) ?? copperFallbackMap.get(idx);
      const resolvedAlias = resolveInterfaceAlias(
        ifAliasMap.get(idx),
        enterpriseAlias,
        rawName,
        rawDescr,
      );

      byIndex.set(idx, {
        ifIndex: idx,
        ifDescr: resolvedDescr,
        ifName: resolvedName,
        ifAlias: resolvedAlias,
        ifType: ifTypeMap.get(idx) ?? null,
        speedBps,
        adminStatus: ifAdminMap.get(idx) ?? null,
        operStatus: ifOperMap.get(idx) ?? null,
      });
    }

    const now = Math.floor(Date.now() / 1000);
    const seenIndices = new Set<number>();
    const ignoredRegexes = compileIgnoredRegexes(getIgnoredInterfacePatterns(db));

    const existingRows = db
      .prepare(
        `SELECT id, if_index, if_descr, if_name, if_alias, if_type, speed_bps,
                admin_status, oper_status, is_hidden, is_stale, stale_since
         FROM interfaces
         WHERE host_id = ?`,
      )
      .all(hostId) as Array<{
        id: number;
        if_index: number;
        if_descr: string | null;
        if_name: string | null;
        if_alias: string | null;
        if_type: number | null;
        speed_bps: number;
        admin_status: number | null;
        oper_status: number | null;
        is_hidden: number;
        is_stale: number;
        stale_since: number | null;
      }>;
    const existingByIndex = new Map(existingRows.map((row) => [row.if_index, row]));

    const insertInterface = db.prepare(`
      INSERT INTO interfaces (
        host_id, if_index, if_descr, if_name, if_alias, if_type, speed_bps,
        admin_status, oper_status, is_hidden, is_stale, stale_since, display_order, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
    `);

    const updateInterfaceWithText = db.prepare(`
      UPDATE interfaces SET
        if_descr = ?,
        if_name = ?,
        if_alias = ?,
        if_type = ?,
        speed_bps = ?,
        admin_status = ?,
        oper_status = ?,
        is_hidden = ?,
        is_stale = 0,
        stale_since = NULL,
        updated_at = ?
      WHERE host_id = ? AND if_index = ?
    `);

    // Omit text columns so SQLite's AFTER UPDATE OF (if_alias, custom_alias, if_name, if_descr) FTS5 trigger is skipped
    const updateInterfaceMetaOnly = db.prepare(`
      UPDATE interfaces SET
        if_type = ?,
        speed_bps = ?,
        admin_status = ?,
        oper_status = ?,
        is_hidden = ?,
        is_stale = 0,
        stale_since = NULL,
        updated_at = ?
      WHERE host_id = ? AND if_index = ?
    `);

    const markStale = db.prepare(
      'UPDATE interfaces SET is_stale = 1, stale_since = COALESCE(stale_since, ?), updated_at = ? WHERE host_id = ? AND if_index = ?',
    );

    const markIgnored = db.prepare(
      'UPDATE interfaces SET is_hidden = 1, is_stale = 1, stale_since = COALESCE(stale_since, ?), updated_at = ? WHERE host_id = ? AND if_index = ?',
    );

    const updateHostSys = db.prepare(`
      UPDATE hosts SET
        sys_descr = COALESCE(?, sys_descr),
        sys_uptime_ticks = COALESCE(?, sys_uptime_ticks),
        sys_uptime_updated_at = CASE WHEN ? IS NOT NULL THEN ? ELSE sys_uptime_updated_at END,
        last_discovery_at = ?,
        last_poll_error = CASE WHEN ? > 0 THEN NULL ELSE last_poll_error END,
        updated_at = ?
      WHERE id = ?
    `);

    const tx = db.transaction(() => {
      for (const iface of byIndex.values()) {
        const existing = existingByIndex.get(iface.ifIndex);
        const isIgnored = matchesIgnoredPattern(iface.ifName, iface.ifDescr, ignoredRegexes);
        if (isIgnored) {
          if (existing && (existing.is_hidden !== 1 || existing.is_stale !== 1 || existing.stale_since === null)) {
            markIgnored.run(now, now, hostId, iface.ifIndex);
          }
          continue;
        }

        seenIndices.add(iface.ifIndex);
        const autoHide = shouldAutoHideInterface(iface.ifType, iface.ifDescr, iface.ifName) ? 1 : 0;
        if (existing) {
          const nextAlias =
            aliasWalkSucceeded || iface.ifAlias !== null ? iface.ifAlias : existing.if_alias;
          const textChanged =
            existing.if_descr !== iface.ifDescr ||
            existing.if_name !== iface.ifName ||
            existing.if_alias !== nextAlias;
          const metaChanged =
            existing.if_type !== iface.ifType ||
            existing.speed_bps !== iface.speedBps ||
            existing.admin_status !== iface.adminStatus ||
            existing.oper_status !== iface.operStatus ||
            existing.is_hidden !== autoHide ||
            existing.is_stale !== 0 ||
            existing.stale_since !== null;

          if (textChanged) {
            updateInterfaceWithText.run(
              iface.ifDescr,
              iface.ifName,
              nextAlias,
              iface.ifType,
              iface.speedBps,
              iface.adminStatus,
              iface.operStatus,
              autoHide,
              now,
              hostId,
              iface.ifIndex,
            );
          } else if (metaChanged) {
            updateInterfaceMetaOnly.run(
              iface.ifType,
              iface.speedBps,
              iface.adminStatus,
              iface.operStatus,
              autoHide,
              now,
              hostId,
              iface.ifIndex,
            );
          }
        } else {
          insertInterface.run(
            hostId,
            iface.ifIndex,
            iface.ifDescr,
            iface.ifName,
            iface.ifAlias,
            iface.ifType,
            iface.speedBps,
            iface.adminStatus,
            iface.operStatus,
            autoHide,
            iface.ifIndex,
            now,
          );
        }
      }

      for (const row of existingRows) {
        if (!seenIndices.has(row.if_index) && (row.is_stale !== 1 || row.stale_since === null)) {
          markStale.run(now, now, hostId, row.if_index);
        }
      }

      updateHostSys.run(sysDescr, sysUptimeTicks, sysUptimeTicks, now, now, seenIndices.size, now, hostId);
      if (seenIndices.size > 0) {
        transitionHostStatusSpan(db, hostId, 'up', now);
      }
    });

    tx();

    if (seenIndices.size > 0) {
      resetHostSnmpBackoff(hostId);
    }

    return {
      hostId,
      ok: true,
      discoveredCount: byIndex.size,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    recordDiscoveryFailure(errorMsg);
    return {
      hostId,
      ok: false,
      discoveredCount: 0,
      error: errorMsg,
    };
  } finally {
    session.close();
  }
}

export async function discoverHostsBatch(
  db: SqliteDatabase,
  hostIds: number[],
  concurrency: number,
): Promise<DiscoveryResult[]> {
  return runWithConcurrency(hostIds, concurrency, (hostId) => discoverHostInterfaces(db, hostId));
}
