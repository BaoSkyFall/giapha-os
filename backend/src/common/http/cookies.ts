import { timingSafeEqual } from 'crypto';
import type { CookieOptions, Request, Response } from 'express';

export const ACCESS_COOKIE = 'gp_at';
export const REFRESH_COOKIE = 'gp_rt';

export interface CookieSettings {
  secure: boolean;
  accessTtlSeconds: number;
  refreshTtlDays: number;
}

const base = (secure: boolean): CookieOptions => ({
  httpOnly: true,
  secure,
  sameSite: 'lax',
  path: '/',
});

export function setAuthCookies(
  res: Response,
  tokens: { accessToken: string; refreshToken: string },
  s: CookieSettings,
): void {
  res.cookie(ACCESS_COOKIE, tokens.accessToken, { ...base(s.secure), maxAge: s.accessTtlSeconds * 1000 });
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
    ...base(s.secure),
    maxAge: s.refreshTtlDays * 24 * 60 * 60 * 1000,
  });
}

export function clearAuthCookies(res: Response, secure: boolean): void {
  res.clearCookie(ACCESS_COOKIE, base(secure));
  res.clearCookie(REFRESH_COOKIE, base(secure));
}

export function readCookie(req: Request, name: string): string | undefined {
  const v = (req.cookies as Record<string, unknown> | undefined)?.[name];
  return typeof v === 'string' && v ? v : undefined;
}

/** Bearer header first (server-to-server), then the gp_at cookie. */
export function readAccessToken(req: Request): string | undefined {
  const h = req.headers.authorization;
  if (h && /^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim() || undefined;
  return readCookie(req, ACCESS_COOKIE);
}

export const EDGE_CLIENT_IP_HEADER = 'x-giapha-client-ip';
export const EDGE_SECRET_HEADER = 'x-giapha-edge-secret';

function headerValue(req: Request, name: string): string | undefined {
  const raw = req.headers[name];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return value || undefined;
}

function secretMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

const stripV4Mapped = (ip: string): string => ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');

/**
 * Client IP for rate limits and session records.
 *  1. x-giapha-client-ip, ONLY when x-giapha-edge-secret equals EDGE_SHARED_SECRET (constant-time
 *     compare). The Vercel frontend (proxy.ts, serverFetch, chat route) sets both: real traffic
 *     reaches nginx from Vercel, so the socket address alone would put every user in one bucket.
 *  2. Otherwise req.ip: the socket address, or X-Forwarded-For only from hops allowed by
 *     'trust proxy' (TRUST_PROXY; nginx overwrites X-Forwarded-For with its $remote_addr).
 * cf-connecting-ip, x-vercel-forwarded-for, fly-client-ip and a client-sent X-Forwarded-For are
 * never trusted.
 */
export function getRequestIp(
  req: Request,
  edgeSecret: string | undefined = process.env.EDGE_SHARED_SECRET,
): string {
  if (edgeSecret && secretMatches(headerValue(req, EDGE_SECRET_HEADER), edgeSecret)) {
    const forwarded = headerValue(req, EDGE_CLIENT_IP_HEADER)?.split(',')[0]?.trim();
    if (forwarded) return stripV4Mapped(forwarded);
  }
  const remote = req.ip || req.socket?.remoteAddress;
  return remote ? stripV4Mapped(remote) : 'unknown';
}
