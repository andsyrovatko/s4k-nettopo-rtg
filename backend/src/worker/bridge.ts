import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config.js';
import type {
  BufferedMetricsSnapshot,
  MainToWorkerMessage,
  WorkerTelemetry,
  WorkerToMainMessage,
} from './ipc.js';

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export type BridgeLogger = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;

export class PollerBridge {
  private readonly config: AppConfig;
  private readonly logger: BridgeLogger;
  private readonly pending = new Map<string, PendingRequest>();
  private worker: Worker | null = null;
  private latestTelemetry: WorkerTelemetry;
  private exited = false;

  constructor(config: AppConfig, logger: BridgeLogger) {
    this.config = config;
    this.logger = logger;
    const now = Math.floor(Date.now() / 1000);
    this.latestTelemetry = {
      startedAt: now,
      lastHeartbeatAt: now,
      lastPingDurationMs: null,
      lastSnmpDurationMs: null,
      lastSyncAt: null,
      lastRollup5mAt: null,
      lastRollupHourlyAt: null,
      anomaliesDetected: 0,
      snmpSuccessRate1h: null,
      snmpFailedPolls1h: 0,
    };

    this.spawnWorker();
  }

  private spawnWorker(onReady?: () => void): void {
    this.exited = false;
    const worker = new Worker(new URL('./pollerWorker.js', import.meta.url), {
      workerData: {
        dbPath: this.config.dbPath,
        hostsDir: this.config.hostsDir,
        snmpConcurrency: this.config.snmpConcurrency,
        demoMode: this.config.demoMode,
        runtimeTuning: this.config.runtimeTuning,
      },
    });
    this.worker = worker;

    worker.on('message', (msg: WorkerToMainMessage) => {
      if (msg.type === 'ready') {
        this.logger.info('Poller worker thread ready');
        onReady?.();
        return;
      }
      if (msg.type === 'telemetry') {
        this.latestTelemetry = msg.telemetry;
        return;
      }
      if (msg.type === 'task-result') {
        const req = this.pending.get(msg.requestId);
        if (!req) {
          return;
        }
        this.pending.delete(msg.requestId);
        clearTimeout(req.timer);
        if (msg.ok) {
          req.resolve(msg.result);
        } else {
          req.reject(new Error(msg.error ?? 'Worker task failed'));
        }
      }
    });

    worker.on('error', (err) => {
      this.logger.error({ err }, 'Poller worker error');
    });

    worker.on('exit', (code) => {
      if (this.worker === worker) {
        this.exited = true;
      }
      for (const [id, req] of this.pending.entries()) {
        clearTimeout(req.timer);
        req.reject(new Error(`Poller worker exited with code ${code}`));
        this.pending.delete(id);
      }
      if (code !== 0) {
        this.logger.warn({ code }, 'Poller worker exited unexpectedly');
      }
    });
  }

  public getTelemetry(): WorkerTelemetry {
    return { ...this.latestTelemetry };
  }

  private sendRequest<T>(
    messageBuilder: (requestId: string) => MainToWorkerMessage,
    timeoutMs: number = 30_000,
  ): Promise<T> {
    if (!this.worker || this.exited) {
      return Promise.reject(new Error('Poller worker is not running'));
    }

    const activeWorker = this.worker;
    const requestId = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Worker request ${requestId} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      activeWorker.postMessage(messageBuilder(requestId));
    });
  }

  public triggerSyncHosts(): Promise<unknown> {
    return this.sendRequest((requestId) => ({ type: 'sync-hosts', requestId }));
  }

  public triggerDiscoverHost(hostId: number): Promise<unknown> {
    return this.sendRequest((requestId) => ({ type: 'discover-host', hostId, requestId }));
  }

  public triggerDiscoverAll(): Promise<unknown> {
    return this.sendRequest((requestId) => ({ type: 'discover-all', requestId }), 120_000);
  }

  public reloadRuntimeTuning(): Promise<unknown> {
    if (!this.worker || this.exited) {
      return Promise.resolve(null);
    }
    return this.sendRequest((requestId) => ({ type: 'reload-runtime-tuning', requestId }), 5_000);
  }

  public getBufferedMetrics(
    interfaceIds: number[],
    fromTs: number,
    toTs: number,
  ): Promise<BufferedMetricsSnapshot | null> {
    if (!this.worker || this.exited || interfaceIds.length === 0) {
      return Promise.resolve(null);
    }
    return this.sendRequest<BufferedMetricsSnapshot>(
      (requestId) => ({
        type: 'get-buffered-metrics',
        requestId,
        interfaceIds,
        fromTs,
        toTs,
      }),
      5_000,
    ).catch(() => null);
  }

  public flushBuffer(): Promise<unknown> {
    if (!this.worker || this.exited) {
      return Promise.resolve(null);
    }
    return this.sendRequest((requestId) => ({ type: 'flush-buffer', requestId }), 15_000);
  }

  public async shutdown(timeoutMs: number = 15_000): Promise<void> {
    const activeWorker = this.worker;
    if (!activeWorker || this.exited) {
      return;
    }

    const exitPromise = new Promise<void>((resolve) => {
      activeWorker.once('exit', () => resolve());
    });

    activeWorker.postMessage({ type: 'shutdown' } satisfies MainToWorkerMessage);

    await Promise.race([
      exitPromise,
      new Promise<void>((resolve) => {
        setTimeout(() => {
          if (!this.exited && this.worker === activeWorker) {
            void activeWorker.terminate();
          }
          resolve();
        }, timeoutMs);
      }),
    ]);
  }

  public async restart(readyTimeoutMs: number = 10_000): Promise<void> {
    await this.shutdown();
    const now = Math.floor(Date.now() / 1000);
    this.latestTelemetry.lastHeartbeatAt = now;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };
      const timer = setTimeout(done, readyTimeoutMs);
      this.spawnWorker(done);
    });
  }
}
