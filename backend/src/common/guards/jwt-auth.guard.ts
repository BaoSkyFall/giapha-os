import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { TokenService } from '../../auth/token.service';
import type { Env } from '../../config/env';
import { PrismaService } from '../../prisma/prisma.service';
import { profileCompleteClaim } from '../../profiles/profiles.service';
import type { AuthUser } from '../auth-user';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { clearAuthCookies, readAccessToken } from '../http/cookies';

export const UNAUTHENTICATED_MESSAGE = 'Ban chua dang nhap.';

/**
 * Global guard (APP_GUARD). Verifies gp_at (or a Bearer header); @Public() opts out.
 * Then re-checks the profile and the session family in the DB, so a deactivated user or a
 * revoked session (logout, reuse, admin change) dies immediately: 401 + cleared cookies.
 * On @Public() routes a valid token is attached to req.user when present but never required.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly secure: boolean;

  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly prisma: PrismaService,
    config: ConfigService<Env, true>,
  ) {
    this.secure = config.get('COOKIE_SECURE', { infer: true });
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== 'http') return true;
    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const res = ctx.switchToHttp().getResponse<Response>();
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [ctx.getHandler(), ctx.getClass()]);

    const raw = readAccessToken(req);
    const claims = raw ? this.tokens.verifyAccess(raw) : null;
    if (isPublic) {
      if (claims) req.user = { id: claims.sub, role: claims.role, sid: claims.sid, pc: claims.pc };
      return true;
    }
    if (!claims) throw new UnauthorizedException({ error: UNAUTHENTICATED_MESSAGE });

    const profile = await this.prisma.profiles.findUnique({ where: { id: claims.sub } });
    const live = profile?.is_active ? await this.tokens.isFamilyLive(claims.sid) : false;
    if (!profile || !profile.is_active || !live) {
      clearAuthCookies(res, this.secure);
      throw new UnauthorizedException({ error: UNAUTHENTICATED_MESSAGE });
    }
    req.user = { id: profile.id, role: profile.role, sid: claims.sid, pc: profileCompleteClaim(profile) };
    return true;
  }
}
