import type { SqliteDatabase } from '../db/connection.js';
import { recordSystemEvent } from '../db/queries/events.js';
import { transitionHostStatusSpan } from '../db/queries/statusSpans.js';
import type { PollWriteBuffer } from './writeBuffer.js';
import {
  compileIgnoredRegexes,
  getIgnoredInterfacePatterns,
  getRuntimeTuningSettings,
  matchesIgnoredPattern,
} from '../db/queries/settings.js';
import {
  GETBULK_INTERFACE_THRESHOLD,
  GETBULK_MAX_REPETITIONS,
  HEAVY_OLT_INTERFACE_THRESHOLD,
  HOST_POLL_TIMEOUT_MS,
  LARGE_OLT_BULK_PACING_MS,
  LARGE_OLT_INTERFACE_THRESHOLD,
  LARGE_OLT_SNMP_RETRIES,
  LARGE_OLT_SNMP_TIMEOUT_MS,
  MAX_OIDS_PER_PDU,
  ONU_WALK_INTERVAL_MS,
  ONU_WALK_TIMEOUT_MS,
  PER_HOST_GET_CONCURRENCY,
  SINGLE_INTERFACE_OIDS_PER_PDU,
  SMALL_BATCH_OIDS_PER_PDU,
  SNMP_POLL_RETRIES,
  SNMP_POLL_TIMEOUT_MS,
  computeRateBps,
  createSnmpSession,
  isBatchSizeSnmpError,
  isCounter32Varbind,
  isCounterUnsupportedSnmpError,
  isVarbindMissingError,
  isVarbindValid,
  resolveHostPollTimeoutMs,
  runWithConcurrency,
  snmpGet,
  snmpSubtree,
  varbindToBigInt,
  varbindToNumber,
  workerLogger,
  type SnmpSubtreeOptions,
  type SnmpVarbind,
} from './snmpUtils.js';

const OID_SYS_UPTIME = '1.3.6.1.2.1.1.3.0';
const OID_IF_IN_OCTETS_32 = '1.3.6.1.2.1.2.2.1.10';
const OID_IF_OUT_OCTETS_32 = '1.3.6.1.2.1.2.2.1.16';
const OID_IF_HC_IN_OCTETS_64 = '1.3.6.1.2.1.31.1.1.1.6';
const OID_IF_HC_OUT_OCTETS_64 = '1.3.6.1.2.1.31.1.1.1.10';

export interface PollHostRow {
  id: number;
  hostname?: string;
  ip: string;
  snmp_version: 1 | 2;
  snmp_community: string;
  snmp_counter_bits: 32 | 64;
  poll_interval_sec: 30 | 60;
  last_discovery_at: number | null;
  last_poll_error?: string | null;
}

export interface PollInterfaceRow {
  interface_id: number;
  if_index: number;
  if_name: string | null;
  if_descr: string | null;
  speed_bps: number;
  last_poll_ts_ms: number | null;
  last_sys_uptime_ticks: number | null;
  last_in_octets: string | null;
  last_out_octets: string | null;
}

export interface HostPollOutcome {
  hostId: number;
  pollTsMs: number;
  bucketTs: number;
  sysUptimeTicks: number | null;
  polledInterfaces: number;
  error: string | null;
  anomalies: number;
  samples: Array<{
    interfaceId: number;
    inOctets: string;
    outOctets: string;
    inBps: number | null;
    outBps: number | null;
    deltaSec: number;
  }>;
}

export interface HostSnmpCapabilities {
  prefer32Bit: boolean;
  smallBatch: boolean;
  prefer32BitInterfaceIds: number[];
}

export interface SnmpPollTransport {
  get(oids: string[]): Promise<SnmpVarbind[]>;
  subtree?: (
    baseOid: string,
    maxRepetitions?: number,
    options?: SnmpSubtreeOptions,
  ) => Promise<SnmpVarbind[]>;
  close(): void;
}

export type SnmpPollTransportFactory = (
  host: PollHostRow,
  options: { timeoutMs: number; retries: number },
) => SnmpPollTransport;

export interface SnmpPollHostOptions {
  slot?: number;
  hostTimeoutMs?: number;
  pacingMs?: number;
  disableBulk?: boolean;
  signal?: AbortSignal;
}

export interface SnmpPollCycleOptions extends SnmpPollHostOptions {
  onHostStart?: (host: PollHostRow) => void;
  onHostEnd?: (hostId: number) => void;
  onuWalkTimeoutMs?: number;
  onuWalkIntervalMs?: number;
  backoffThreshold?: number;
  backoffMinutes?: number;
  writeBuffer?: PollWriteBuffer;
}

export interface SnmpPollCycleResult {
  polledHosts: number;
  snmpEnabledHosts: number;
  failedSnmpHosts: number;
  backedOffHosts?: number;
  samplesWritten: number;
  anomalies: number;
  durationMs: number;
  pendingDiscoveryHostIds: number[];
}

export interface HostSnmpBackoffState {
  consecutiveTimeouts: number;
  backoffUntilMs: number | null;
}

interface CachedHostCapabilities {
  configKey: string;
  prefer32Bit: boolean;
  smallBatch: boolean;
  prefer32BitIfIds: Set<number>;
}

interface InternalHostBackoffState {
  configKey: string;
  consecutiveTimeouts: number;
  backoffUntilMs: number | null;
}

const ZERO_SAMPLE_EVENT_COOLDOWN_SEC = 3600;
const hostCapabilitiesCache = new Map<number, CachedHostCapabilities>();
const hostBackoffMap = new Map<number, InternalHostBackoffState>();
const lastZeroSampleWarnAtSec = new Map<number, number>();
const inFlightOnuWalkHosts = new Set<number>();
const lastOnuWalkStartedAtMs = new Map<number, number>();
let lastFullCycleCompletedAtSec: number | null = null;

export const MAX_ONU_BACKFILL_BUCKETS = 5;

export function isVirtualOnuInterface(
  iface: Pick<PollInterfaceRow, 'if_name' | 'if_descr'>,
): boolean {
  const name = (iface.if_name ?? '').trim();
  const descr = (iface.if_descr ?? '').trim();
  return /:\d+$/.test(name) || /:\d+$/.test(descr);
}

export function computeOnuBackfillBucketTs(
  bucketTs: number,
  deltaSec: number,
  maxBuckets: number = MAX_ONU_BACKFILL_BUCKETS,
): number[] {
  if (deltaSec <= 90) {
    return [bucketTs];
  }
  const bucketCount = Math.min(maxBuckets, Math.max(1, Math.round(deltaSec / 60)));
  const buckets: number[] = [];
  for (let i = 0; i < bucketCount; i += 1) {
    buckets.push(bucketTs - i * 60);
  }
  return buckets;
}

export function isBackgroundOnuWalkInFlight(hostId: number): boolean {
  return inFlightOnuWalkHosts.has(hostId);
}

function buildHostConfigKey(host: PollHostRow): string {
  return `${host.ip}|${host.snmp_version}|${host.snmp_community}|${host.snmp_counter_bits}`;
}

export function isFullSnmpTimeoutOutcome(outcome: HostPollOutcome): boolean {
  return (
    outcome.polledInterfaces > 0 &&
    outcome.samples.length === 0 &&
    typeof outcome.error === 'string' &&
    /timed?\s*out|RequestTimedOut/i.test(outcome.error)
  );
}

export function getHostSnmpBackoffState(hostId: number): HostSnmpBackoffState {
  const entry = hostBackoffMap.get(hostId);
  return {
    consecutiveTimeouts: entry?.consecutiveTimeouts ?? 0,
    backoffUntilMs: entry?.backoffUntilMs ?? null,
  };
}

