import { HttpException, HttpStatus, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { parse } from '../blog/blog.schemas';
import { PrismaService } from '../prisma/prisma.service';
import type { ChatGrantClaims } from './chat-grant.service';
import { ChatGrantService } from './chat-grant.service';
import { sanitizeElement, type StructuredDrop } from './message-element';

const NOT_FOUND = 'Session not found';
const notFound = () => new HttpException({ error: NOT_FOUND }, HttpStatus.NOT_FOUND);
const conflict = () => new HttpException({ error: 'Last turn does not match' }, HttpStatus.CONFLICT);
const uuid = z.string().uuid();

/** Body of an upsert. `session_source` is accepted for the legacy "supabase" value (and "server"). */
export const upsertSchema = z.object({
  id: uuid.optional(),
  session_id: uuid.optional(),
  messages: z.array(z.unknown()).default([]),
  scratchpad: z.record(z.unknown()).optional(),
  title: z.string().max(500).nullish(),
  session_source: z.enum(['supabase', 'server']).optional(),
});
export type UpsertInput = z.infer<typeof upsertSchema>;

export const grantSchema = z.object({ sessionId: uuid.optional() }).default({});

/** GET /chat-sessions query. Default: non-archived sessions. */
export const listQuerySchema = z.object({
  q: z.string().max(100).optional(),
  archived: z.enum(['true', 'false', '1', '0']).optional(),
});

/** PATCH /chat-sessions/:id — rename / pin / archive (at least one key; never bumps updated_at). */
export const patchSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .strict()
  .refine((b) => b.title !== undefined || b.pinned !== undefined || b.archived !== undefined, {
    message: 'at least one of title, pinned, archived is required',
  });

const appendMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().max(20000),
  timestamp: z.string().max(64).optional(),
  mode: z.unknown().optional(),
  structured: z.unknown().optional(),
});

/** POST /internal/chat-sessions/append — exactly [user, assistant]. */
export const appendSchema = z.object({
  id: uuid.optional(),
  title: z.string().max(500).optional(),
  op: z.enum(['append', 'replace_last']),
  messages: z
    .tuple([appendMessageSchema, appendMessageSchema])
    .refine(([u, a]) => u.role === 'user' && a.role === 'assistant', {
      message: 'messages must be [user, assistant]',
    }),
});

const LIST_SELECT = {
  id: true,
  title: true,
  pinned: true,
  archived: true,
  created_at: true,
  updated_at: true,
};

@Injectable()
export class ChatSessionsService {
  private readonly logger = new Logger('chat-sessions');

  constructor(
    private readonly prisma: PrismaService,
    private readonly grants: ChatGrantService,
  ) {}

  private warnDrop = (d: StructuredDrop) =>
    this.logger.warn(
      `chat-sessions structured_dropped ${JSON.stringify({ reason: d.reason, size: d.size })}`,
    );

  /** Owner's sessions: pinned first, then most recently updated. `q` is accent/case-insensitive on the title. */
  async list(userId: string, query: unknown = {}) {
    const { q, archived } = parse(listQuerySchema, query ?? {});
    const isArchived = archived === 'true' || archived === '1';
    const term = q?.trim() ?? '';
    const titleFilter = term
      ? Prisma.sql`AND public.f_name_search_norm(${term}) <> ''
          AND public.f_name_search_norm(COALESCE(title, '')) LIKE '%' ||
              replace(replace(replace(public.f_name_search_norm(${term}), '\\', '\\\\'), '%', '\\%'), '_', '\\_')
              || '%' ESCAPE '\\'`
      : Prisma.empty;
    const sessions = await this.prisma.$queryRaw<
      {
        id: string;
        title: string | null;
        pinned: boolean;
        archived: boolean;
        created_at: Date;
        updated_at: Date;
      }[]
    >`
      SELECT id::text AS id, title, pinned, archived, created_at, updated_at
        FROM public.chat_sessions
       WHERE user_id = ${userId}::uuid AND archived = ${isArchived}
             ${titleFilter}
       ORDER BY pinned DESC, updated_at DESC, id`;
    return { sessions };
  }

