import snmp from 'net-snmp';

export const MAX_OIDS_PER_PDU = 12;
export const SMALL_BATCH_OIDS_PER_PDU = 4;
export const SINGLE_INTERFACE_OIDS_PER_PDU = 2;
export const PER_HOST_GET_CONCURRENCY = 2;
export const GETBULK_INTERFACE_THRESHOLD = 24;
export const GETBULK_MAX_REPETITIONS = 10;
export const SNMP_TIMEOUT_MS = 2500;
export const SNMP_RETRIES = 1;
export const SNMP_POLL_TIMEOUT_MS = 1000;
export const SNMP_POLL_RETRIES = 2;
export const HOST_POLL_TIMEOUT_MS = 20_000;
export const LARGE_OLT_INTERFACE_THRESHOLD = 100;
export const LARGE_OLT_HOST_POLL_TIMEOUT_MS = 35_000;
export const LARGE_OLT_SNMP_TIMEOUT_MS = 2500;
export const LARGE_OLT_SNMP_RETRIES = 2;
export const LARGE_OLT_BULK_PACING_MS = 30;
export const HEAVY_OLT_INTERFACE_THRESHOLD = 150;
export const ONU_WALK_INTERVAL_MS = 300_000;
export const ONU_WALK_TIMEOUT_MS = 90_000;
export const ICMP_BATCH_TIMEOUT_MS = 10_000;
export const SLOT_WATCHDOG_TIMEOUT_MS = 45_000;

export function resolveHostPollTimeoutMs(interfaceCount: number, overrideMs?: number): number {
  if (overrideMs !== undefined) {
    return overrideMs;
  }
  return interfaceCount > LARGE_OLT_INTERFACE_THRESHOLD
    ? LARGE_OLT_HOST_POLL_TIMEOUT_MS
    : HOST_POLL_TIMEOUT_MS;
}
export const MAX_POLL_GAP_SEC = 600;

export const workerLogger = {
  warn(payload: Record<string, unknown>, message: string): void {
    console.log(JSON.stringify({ level: 'warn', component: 'pollerWorker', msg: message, ...payload }));
  },
};
export const COUNTER32_MODULO = 4_294_967_296n;
export const COUNTER64_MODULO = 1n << 64n;
const TIMETICKS_MAX = 4_294_967_296;

export interface SnmpHostTarget {
  ip: string;
  snmpVersion: 1 | 2;
  snmpCommunity: string;
}

export interface SnmpVarbind {
  oid: string;
  type: number;
  value: unknown;
}

export function createSnmpSession(
  host: SnmpHostTarget,
  options?: { timeoutMs?: number; retries?: number },
): snmp.Session {
  return snmp.createSession(host.ip, host.snmpCommunity, {
    version: host.snmpVersion === 1 ? snmp.Version1 : snmp.Version2c,
    timeout: options?.timeoutMs ?? SNMP_TIMEOUT_MS,
    retries: options?.retries ?? SNMP_RETRIES,
  });
}

export function snmpGet(session: snmp.Session, oids: string[]): Promise<SnmpVarbind[]> {
  return new Promise((resolve, reject) => {
    session.get(oids, (error, varbinds) => {
      if (error) {
        reject(error);
        return;
      }
      resolve((varbinds ?? []) as SnmpVarbind[]);
    });
  });
}

export interface SnmpSubtreeOptions {
  pacingMs?: number;
  isAborted?: () => boolean;
  onVarbind?: (vb: SnmpVarbind) => void;
}

export async function snmpSubtree(
  session: snmp.Session,
  baseOid: string,
  maxRepetitions: number = 20,
  options?: SnmpSubtreeOptions,
): Promise<SnmpVarbind[]> {
  const pacingMs = options?.pacingMs ?? 0;
  const useBulkLoop = pacingMs > 0 || Boolean(options?.onVarbind) || Boolean(options?.isAborted);

  if (!useBulkLoop) {
    return new Promise((resolve, reject) => {
      const collected: SnmpVarbind[] = [];
      session.subtree(
        baseOid,
        maxRepetitions,
        (varbinds) => {
          for (const vb of varbinds) {
            if (!vb || typeof vb.oid !== 'string') {
              continue;
            }
            if (!snmp.isVarbindError(vb)) {
              collected.push(vb as SnmpVarbind);
            }
          }
        },
        (error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(collected);
        },
      );
    });
  }

  const collected: SnmpVarbind[] = [];
  const prefix = `${baseOid}.`;
  let currentOid = baseOid;

  while (!options?.isAborted?.()) {
    const varbinds = await new Promise<SnmpVarbind[]>((resolve, reject) => {
      (session as unknown as {
        getBulk: (
          oids: string[],
          nonRepeaters: number,
          maxReps: number,
          cb: (error: unknown, vbs?: SnmpVarbind[]) => void,
        ) => void;
      }).getBulk([currentOid], 0, maxRepetitions, (error, vbs) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(
          (() => {
            const raw = Array.isArray(vbs) ? vbs : [];
            const flat: SnmpVarbind[] = [];
            for (const entry of raw) {
              if (Array.isArray(entry)) {
                for (const inner of entry) {
                  if (inner && typeof inner === 'object') {
                    flat.push(inner as SnmpVarbind);
                  }
                }
              } else if (entry && typeof entry === 'object') {
                flat.push(entry as SnmpVarbind);
              }
            }
            return flat;
          })(),
        );
      });
    });

    if (varbinds.length === 0) {
      break;
    }

    let reachedEnd = false;
    let lastOid: string | null = null;
    for (const vb of varbinds) {
      if (!vb || typeof vb.oid !== 'string') {
        continue;
      }
      if (
        vb.type === snmp.ObjectType.EndOfMibView ||
        !vb.oid.startsWith(prefix) ||
        vb.oid === currentOid
      ) {
        reachedEnd = true;
        break;
      }
      lastOid = vb.oid;
      if (!snmp.isVarbindError(vb as snmp.Varbind)) {
        collected.push(vb);
        options?.onVarbind?.(vb);
      }
    }

    if (reachedEnd || !lastOid) {
      break;
    }
    currentOid = lastOid;

    if (pacingMs > 0 && !options?.isAborted?.()) {
      await new Promise((r) => setTimeout(r, pacingMs));
    }
  }

  return collected;
}