export function resetHostSnmpBackoff(hostId?: number): void {
  if (hostId !== undefined) {
    hostBackoffMap.delete(hostId);
    return;
  }
  hostBackoffMap.clear();
}

export function getHostSnmpCapabilities(hostId: number): HostSnmpCapabilities {
  const entry = hostCapabilitiesCache.get(hostId);
  return {
    prefer32Bit: entry?.prefer32Bit ?? false,
    smallBatch: entry?.smallBatch ?? false,
    prefer32BitInterfaceIds: entry ? Array.from(entry.prefer32BitIfIds).sort((a, b) => a - b) : [],
  };
}

export function clearHostSnmpCapabilities(hostId?: number): void {
  if (hostId !== undefined) {
    hostCapabilitiesCache.delete(hostId);
    hostBackoffMap.delete(hostId);
    lastZeroSampleWarnAtSec.delete(hostId);
    inFlightOnuWalkHosts.delete(hostId);
    lastOnuWalkStartedAtMs.delete(hostId);
    return;
  }
  hostCapabilitiesCache.clear();
  hostBackoffMap.clear();
  lastZeroSampleWarnAtSec.clear();
  inFlightOnuWalkHosts.clear();
  lastOnuWalkStartedAtMs.clear();
}

function resolveCachedCapabilities(host: PollHostRow): {
  prefer32Bit: boolean;
  smallBatch: boolean;
  prefer32BitIfIds: Set<number>;
} {
  const configKey = buildHostConfigKey(host);
  const existing = hostCapabilitiesCache.get(host.id);
  if (!existing || existing.configKey !== configKey) {
    if (existing) {
      hostCapabilitiesCache.delete(host.id);
    }
    return { prefer32Bit: false, smallBatch: false, prefer32BitIfIds: new Set<number>() };
  }
  return {
    prefer32Bit: existing.prefer32Bit,
    smallBatch: existing.smallBatch,
    prefer32BitIfIds: new Set(existing.prefer32BitIfIds),
  };
}

function updateCachedCapabilities(
  host: PollHostRow,
  patch: { prefer32Bit?: boolean; smallBatch?: boolean; addPrefer32BitIfIds?: number[] },
): void {
  const configKey = buildHostConfigKey(host);
  const current = resolveCachedCapabilities(host);
  const nextIfIds = new Set(current.prefer32BitIfIds);
  if (patch.addPrefer32BitIfIds) {
    for (const id of patch.addPrefer32BitIfIds) {
      nextIfIds.add(id);
    }
  }
  hostCapabilitiesCache.set(host.id, {
    configKey,
    prefer32Bit: patch.prefer32Bit ?? current.prefer32Bit,
    smallBatch: patch.smallBatch ?? current.smallBatch,
    prefer32BitIfIds: nextIfIds,
  });
}

const defaultSnmpPollTransportFactory: SnmpPollTransportFactory = (host, options) => {
  const session = createSnmpSession(
    {
      ip: host.ip,
      snmpVersion: host.snmp_version,
      snmpCommunity: host.snmp_community,
    },
    options,
  );
  return {
    get: (oids: string[]) => snmpGet(session, oids),
    subtree: (
      baseOid: string,
      maxRepetitions: number = GETBULK_MAX_REPETITIONS,
      subtreeOptions?: SnmpSubtreeOptions,
    ) => snmpSubtree(session, baseOid, maxRepetitions, subtreeOptions),
    close: () => session.close(),
  };
};

export function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function resolvePollBucketTs(
  scheduledSlotMs: number,
  pollIntervalSec: 30 | 60,
  nominalMinuteTs?: number,
): number {
  const minuteBucketTs = nominalMinuteTs ?? Math.floor(scheduledSlotMs / 60_000) * 60;
  if (pollIntervalSec === 30) {
    return Math.floor(scheduledSlotMs / 30_000) * 30;
  }
  return minuteBucketTs;
}

interface CounterBatchResult {
  sysUptimeTicks: number | null;
  uptimeSucceeded: boolean;
  varbindMap: Map<string, SnmpVarbind>;
  missingVarbindErrorCount: number;
  missingErrorIfIndices: Set<number>;
  rejectedErrorIfIndices: Set<number>;
  validPairs: number;
  batchError: string | null;
  unsupportedError: string | null;
  otherError: string | null;
  hadOversizedBatch: boolean;
  downgradedToSmallBatch: boolean;
  usedBulk: boolean;
}

function extractTrailingIfIndex(oid: unknown, prefix: string): number | null {
  if (typeof oid !== 'string') {
    return null;
  }
  const dotPrefix = `${prefix}.`;
  if (!oid.startsWith(dotPrefix)) {
    return null;
  }
  const idx = Number.parseInt(oid.slice(dotPrefix.length), 10);
  return Number.isFinite(idx) && idx > 0 ? idx : null;
}

async function executeBulkCounterWalk(
  transport: SnmpPollTransport,
  targetInterfaces: PollInterfaceRow[],
  bits: 32 | 64,
  includeUptime: boolean,
  isAborted: () => boolean = () => false,
  pacingMs: number = 0,
  onVarbind?: (vb: SnmpVarbind) => void,
): Promise<CounterBatchResult> {
  const inPrefix = bits === 64 ? OID_IF_HC_IN_OCTETS_64 : OID_IF_IN_OCTETS_32;
  const outPrefix = bits === 64 ? OID_IF_HC_OUT_OCTETS_64 : OID_IF_OUT_OCTETS_32;
  const targetIfIndices = new Set(targetInterfaces.map((i) => i.if_index));

  let sysUptimeTicks: number | null = null;
  let uptimeSucceeded = !includeUptime;

  if (includeUptime && !isAborted()) {
    try {
      const uptimeVars = await transport.get([OID_SYS_UPTIME]);
      if (isVarbindValid(uptimeVars[0])) {
        sysUptimeTicks = varbindToNumber(uptimeVars[0].value);
        uptimeSucceeded = true;
      }
    } catch {
      uptimeSucceeded = false;
    }
  }

  const varbindMap = new Map<string, SnmpVarbind>();
  const missingOids = new Set<string>();
  let missingVarbindErrorCount = 0;
  let batchError: string | null = null;
  let unsupportedError: string | null = null;
  let otherError: string | null = null;
  let inWalkSucceeded = false;
  let outWalkSucceeded = false;

  if (!isAborted() && transport.subtree) {
    const recordVarbind = (vb: SnmpVarbind, prefix: string): void => {
      if (!vb || typeof vb.oid !== 'string') {
        return;
      }
      const idx = extractTrailingIfIndex(vb.oid, prefix);
      if (idx === null || !targetIfIndices.has(idx)) {
        return;
      }
      if (isVarbindMissingError(vb)) {
        missingVarbindErrorCount += 1;
        missingOids.add(vb.oid);
      } else if (isVarbindValid(vb)) {
        varbindMap.set(vb.oid, vb);
        onVarbind?.(vb);
      }
    };

    const processWalk = async (prefix: string): Promise<boolean> => {
      try {
        const varbinds = await transport.subtree!(prefix, GETBULK_MAX_REPETITIONS, {
          pacingMs,
          isAborted,
          onVarbind: (vb) => recordVarbind(vb, prefix),
        });
        if (Array.isArray(varbinds)) {
          for (const vb of varbinds) {
            recordVarbind(vb, prefix);
          }
        }
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isBatchSizeSnmpError(err)) {
          batchError = batchError ?? msg;
        } else if (isCounterUnsupportedSnmpError(err)) {
          unsupportedError = unsupportedError ?? msg;
        } else {
          otherError = otherError ?? msg;
        }
        return false;
      }
    };

    // Strictly sequential single-flight GETBULK walks to avoid OLT CPU/SNMP rate-limit drops
    inWalkSucceeded = await processWalk(inPrefix);
    if (!isAborted()) {
      outWalkSucceeded = await processWalk(outPrefix);
    }
  }

  const missingErrorIfIndices = new Set<number>();
  let validPairs = 0;
  const bothWalksSucceeded = inWalkSucceeded && outWalkSucceeded;

  for (const iface of targetInterfaces) {
    const inOid = `${inPrefix}.${iface.if_index}`;
    const outOid = `${outPrefix}.${iface.if_index}`;
    const inVb = varbindMap.get(inOid);
    const outVb = varbindMap.get(outOid);

    if (missingOids.has(inOid) || missingOids.has(outOid) || (bothWalksSucceeded && (!inVb || !outVb))) {
      missingErrorIfIndices.add(iface.if_index);
    }

    if (inVb && outVb && varbindToBigInt(inVb.value) !== null && varbindToBigInt(outVb.value) !== null) {
      validPairs += 1;
    }
  }

  return {
    sysUptimeTicks,
    uptimeSucceeded,
    varbindMap,
    missingVarbindErrorCount,
    missingErrorIfIndices,
    rejectedErrorIfIndices: new Set<number>(),
    validPairs,
    batchError,
    unsupportedError,
    otherError,
    hadOversizedBatch: false,
    downgradedToSmallBatch: false,
    usedBulk: true,
  };
}

