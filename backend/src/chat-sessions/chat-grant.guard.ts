import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { ChatGrantService, type ChatGrantClaims } from './chat-grant.service';

export type GrantRequest = Request & { chatGrant?: ChatGrantClaims };

/**
 * Route-local guard for POST /v1/internal/chat-sessions: accepts ONLY `Authorization: Bearer
 * <grant>`; cookies and access tokens are ignored. Missing / wrong / expired grant -> 401.
 * The route is @Public() so the global JwtAuthGuard does not demand a user session.
 */
@Injectable()
export class ChatGrantGuard implements CanActivate {
  constructor(private readonly grants: ChatGrantService) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<GrantRequest>();
    const h = req.headers.authorization;
    const token = h && /^Bearer\s+/i.test(h) ? h.replace(/^Bearer\s+/i, '').trim() : '';
    const claims = token ? this.grants.verify(token) : null;
    if (!claims) throw new UnauthorizedException({ error: 'Invalid chat grant' });
    req.chatGrant = claims;
    return true;
  }
}