export function isVarbindValid(vb: SnmpVarbind | undefined): vb is SnmpVarbind {
  if (!vb) {
    return false;
  }
  return !snmp.isVarbindError(vb as snmp.Varbind);
}

export function isVarbindMissingError(vb: SnmpVarbind | undefined): boolean {
  if (!vb) {
    return false;
  }
  return (
    vb.type === snmp.ObjectType.NoSuchObject ||
    vb.type === snmp.ObjectType.NoSuchInstance ||
    vb.type === snmp.ObjectType.EndOfMibView ||
    snmp.isVarbindError(vb as snmp.Varbind)
  );
}

export function isCounter32Varbind(vb: SnmpVarbind | undefined): boolean {
  return Boolean(vb && vb.type === snmp.ObjectType.Counter);
}

export function isBatchSizeSnmpError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number') {
    const status = (err as { status: number }).status;
    if (status === snmp.ErrorStatus.TooBig || status === snmp.ErrorStatus.GeneralError) {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(tooBig|too\s*big|genErr|GeneralError)\b/i.test(msg);
}

export function isCounterUnsupportedSnmpError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number') {
    const status = (err as { status: number }).status;
    if (status === snmp.ErrorStatus.NoSuchName) {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(noSuchName|noSuchObject|noSuchInstance|endOfMibView)\b/i.test(msg);
}

export function varbindToBigInt(value: unknown): bigint | null {
  if (typeof value === 'bigint') {
    return value >= 0n ? value : null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      return null;
    }
    return BigInt(Math.trunc(value));
  }
  if (Buffer.isBuffer(value)) {
    if (value.length === 0) {
      return 0n;
    }
    return BigInt(`0x${value.toString('hex')}`);
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  return null;
}

export function varbindToNumber(value: unknown): number | null {
  const bi = varbindToBigInt(value);
  if (bi !== null) {
    return Number(bi);
  }
  return null;
}

export function varbindToString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString('utf8').replace(/\0/g, '').trim();
  }
  return String(value).replace(/\0/g, '').trim();
}

/**
 * Detects device reboot via sysUpTime.0 (1/100s ticks), ignoring the natural 497-day 32-bit TimeTicks wrap.
 */
export function isSysUptimeReboot(
  prevTicks: number | null,
  currTicks: number | null,
  deltaSec: number,
): boolean {
  if (currTicks === null) {
    return false;
  }
  if (currTicks / 100 < deltaSec) {
    return true;
  }
  if (prevTicks !== null && currTicks < prevTicks) {
    const isNaturalWrap = prevTicks > TIMETICKS_MAX - 5_000_000 && currTicks < 5_000_000;
    if (!isNaturalWrap) {
      return true;
    }
  }
  return false;
}

export function computeCounterDelta(prev: bigint, curr: bigint, bits: 32 | 64): bigint {
  if (curr >= prev) {
    return curr - prev;
  }
  const modulo = bits === 32 ? COUNTER32_MODULO : COUNTER64_MODULO;
  if (prev < modulo) {
    return modulo - prev + curr;
  }
  return -1n;
}

export type RateComputation =
  | { valid: true; bps: number }
  | { valid: false; reason: 'no_baseline' | 'stale_gap' | 'reboot' | 'spike' };

export function computeRateBps(params: {
  prevOctets: bigint | null;
  currOctets: bigint;
  bits: 32 | 64;
  deltaSec: number;
  speedBps: number;
  prevUptimeTicks: number | null;
  currUptimeTicks: number | null;
}): RateComputation {
  if (params.prevOctets === null || params.deltaSec <= 0) {
    return { valid: false, reason: 'no_baseline' };
  }
  if (params.bits === 32 && params.prevOctets >= COUNTER32_MODULO) {
    return { valid: false, reason: 'no_baseline' };
  }
  if (params.deltaSec > MAX_POLL_GAP_SEC) {
    return { valid: false, reason: 'stale_gap' };
  }
  if (isSysUptimeReboot(params.prevUptimeTicks, params.currUptimeTicks, params.deltaSec)) {
    return { valid: false, reason: 'reboot' };
  }

  const deltaOctets = computeCounterDelta(params.prevOctets, params.currOctets, params.bits);
  if (deltaOctets < 0n) {
    return { valid: false, reason: 'spike' };
  }
  const bps = Math.round((Number(deltaOctets) * 8) / params.deltaSec);

  const maxPlausible = params.speedBps > 0 ? params.speedBps * 1.15 : 100_000_000_000;
  if (!Number.isFinite(bps) || bps < 0 || bps > maxPlausible) {
    return { valid: false, reason: 'spike' };
  }

  return { valid: true, bps };
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (items.length === 0 || signal?.aborted) {
    return [];
  }
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  const runners = Array.from({ length: workerCount }, async () => {
    while (!signal?.aborted) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) {
        break;
      }
      results[idx] = await worker(items[idx]!);
    }
  });

  await Promise.all(runners);
  if (signal?.aborted) {
    const completed: R[] = [];
    for (let i = 0; i < results.length; i += 1) {
      if (i in results) {
        completed.push(results[i]!);
      }
    }
    return completed;
  }
  return results;
}
