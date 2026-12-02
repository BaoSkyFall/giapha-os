import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import type { UserRole } from '../common/auth-user';
import type { Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';

export interface AccessClaims {
  sub: string;
  role: UserRole;
  /** profile complete */
  pc: boolean;
  /** refresh-token family (session) id */
  sid: string;
  iat: number;
  exp: number;
}

export interface IssuedRefresh {
  token: string;
  id: string;
  familyId: string;
  userId: string;
}

export type RotateResult =
  | { ok: true; refresh: IssuedRefresh; kind: 'rotated' | 'sibling' }
  | { ok: false; reason: 'not_found' | 'revoked' | 'expired' | 'reuse_detected' };

interface RefreshRow {
  id: string;
  user_id: string;
  family_id: string;
  expires_at: Date;
  rotated_at: Date | null;
  revoked_at: Date | null;
}

type Db = Prisma.TransactionClient | PrismaService;
type Meta = { userAgent?: string; ip?: string };

const b64url = (v: string) => Buffer.from(v, 'utf8').toString('base64url');

/**
 * gp_at: HS256 JWT {sub, role, pc, sid} signed with JWT_ACCESS_SECRET (the frontend proxy verifies
 * it locally with `jose`, D3). Signed with node:crypto here because jose 6 is ESM-only (jest/CJS).
 * gp_rt: opaque 32-byte token; only its sha256 is stored in refresh_tokens.
 * Rotation (D2/D7): the row is locked with SELECT ... FOR UPDATE; first use rotates; a reuse within
 * REFRESH_REUSE_GRACE_SECONDS mints a sibling in the same family; a later reuse revokes the family.
 */
@Injectable()
export class TokenService {
  private readonly logger = new Logger('auth');
  private readonly secret: Buffer;
  readonly accessTtlSeconds: number;
  readonly refreshTtlDays: number;
  private readonly graceSeconds: number;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<Env, true>,
  ) {
    this.secret = Buffer.from(String(config.get('JWT_ACCESS_SECRET', { infer: true })), 'utf8');
    this.accessTtlSeconds = config.get('JWT_ACCESS_TTL_SECONDS', { infer: true });
    this.refreshTtlDays = config.get('REFRESH_TTL_DAYS', { infer: true });
    this.graceSeconds = config.get('REFRESH_REUSE_GRACE_SECONDS', { infer: true });
  }

  // ---------------------------------------------------------------- access token
  signAccess(claims: { sub: string; role: UserRole; pc: boolean; sid: string }, now = Date.now()): string {
    const iat = Math.floor(now / 1000);
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = b64url(JSON.stringify({ ...claims, iat, exp: iat + this.accessTtlSeconds }));
    const sig = createHmac('sha256', this.secret).update(`${header}.${payload}`).digest('base64url');
    return `${header}.${payload}.${sig}`;
  }

  /** Returns the claims, or null for any malformed / forged / expired token. */
  verifyAccess(token: string, now = Date.now()): AccessClaims | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    try {
      const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as { alg?: string };
      if (header.alg !== 'HS256') return null;
      const expected = createHmac('sha256', this.secret).update(`${h}.${p}`).digest();
      const actual = Buffer.from(s, 'base64url');
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
      const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as AccessClaims;
      if (typeof claims.sub !== 'string' || typeof claims.sid !== 'string') return null;
      if (typeof claims.exp !== 'number' || claims.exp <= Math.floor(now / 1000)) return null;
      return claims;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- refresh token
  static hashRefresh(token: string): string {
    return createHash('sha256').update(token, 'utf8').digest('hex');
  }

  /** Starts a new family (login). */
  issueRefresh(userId: string, meta: Meta = {}, db: Db = this.prisma): Promise<IssuedRefresh> {
    return this.mint(db, { userId, familyId: randomUUID(), parentId: null, ...meta });
  }

  private async mint(
    db: Db,
    a: { userId: string; familyId: string; parentId: string | null } & Meta,
  ): Promise<IssuedRefresh> {
    const token = randomBytes(32).toString('base64url');
    const row = await db.refresh_tokens.create({
      data: {
        user_id: a.userId,
        family_id: a.familyId,
        parent_id: a.parentId,
        token_hash: TokenService.hashRefresh(token),
        expires_at: new Date(Date.now() + this.refreshTtlDays * 24 * 60 * 60 * 1000),
        user_agent: a.userAgent?.slice(0, 512) ?? null,
        ip: a.ip ?? null,
      },
      select: { id: true },
    });
    return { token, id: row.id, familyId: a.familyId, userId: a.userId };
  }

  async rotate(raw: string, meta: Meta = {}): Promise<RotateResult> {
    const hash = TokenService.hashRefresh(raw);
    let reusedFamily: string | null = null;
    const result = await this.prisma.$transaction(async (tx): Promise<RotateResult> => {
      const rows = await tx.$queryRaw<RefreshRow[]>`
        SELECT id::text AS id, user_id::text AS user_id, family_id::text AS family_id,
               expires_at, rotated_at, revoked_at
          FROM public.refresh_tokens WHERE token_hash = ${hash} FOR UPDATE`;
      const row = rows[0];
      if (!row) return { ok: false, reason: 'not_found' };
      if (row.revoked_at) return { ok: false, reason: 'revoked' };
      if (row.expires_at.getTime() <= Date.now()) return { ok: false, reason: 'expired' };

      const next = { userId: row.user_id, familyId: row.family_id, parentId: row.id, ...meta };
      if (!row.rotated_at) {
        const child = await this.mint(tx, next);
        await tx.refresh_tokens.update({
          where: { id: row.id },
          data: { rotated_at: new Date(), replaced_by_id: child.id },
        });
        return { ok: true, refresh: child, kind: 'rotated' };
      }

      if (Date.now() - row.rotated_at.getTime() <= this.graceSeconds * 1000) {
        // D7: a concurrent/retried refresh inside the grace window gets a sibling, not a logout
        return { ok: true, refresh: await this.mint(tx, next), kind: 'sibling' };
      }

      await this.revokeFamily(row.family_id, 'reuse_detected', tx);
      reusedFamily = row.family_id;
      return { ok: false, reason: 'reuse_detected' };
    });
    if (reusedFamily) {
      this.logger.warn(JSON.stringify({ event: 'refresh.reuse_detected', familyId: reusedFamily }));
    }
    return result;
  }

  /**
   * `opts.userId` scopes the revoke to that user's family (admin revoke: a foreign family → 0);
   * `opts.unexpiredOnly` ignores already-expired tokens (a dead family → 0).
   */
  async revokeFamily(
    familyId: string,
    reason: string,
    db: Db = this.prisma,
    opts: { userId?: string; unexpiredOnly?: boolean } = {},
  ): Promise<number> {
    const r = await db.refresh_tokens.updateMany({
      where: {
        family_id: familyId,
        revoked_at: null,
        ...(opts.userId ? { user_id: opts.userId } : {}),
        ...(opts.unexpiredOnly ? { expires_at: { gt: new Date() } } : {}),
      },
      data: { revoked_at: new Date(), revoked_reason: reason },
    });
    return r.count;
  }

  /** For admin role/active/reset/delete changes and password changes. */
  async revokeAllForUser(userId: string, reason: string, db: Db = this.prisma): Promise<number> {
    const r = await db.refresh_tokens.updateMany({
      where: { user_id: userId, revoked_at: null },
      data: { revoked_at: new Date(), revoked_reason: reason },
    });
    return r.count;
  }

  async findFamilyByToken(raw: string): Promise<string | null> {
    const row = await this.prisma.refresh_tokens.findUnique({
      where: { token_hash: TokenService.hashRefresh(raw) },
      select: { family_id: true },
    });
    return row?.family_id ?? null;
  }

  /** A session is live while its family has at least one unrevoked, unexpired token. */
  async isFamilyLive(familyId: string): Promise<boolean> {
    const n = await this.prisma.refresh_tokens.count({
      where: { family_id: familyId, revoked_at: null, expires_at: { gt: new Date() } },
    });
    return n > 0;
  }
}
