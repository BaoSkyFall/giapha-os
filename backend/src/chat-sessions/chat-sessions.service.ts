import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { z } from 'zod';
import { parse } from '../blog/blog.schemas';
import { PrismaService } from '../prisma/prisma.service';
import type { ChatGrantClaims } from './chat-grant.service';
import { ChatGrantService } from './chat-grant.service';

const NOT_FOUND = 'Session not found';
const notFound = () => new HttpException({ error: NOT_FOUND }, HttpStatus.NOT_FOUND);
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

@Injectable()
export class ChatSessionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly grants: ChatGrantService,
  ) {}

  list(userId: string) {
    return this.prisma.chat_sessions
      .findMany({
        where: { user_id: userId },
        select: { id: true, title: true, created_at: true, updated_at: true },
        orderBy: { updated_at: 'desc' },
      })
      .then((sessions) => ({ sessions }));
  }

  async get(userId: string, id: string) {
    if (!uuid.safeParse(id).success) throw notFound();
    const session = await this.prisma.chat_sessions.findFirst({
      where: { id, user_id: userId },
      select: { id: true, title: true, messages: true, scratchpad: true, created_at: true, updated_at: true },
    });
    if (!session) throw notFound();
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
   * reassignment. Atomic (no read-then-write race).
   */
  async upsert(userId: string, body: unknown, grantSessionId?: string): Promise<{ id: string }> {
    const input = parse(upsertSchema, body ?? {});
    const bodyId = input.id ?? input.session_id;
    if (grantSessionId && bodyId && bodyId !== grantSessionId) {
      throw new UnauthorizedException({ error: 'Invalid chat grant' });
    }
    const id = bodyId ?? grantSessionId ?? null;
    const messages = JSON.stringify(input.messages);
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

  /** Mint a scoped grant; a sessionId owned by someone else -> 404 (an unused id is allowed). */
  async mintGrant(userId: string, body: unknown) {
    const { sessionId } = parse(grantSchema, body ?? {});
    if (sessionId) {
      const row = await this.prisma.chat_sessions.findUnique({ where: { id: sessionId }, select: { user_id: true } });
      if (row && row.user_id !== userId) throw notFound();
    }
    return this.grants.sign({ sub: userId, sessionId });
  }

  /** Internal upsert: re-check that the grant's user still exists and is active. */
  async internalUpsert(claims: ChatGrantClaims, body: unknown) {
    const profile = await this.prisma.profiles.findUnique({ where: { id: claims.sub }, select: { is_active: true } });
    if (!profile?.is_active) throw new UnauthorizedException({ error: 'Invalid chat grant' });
    return this.upsert(claims.sub, body, claims.sessionId);
  }
}
