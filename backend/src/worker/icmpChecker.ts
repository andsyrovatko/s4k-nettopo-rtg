import { spawn } from 'node:child_process';
import net from 'node:net';
import type { HostStatus } from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../db/connection.js';
import { closeHostDownSpan, transitionHostStatusSpan } from '../db/queries/statusSpans.js';
import { ICMP_BATCH_TIMEOUT_MS, workerLogger } from './snmpUtils.js';
import type { PollWriteBuffer } from './writeBuffer.js';

export interface IcmpCheckResult {
  upHostIds: number[];
  upCount: number;
  downCount: number;
  durationMs: number;
  timedOut?: boolean;
}

export interface IcmpCheckOptions {
  slot?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  writeBuffer?: PollWriteBuffer;
}

interface ActiveHostRow {
  id: number;
  hostname: string;
  ip: string;
  status: HostStatus;
}

interface ParsedPingLine {
  ip: string;
  up: boolean;
  latencyMs: number | null;
}

const FPING_LINE_RE = /^(\S+)\s*:\s*xmt\/rcv\/%loss\s*=\s*\d+\/(\d+)\/\d+%(?:,\s*min\/avg\/max\s*=\s*[\d.]+\/([\d.]+)\/[\d.]+)?/;

export function parseFpingStderr(stderr: string): Map<string, ParsedPingLine> {
  const results = new Map<string, ParsedPingLine>();

  for (const rawLine of stderr.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const match = FPING_LINE_RE.exec(line);
    if (!match || !match[1]) {
      continue;
    }
    const ip = match[1];
    const rcv = Number.parseInt(match[2] ?? '0', 10);
    const avgLatency = match[3] ? Number.parseFloat(match[3]) : null;
    results.set(ip, {
      ip,
      up: rcv > 0,
      latencyMs: rcv > 0 && avgLatency !== null && Number.isFinite(avgLatency) ? avgLatency : null,
    });
  }

  return results;
}

