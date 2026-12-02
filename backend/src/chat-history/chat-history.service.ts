import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { phoneDigitVariants } from '../common/sql/member-search';
import { answerModeSchema, parseStructured } from '../chat-sessions/structured.schema';
import { notFound } from '../persons/validation';
import { PrismaService } from '../prisma/prisma.service';

export const STATS_DAYS = [7, 30, 90] as const;
export type StatsDays = (typeof STATS_DAYS)[number];

const TZ = 'Asia/Ho_Chi_Minh';
const QUESTION_PREVIEW = 200;

export interface MemberRow {
  userId: string;
  fullName: string | null;
  phone: string | null;
  sessionCount: number;
  lastChatAt: Date;
}

/**
 * Every `role:"user"` message of every session with its parsed timestamp and the local
 * (Asia/Ho_Chi_Minh) time. Non-array `messages`, non-object elements and missing/invalid
 * timestamps are skipped instead of failing the cast.
 */
const QUESTIONS = Prisma.sql`
  SELECT x.session_id, x.user_id, x.content, x.ts, x.ts AT TIME ZONE ${TZ} AS local_ts,
         (x.ts AT TIME ZONE ${TZ})::date AS local_date
    FROM (
      SELECT s.id AS session_id, s.user_id, m.elem->>'content' AS content,
             CASE WHEN pg_input_is_valid(m.elem->>'timestamp', 'timestamptz')
                  THEN (m.elem->>'timestamp')::timestamptz END AS ts
        FROM public.chat_sessions s
       CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(s.messages) = 'array' THEN s.messages ELSE '[]'::jsonb END) AS m(elem)
       WHERE jsonb_typeof(m.elem) = 'object' AND m.elem->>'role' = 'user'
    ) x
   WHERE x.ts IS NOT NULL AND isfinite(x.ts)`;

