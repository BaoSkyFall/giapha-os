import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import type { Env } from '../config/env';

export const CHAT_GRANT_SCOPE = 'chat:upsert';

export interface ChatGrantClaims {
  scope: typeof CHAT_GRANT_SCOPE;
  sub: string;
  sessionId?: string;
  iat: number;
  exp: number;
}

const b64url = (v: string) => Buffer.from(v, 'utf8').toString('base64url');

/**
 * Scoped chat grant (plan 3g): HS256 JWT signed with CHAT_GRANT_SECRET (a different key from
 * gp_at, so an access token is never a grant and vice versa). Signed with node:crypto like
 * TokenService because jose 6 is ESM-only.
 */
@Injectable()
export class ChatGrantService {
  private readonly secret: Buffer;
  readonly ttlSeconds: number;

  constructor(config: ConfigService<Env, true>) {
    this.secret = Buffer.from(String(config.get('CHAT_GRANT_SECRET', { infer: true })), 'utf8');
    this.ttlSeconds = config.get('CHAT_GRANT_TTL_SECONDS', { infer: true });
  }

  sign(a: { sub: string; sessionId?: string }, now = Date.now()): { grant: string; expiresAt: string } {
    const iat = Math.floor(now / 1000);
    const exp = iat + this.ttlSeconds;
    const claims: ChatGrantClaims = {
      scope: CHAT_GRANT_SCOPE,
      sub: a.sub,
      ...(a.sessionId ? { sessionId: a.sessionId } : {}),
      iat,
      exp,
    };
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = b64url(JSON.stringify(claims));
    const sig = createHmac('sha256', this.secret).update(`${header}.${payload}`).digest('base64url');
    return { grant: `${header}.${payload}.${sig}`, expiresAt: new Date(exp * 1000).toISOString() };
  }

  /** Claims, or null for a malformed / forged / expired / wrong-scope token. */
  verify(token: string, now = Date.now()): ChatGrantClaims | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    try {
      const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as { alg?: string };
      if (header.alg !== 'HS256') return null;
      const expected = createHmac('sha256', this.secret).update(`${h}.${p}`).digest();
      const actual = Buffer.from(s, 'base64url');
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
      const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as ChatGrantClaims;
      if (claims.scope !== CHAT_GRANT_SCOPE || typeof claims.sub !== 'string') return null;
      if (claims.sessionId !== undefined && typeof claims.sessionId !== 'string') return null;
      if (typeof claims.exp !== 'number' || claims.exp <= Math.floor(now / 1000)) return null;
      return claims;
    } catch {
      return null;
    }
  }
}
