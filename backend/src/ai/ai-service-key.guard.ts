import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import type { Env } from '../config/env';

export const AI_SERVICE_KEY_HEADER = 'x-ai-service-key';

/** Route-local guard for the AI data endpoints: constant-time match on X-AI-Service-Key. */
@Injectable()
export class AiServiceKeyGuard implements CanActivate {
  constructor(private readonly config: ConfigService<Env, true>) {}

  canActivate(context: ExecutionContext): boolean {
    const expected = this.config.get('AI_SNAPSHOT_SERVICE_KEY', { infer: true });
    const provided = context.switchToHttp().getRequest<Request>().headers[AI_SERVICE_KEY_HEADER];
    if (!expected || typeof provided !== 'string') throw new UnauthorizedException();
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new UnauthorizedException();
    return true;
  }
}