/** 'YYYY-MM-DD' shifted by `n` calendar days. */
const addDays = (date: string, n: number): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** Admin-only read/delete over every member's `chat_sessions` + AI usage stats. */
@Injectable()
export class ChatHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  /** Name (accent/case-insensitive) OR phone digits (0xxx also matches stored +84xxx). */
  private memberFilter(search: string): Prisma.Sql {
    const term = search.trim();
    if (!term) return Prisma.empty;
    const conds: Prisma.Sql[] = [
      Prisma.sql`(public.f_name_search_norm(${term}) <> ''
        AND public.f_name_search_norm(p.full_name) LIKE '%' || public.f_name_search_norm(${term}) || '%')`,
    ];
    const digits = term.replace(/\D/g, '');
    if (digits) {
      for (const v of phoneDigitVariants(digits)) {
        conds.push(
          Prisma.sql`regexp_replace(COALESCE(p.phone_number, u.phone, ''), '[^0-9]', '', 'g') LIKE ${`%${v}%`}`,
        );
      }
    }
    return Prisma.sql`WHERE (${Prisma.join(conds, ' OR ')})`;
  }

  private memberRows(where: Prisma.Sql, offset: number, limit: number) {
    return this.prisma.$queryRaw<MemberRow[]>`
      SELECT s.user_id AS "userId", p.full_name AS "fullName",
             COALESCE(p.phone_number, u.phone) AS phone,
             count(*)::int AS "sessionCount", max(s.updated_at) AS "lastChatAt"
        FROM public.chat_sessions s
        JOIN public.users u ON u.id = s.user_id
        LEFT JOIN public.profiles p ON p.id = s.user_id
        ${where}
       GROUP BY s.user_id, p.full_name, p.phone_number, u.phone
       ORDER BY max(s.updated_at) DESC, s.user_id
      OFFSET ${offset} LIMIT ${limit}`;
  }

  async members(search: string, offset: number, limit: number) {
    const where = this.memberFilter(search);
    const [items, [{ total }]] = await Promise.all([
      this.memberRows(where, offset, limit),
      this.prisma.$queryRaw<{ total: number }[]>`
        SELECT count(DISTINCT s.user_id)::int AS total
          FROM public.chat_sessions s
          JOIN public.users u ON u.id = s.user_id
          LEFT JOIN public.profiles p ON p.id = s.user_id
          ${where}`,
    ]);
    const next = offset + items.length;
    return { items, total, nextOffset: next < total ? next : null };
  }

  async memberSessions(userId: string) {
    const [member] = await this.memberRows(Prisma.sql`WHERE s.user_id = ${userId}::uuid`, 0, 1);
    if (!member) notFound('Member not found');
    const sessions = await this.prisma.$queryRaw<
      { id: string; title: string | null; messageCount: number; createdAt: Date; updatedAt: Date }[]
    >`
      SELECT id, title,
             (CASE WHEN jsonb_typeof(messages) = 'array' THEN jsonb_array_length(messages) ELSE 0 END)::int
               AS "messageCount",
             created_at AS "createdAt", updated_at AS "updatedAt"
        FROM public.chat_sessions
       WHERE user_id = ${userId}::uuid
       ORDER BY updated_at DESC, id`;
    return { member, sessions };
  }

  async session(id: string) {
    const row = await this.prisma.chat_sessions.findUnique({
      where: { id },
      select: {
        id: true,
        title: true,
        messages: true,
        created_at: true,
        updated_at: true,
        user_id: true,
        users: { select: { phone: true, profiles: { select: { full_name: true, phone_number: true } } } },
      },
    });
    if (!row) notFound('Session not found');
    const raw = Array.isArray(row.messages) ? row.messages : [];
    const messages = raw
      .filter((m): m is Prisma.JsonObject => !!m && typeof m === 'object' && !Array.isArray(m))
      .map((m) => {
        // Owner writes accept any element shape: normalise so the admin viewer can always render.
        const role = m.role === 'user' ? ('user' as const) : ('assistant' as const);
        const mode = answerModeSchema.safeParse(m.mode);
        // `structured` is passed through only if it still re-parses with the shared contract.
        const structured = role === 'assistant' ? parseStructured(m.structured) : null;
        return {
          role,
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
          timestamp:
            typeof m.timestamp === 'string' && !Number.isNaN(Date.parse(m.timestamp)) ? m.timestamp : null,
          ...(mode.success ? { mode: mode.data } : {}),
          ...(structured ? { structured } : {}),
        };
      });
    const profile = row.users.profiles;
    return {
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messages,
      owner: {
        userId: row.user_id,
        fullName: profile?.full_name ?? null,
        phone: profile?.phone_number ?? row.users.phone ?? null,
      },
    };
  }

  async remove(id: string): Promise<void> {
    const r = await this.prisma.chat_sessions.deleteMany({ where: { id } });
    if (r.count === 0) notFound('Session not found');
  }

  async stats(days: StatsDays) {
    const [{ today }] = await this.prisma.$queryRaw<{ today: string }[]>`
      SELECT to_char((now() AT TIME ZONE ${TZ})::date, 'YYYY-MM-DD') AS today`;
    const to = today;
    const from = addDays(to, -(days - 1));
    const prevTo = addDays(from, -1);
    const prevFrom = addDays(from, -days);
    const a7From = addDays(to, -6);
    const p7To = addDays(a7From, -1);
    const p7From = addDays(a7From, -7);

    const [[k], daily, hourly, top, recent] = await Promise.all([
      this.prisma.$queryRaw<Record<string, number>[]>`
        WITH q AS (${QUESTIONS})
        SELECT
          (SELECT count(*)::int FROM public.chat_sessions
            WHERE (updated_at AT TIME ZONE ${TZ})::date BETWEEN ${from}::date AND ${to}::date) AS sessions,
          (SELECT count(*)::int FROM public.chat_sessions
            WHERE (updated_at AT TIME ZONE ${TZ})::date BETWEEN ${prevFrom}::date AND ${prevTo}::date)
            AS sessions_prev,
          (SELECT count(*)::int FROM q WHERE local_date BETWEEN ${from}::date AND ${to}::date) AS questions,
          (SELECT count(*)::int FROM q WHERE local_date BETWEEN ${prevFrom}::date AND ${prevTo}::date)
            AS questions_prev,
          (SELECT count(DISTINCT user_id)::int FROM public.chat_sessions) AS members_used,
          (SELECT count(*)::int FROM public.profiles WHERE is_active) AS active_accounts,
          (SELECT count(DISTINCT user_id)::int FROM q WHERE local_date BETWEEN ${a7From}::date AND ${to}::date)
            AS active7,
          (SELECT count(DISTINCT user_id)::int FROM q WHERE local_date BETWEEN ${p7From}::date AND ${p7To}::date)
            AS active7_prev`,
      this.prisma.$queryRaw<{ date: string; questions: number }[]>`
        WITH q AS (${QUESTIONS})
        SELECT to_char(g.d, 'YYYY-MM-DD') AS date, count(q.ts)::int AS questions
          FROM generate_series(${from}::date, ${to}::date, interval '1 day') AS g(d)
          LEFT JOIN q ON q.local_date = g.d::date
         GROUP BY g.d
         ORDER BY g.d`,
      this.prisma.$queryRaw<{ hour: number; questions: number }[]>`
        WITH q AS (${QUESTIONS})
        SELECT h.hour, count(q.ts)::int AS questions
          FROM generate_series(0, 23) AS h(hour)
          LEFT JOIN q ON q.local_date BETWEEN ${from}::date AND ${to}::date
                     AND extract(hour FROM q.local_ts)::int = h.hour
         GROUP BY h.hour
         ORDER BY h.hour`,
      this.prisma.$queryRaw<
        {
          userId: string;
          fullName: string | null;
          phone: string | null;
          questions: number;
          sessions: number;
          lastChatAt: Date;
        }[]
      >`
        WITH q AS (${QUESTIONS}),
             t AS (SELECT user_id, count(*)::int AS questions FROM q
                    WHERE local_date BETWEEN ${from}::date AND ${to}::date GROUP BY user_id)
        SELECT t.user_id AS "userId", p.full_name AS "fullName",
               COALESCE(p.phone_number, u.phone) AS phone, t.questions,
               a.sessions, a.last_chat_at AS "lastChatAt"
          FROM t
          JOIN public.users u ON u.id = t.user_id
          LEFT JOIN public.profiles p ON p.id = t.user_id
          JOIN LATERAL (SELECT count(*)::int AS sessions, max(updated_at) AS last_chat_at
                          FROM public.chat_sessions s WHERE s.user_id = t.user_id) a ON true
         ORDER BY t.questions DESC, a.last_chat_at DESC, t.user_id
         LIMIT 10`,
      this.prisma.$queryRaw<
        { sessionId: string; userId: string; fullName: string | null; question: string; at: Date }[]
      >`
        WITH q AS (${QUESTIONS})
        SELECT q.session_id AS "sessionId", q.user_id AS "userId", p.full_name AS "fullName",
               left(COALESCE(q.content, ''), ${QUESTION_PREVIEW}::int) AS question, q.ts AS at
          FROM q
          LEFT JOIN public.profiles p ON p.id = q.user_id
         WHERE q.ts <= now()
         ORDER BY q.ts DESC, q.session_id
         LIMIT 10`,
    ]);

    return {
      days,
      from,
      to,
      kpis: {
        totalSessions: { value: k.sessions, previous: k.sessions_prev },
        totalQuestions: { value: k.questions, previous: k.questions_prev },
        membersUsedAi: { value: k.members_used, activeAccounts: k.active_accounts },
        active7d: { value: k.active7, previous: k.active7_prev },
      },
      daily,
      hourly,
      top,
      recent,
    };
  }
}
