import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';

export const RELOAD_TIMEOUT_MS = 10_000;
export const BOOTSTRAP_ATTEMPTS = 5;
export const BOOTSTRAP_BASE_DELAY_MS = 2_000;

/**
 * Debounced, fire-and-forget `POST {AI_SERVICE_URL}/admin/reload` (plan 7.3).
 * notify() (re)starts a debounce of AI_RELOAD_DEBOUNCE_MS; a burst never delays the push
 * beyond AI_RELOAD_MAX_WAIT_MS after its first notify. Failures are logged as
 * `ai.reload.failed` and never surface to the caller.
 */
@Injectable()
export class ReloadNotifier implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ReloadNotifier.name);
  private timer: NodeJS.Timeout | null = null;
  private bootstrapTimer: NodeJS.Timeout | null = null;
  private firstPendingAt: number | null = null;

  constructor(private readonly config: ConfigService<Env, true>) {}

  private get enabled(): boolean {
    return (
      this.config.get('AI_RELOAD_ENABLED', { infer: true }) &&
      !!this.config.get('AI_ADMIN_API_KEY', { infer: true })
    );
  }

  notify(): void {
    if (!this.enabled) return;
    const now = Date.now();
    this.firstPendingAt ??= now;
    const debounce = this.config.get('AI_RELOAD_DEBOUNCE_MS', { infer: true });
    const maxWait = this.config.get('AI_RELOAD_MAX_WAIT_MS', { infer: true });
    const delay = Math.max(0, Math.min(debounce, this.firstPendingAt + maxWait - now));
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), delay);
    this.timer.unref?.();
  }

  private flush(): void {
    this.timer = null;
    this.firstPendingAt = null;
    void this.push('debounced');
  }

  /** One POST /admin/reload; resolves true on 2xx. Never throws. */
  async push(trigger: string): Promise<boolean> {
    const base = this.config.get('AI_SERVICE_URL', { infer: true }).replace(/\/+$/, '');
    try {
      const res = await fetch(`${base}/admin/reload`, {
        method: 'POST',
        headers: { 'X-Admin-Key': this.config.get('AI_ADMIN_API_KEY', { infer: true }) ?? '' },
        signal: AbortSignal.timeout(RELOAD_TIMEOUT_MS),
      });
      if (res.ok) return true;
      this.logger.warn(`ai.reload.failed trigger=${trigger} status=${res.status}`);
    } catch (e) {
      this.logger.warn(`ai.reload.failed trigger=${trigger} error=${(e as Error).message}`);
    }
    return false;
  }

  /** One push at startup, retried with exponential backoff; does not block bootstrap. */
  onApplicationBootstrap(): void {
    if (!this.enabled) return;
    const attempt = async (n: number): Promise<void> => {
      this.bootstrapTimer = null;
      if (await this.push('bootstrap')) return;
      if (n + 1 >= BOOTSTRAP_ATTEMPTS) return;
      this.bootstrapTimer = setTimeout(() => void attempt(n + 1), BOOTSTRAP_BASE_DELAY_MS * 2 ** n);
      this.bootstrapTimer.unref?.();
    };
    void attempt(0);
  }

  onModuleDestroy(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.bootstrapTimer) clearTimeout(this.bootstrapTimer);
    this.timer = this.bootstrapTimer = null;
    this.firstPendingAt = null;
  }
}