  async get(userId: string, id: string) {
    if (!uuid.safeParse(id).success) throw notFound();
    const session = await this.prisma.chat_sessions.findFirst({
      where: { id, user_id: userId },
      select: {
        id: true,
        title: true,
        pinned: true,
        archived: true,
        messages: true,
        scratchpad: true,
        created_at: true,
        updated_at: true,
      },
    });
    if (!session) throw notFound();
    return { session };
  }

  /** Rename / pin / archive. Does not bump updated_at. Foreign or unknown id -> 404. */
  async patch(userId: string, id: string, body: unknown) {
    if (!uuid.safeParse(id).success) throw notFound();
    const data = parse(patchSchema, body ?? {});
    const r = await this.prisma.chat_sessions.updateMany({ where: { id, user_id: userId }, data });
    if (r.count === 0) throw notFound();
    const session = await this.prisma.chat_sessions.findFirstOrThrow({
      where: { id, user_id: userId },
      select: LIST_SELECT,
    });
    return { session };
  }

  async remove(userId: string, id: string) {
    if (!uuid.safeParse(id).success) throw notFound();
    const r = await this.prisma.chat_sessions.deleteMany({ where: { id, user_id: userId } });
    if (r.count === 0) throw notFound();
    return { ok: true };
  }

  /**
   * Insert, or update the caller's own row. A client-supplied id owned by someone else matches the
   * ON CONFLICT but fails the WHERE, so nothing is written and the caller gets 404 — never a
   * reassignment. Atomic (no read-then-write race). Elements are sanitised but never rejected.
   */
  async upsert(userId: string, body: unknown, grantSessionId?: string): Promise<{ id: string }> {
    const input = parse(upsertSchema, body ?? {});
    const bodyId = input.id ?? input.session_id;
    if (grantSessionId && bodyId && bodyId !== grantSessionId) {
      throw new UnauthorizedException({ error: 'Invalid chat grant' });
    }
    const id = bodyId ?? grantSessionId ?? null;
    const messages = JSON.stringify(input.messages.map((m) => sanitizeElement(m, this.warnDrop)));
    const scratchpad = input.scratchpad === undefined ? null : JSON.stringify(input.scratchpad);
    const title = input.title ?? null;

    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO public.chat_sessions AS cs (id, user_id, title, messages, scratchpad)
      VALUES (COALESCE(${id}::uuid, gen_random_uuid()), ${userId}::uuid, ${title}::text,
              ${messages}::jsonb, COALESCE(${scratchpad}::jsonb, '{}'::jsonb))
      ON CONFLICT (id) DO UPDATE
         SET messages   = EXCLUDED.messages,
             scratchpad = COALESCE(${scratchpad}::jsonb, cs.scratchpad),
             title      = COALESCE(${title}::text, cs.title),
             updated_at = now()
       WHERE cs.user_id = EXCLUDED.user_id
      RETURNING cs.id::text AS id`;
    if (rows.length === 0) throw notFound();
    return { id: rows[0].id };
  }

  /**
   * Atomic per-turn write (fixes the full-array overwrite that erased earlier `structured`).
   * - `append`: adds [user, assistant] to the caller's row (creating it if needed).
   * - `replace_last` (regenerate): swaps only the last assistant message, and only when the last
   *   pair is [user with the same content, assistant]; otherwise 409 (the caller falls back to append).
   * Grant binding: a session-scoped grant only covers that session (mismatch -> 401).
   * Foreign id: append -> 404; replace_last -> 409 (same as a missing id).
   * An oversized / invalid `structured` is dropped (warn log); the text is always stored.
   */
  async append(userId: string, body: unknown, grantSessionId?: string): Promise<{ id: string }> {
    const input = parse(appendSchema, body ?? {});
    if (grantSessionId && input.id && input.id !== grantSessionId) {
      throw new UnauthorizedException({ error: 'Invalid chat grant' });
    }
    const id = input.id ?? grantSessionId ?? null;
    const now = new Date().toISOString();
    const [user, assistant] = input.messages.map((m) => {
      const el: Record<string, unknown> = {
        role: m.role,
        content: m.content,
        timestamp: m.timestamp && !Number.isNaN(Date.parse(m.timestamp)) ? m.timestamp : now,
      };
      if (m.mode !== undefined) el.mode = m.mode;
      if (m.structured !== undefined) el.structured = m.structured;
      return sanitizeElement(el, this.warnDrop);
    });

    if (input.op === 'append') {
      const pair = JSON.stringify([user, assistant]);
      const title = input.title ?? null;
      const rows = await this.prisma.$queryRaw<{ id: string }[]>`
        INSERT INTO public.chat_sessions AS cs (id, user_id, title, messages)
        VALUES (COALESCE(${id}::uuid, gen_random_uuid()), ${userId}::uuid, ${title}::text, ${pair}::jsonb)
        ON CONFLICT (id) DO UPDATE
           SET messages   = (CASE WHEN jsonb_typeof(cs.messages) = 'array' THEN cs.messages ELSE '[]'::jsonb END)
                            || EXCLUDED.messages,
               title      = COALESCE(cs.title, EXCLUDED.title),
               updated_at = now()
         WHERE cs.user_id = EXCLUDED.user_id
        RETURNING cs.id::text AS id`;
      if (rows.length === 0) throw notFound();
      return { id: rows[0].id };
    }

    // replace_last
    if (!id) throw conflict();
    const userContent = (user as { content: string }).content;
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE public.chat_sessions
         SET messages   = (messages - (jsonb_array_length(messages) - 1)) || jsonb_build_array(${JSON.stringify(assistant)}::jsonb),
             updated_at = now()
       WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
         AND (CASE WHEN jsonb_typeof(messages) = 'array' THEN jsonb_array_length(messages) ELSE 0 END) >= 2
         AND messages->-1->>'role' = 'assistant'
         AND messages->-2->>'role' = 'user'
         AND messages->-2->>'content' = ${userContent}
      RETURNING id::text AS id`;
    // Missing, foreign or mismatched all answer 409 (no existence oracle here). The caller's
    // 409 -> append retry then yields 404 for a foreign id, exactly as before.
    if (rows.length === 0) throw conflict();
    return { id: rows[0].id };
  }