async function executeCounterBatch(
  transport: SnmpPollTransport,
  targetInterfaces: PollInterfaceRow[],
  bits: 32 | 64,
  smallBatch: boolean,
  includeUptime: boolean,
  isAborted: () => boolean = () => false,
  signal?: AbortSignal,
): Promise<CounterBatchResult> {
  const inPrefix = bits === 64 ? OID_IF_HC_IN_OCTETS_64 : OID_IF_IN_OCTETS_32;
  const outPrefix = bits === 64 ? OID_IF_HC_OUT_OCTETS_64 : OID_IF_OUT_OCTETS_32;

  const oids: string[] = [];
  for (const iface of targetInterfaces) {
    oids.push(`${inPrefix}.${iface.if_index}`, `${outPrefix}.${iface.if_index}`);
  }

  const batchSize = smallBatch ? SMALL_BATCH_OIDS_PER_PDU : MAX_OIDS_PER_PDU;
  const oidChunks = chunkArray(oids, batchSize);
  const hadOversizedBatch = oidChunks.some((chunk) => chunk.length > SMALL_BATCH_OIDS_PER_PDU);

  let sysUptimeTicks: number | null = null;
  let uptimeSucceeded = !includeUptime;

  if (includeUptime && !isAborted()) {
    try {
      const uptimeVars = await transport.get([OID_SYS_UPTIME]);
      if (isVarbindValid(uptimeVars[0])) {
        sysUptimeTicks = varbindToNumber(uptimeVars[0].value);
        uptimeSucceeded = true;
      }
    } catch {
      uptimeSucceeded = false;
    }
  }

  type ChunkOutcome =
    | { chunk: string[]; status: 'fulfilled'; value: SnmpVarbind[] }
    | { chunk: string[]; status: 'rejected'; reason: unknown };

  let downgradedToSmallBatch = false;
  let earlyStop = false;

  const runChunkWithFallback = async (chunk: string[]): Promise<ChunkOutcome[]> => {
    if (isAborted() || earlyStop) {
      return [];
    }
    try {
      const value = await transport.get(chunk);
      return [{ chunk, status: 'fulfilled', value }];
    } catch (err) {
      if (isAborted() || earlyStop) {
        return [];
      }
      // If a multi-OID batch fails and we have > SMALL_BATCH_OIDS_PER_PDU OIDs, retry in 4-OID chunks
      if (
        chunk.length > SMALL_BATCH_OIDS_PER_PDU &&
        (uptimeSucceeded || isBatchSizeSnmpError(err) || isCounterUnsupportedSnmpError(err))
      ) {
        const subChunks = chunkArray(chunk, SMALL_BATCH_OIDS_PER_PDU);
        const subOutcomes: ChunkOutcome[] = [];
        for (const sub of subChunks) {
          if (isAborted() || earlyStop) break;
          const res = await runChunkWithFallback(sub);
          subOutcomes.push(...res);
        }
        if (subOutcomes.some((o) => o.status === 'fulfilled')) {
          downgradedToSmallBatch = true;
        }
        return subOutcomes;
      }

      // Per-port isolation: if a 4-OID chunk fails, retry as 2-OID (1 port In/Out) chunks
      if (
        chunk.length > SINGLE_INTERFACE_OIDS_PER_PDU &&
        (uptimeSucceeded || isBatchSizeSnmpError(err) || isCounterUnsupportedSnmpError(err))
      ) {
        const portChunks = chunkArray(chunk, SINGLE_INTERFACE_OIDS_PER_PDU);
        const portOutcomes: ChunkOutcome[] = [];
        for (const portChunk of portChunks) {
          if (isAborted() || earlyStop) break;
          try {
            const value = await transport.get(portChunk);
            portOutcomes.push({ chunk: portChunk, status: 'fulfilled', value });
          } catch (portErr) {
            portOutcomes.push({ chunk: portChunk, status: 'rejected', reason: portErr });
          }
        }
        return portOutcomes;
      }

      return [{ chunk, status: 'rejected', reason: err }];
    }
  };

  const getConcurrency = smallBatch ? 1 : PER_HOST_GET_CONCURRENCY;
  const nestedOutcomes = await runWithConcurrency(
    oidChunks,
    getConcurrency,
    async (chunk) => {
      if (isAborted() || earlyStop) {
        return [] as ChunkOutcome[];
      }
      const outcomes = await runChunkWithFallback(chunk);
      const first = outcomes[0];
      if (
        outcomes.length === 1 &&
        first?.status === 'rejected' &&
        !uptimeSucceeded &&
        !isBatchSizeSnmpError(first.reason) &&
        !isCounterUnsupportedSnmpError(first.reason)
      ) {
        earlyStop = true;
      }
      return outcomes;
    },
    signal,
  );
  const chunkOutcomes = nestedOutcomes.flat();

  const varbindMap = new Map<string, SnmpVarbind>();
  const missingOids = new Set<string>();
  const rejectedOids = new Set<string>();
  let missingVarbindErrorCount = 0;
  let batchError: string | null = null;
  let unsupportedError: string | null = null;
  let otherError: string | null = null;

  for (const outcome of chunkOutcomes) {
    if (outcome.status === 'fulfilled') {
      for (const vb of outcome.value) {
        if (!vb || typeof vb.oid !== 'string') {
          continue;
        }
        if (isVarbindMissingError(vb)) {
          missingVarbindErrorCount += 1;
          missingOids.add(vb.oid);
        } else if (isVarbindValid(vb)) {
          varbindMap.set(vb.oid, vb);
        }
      }
      continue;
    }

    const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
    const isBatchErr =
      isBatchSizeSnmpError(outcome.reason) ||
      (uptimeSucceeded && outcome.chunk.length > SMALL_BATCH_OIDS_PER_PDU);
    const isUnsupportedErr = isCounterUnsupportedSnmpError(outcome.reason);

    if (isBatchErr || isUnsupportedErr) {
      for (const oid of outcome.chunk) {
        rejectedOids.add(oid);
      }
    }

    if (isBatchErr) {
      batchError = batchError ?? msg;
    } else if (isUnsupportedErr) {
      unsupportedError = unsupportedError ?? msg;
    } else {
      otherError = otherError ?? msg;
    }
  }

  const missingErrorIfIndices = new Set<number>();
  const rejectedErrorIfIndices = new Set<number>();
  let validPairs = 0;

  for (const iface of targetInterfaces) {
    const inOid = `${inPrefix}.${iface.if_index}`;
    const outOid = `${outPrefix}.${iface.if_index}`;
    if (missingOids.has(inOid) || missingOids.has(outOid)) {
      missingErrorIfIndices.add(iface.if_index);
    }
    if (rejectedOids.has(inOid) || rejectedOids.has(outOid)) {
      rejectedErrorIfIndices.add(iface.if_index);
    }

    const inVb = varbindMap.get(inOid);
    const outVb = varbindMap.get(outOid);
    if (inVb && outVb && varbindToBigInt(inVb.value) !== null && varbindToBigInt(outVb.value) !== null) {
      validPairs += 1;
    }
  }

  return {
    sysUptimeTicks,
    uptimeSucceeded,
    varbindMap,
    missingVarbindErrorCount,
    missingErrorIfIndices,
    rejectedErrorIfIndices,
    validPairs,
    batchError,
    unsupportedError,
    otherError,
    hadOversizedBatch,
    downgradedToSmallBatch,
    usedBulk: false,
  };
}

