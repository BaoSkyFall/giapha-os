import { Body, Controller, Get, HttpCode, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import type { Request, Response } from 'express';
import type { AuthUser } from '../common/auth-user';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { UNAUTHENTICATED_MESSAGE } from '../common/guards/jwt-auth.guard';
import {
  ACCESS_COOKIE,
  clearAuthCookies,
  getRequestIp,
  readCookie,
  REFRESH_COOKIE,
  setAuthCookies,
} from '../common/http/cookies';
import type { Env } from '../config/env';
import { type AuthResult, AuthService, type Body as Payload, type Ctx } from './auth.service';
import { TokenService } from './token.service';

@Controller('auth')
export class AuthController {
  private readonly secure: boolean;

  constructor(
    private readonly auth: AuthService,
    private readonly tokens: TokenService,
    config: ConfigService<Env, true>,
  ) {
    this.secure = config.get('COOKIE_SECURE', { infer: true });
  }

  private ctx(req: Request): Ctx {
    return { traceId: randomUUID(), ip: getRequestIp(req), userAgent: req.headers['user-agent'] };
  }

  private send(res: Response, r: AuthResult): Record<string, unknown> {
    if (r.session) {
      setAuthCookies(res, r.session, {
        secure: this.secure,
        accessTtlSeconds: this.tokens.accessTtlSeconds,
        refreshTtlDays: this.tokens.refreshTtlDays,
      });
    }
    return r.body;
  }

  @Public()
  @Post('phone/check')
  @HttpCode(200)
  async phoneCheck(@Body() body: Payload, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.send(res, await this.auth.phoneCheck(body ?? {}, this.ctx(req)));
  }

  @Public()
  @Post('phone/login')
  @HttpCode(200)
  async phoneLogin(@Body() body: Payload, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.send(res, await this.auth.phoneLogin(body ?? {}, this.ctx(req)));
  }

  @Public()
  @Post('phone/register')
  @HttpCode(200)
  async phoneRegister(@Body() body: Payload, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.send(res, await this.auth.phoneRegister(body ?? {}, this.ctx(req)));
  }

  @Public()
  @Post('otp/send')
  @HttpCode(200)
  async otpSend(@Body() body: Payload, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.send(res, await this.auth.otpSend(body ?? {}, this.ctx(req)));
  }

  @Public()
  @Post('otp/verify')
  @HttpCode(200)
  async otpVerify(@Body() body: Payload, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.send(res, await this.auth.otpVerify(body ?? {}, this.ctx(req)));
  }

  @Post('password/change')
  @HttpCode(200)
  async passwordChange(
    @CurrentUser() user: AuthUser,
    @Body() body: Payload,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.send(res, await this.auth.passwordChange(user, body ?? {}, this.ctx(req)));
  }

  @Public()
  @Post('password/reset')
  @HttpCode(200)
  async passwordReset(@Body() body: Payload, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.send(res, await this.auth.passwordReset(body ?? {}, this.ctx(req)));
  }

  @Post('profile/complete')
  @HttpCode(200)
  async completeProfile(
    @CurrentUser() user: AuthUser,
    @Body() body: Payload,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { result, profile } = await this.auth.completeProfile(user, body ?? {}, this.ctx(req));
    // pc flips to true: re-issue gp_at for the same session so the proxy stops redirecting
    res.cookie(ACCESS_COOKIE, this.auth.reissueAccess(profile, user.sid), {
      httpOnly: true,
      secure: this.secure,
      sameSite: 'lax',
      path: '/',
      maxAge: this.tokens.accessTtlSeconds * 1000,
    });
    return result.body;
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const session = await this.auth.refresh(readCookie(req, REFRESH_COOKIE), this.ctx(req));
    if (!session) {
      clearAuthCookies(res, this.secure);
      throw new UnauthorizedException({ error: UNAUTHENTICATED_MESSAGE });
    }
    this.send(res, { body: {}, session });
    return { ok: true, expiresAt: session.expiresAt };
  }

  @Public()
  @Post('logout')
  @HttpCode(200)
  async logout(
    @CurrentUser() user: AuthUser | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.auth.logout(readCookie(req, REFRESH_COOKIE), user?.sid);
    clearAuthCookies(res, this.secure);
    return { ok: true };
  }

  @Get('me')
  async me(@CurrentUser() user: AuthUser, @Res({ passthrough: true }) res: Response) {
    const data = await this.auth.me(user);
    if (!data) {
      clearAuthCookies(res, this.secure);
      throw new UnauthorizedException({ error: UNAUTHENTICATED_MESSAGE });
    }
    return data;
  }
}
