import net from 'node:net';
import type { FastifyRequest } from 'fastify';

/**
 * Normalizes an IP string (strips brackets, zone IDs, optional IPv4 :port, and ::ffff: prefix)
 * and returns a canonical IPv4/IPv6 address or null if invalid.
 */
export function normalizeIp(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  let candidate = raw.trim();
  if (!candidate || candidate.length > 100) {
    return null;
  }

  // Strip [ipv6]:port or [ipv6]
  if (candidate.startsWith('[')) {
    const closeIdx = candidate.indexOf(']');
    if (closeIdx <= 1) {
      return null;
    }
    candidate = candidate.slice(1, closeIdx);
  }

  // Strip IPv6 zone identifier (%eth0)
  const zoneIdx = candidate.indexOf('%');
  if (zoneIdx !== -1) {
    candidate = candidate.slice(0, zoneIdx);
  }

  // Strip :port from IPv4:port
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(candidate)) {
    candidate = candidate.slice(0, candidate.lastIndexOf(':'));
  }

  // Strip IPv4-mapped IPv6 prefix ::ffff:
  if (candidate.toLowerCase().startsWith('::ffff:')) {
    const v4Part = candidate.slice(7);
    if (net.isIPv4(v4Part)) {
      return v4Part;
    }
  }

  const version = net.isIP(candidate);
  if (version === 0) {
    return null;
  }
  return version === 6 ? candidate.toLowerCase() : candidate;
}

/**
 * Safely extracts and validates the client IP from X-Forwarded-For / X-Real-IP / req.ip.
 */
export function extractClientIp(request: FastifyRequest): string {
  const xff = request.headers['x-forwarded-for'];
  const firstXff = Array.isArray(xff) ? xff[0] : xff;
  if (typeof firstXff === 'string' && firstXff.trim()) {
    const firstHop = firstXff.split(',')[0]?.trim();
    const normalized = normalizeIp(firstHop);
    if (normalized) {
      return normalized;
    }
  }

  const xRealIp = request.headers['x-real-ip'];
  const realIpVal = Array.isArray(xRealIp) ? xRealIp[0] : xRealIp;
  const normalizedReal = normalizeIp(realIpVal);
  if (normalizedReal) {
    return normalizedReal;
  }

  return normalizeIp(request.ip) ?? '127.0.0.1';
}

function ipv4ToBigInt(ip: string): bigint {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  return (
    (BigInt(parts[0]!) << 24n) |
    (BigInt(parts[1]!) << 16n) |
    (BigInt(parts[2]!) << 8n) |
    BigInt(parts[3]!)
  );
}

function ipv6ToBigInt(ip: string): bigint {
  let normalized = ip.toLowerCase();
  // Handle embedded IPv4 suffix like ::ffff:192.0.2.128 or 2001:db8::192.0.2.1
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const v4 = normalized.slice(lastColon + 1);
    const v4Int = ipv4ToBigInt(v4);
    const hi = ((v4Int >> 16n) & 0xffffn).toString(16);
    const lo = (v4Int & 0xffffn).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const sides = normalized.split('::');
  const left = sides[0] ? sides[0].split(':').filter(Boolean) : [];
  const right = sides.length > 1 && sides[1] ? sides[1].split(':').filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  const groups = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => '0'),
    ...right,
  ];

  let out = 0n;
  for (const g of groups) {
    out = (out << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return out;
}

interface ParsedIpOrCidr {
  family: 4 | 6;
  network: bigint;
  prefix: number;
}

export function parseIpOrCidr(entry: string): ParsedIpOrCidr | null {
  const trimmed = entry.trim();
  if (!trimmed || trimmed.length > 100) {
    return null;
  }

  const slashIdx = trimmed.indexOf('/');
  if (slashIdx === -1) {
    const ip = normalizeIp(trimmed);
    if (!ip) {
      return null;
    }
    const family = net.isIPv4(ip) ? 4 : 6;
    return {
      family,
      network: family === 4 ? ipv4ToBigInt(ip) : ipv6ToBigInt(ip),
      prefix: family === 4 ? 32 : 128,
    };
  }

  const addrRaw = trimmed.slice(0, slashIdx);
  const prefixRaw = trimmed.slice(slashIdx + 1);
  if (!/^\d+$/.test(prefixRaw)) {
    return null;
  }

  const ip = normalizeIp(addrRaw);
  if (!ip) {
    return null;
  }

  const family = net.isIPv4(ip) ? 4 : 6;
  const maxPrefix = family === 4 ? 32 : 128;
  const prefix = Number.parseInt(prefixRaw, 10);
  if (!Number.isFinite(prefix) || prefix < 0 || prefix > maxPrefix) {
    return null;
  }

  const bits = BigInt(maxPrefix);
  const fullMask = (1n << bits) - 1n;
  const hostBits = BigInt(maxPrefix - prefix);
  const mask = prefix === 0 ? 0n : (fullMask << hostBits) & fullMask;
  const addrInt = family === 4 ? ipv4ToBigInt(ip) : ipv6ToBigInt(ip);

  return {
    family,
    network: addrInt & mask,
    prefix,
  };
}

export function isValidIpOrCidr(entry: string): boolean {
  return parseIpOrCidr(entry) !== null;
}

export function ipMatchesEntry(ipRaw: string, entry: string): boolean {
  const ip = normalizeIp(ipRaw);
  if (!ip) {
    return false;
  }
  const parsedEntry = parseIpOrCidr(entry);
  if (!parsedEntry) {
    return false;
  }
  const ipFamily = net.isIPv4(ip) ? 4 : 6;
  if (ipFamily !== parsedEntry.family) {
    return false;
  }

  const maxPrefix = ipFamily === 4 ? 32 : 128;
  const bits = BigInt(maxPrefix);
  const fullMask = (1n << bits) - 1n;
  const hostBits = BigInt(maxPrefix - parsedEntry.prefix);
  const mask = parsedEntry.prefix === 0 ? 0n : (fullMask << hostBits) & fullMask;
  const ipInt = ipFamily === 4 ? ipv4ToBigInt(ip) : ipv6ToBigInt(ip);

  return (ipInt & mask) === parsedEntry.network;
}

export function isIpWhitelisted(ip: string, whitelist: string[]): boolean {
  for (const entry of whitelist) {
    if (ipMatchesEntry(ip, entry)) {
      return true;
    }
  }
  return false;
}