export async function pollSingleHost(
  host: PollHostRow,
  interfaces: PollInterfaceRow[],
  scheduledSlotMs: number,
  nominalMinuteTs: number,
  transportFactory: SnmpPollTransportFactory = defaultSnmpPollTransportFactory,
  options?: SnmpPollHostOptions,
): Promise<HostPollOutcome> {
  const pollTsMs = Date.now();
  const bucketTs = resolvePollBucketTs(scheduledSlotMs, host.poll_interval_sec, nominalMinuteTs);

  if (options?.signal?.aborted) {
    return {
      hostId: host.id,
      pollTsMs,
      bucketTs,
      sysUptimeTicks: null,
      polledInterfaces: interfaces.length,
      error: 'SNMP host poll aborted by slot watchdog',
      anomalies: 0,
      samples: [],
    };
  }

  if (interfaces.length === 0) {
    return {
      hostId: host.id,
      pollTsMs,
      bucketTs,
      sysUptimeTicks: null,
      polledInterfaces: 0,
      error: null,
      anomalies: 0,
      samples: [],
    };
  }

  const cached = resolveCachedCapabilities(host);
  const use64Bit = host.snmp_counter_bits === 64 && host.snmp_version === 2 && !cached.prefer32Bit;
  let useSmallBatch = cached.smallBatch;
  const effectiveHostTimeoutMs = resolveHostPollTimeoutMs(interfaces.length, options?.hostTimeoutMs);

  const isLargeOlt = interfaces.length > LARGE_OLT_INTERFACE_THRESHOLD;
  const transport = transportFactory(host, {
    timeoutMs: isLargeOlt ? LARGE_OLT_SNMP_TIMEOUT_MS : SNMP_POLL_TIMEOUT_MS,
    retries: isLargeOlt ? LARGE_OLT_SNMP_RETRIES : SNMP_POLL_RETRIES,
  });

  let transportClosed = false;
  const safeCloseTransport = (): void => {
    if (transportClosed) return;
    transportClosed = true;
    try {
      transport.close();
    } catch {
      // ignore double-close or socket teardown errors
    }
  };

  let aborted = Boolean(options?.signal?.aborted);
  const isAborted = (): boolean => aborted || Boolean(options?.signal?.aborted);
  let hostTimeoutTimer: NodeJS.Timeout | null = null;
  const bulkPacingMs =
    options?.pacingMs ?? (isLargeOlt ? LARGE_OLT_BULK_PACING_MS : 0);

  let sysUptimeTicks: number | null = null;
  const varbindMap64 = new Map<string, SnmpVarbind>();
  const varbindMap32 = new Map<string, SnmpVarbind>();

  const buildCollectedSamples = (): {
    anomalies: number;
    samples: HostPollOutcome['samples'];
  } => {
    let anomalies = 0;
    const samples: HostPollOutcome['samples'] = [];

    for (const iface of interfaces) {
      const vb64In = varbindMap64.get(`${OID_IF_HC_IN_OCTETS_64}.${iface.if_index}`);
      const vb64Out = varbindMap64.get(`${OID_IF_HC_OUT_OCTETS_64}.${iface.if_index}`);
      const vb32In = varbindMap32.get(`${OID_IF_IN_OCTETS_32}.${iface.if_index}`);
      const vb32Out = varbindMap32.get(`${OID_IF_OUT_OCTETS_32}.${iface.if_index}`);

      const inVb = vb64In ?? vb32In;
      const outVb = vb64Out ?? vb32Out;

      const currIn = inVb ? varbindToBigInt(inVb.value) : null;
      const currOut = outVb ? varbindToBigInt(outVb.value) : null;

      if (currIn === null || currOut === null) {
        continue;
      }

      const inBits: 32 | 64 = !vb64In || isCounter32Varbind(inVb) ? 32 : 64;
      const outBits: 32 | 64 = !vb64Out || isCounter32Varbind(outVb) ? 32 : 64;

      const deltaSec = iface.last_poll_ts_ms !== null ? (pollTsMs - iface.last_poll_ts_ms) / 1000 : 0;
      const prevIn = iface.last_in_octets !== null ? BigInt(iface.last_in_octets) : null;
      const prevOut = iface.last_out_octets !== null ? BigInt(iface.last_out_octets) : null;

      const inRate = computeRateBps({
        prevOctets: prevIn,
        currOctets: currIn,
        bits: inBits,
        deltaSec,
        speedBps: iface.speed_bps,
        prevUptimeTicks: iface.last_sys_uptime_ticks,
        currUptimeTicks: sysUptimeTicks,
      });

      const outRate = computeRateBps({
        prevOctets: prevOut,
        currOctets: currOut,
        bits: outBits,
        deltaSec,
        speedBps: iface.speed_bps,
        prevUptimeTicks: iface.last_sys_uptime_ticks,
        currUptimeTicks: sysUptimeTicks,
      });

      if (!inRate.valid && inRate.reason === 'spike') {
        anomalies += 1;
      }
      if (!outRate.valid && outRate.reason === 'spike') {
        anomalies += 1;
      }

      samples.push({
        interfaceId: iface.interface_id,
        inOctets: currIn.toString(),
        outOctets: currOut.toString(),
        inBps: inRate.valid && outRate.valid ? inRate.bps : null,
        outBps: inRate.valid && outRate.valid ? outRate.bps : null,
        deltaSec,
      });
    }

    return { anomalies, samples };
  };

  const fetchCounters = async (
    targetInterfaces: PollInterfaceRow[],
    bits: 32 | 64,
    includeUptime: boolean,
  ): Promise<CounterBatchResult> => {
    if (
      !options?.disableBulk &&
      host.snmp_version === 2 &&
      targetInterfaces.length > GETBULK_INTERFACE_THRESHOLD &&
      typeof transport.subtree === 'function'
    ) {
      const targetMap = bits === 64 ? varbindMap64 : varbindMap32;
      const bulk = await executeBulkCounterWalk(
        transport,
        targetInterfaces,
        bits,
        includeUptime,
        isAborted,
        bulkPacingMs,
        (vb) => {
          targetMap.set(vb.oid, vb);
        },
      );
      if (bulk.sysUptimeTicks !== null && sysUptimeTicks === null) {
        sysUptimeTicks = bulk.sysUptimeTicks;
      }
      if (
        bulk.validPairs === 0 &&
        (bulk.otherError !== null || bulk.batchError !== null) &&
        bulk.uptimeSucceeded &&
        !isAborted()
      ) {
        const getFallback = await executeCounterBatch(
          transport,
          targetInterfaces,
          bits,
          useSmallBatch,
          bulk.sysUptimeTicks === null && includeUptime,
          isAborted,
          options?.signal,
        );
        if (getFallback.sysUptimeTicks === null && bulk.sysUptimeTicks !== null) {
          getFallback.sysUptimeTicks = bulk.sysUptimeTicks;
        }
        return getFallback;
      }
      return bulk;
    }

    return executeCounterBatch(
      transport,
      targetInterfaces,
      bits,
      useSmallBatch,
      includeUptime,
      isAborted,
      options?.signal,
    );
  };

  const runPollWork = async (): Promise<HostPollOutcome> => {
    const ifaces64 = use64Bit
      ? interfaces.filter((iface) => !cached.prefer32BitIfIds.has(iface.interface_id))
      : [];
    const ifaces32Initial = use64Bit
      ? interfaces.filter((iface) => cached.prefer32BitIfIds.has(iface.interface_id))
      : interfaces;

    let attempt64: CounterBatchResult | null = null;
    const retry32Ifaces: PollInterfaceRow[] = [];

    if (ifaces64.length > 0 && !isAborted()) {
      attempt64 = await fetchCounters(ifaces64, 64, true);
      if (attempt64.sysUptimeTicks !== null) {
        sysUptimeTicks = attempt64.sysUptimeTicks;
      }

      if (attempt64.downgradedToSmallBatch && !useSmallBatch) {
        useSmallBatch = true;
        updateCachedCapabilities(host, { smallBatch: true });
      }

      for (const [oid, vb] of attempt64.varbindMap.entries()) {
        varbindMap64.set(oid, vb);
      }

      const all64Failed =
        attempt64.validPairs === 0 &&
        (attempt64.missingVarbindErrorCount > 0 ||
          attempt64.unsupportedError !== null ||
          attempt64.batchError !== null ||
          (attempt64.usedBulk && attempt64.otherError === null));

      if (all64Failed) {
        retry32Ifaces.push(...ifaces64);
        if (ifaces32Initial.length === 0) {
          updateCachedCapabilities(host, { prefer32Bit: true });
        }
      } else {
        const failedIds: number[] = [];
        for (const iface of ifaces64) {
          if (
            attempt64.missingErrorIfIndices.has(iface.if_index) ||
            attempt64.rejectedErrorIfIndices.has(iface.if_index)
          ) {
            retry32Ifaces.push(iface);
            failedIds.push(iface.interface_id);
          }
        }
        if (failedIds.length > 0) {
          updateCachedCapabilities(host, { addPrefer32BitIfIds: failedIds });
        }
      }
    }

    const ifaces32 = [...ifaces32Initial, ...retry32Ifaces];
    let attempt32: CounterBatchResult | null = null;

    if (ifaces32.length > 0 && !isAborted()) {
      attempt32 = await fetchCounters(ifaces32, 32, sysUptimeTicks === null);
      if (sysUptimeTicks === null && attempt32.sysUptimeTicks !== null) {
        sysUptimeTicks = attempt32.sysUptimeTicks;
      }
      if (attempt32.downgradedToSmallBatch && !useSmallBatch) {
        useSmallBatch = true;
        updateCachedCapabilities(host, { smallBatch: true });
      }
      for (const [oid, vb] of attempt32.varbindMap.entries()) {
        varbindMap32.set(oid, vb);
      }
    }

    const { anomalies, samples } = buildCollectedSamples();

    const lastAttempt = attempt32 ?? attempt64;
    const totalMissing =
      (attempt32?.missingVarbindErrorCount ?? 0) + (attempt64?.missingVarbindErrorCount ?? 0);
    const error =
      samples.length > 0
        ? null
        : (lastAttempt?.otherError ??
          attempt64?.otherError ??
          lastAttempt?.batchError ??
          attempt64?.batchError ??
          lastAttempt?.unsupportedError ??
          attempt64?.unsupportedError ??
          (totalMissing > 0 ? 'noSuchObject / noSuchInstance / endOfMibView' : null));

    return {
      hostId: host.id,
      pollTsMs,
      bucketTs,
      sysUptimeTicks,
      polledInterfaces: interfaces.length,
      error,
      anomalies,
      samples,
    };
  };

  const timeoutPromise = new Promise<HostPollOutcome>((resolve) => {
    hostTimeoutTimer = setTimeout(() => {
      aborted = true;
      safeCloseTransport();
      const partial = buildCollectedSamples();
      if (partial.samples.length > 0) {
        workerLogger.warn(
          {
            phase: 'snmp',
            slot: options?.slot ?? null,
            hostId: host.id,
            hostname: host.hostname ?? `host#${host.id}`,
            ip: host.ip,
            timeoutMs: effectiveHostTimeoutMs,
            preservedSamples: partial.samples.length,
          },
          `SNMP host poll timed out after ${effectiveHostTimeoutMs}ms; preserving ${partial.samples.length} partial samples`,
        );
        resolve({
          hostId: host.id,
          pollTsMs,
          bucketTs,
          sysUptimeTicks,
          polledInterfaces: interfaces.length,
          error: null,
          anomalies: partial.anomalies,
          samples: partial.samples,
        });
        return;
      }

      const timeoutMsg = `SNMP host poll timed out after ${effectiveHostTimeoutMs}ms`;
      workerLogger.warn(
        {
          phase: 'snmp',
          slot: options?.slot ?? null,
          hostId: host.id,
          hostname: host.hostname ?? `host#${host.id}`,
          ip: host.ip,
          timeoutMs: effectiveHostTimeoutMs,
        },
        timeoutMsg,
      );
      resolve({
        hostId: host.id,
        pollTsMs,
        bucketTs,
        sysUptimeTicks: null,
        polledInterfaces: interfaces.length,
        error: timeoutMsg,
        anomalies: 0,
        samples: [],
      });
    }, effectiveHostTimeoutMs);
  });

  let onSignalAbort: (() => void) | null = null;
  const signal = options?.signal;
  const abortPromise = signal
    ? new Promise<HostPollOutcome>((resolve) => {
        onSignalAbort = () => {
          aborted = true;
          safeCloseTransport();
          resolve({
            hostId: host.id,
            pollTsMs,
            bucketTs,
            sysUptimeTicks: null,
            polledInterfaces: interfaces.length,
            error: 'SNMP host poll aborted by slot watchdog',
            anomalies: 0,
            samples: [],
          });
        };
        if (signal.aborted) {
          onSignalAbort();
          return;
        }
        signal.addEventListener('abort', onSignalAbort, { once: true });
      })
    : null;

  try {
    const racers: Array<Promise<HostPollOutcome>> = [runPollWork(), timeoutPromise];
    if (abortPromise) {
      racers.push(abortPromise);
    }
    return await Promise.race(racers);
  } catch (err) {
    return {
      hostId: host.id,
      pollTsMs,
      bucketTs,
      sysUptimeTicks: null,
      polledInterfaces: interfaces.length,
      error: err instanceof Error ? err.message : String(err),
      anomalies: 0,
      samples: [],
    };
  } finally {
    aborted = true;
    if (signal && onSignalAbort) {
      signal.removeEventListener('abort', onSignalAbort);
    }
    if (hostTimeoutTimer) {
      clearTimeout(hostTimeoutTimer);
      hostTimeoutTimer = null;
    }
    safeCloseTransport();
  }
}

