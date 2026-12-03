export function formatBps(bps: number | null | undefined): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) {
    return '—';
  }
  const abs = Math.abs(bps);
  if (abs >= 1_000_000_000) {
    return `${(bps / 1_000_000_000).toFixed(2)} Gbps`;
  }
  if (abs >= 1_000_000) {
    return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  }
  if (abs >= 1_000) {
    return `${(bps / 1_000).toFixed(1)} Kbps`;
  }
  return `${Math.round(bps)} bps`;
}

export function formatSpeed(speedBps: number): string {
  if (!speedBps || speedBps <= 0) {
    return '—';
  }
  if (speedBps >= 1_000_000_000) {
    return `${(speedBps / 1_000_000_000).toFixed(speedBps % 1_000_000_000 === 0 ? 0 : 1)} Gbps`;
  }
  if (speedBps >= 1_000_000) {
    return `${Math.round(speedBps / 1_000_000)} Mbps`;
  }
  if (speedBps >= 1_000) {
    return `${Math.round(speedBps / 1_000)} Kbps`;
  }
  return `${speedBps} bps`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

export function formatPercent(bps: number, speedBps: number): string {
  if (!speedBps || speedBps <= 0) {
    return '';
  }
  return `${((bps / speedBps) * 100).toFixed(1)}%`;
}

export function formatDurationCompact(
  seconds: number,
  units: { d: string; h: string; m: string; s: string },
): string {
  const safe = Math.max(0, Math.floor(seconds));
  const days = Math.floor(safe / 86400);
  const hours = Math.floor((safe % 86400) / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;

  if (days > 0) {
    return `${days}${units.d} ${hours}${units.h}`;
  }
  if (hours > 0) {
    return `${hours}${units.h} ${mins}${units.m}`;
  }
  if (mins > 0) {
    return `${mins}${units.m}`;
  }
  return `${secs}${units.s}`;
}

export function formatDateTimeLocal(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
