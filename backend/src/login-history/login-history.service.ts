import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TokenService } from '../auth/token.service';
import type { AuthUser } from '../common/auth-user';
import { phoneDigitVariants } from '../common/sql/member-search';
import { LoginAuditService } from '../login-audit/login-audit.service';
import { badRequest, notFound } from '../persons/validation';
import { PrismaService } from '../prisma/prisma.service';

const TZ = 'Asia/Ho_Chi_Minh';
const DETAIL_EVENTS = 20;

/** Name-search id cap (mutable only so the e2e can exercise `truncated` without seeding 200 names). */
export const LOGIN_HISTORY_LIMITS = { nameIds: 200 };

export const RESULT_FILTERS = ['success', 'failed', 'admin'] as const;
export type ResultFilter = (typeof RESULT_FILTERS)[number];

export interface EventsQuery {
  search: string;
  result?: ResultFilter;
  /** YYYY-MM-DD, Asia/Ho_Chi_Minh day start */
  from?: string;
  /** YYYY-MM-DD, inclusive (Asia/Ho_Chi_Minh) */
  to?: string;
  offset: number;
  limit: number;
}

export interface LoginEventRow {
  id: string;
  createdAt: Date;
  eventType: string;
  method: string | null;
  failureReason: string | null;
  droppedCount: number | null;
  ip: string | null;
  userAgent: string | null;
  phoneNumber: string | null;
  familyId: string | null;
  user: { id: string; fullName: string | null; phone: string | null } | null;
  actor: { id: string; fullName: string | null } | null;
}

export interface SessionRow {
  familyId: string;
  loginAt: Date;
  lastActiveAt: Date;
  ip: string | null;
  userAgent: string | null;
  isCurrent: boolean;
}

interface RawEvent extends Omit<LoginEventRow, 'user' | 'actor'> {
  uid: string | null;
  uname: string | null;
  uphone: string | null;
  aid: string | null;
  aname: string | null;
}

const toRow = ({ uid, uname, uphone, aid, aname, ...e }: RawEvent): LoginEventRow => ({
  ...e,
  user: uid ? { id: uid, fullName: uname, phone: uphone } : null,
  actor: aid ? { id: aid, fullName: aname } : null,
});

/**
 * Admin login history: the feed over login_events, one account's live sessions + recent events,
 * and the session actions (revoke one / revoke all). Rows without a user_id (OTP challenge or
 * rate-limit failures, account-less attempts) are resolved at read time by phone.
 * token_hash is never selected.
 */
