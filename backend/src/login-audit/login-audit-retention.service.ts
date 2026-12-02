import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export const RETENTION_DAYS = 90;
export const PURGE_BATCH = 5000;
const FIRST_RUN_MS = 60 * 1000;
const EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * 90-day retention for login_events: an in-process daily timer (first run 60 s after boot).
 * Each 5k-row batch runs in its own transaction guarded by pg_try_advisory_xact_lock, so the lock
 * is released with the transaction (no leak across pooled connections) and a concurrent purger
 * simply returns.
 */
@Injectable()
export class LoginAuditRetentionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('login-audit');
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap(): void {
    this.schedule(FIRST_RUN_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => {
      this.purgeOlderThan(RETENTION_DAYS)
        .catch((e) => this.logger.warn(JSON.stringify({ event: 'login_events.purge_failed', error: String(e) })))
        .finally(() => this.schedule(EVERY_MS));
    }, ms);
    this.timer.unref?.();
  }

  /** Deletes rows older than `days`; returns the number deleted. Stops when another purger holds the lock. */
  async purgeOlderThan(days = RETENTION_DAYS): Promise<number> {
    const started = Date.now();
    let deleted = 0;
    for (;;) {
      const n = await this.prisma.$transaction(async (tx) => {
        const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtext('login_events_purge')) AS locked`;
        if (!locked) return -1;
        return tx.$executeRaw`
          DELETE FROM public.login_events WHERE id IN (
            SELECT id FROM public.login_events
             WHERE created_at < now() - ${days}::int * interval '1 day'
             LIMIT ${PURGE_BATCH})`;
      });
      if (n < 0) break;
      deleted += n;
      if (n < PURGE_BATCH) break;
    }
    this.logger.log(JSON.stringify({ event: 'login_events.purge', deleted, durationMs: Date.now() - started }));
    return deleted;
  }
}
