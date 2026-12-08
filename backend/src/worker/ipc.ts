export interface WorkerTelemetry {
  startedAt: number;
  lastHeartbeatAt: number;
  lastPingDurationMs: number | null;
  lastSnmpDurationMs: number | null;
  lastSyncAt: number | null;
  lastRollup5mAt: number | null;
  lastRollupHourlyAt: number | null;
  anomaliesDetected: number;
  snmpSuccessRate1h: number | null;
  snmpFailedPolls1h: number;
}

export interface BufferedMetricPointDto {
  ts: number;
  inBps: number;
  outBps: number;
}

export interface BufferedPollStateDto {
  lastPollTsMs: number;
  lastInBps: number;
  lastOutBps: number;
}

export interface BufferedMetricsSnapshot {
  metricsByInterface: Record<number, BufferedMetricPointDto[]>;
  pollStateByInterface: Record<number, BufferedPollStateDto>;
}

export type MainToWorkerMessage =
  | { type: 'sync-hosts'; requestId?: string }
  | { type: 'discover-host'; hostId: number; requestId?: string }
  | { type: 'discover-all'; requestId?: string }
  | { type: 'reload-runtime-tuning'; requestId?: string }
  | { type: 'get-buffered-metrics'; requestId: string; interfaceIds: number[]; fromTs: number; toTs: number }
  | { type: 'flush-buffer'; requestId?: string }
  | { type: 'get-telemetry'; requestId: string }
  | { type: 'shutdown' };

export type WorkerToMainMessage =
  | { type: 'ready' }
  | { type: 'telemetry'; telemetry: WorkerTelemetry }
  | { type: 'task-result'; requestId: string; ok: boolean; result?: unknown; error?: string };