@Injectable()
export class LoginHistoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly audit: LoginAuditService,
  ) {}

  private selectEvents(where: Prisma.Sql, offset: number, limit: number): Promise<RawEvent[]> {
    return this.prisma.$queryRaw<RawEvent[]>`
      SELECT e.id, e.created_at AS "createdAt", e.event_type AS "eventType", e.method,
             e.failure_reason AS "failureReason", e.dropped_count AS "droppedCount", e.ip,
             e.user_agent AS "userAgent", e.phone_number AS "phoneNumber", e.family_id AS "familyId",
             COALESCE(e.user_id, pp.id) AS uid, COALESCE(p.full_name, pp.full_name) AS uname,
             COALESCE(p.phone_number, pp.phone_number) AS uphone,
             e.actor_id AS aid, a.full_name AS aname
        FROM public.login_events e
        LEFT JOIN public.profiles p ON p.id = e.user_id
        -- account-less rows resolve by phone: a deleted user's rows show the current phone holder
        LEFT JOIN public.profiles pp ON e.user_id IS NULL AND pp.phone_number = e.phone_number
        LEFT JOIN public.profiles a ON a.id = e.actor_id
       ${where}
       ORDER BY e.created_at DESC, e.id DESC
      OFFSET ${offset} LIMIT ${limit}`;
  }

  async events(q: EventsQuery): Promise<{ items: LoginEventRow[]; nextOffset: number | null; truncated: boolean }> {
    const conds: Prisma.Sql[] = [];
    let truncated = false;

    const term = q.search.trim();
    if (term) {
      const digits = term.replace(/\D/g, '');
      const hasLetters = /\p{L}/u.test(term);
      if (!hasLetters && digits.length < 3) badRequest('Từ khóa tìm kiếm quá ngắn.');
      const branches: Prisma.Sql[] = [];
      if (digits.length >= 3) {
        for (const v of phoneDigitVariants(digits)) branches.push(Prisma.sql`e.phone_number LIKE ${`%${v}%`}`);
      }
      if (hasLetters) {
        const cap = LOGIN_HISTORY_LIMITS.nameIds;
        const found = await this.prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM public.profiles
           WHERE public.f_name_search_norm(${term}) <> ''
             AND public.f_name_search_norm(full_name) LIKE '%' || public.f_name_search_norm(${term}) || '%'
           ORDER BY id
           LIMIT ${cap + 1}`;
        if (found.length > cap) truncated = true;
        const ids = found.slice(0, cap).map((r) => r.id);
        if (ids.length > 0) {
          branches.push(Prisma.sql`e.user_id = ANY(${ids}::uuid[])`);
          branches.push(Prisma.sql`(e.user_id IS NULL AND e.phone_number IN
            (SELECT phone_number FROM public.profiles WHERE id = ANY(${ids}::uuid[])))`);
        }
      }
      if (branches.length === 0) return { items: [], nextOffset: null, truncated };
      conds.push(Prisma.sql`(${Prisma.join(branches, ' OR ')})`);
    }

    if (q.result === 'success') conds.push(Prisma.sql`e.event_type = 'login_success'`);
    else if (q.result === 'failed') conds.push(Prisma.sql`e.event_type = 'login_failed'`);
    else if (q.result === 'admin') conds.push(Prisma.sql`e.event_type IN ('admin_revoke_session', 'admin_revoke_all', 'admin_lock', 'admin_unlock')`);

    if (q.from) conds.push(Prisma.sql`e.created_at >= (${q.from}::date::timestamp AT TIME ZONE ${TZ})`);
    if (q.to) conds.push(Prisma.sql`e.created_at < ((${q.to}::date + 1)::timestamp AT TIME ZONE ${TZ})`);

    const where = conds.length ? Prisma.sql`WHERE ${Prisma.join(conds, ' AND ')}` : Prisma.empty;
    const rows = await this.selectEvents(where, q.offset, q.limit + 1);
    const hasMore = rows.length > q.limit;
    return {
      items: rows.slice(0, q.limit).map(toRow),
      nextOffset: hasMore ? q.offset + q.limit : null,
      truncated,
    };
  }

  async detail(userId: string, caller: AuthUser) {
    const p = await this.prisma.profiles.findUnique({
      where: { id: userId },
      select: {
        id: true,
        full_name: true,
        phone_number: true,
        role: true,
        is_active: true,
        users: { select: { last_sign_in_at: true } },
      },
    });
    if (!p) notFound('User not found.');

    const sessions = await this.prisma.$queryRaw<Omit<SessionRow, 'isCurrent'>[]>`
      SELECT family_id AS "familyId", min(created_at) AS "loginAt", max(created_at) AS "lastActiveAt",
             (array_agg(ip ORDER BY created_at DESC))[1] AS ip,
             (array_agg(user_agent ORDER BY created_at DESC))[1] AS "userAgent"
        FROM public.refresh_tokens
       WHERE user_id = ${userId}::uuid
       GROUP BY family_id
      HAVING bool_or(revoked_at IS NULL AND expires_at > now())
       ORDER BY max(created_at) DESC`;

    const events = await this.selectEvents(
      Prisma.sql`WHERE (e.user_id = ${userId}::uuid OR (e.user_id IS NULL AND e.phone_number = ${p.phone_number}))`,
      0,
      DETAIL_EVENTS,
    );

    return {
      user: {
        id: p.id,
        fullName: p.full_name,
        phone: p.phone_number,
        role: p.role,
        isActive: p.is_active,
        lastSignInAt: p.users.last_sign_in_at,
      },
      sessions: sessions.map((s): SessionRow => ({ ...s, isCurrent: s.familyId === caller.sid })),
      events: events.map(toRow),
    };
  }

  /** Revokes one live family of `userId`; a foreign, unknown, revoked or expired family → 404, no audit row. */
  async revokeSession(caller: AuthUser, userId: string, familyId: string) {
    const revoked = await this.prisma.$transaction(async (tx) => {
      const n = await this.tokens.revokeFamily(familyId, 'admin_revoke', tx, { userId, unexpiredOnly: true });
      if (n === 0) notFound('Session not found.');
      const target = await tx.profiles.findUnique({ where: { id: userId }, select: { phone_number: true } });
      await this.audit.adminAction(tx, {
        type: 'admin_revoke_session',
        targetId: userId,
        targetPhone: target?.phone_number ?? null,
        actorId: caller.id,
        familyId,
      });
      return n;
    });
    return { revoked, isSelf: familyId === caller.sid };
  }

  /** Revokes every family of an existing user; audited even when nothing was live. */
  async revokeAll(caller: AuthUser, userId: string) {
    const revoked = await this.prisma.$transaction(async (tx) => {
      const target = await tx.profiles.findUnique({ where: { id: userId }, select: { phone_number: true } });
      if (!target) notFound('User not found.');
      const n = await this.tokens.revokeAllForUser(userId, 'admin_revoke_all', tx);
      await this.audit.adminAction(tx, {
        type: 'admin_revoke_all',
        targetId: userId,
        targetPhone: target.phone_number,
        actorId: caller.id,
      });
      return n;
    });
    return { revoked, isSelf: userId === caller.id };
  }
}