function runFpingBatch(
  ips: string[],
  timeoutMs: number = ICMP_BATCH_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    return Promise.reject(new Error('fping batch aborted by slot watchdog'));
  }

  return new Promise((resolve, reject) => {
    const child = spawn('fping', ['-c', '1', '-t', '500', '-q'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let settled = false;
    let stderr = '';

    const cleanupSignal = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore if already exited
      }
      reject(new Error('fping batch aborted by slot watchdog'));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore if already exited
      }
      reject(new Error(`fping batch timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      cb();
    };

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      finish(() => reject(err));
    });

    child.on('close', (code) => {
      // fping exits 0 when all hosts reply, 1 when some hosts are unreachable
      finish(() => {
        if (code === 0 || code === 1) {
          resolve(stderr);
        } else {
          reject(new Error(`fping exited with unexpected code ${code}: ${stderr.trim()}`));
        }
      });
    });

    child.stdin.write(`${ips.join('\n')}\n`);
    child.stdin.end();
  });
}

export async function runIcmpCheck(
  db: SqliteDatabase,
  onlyHostIds?: number[],
  options?: IcmpCheckOptions,
): Promise<IcmpCheckResult> {
  const startedAt = Date.now();
  if (options?.signal?.aborted) {
    return { upHostIds: [], upCount: 0, downCount: 0, durationMs: 0, timedOut: true };
  }
  if (onlyHostIds && onlyHostIds.length === 0) {
    return { upHostIds: [], upCount: 0, downCount: 0, durationMs: 0 };
  }

  const hosts = onlyHostIds
    ? (db
        .prepare(
          `SELECT id, hostname, ip, status FROM hosts WHERE is_archived = 0 AND id IN (${onlyHostIds.map(() => '?').join(',')})`,
        )
        .all(...onlyHostIds) as ActiveHostRow[])
    : (db
        .prepare('SELECT id, hostname, ip, status FROM hosts WHERE is_archived = 0')
        .all() as ActiveHostRow[]);

  if (hosts.length === 0) {
    return { upHostIds: [], upCount: 0, downCount: 0, durationMs: Date.now() - startedAt };
  }

  const hostsByIp = new Map<string, ActiveHostRow[]>();
  for (const host of hosts) {
    const list = hostsByIp.get(host.ip);
    if (list) {
      list.push(host);
    } else {
      hostsByIp.set(host.ip, [host]);
    }
  }

  const uniqueIps = Array.from(hostsByIp.keys()).filter((ip) => net.isIP(ip) !== 0);
  if (uniqueIps.length === 0) {
    return { upHostIds: [], upCount: 0, downCount: 0, durationMs: Date.now() - startedAt };
  }

  const timeoutMs = options?.timeoutMs ?? ICMP_BATCH_TIMEOUT_MS;
  let stderr: string;
  try {
    stderr = await runFpingBatch(uniqueIps, timeoutMs, options?.signal);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isTimeoutOrAbort = /timed out|aborted/i.test(msg);
    for (const host of hosts) {
      workerLogger.warn(
        {
          phase: 'icmp',
          slot: options?.slot ?? null,
          hostId: host.id,
          hostname: host.hostname,
          ip: host.ip,
          timeoutMs,
          error: msg,
        },
        'ICMP check failed or timed out for host',
      );
    }
    if (isTimeoutOrAbort) {
      return {
        upHostIds: [],
        upCount: 0,
        downCount: 0,
        durationMs: Date.now() - startedAt,
        timedOut: true,
      };
    }
    throw err;
  }
  if (options?.signal?.aborted) {
    return {
      upHostIds: [],
      upCount: 0,
      downCount: 0,
      durationMs: Date.now() - startedAt,
      timedOut: true,
    };
  }
  const parsed = parseFpingStderr(stderr);

  const now = Math.floor(Date.now() / 1000);
  const upHostIds: number[] = [];
  let upCount = 0;
  let downCount = 0;

  if (options?.writeBuffer) {
    const writeBuffer = options.writeBuffer;
    const changedHosts: Array<{ host: ActiveHostRow; isUp: boolean; latencyMs: number | null }> = [];

    for (const host of hosts) {
      const ping = parsed.get(host.ip);
      const isUp = ping?.up ?? false;
      const changed = (isUp && host.status !== 'UP') || (!isUp && host.status !== 'DOWN');

      if (isUp) {
        upCount += 1;
        upHostIds.push(host.id);
      } else {
        downCount += 1;
      }

      if (changed) {
        changedHosts.push({ host, isUp, latencyMs: ping?.latencyMs ?? null });
      } else if (isUp) {
        writeBuffer.enqueueHostVolatile({
          hostId: host.id,
          lastSeenAt: now,
          latencyMs: ping?.latencyMs ?? null,
          hasLatency: true,
          updatedAt: now,
        });
      } else {
        // Steady-state DOWN host: skip rewriting `hosts` row and keep status span state in memory
        writeBuffer.recordHostSpanState(host.id, 'host_down', now);
      }
    }

    if (changedHosts.length > 0) {
      const updateUpChanged = db.prepare(
        `UPDATE hosts
         SET status = 'UP', status_changed_at = ?, last_seen_at = ?, latency_ms = ?, updated_at = ?
         WHERE id = ?`,
      );
      const updateDownChanged = db.prepare(
        `UPDATE hosts
         SET status = 'DOWN', status_changed_at = ?, latency_ms = NULL, updated_at = ?
         WHERE id = ?`,
      );

      const txChanged = db.transaction(() => {
        for (const item of changedHosts) {
          if (item.isUp) {
            updateUpChanged.run(now, now, item.latencyMs, now, item.host.id);
            closeHostDownSpan(db, item.host.id, now);
            writeBuffer.notifyHostStatusChanged(item.host.id, 'up');
          } else {
            updateDownChanged.run(now, now, item.host.id);
            transitionHostStatusSpan(db, item.host.id, 'host_down', now);
            writeBuffer.notifyHostStatusChanged(item.host.id, 'host_down');
          }
        }
      });

      txChanged();
    }

    return {
      upHostIds,
      upCount,
      downCount,
      durationMs: Date.now() - startedAt,
    };
  }

  const updateUpChanged = db.prepare(
    `UPDATE hosts
     SET status = 'UP', status_changed_at = ?, last_seen_at = ?, latency_ms = ?, updated_at = ?
     WHERE id = ?`,
  );
  const updateUpSame = db.prepare(
    `UPDATE hosts
     SET status = 'UP', last_seen_at = ?, latency_ms = ?, updated_at = ?
     WHERE id = ?`,
  );
  const updateDownChanged = db.prepare(
    `UPDATE hosts
     SET status = 'DOWN', status_changed_at = ?, latency_ms = NULL, updated_at = ?
     WHERE id = ?`,
  );
  const updateDownSame = db.prepare(
    `UPDATE hosts
     SET status = 'DOWN', latency_ms = NULL, updated_at = ?
     WHERE id = ?`,
  );

  const tx = db.transaction(() => {
    for (const host of hosts) {
      const ping = parsed.get(host.ip);
      const isUp = ping?.up ?? false;
      const changed = (isUp && host.status !== 'UP') || (!isUp && host.status !== 'DOWN');

      if (isUp) {
        upCount += 1;
        upHostIds.push(host.id);
        if (changed) {
          updateUpChanged.run(now, now, ping?.latencyMs ?? null, now, host.id);
          closeHostDownSpan(db, host.id, now);
        } else {
          updateUpSame.run(now, ping?.latencyMs ?? null, now, host.id);
        }
      } else {
        downCount += 1;
        if (changed) {
          updateDownChanged.run(now, now, host.id);
        } else {
          updateDownSame.run(now, host.id);
        }
        transitionHostStatusSpan(db, host.id, 'host_down', now);
      }
    }
  });

  tx();

  return {
    upHostIds,
    upCount,
    downCount,
    durationMs: Date.now() - startedAt,
  };
}
