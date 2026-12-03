import jwt from 'jsonwebtoken';
import type { FastifyReply, FastifyRequest } from 'fastify';

export const AUTH_COOKIE_NAME = 'nettopo_rtg_token';
export const TOKEN_TTL_SEC = 7 * 24 * 60 * 60;
export const DEMO_TOKEN_TTL_SEC = 60 * 60;

export function resolveTokenTtlSec(demoMode: boolean): number {
  return demoMode ? DEMO_TOKEN_TTL_SEC : TOKEN_TTL_SEC;
}

export interface AuthTokenPayload {
  userId: number;
  tokenVersion: number;
}

export function signAuthToken(
  payload: AuthTokenPayload,
  secret: string,
  ttlSec: number = TOKEN_TTL_SEC,
): string {
  if (!secret) {
    throw new Error('JWT_SECRET is not configured');
  }
  return jwt.sign(payload, secret, {
    algorithm: 'HS256',
    expiresIn: ttlSec,
  });
}

export function verifyAuthToken(token: string, secret: string): AuthTokenPayload | null {
  if (!secret || !token) {
    return null;
  }
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
    if (
      typeof decoded === 'object' &&
      decoded !== null &&
      typeof decoded.userId === 'number' &&
      typeof decoded.tokenVersion === 'number'
    ) {
      return {
        userId: decoded.userId,
        tokenVersion: decoded.tokenVersion,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveCookieSecure(request: FastifyRequest, configCookieSecure: boolean): boolean {
  if (configCookieSecure) {
    return true;
  }
  const xfProto = request.headers['x-forwarded-proto'];
  const proto = Array.isArray(xfProto) ? xfProto[0] : xfProto;
  return request.protocol === 'https' || proto?.split(',')[0]?.trim().toLowerCase() === 'https';
}

export function setAuthCookie(
  reply: FastifyReply,
  token: string,
  secure: boolean,
  ttlSec: number = TOKEN_TTL_SEC,
): void {
  reply.setCookie(AUTH_COOKIE_NAME, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: ttlSec,
  });
}

export function clearAuthCookie(reply: FastifyReply, secure: boolean): void {
  reply.clearCookie(AUTH_COOKIE_NAME, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure,
  });
}
