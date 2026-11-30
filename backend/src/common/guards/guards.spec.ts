import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { TokenService } from '../../auth/token.service';
import type { PrismaService } from '../../prisma/prisma.service';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { JwtAuthGuard } from './jwt-auth.guard';
import { RolesGuard } from './roles.guard';

function context(req: Record<string, unknown>, meta: Record<string, unknown> = {}) {
  const res = { clearCookie: jest.fn() };
  const handler = () => undefined;
  for (const [k, v] of Object.entries(meta)) Reflect.defineMetadata(k, v, handler);
  const ctx = {
    getType: () => 'http',
    getHandler: () => handler,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
  return { ctx, res };
}

const config = { get: () => false } as unknown as ConfigService<never, true>;
const claims = { sub: 'u1', role: 'member', pc: true, sid: 'f1', iat: 0, exp: 9e9 };

function jwtGuard(opts: { claims?: object | null; profile?: object | null; live?: boolean }) {
  const tokens = {
    verifyAccess: jest.fn().mockReturnValue(opts.claims ?? null),
    isFamilyLive: jest.fn().mockResolvedValue(opts.live ?? true),
  } as unknown as TokenService;
  const prisma = {
    profiles: { findUnique: jest.fn().mockResolvedValue(opts.profile ?? null) },
  } as unknown as PrismaService;
  return new JwtAuthGuard(new Reflector(), tokens, prisma, config);
}

describe('JwtAuthGuard', () => {
  it('@Public() routes pass without a token', async () => {
    const { ctx } = context({ headers: {}, cookies: {} }, { [IS_PUBLIC_KEY]: true });
    await expect(jwtGuard({}).canActivate(ctx)).resolves.toBe(true);
  });

  it('missing/invalid token -> 401 without clearing cookies (client may refresh)', async () => {
    const { ctx, res } = context({ headers: {}, cookies: { gp_at: 'bad' } });
    await expect(jwtGuard({ claims: null }).canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(res.clearCookie).not.toHaveBeenCalled();
  });

  it('inactive user -> 401 and both cookies cleared', async () => {
    const { ctx, res } = context({ headers: {}, cookies: { gp_at: 't' } });
    const g = jwtGuard({ claims, profile: { id: 'u1', role: 'member', is_active: false } });
    await expect(g.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(res.clearCookie).toHaveBeenCalledWith('gp_at', expect.any(Object));
    expect(res.clearCookie).toHaveBeenCalledWith('gp_rt', expect.any(Object));
  });

  it('revoked session family -> 401 and cookies cleared', async () => {
    const { ctx, res } = context({ headers: {}, cookies: { gp_at: 't' } });
    const g = jwtGuard({ claims, profile: { id: 'u1', role: 'member', is_active: true }, live: false });
    await expect(g.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(res.clearCookie).toHaveBeenCalledTimes(2);
  });

  it('valid session attaches req.user with the DB role', async () => {
    const req: Record<string, unknown> = { headers: {}, cookies: { gp_at: 't' } };
    const { ctx } = context(req);
    const g = jwtGuard({ claims, profile: { id: 'u1', role: 'editor', is_active: true } });
    await expect(g.canActivate(ctx)).resolves.toBe(true);
    expect(req.user).toEqual({ id: 'u1', role: 'editor', sid: 'f1', pc: true });
  });
});

describe('RolesGuard', () => {
  const guard = new RolesGuard(new Reflector());

  it('passes when no @Roles metadata', () => {
    expect(guard.canActivate(context({ user: { role: 'member' } }).ctx)).toBe(true);
  });

  it('enforces @Roles', () => {
    const meta = { [ROLES_KEY]: ['admin'] };
    expect(guard.canActivate(context({ user: { role: 'admin' } }, meta).ctx)).toBe(true);
    expect(() => guard.canActivate(context({ user: { role: 'editor' } }, meta).ctx)).toThrow(ForbiddenException);
    expect(() => guard.canActivate(context({}, meta).ctx)).toThrow(ForbiddenException);
  });
});
