import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { maskPhoneNumber } from '../auth/phone';
import { LOGIN_EVENT_WRITER, type LoginEventInput, type LoginEventWriter } from './login-event-writer';
import type { AdminEventType, AuditCtx, FailureReason, LoginMethod } from './login-audit.types';

export const MAX_QUEUE = 500;
const FLUSH_INTERVAL_MS = 1000;
export const FLUSH_AT = 50;
export const BATCH_SIZE = 100;
const DESTROY_DRAIN_TIMEOUT_MS = 3000;
const UA_MAX = 512;

/**
 * Login audit (admin login history). Login events are fail-open: `success`/`failure` only push
 * onto a bounded in-memory queue (cap 500, drop oldest) that a single background writer
 * (concurrency 1) flushes every second, or right away once 50 rows are queued, in batches of 100.
 * A failed batch is dropped and counted (no retry); lost events are persisted as one
 * `audit_dropped` row on the next successful flush. A user deleted between enqueue and flush makes
 * that batch's FK fail, so it is counted as dropped too (rare, accepted).
 * Admin actions are fail-closed: `adminAction` writes inside the caller's transaction.
 */
@Injectable()
export class LoginAuditService implements OnModuleDestroy {
  private readonly logger = new Logger('login-audit');
  private queue: LoginEventInput[] = [];
  private dropped = 0;
  private inFlight: Promise<boolean> | null = null;
  private immediateScheduled = false;
  private timer: NodeJS.Timeout | null;

  constructor(@Inject(LOGIN_EVENT_WRITER) private readonly writer: LoginEventWriter) {
    this.timer = setInterval(() => void this.flush(), FLUSH_INTERVAL_MS);
    this.timer.unref?.();
  }

  success(userId: string, method: LoginMethod, familyId: string, phone: string | null, ctx: AuditCtx): void {
    this.enqueue({
      event_type: 'login_success',
      user_id: userId,
      phone_number: phone,
      method,
      family_id: familyId,
      ip: ctx.ip,
      user_agent: ctx.userAgent?.slice(0, UA_MAX) ?? null,
    });
  }

  failure(a: {
    method: LoginMethod;
    reason: FailureReason;
    phone: string;
    userId: string | null;
    ctx: AuditCtx;
  }): void {
    this.enqueue({
      event_type: 'login_failed',
      user_id: a.userId,
      phone_number: a.phone,
      method: a.method,
      failure_reason: a.reason,
      ip: a.ctx.ip,
      user_agent: a.ctx.userAgent?.slice(0, UA_MAX) ?? null,
    });
  }

  /** Admin action row, awaited inside the caller's transaction (never buffered). */
  async adminAction(
    tx: Prisma.TransactionClient,
    a: { type: AdminEventType; targetId: string; targetPhone: string | null; actorId: string; familyId?: string },
  ): Promise<void> {
    await tx.login_events.create({
      data: {
        event_type: a.type,
        user_id: a.targetId,
        phone_number: a.targetPhone,
        actor_id: a.actorId,
        family_id: a.familyId ?? null,
      },
      select: { id: true },
    });
    this.logger.log(JSON.stringify({ event: 'login_audit.admin_action', type: a.type, actorId: a.actorId, targetId: a.targetId }));
  }

  /** Flushes until the queue is empty (tests, shutdown). Stops when a failing writer empties the queue. */
  async drain(): Promise<void> {
    for (;;) {
      if (this.queue.length === 0 && this.dropped === 0 && !this.inFlight) return;
      const ok = await this.flush();
      if (!ok && this.queue.length === 0 && !this.inFlight) return;
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    let t: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      t = setTimeout(resolve, DESTROY_DRAIN_TIMEOUT_MS);
      t.unref?.();
    });
    await Promise.race([this.drain(), timeout]);
    if (t) clearTimeout(t);
  }

  private enqueue(row: LoginEventInput): void {
    if (this.queue.length >= MAX_QUEUE) {
      this.queue.shift();
      this.dropped++;
    }
    this.queue.push({ ...row, created_at: new Date() });
    if (this.queue.length >= FLUSH_AT) this.scheduleImmediate();
  }

  private scheduleImmediate(): void {
    if (this.immediateScheduled) return;
    this.immediateScheduled = true;
    setImmediate(() => {
      this.immediateScheduled = false;
      void this.flush();
    });
  }

  /** Single writer: while a batch is in flight, callers get that batch's promise. */
  private flush(): Promise<boolean> {
    if (this.inFlight) return this.inFlight;
    if (this.queue.length === 0 && this.dropped === 0) return Promise.resolve(true);
    this.inFlight = this.writeBatch().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async writeBatch(): Promise<boolean> {
    const batch = this.queue.splice(0, BATCH_SIZE);
    const droppedSnapshot = this.dropped;
    const rows: LoginEventInput[] =
      droppedSnapshot > 0
        ? [...batch, { event_type: 'audit_dropped', dropped_count: droppedSnapshot, created_at: new Date() }]
        : batch;
    try {
      await this.writer.write(rows);
    } catch (e) {
      this.dropped += batch.length;
      const first = batch.find((r) => r.phone_number)?.phone_number;
      this.logger.warn(
        JSON.stringify({
          event: 'login_audit.write_failed',
          rows: batch.length,
          code: (e as { code?: string })?.code ?? (e as Error)?.name ?? 'unknown',
          maskedPhone: first ? maskPhoneNumber(first) : null,
        }),
      );
      return false;
    }
    if (droppedSnapshot > 0) {
      this.dropped -= droppedSnapshot;
      this.logger.warn(JSON.stringify({ event: 'login_audit.dropped', count: droppedSnapshot }));
    }
    if (this.queue.length >= FLUSH_AT) this.scheduleImmediate();
    return true;
  }
}