async function runBackgroundOnuWalk(
  db: SqliteDatabase,
  host: PollHostRow,
  onuInterfaces: PollInterfaceRow[],
  scheduledSlotMs: number,
  nominalMinuteTs: number,
  transportFactory: SnmpPollTransportFactory,
  onuWalkTimeoutMs: number,
  writeBuffer?: PollWriteBuffer,
): Promise<void> {
  try {
    const outcome = await pollSingleHost(
      host,
      onuInterfaces,
      scheduledSlotMs,
      nominalMinuteTs,
      transportFactory,
      {
        hostTimeoutMs: onuWalkTimeoutMs,
        pacingMs: LARGE_OLT_BULK_PACING_MS,
      },
    );

    if (outcome.samples.length === 0) {
      return;
    }

    if (writeBuffer) {
      for (const sample of outcome.samples) {
        if (sample.inBps !== null && sample.outBps !== null) {
          const buckets = computeOnuBackfillBucketTs(outcome.bucketTs, sample.deltaSec);
          writeBuffer.enqueueMetric(sample.interfaceId, buckets[0]!, sample.inBps, sample.outBps, false);
          for (let i = 1; i < buckets.length; i += 1) {
            writeBuffer.enqueueMetric(sample.interfaceId, buckets[i]!, sample.inBps, sample.outBps, true);
          }
        }
        writeBuffer.enqueuePollState({
          interfaceId: sample.interfaceId,
          lastPollTsMs: outcome.pollTsMs,
          lastSysUptimeTicks: outcome.sysUptimeTicks,
          lastInOctets: sample.inOctets,
          lastOutOctets: sample.outOctets,
          lastInBps: sample.inBps ?? -1,
          lastOutBps: sample.outBps ?? -1,
        });
      }
      return;
    }

    const insertMetric = db.prepare(`
      INSERT INTO metrics_1m (interface_id, ts, in_bps, out_bps)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(interface_id, ts) DO UPDATE SET
        in_bps = excluded.in_bps,
        out_bps = excluded.out_bps
    `);

    const insertBackfillMetric = db.prepare(`
      INSERT OR IGNORE INTO metrics_1m (interface_id, ts, in_bps, out_bps)
      VALUES (?, ?, ?, ?)
    `);

    const upsertState = db.prepare(`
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
    `);

    // Background ONU walk only commits collected samples and never triggers snmp_down
    const commitOnuTx = db.transaction(() => {
      for (const sample of outcome.samples) {
        if (sample.inBps !== null && sample.outBps !== null) {
          const buckets = computeOnuBackfillBucketTs(outcome.bucketTs, sample.deltaSec);
          insertMetric.run(sample.interfaceId, buckets[0]!, sample.inBps, sample.outBps);
          for (let i = 1; i < buckets.length; i += 1) {
            insertBackfillMetric.run(sample.interfaceId, buckets[i]!, sample.inBps, sample.outBps);
          }
        }
        upsertState.run(
          sample.interfaceId,
          outcome.pollTsMs,
          outcome.sysUptimeTicks,
          sample.inOctets,
          sample.outOctets,
          sample.inBps ?? -1,
          sample.outBps ?? -1,
        );
      }
    });

    commitOnuTx();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/database connection is not open/i.test(msg)) {
      workerLogger.warn(
        {
          phase: 'snmp_onu_bg',
          hostId: host.id,
          hostname: host.hostname ?? `host#${host.id}`,
          ip: host.ip,
          error: msg,
        },
        `Background ONU walk failed for ${host.hostname ?? host.ip}: ${msg}`,
      );
    }
  } finally {
    inFlightOnuWalkHosts.delete(host.id);
  }
}

