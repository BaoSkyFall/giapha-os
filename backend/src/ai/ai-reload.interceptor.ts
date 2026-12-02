import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, tap } from 'rxjs';
import { NOTIFIES_AI_RELOAD_KEY } from './notifies-ai-reload.decorator';
import { ReloadNotifier } from './reload-notifier.service';

/** Global interceptor: calls ReloadNotifier.notify() after a @NotifiesAiReload() route succeeds. */
@Injectable()
export class AiReloadInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly notifier: ReloadNotifier,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const marked = this.reflector.getAllAndOverride<boolean>(NOTIFIES_AI_RELOAD_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!marked) return next.handle();
    return next.handle().pipe(tap({ complete: () => this.notifier.notify() }));
  }
}