  /** Mint a scoped grant; a sessionId owned by someone else -> 404 (an unused id is allowed). */
  async mintGrant(userId: string, body: unknown) {
    const { sessionId } = parse(grantSchema, body ?? {});
    if (sessionId) {
      const row = await this.prisma.chat_sessions.findUnique({
        where: { id: sessionId },
        select: { user_id: true },
      });
      if (row && row.user_id !== userId) throw notFound();
    }
    return this.grants.sign({ sub: userId, sessionId });
  }

  /** Re-check that the grant's user still exists and is active. */
  private async assertActive(claims: ChatGrantClaims) {
    const profile = await this.prisma.profiles.findUnique({
      where: { id: claims.sub },
      select: { is_active: true },
    });
    if (!profile?.is_active) throw new UnauthorizedException({ error: 'Invalid chat grant' });
  }

  /** Internal upsert (legacy full-array write). */
  async internalUpsert(claims: ChatGrantClaims, body: unknown) {
    await this.assertActive(claims);
    return this.upsert(claims.sub, body, claims.sessionId);
  }

  /** Internal per-turn append / replace_last. */
  async internalAppend(claims: ChatGrantClaims, body: unknown) {
    await this.assertActive(claims);
    return this.append(claims.sub, body, claims.sessionId);
  }
}