export async function runSnmpPoll(
  db: SqliteDatabase,
  upHostIds: number[],
  concurrency: number,
  onlyIntervalSec?: 30 | 60,
  scheduledSlotMs?: number,
  nominalMinuteTs?: number,
  transportFactory: SnmpPollTransportFactory = defaultSnmpPollTransportFactory,
  options?: SnmpPollCycleOptions,
): Promise<SnmpPollCycleResult> {
  const startedAt = Date.now();
  const effectiveScheduledSlotMs = scheduledSlotMs ?? startedAt;
  const effectiveNominalMinuteTs = nominalMinuteTs ?? Math.floor(effectiveScheduledSlotMs / 60_000) * 60;
  if (upHostIds.length === 0 || options?.signal?.aborted) {
    return {
      polledHosts: 0,
      snmpEnabledHosts: 0,
      failedSnmpHosts: 0,
      samplesWritten: 0,
      anomalies: 0,
      durationMs: 0,
      pendingDiscoveryHostIds: [],
    };
  }

  const placeholders = upHostIds.map(() => '?').join(',');
  const intervalClause = onlyIntervalSec ? 'AND poll_interval_sec = ?' : '';
  const queryParams: Array<number> = onlyIntervalSec ? [...upHostIds, onlyIntervalSec] : upHostIds;

  const hosts = db
    .prepare(
      `SELECT id, hostname, ip, snmp_version, snmp_community, snmp_counter_bits,
              poll_interval_sec, last_discovery_at, last_poll_error
       FROM hosts
       WHERE is_archived = 0 AND status = 'UP' AND id IN (${placeholders}) ${intervalClause}`,
    )
    .all(...queryParams) as PollHostRow[];

  if (hosts.length === 0) {
    return {
      polledHosts: 0,
      snmpEnabledHosts: 0,
      failedSnmpHosts: 0,
      samplesWritten: 0,
      anomalies: 0,
      durationMs: Date.now() - startedAt,
      pendingDiscoveryHostIds: [],
    };
  }

  const pendingDiscoveryHostIds = hosts
    .filter((h) => h.last_discovery_at === null)
    .map((h) => h.id);

  const selectInterfaces = db.prepare(`
    SELECT
      i.id AS interface_id,
      i.if_index,
      i.if_name,
      i.if_descr,
      i.speed_bps,
      ps.last_poll_ts_ms,
      ps.last_sys_uptime_ticks,
      ps.last_in_octets,
      ps.last_out_octets
    FROM interfaces i
    LEFT JOIN interface_poll_state ps ON ps.interface_id = i.id
    WHERE i.host_id = ? AND i.is_hidden = 0 AND i.is_stale = 0
  `);

  const ignoredRegexes = compileIgnoredRegexes(getIgnoredInterfacePatterns(db));
  const runtimeTuning =
    options?.backoffThreshold === undefined || options?.backoffMinutes === undefined
      ? getRuntimeTuningSettings(db)
      : null;
  const backoffThreshold = Math.max(
    1,
    Math.trunc(options?.backoffThreshold ?? runtimeTuning!.snmpBackoffThreshold),
  );
  const backoffMinutes = Math.max(
    0,
    Math.trunc(options?.backoffMinutes ?? runtimeTuning!.snmpBackoffMinutes),
  );

  const onuWalkIntervalMs = options?.onuWalkIntervalMs ?? ONU_WALK_INTERVAL_MS;
  const onuWalkTimeoutMs = options?.onuWalkTimeoutMs ?? ONU_WALK_TIMEOUT_MS;
  const pollRefMs = effectiveScheduledSlotMs;
  const nowMs = Date.now();

  let backedOffHosts = 0;
  const activeTargets: Array<{
    host: PollHostRow;
    interfaces: PollInterfaceRow[];
    disableBulk?: boolean;
  }> = [];

  const writeBuffer = options?.writeBuffer;

  for (const host of hosts) {
    const rawVisible = (selectInterfaces.all(host.id) as PollInterfaceRow[]).filter(
      (iface) => !matchesIgnoredPattern(iface.if_name, iface.if_descr, ignoredRegexes),
    );
    const allVisible = writeBuffer
      ? rawVisible.map((iface) => {
          const memState = writeBuffer.getPollState(iface.interface_id);
          if (!memState) return iface;
          return {
            ...iface,
            last_poll_ts_ms: memState.lastPollTsMs,
            last_sys_uptime_ticks: memState.lastSysUptimeTicks,
            last_in_octets: memState.lastInOctets,
            last_out_octets: memState.lastOutOctets,
          };
        })
      : rawVisible;

    const configKey = buildHostConfigKey(host);
    const existingBackoff = hostBackoffMap.get(host.id);
    if (existingBackoff && existingBackoff.configKey !== configKey) {
      hostBackoffMap.delete(host.id);
    }

    const activeBackoff = hostBackoffMap.get(host.id);
    if (
      backoffMinutes > 0 &&
      allVisible.length > 0 &&
      activeBackoff?.backoffUntilMs !== null &&
      activeBackoff?.backoffUntilMs !== undefined &&
      pollRefMs < activeBackoff.backoffUntilMs
    ) {
      backedOffHosts += 1;
      continue;
    }

    if (allVisible.length > HEAVY_OLT_INTERFACE_THRESHOLD) {
      const physical = allVisible.filter((iface) => !isVirtualOnuInterface(iface));
      const onu = allVisible.filter((iface) => isVirtualOnuInterface(iface));
      if (physical.length > 0 && onu.length > 0) {
        const lastStarted = lastOnuWalkStartedAtMs.get(host.id) ?? 0;
        if (!inFlightOnuWalkHosts.has(host.id) && nowMs - lastStarted >= onuWalkIntervalMs) {
          inFlightOnuWalkHosts.add(host.id);
          lastOnuWalkStartedAtMs.set(host.id, nowMs);
          void runBackgroundOnuWalk(
            db,
            host,
            onu,
            effectiveScheduledSlotMs,
            effectiveNominalMinuteTs,
            transportFactory,
            onuWalkTimeoutMs,
            writeBuffer,
          );
        }
        activeTargets.push({
          host,
          interfaces: physical,
          disableBulk: true,
        });
        continue;
      }
    }

    activeTargets.push({
      host,
      interfaces: allVisible,
      disableBulk: options?.disableBulk,
    });
  }

  const outcomes = await runWithConcurrency(
    activeTargets,
    concurrency,
    async (target) => {
      options?.onHostStart?.(target.host);
      try {
        return await pollSingleHost(
          target.host,
          target.interfaces,
          effectiveScheduledSlotMs,
          effectiveNominalMinuteTs,
          transportFactory,
          {
            slot: options?.slot,
            hostTimeoutMs: options?.hostTimeoutMs,
            pacingMs: options?.pacingMs,
            disableBulk: target.disableBulk,
            signal: options?.signal,
          },
        );
      } finally {
        options?.onHostEnd?.(target.host.id);
      }
    },
    options?.signal,
  );

  if (options?.signal?.aborted) {
    return {
      polledHosts: outcomes.length,
      snmpEnabledHosts: activeTargets.filter((t) => t.interfaces.length > 0).length,
      failedSnmpHosts: 0,
      backedOffHosts,
      samplesWritten: 0,
      anomalies: 0,
      durationMs: Date.now() - startedAt,
      pendingDiscoveryHostIds,
    };
  }

  let samplesWritten = 0;
  let totalAnomalies = 0;
  let hostsWithErrors = 0;
  let hostsWithZeroSamples = 0;
  let hostsWithZeroSamplesOnPolled = 0;

  const hostById = new Map(hosts.map((h) => [h.id, h]));
  const zeroSampleWarnings: Array<{
    hostId: number;
    hostname: string;
    ip: string;
    polledInterfaces: number;
    reason: string;
    nowSec: number;
  }> = [];

  if (writeBuffer) {
    for (const outcome of outcomes) {
      const nowSec = Math.floor(outcome.pollTsMs / 1000);
      totalAnomalies += outcome.anomalies;
      const host = hostById.get(outcome.hostId);
      const prevError = host?.last_poll_error ?? null;

      if (outcome.error) {
        hostsWithErrors += 1;
        if (prevError !== outcome.error) {
          writeBuffer.enqueueHostPollError(outcome.hostId, outcome.error, nowSec);
        }
        writeBuffer.enqueueHostVolatile({
          hostId: outcome.hostId,
          lastPollAt: nowSec,
          updatedAt: nowSec,
        });
        writeBuffer.recordHostSpanState(outcome.hostId, 'snmp_down', nowSec);
        if (outcome.polledInterfaces > 0) {
          zeroSampleWarnings.push({
            hostId: outcome.hostId,
            hostname: host?.hostname ?? `host#${outcome.hostId}`,
            ip: host?.ip ?? '',
            polledInterfaces: outcome.polledInterfaces,
            reason: outcome.error,
            nowSec,
          });
        }
        continue;
      }

      if (outcome.polledInterfaces > 0 && outcome.samples.length === 0) {
        const reason = 'SNMP poll returned 0 valid port metric samples';
        hostsWithZeroSamples += 1;
        hostsWithZeroSamplesOnPolled += 1;
        if (prevError !== reason) {
          writeBuffer.enqueueHostPollError(outcome.hostId, reason, nowSec);
        }
        writeBuffer.enqueueHostVolatile({
          hostId: outcome.hostId,
          lastPollAt: nowSec,
          sysUptimeTicks: outcome.sysUptimeTicks,
          sysUptimeUpdatedAt: outcome.sysUptimeTicks !== null ? nowSec : undefined,
          updatedAt: nowSec,
        });
        writeBuffer.recordHostSpanState(outcome.hostId, 'snmp_down', nowSec);
        zeroSampleWarnings.push({
          hostId: outcome.hostId,
          hostname: host?.hostname ?? `host#${outcome.hostId}`,
          ip: host?.ip ?? '',
          polledInterfaces: outcome.polledInterfaces,
          reason,
          nowSec,
        });
        continue;
      }

      if (outcome.samples.length === 0) {
        hostsWithZeroSamples += 1;
      } else {
        writeBuffer.recordHostSpanState(outcome.hostId, 'up', nowSec);
        if (prevError !== null) {
          writeBuffer.enqueueHostPollError(outcome.hostId, null, nowSec);
        }
      }

      writeBuffer.enqueueHostVolatile({
        hostId: outcome.hostId,
        lastPollAt: nowSec,
        sysUptimeTicks: outcome.sysUptimeTicks,
        sysUptimeUpdatedAt: outcome.sysUptimeTicks !== null ? nowSec : undefined,
        updatedAt: nowSec,
      });

      for (const sample of outcome.samples) {
        if (sample.inBps !== null && sample.outBps !== null) {
          writeBuffer.enqueueMetric(sample.interfaceId, outcome.bucketTs, sample.inBps, sample.outBps, false);
          samplesWritten += 1;
        }
        writeBuffer.enqueuePollState({
          interfaceId: sample.interfaceId,
          lastPollTsMs: outcome.pollTsMs,
          lastSysUptimeTicks: outcome.sysUptimeTicks,
          lastInOctets: sample.inOctets,
          lastOutOctets: sample.outOctets,
          lastInBps: sample.inBps ?? -1,
          lastOutBps: sample.outBps ?? -1,
        });
      }
    }
  } else {
    const insertMetric = db.prepare(`
      INSERT INTO metrics_1m (interface_id, ts, in_bps, out_bps)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(interface_id, ts) DO UPDATE SET
        in_bps = excluded.in_bps,
        out_bps = excluded.out_bps
    `);

    const upsertState = db.prepare(`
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
    `);

    const updateHostSuccess = db.prepare(`
      UPDATE hosts SET
        sys_uptime_ticks = COALESCE(?, sys_uptime_ticks),
        sys_uptime_updated_at = CASE WHEN ? IS NOT NULL THEN ? ELSE sys_uptime_updated_at END,
        last_poll_at = ?,
        last_poll_error = CASE WHEN ? = 1 THEN NULL ELSE last_poll_error END,
        updated_at = ?
      WHERE id = ?
    `);

    const updateHostError = db.prepare(`
      UPDATE hosts SET
        last_poll_at = ?,
        last_poll_error = ?,
        updated_at = ?
      WHERE id = ?
    `);

    const updateHostZeroSamples = db.prepare(`
      UPDATE hosts SET
        sys_uptime_ticks = COALESCE(?, sys_uptime_ticks),
        sys_uptime_updated_at = CASE WHEN ? IS NOT NULL THEN ? ELSE sys_uptime_updated_at END,
        last_poll_at = ?,
        last_poll_error = ?,
        updated_at = ?
      WHERE id = ?
    `);

    const commitTx = db.transaction(() => {
      for (const outcome of outcomes) {
        const nowSec = Math.floor(outcome.pollTsMs / 1000);
        totalAnomalies += outcome.anomalies;

        if (outcome.error) {
          hostsWithErrors += 1;
          updateHostError.run(nowSec, outcome.error, nowSec, outcome.hostId);
          transitionHostStatusSpan(db, outcome.hostId, 'snmp_down', nowSec);
          if (outcome.polledInterfaces > 0) {
            const host = hostById.get(outcome.hostId);
            zeroSampleWarnings.push({
              hostId: outcome.hostId,
              hostname: host?.hostname ?? `host#${outcome.hostId}`,
              ip: host?.ip ?? '',
              polledInterfaces: outcome.polledInterfaces,
              reason: outcome.error,
              nowSec,
            });
          }
          continue;
        }

        if (outcome.polledInterfaces > 0 && outcome.samples.length === 0) {
          const reason = 'SNMP poll returned 0 valid port metric samples';
          hostsWithZeroSamples += 1;
          hostsWithZeroSamplesOnPolled += 1;
          updateHostZeroSamples.run(
            outcome.sysUptimeTicks,
            outcome.sysUptimeTicks,
            nowSec,
            nowSec,
            reason,
            nowSec,
            outcome.hostId,
          );
          transitionHostStatusSpan(db, outcome.hostId, 'snmp_down', nowSec);
          const host = hostById.get(outcome.hostId);
          zeroSampleWarnings.push({
            hostId: outcome.hostId,
            hostname: host?.hostname ?? `host#${outcome.hostId}`,
            ip: host?.ip ?? '',
            polledInterfaces: outcome.polledInterfaces,
            reason,
            nowSec,
          });
          continue;
        }

        if (outcome.samples.length === 0) {
          hostsWithZeroSamples += 1;
        } else {
          transitionHostStatusSpan(db, outcome.hostId, 'up', nowSec);
        }

        updateHostSuccess.run(
          outcome.sysUptimeTicks,
          outcome.sysUptimeTicks,
          nowSec,
          nowSec,
          outcome.samples.length > 0 ? 1 : 0,
          nowSec,
          outcome.hostId,
        );

        for (const sample of outcome.samples) {
          if (sample.inBps !== null && sample.outBps !== null) {
            insertMetric.run(sample.interfaceId, outcome.bucketTs, sample.inBps, sample.outBps);
            samplesWritten += 1;
          }
          upsertState.run(
            sample.interfaceId,
            outcome.pollTsMs,
            outcome.sysUptimeTicks,
            sample.inOctets,
            sample.outOctets,
            sample.inBps ?? -1,
            sample.outBps ?? -1,
          );
        }
      }
    });

    commitTx();
  }

  for (const outcome of outcomes) {
    const host = hostById.get(outcome.hostId);
    if (!host || outcome.polledInterfaces === 0) {
      continue;
    }
    const configKey = buildHostConfigKey(host);

    if (outcome.samples.length > 0 || !outcome.error) {
      hostBackoffMap.delete(outcome.hostId);
      continue;
    }

    if (isFullSnmpTimeoutOutcome(outcome)) {
      const prev = hostBackoffMap.get(outcome.hostId);
      const consecutiveTimeouts = (prev && prev.configKey === configKey ? prev.consecutiveTimeouts : 0) + 1;
      const shouldCooldown = backoffMinutes > 0 && consecutiveTimeouts >= backoffThreshold;
      const backoffUntilMs = shouldCooldown ? pollRefMs + backoffMinutes * 60_000 : null;
      hostBackoffMap.set(outcome.hostId, {
        configKey,
        consecutiveTimeouts,
        backoffUntilMs,
      });

      if (shouldCooldown) {
        workerLogger.warn(
          {
            phase: 'snmp_backoff',
            hostId: host.id,
            hostname: host.hostname ?? `host#${host.id}`,
            ip: host.ip,
            consecutiveTimeouts,
            backoffMinutes,
          },
          `SNMP host entered cooldown for ${backoffMinutes}m after ${consecutiveTimeouts} consecutive full timeouts`,
        );
      }
    } else {
      hostBackoffMap.delete(outcome.hostId);
    }
  }

  for (const warn of zeroSampleWarnings) {
    const prevWarnAt = lastZeroSampleWarnAtSec.get(warn.hostId) ?? 0;
    if (warn.nowSec - prevWarnAt >= ZERO_SAMPLE_EVENT_COOLDOWN_SEC) {
      lastZeroSampleWarnAtSec.set(warn.hostId, warn.nowSec);
      recordSystemEvent(db, {
        eventType: 'snmp_zero_samples',
        severity: 'warn',
        message: `SNMP poll returned 0 samples for UP host ${warn.hostname}${warn.ip ? ` (${warn.ip})` : ''}: ${warn.reason}`,
        details: {
          hostId: warn.hostId,
          hostname: warn.hostname,
          ip: warn.ip,
          polledInterfaces: warn.polledInterfaces,
          reason: warn.reason,
        },
        createdAt: warn.nowSec,
      });
    }
  }

  const durationMs = Date.now() - startedAt;
  const nowSec = Math.floor(Date.now() / 1000);

  if (durationMs > 45_000) {
    recordSystemEvent(db, {
      eventType: 'poller_cycle_slow',
      severity: 'warn',
      message: `SNMP poll cycle took ${durationMs}ms for ${hosts.length} hosts`,
      details: { durationMs, polledHosts: hosts.length, samplesWritten },
      createdAt: nowSec,
    });
  }

  if (!onlyIntervalSec) {
    if (lastFullCycleCompletedAtSec !== null && nowSec - lastFullCycleCompletedAtSec > 90) {
      recordSystemEvent(db, {
        eventType: 'collection_gap',
        severity: 'warn',
        message: `Poll cycle interval delayed (${nowSec - lastFullCycleCompletedAtSec}s since previous cycle)`,
        details: { gapSec: nowSec - lastFullCycleCompletedAtSec, polledHosts: hosts.length },
        createdAt: nowSec,
      });
    }
    lastFullCycleCompletedAtSec = nowSec;
  }

  const snmpEnabledHosts = activeTargets.filter((t) => t.interfaces.length > 0).length;
  const missedHosts = hostsWithErrors + hostsWithZeroSamplesOnPolled;
  if (durationMs > 55_000 || (snmpEnabledHosts > 0 && missedHosts / snmpEnabledHosts > 0.05)) {
    recordSystemEvent(db, {
      eventType: 'snmp_collection_missed',
      severity: snmpEnabledHosts > 0 && missedHosts === snmpEnabledHosts ? 'error' : 'warn',
      message: `SNMP cycle missed samples on ${missedHosts} of ${snmpEnabledHosts} SNMP-enabled hosts (duration ${durationMs}ms)`,
      details: {
        hostsTotal: hosts.length,
        snmpEnabledHosts,
        backedOffHosts,
        hostsWithErrors,
        hostsWithZeroSamples,
        hostsWithZeroSamplesOnPolled,
        samplesWritten,
        durationMs,
      },
      createdAt: nowSec,
    });
  }

  return {
    polledHosts: activeTargets.length,
    snmpEnabledHosts,
    failedSnmpHosts: missedHosts,
    backedOffHosts,
    samplesWritten,
    anomalies: totalAnomalies,
    durationMs,
    pendingDiscoveryHostIds,
  };
}
