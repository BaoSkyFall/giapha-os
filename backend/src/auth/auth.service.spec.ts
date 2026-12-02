import { HttpException } from '@nestjs/common';
import type { profiles } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import type { LoginAuditService } from '../login-audit/login-audit.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { ProfilesService } from '../profiles/profiles.service';
import type { PasswordWriteService } from '../users/password-write.service';
import type { UsersService } from '../users/users.service';
import { AuthService, type Ctx } from './auth.service';
import type { OtpGatewayService } from './otp-gateway.service';
import type { OtpService } from './otp.service';
import { PasswordService } from './password.service';
import type { RateLimitService } from './rate-limit.service';
import type { TokenService } from './token.service';

// G-PW (plan 2.1, AC 36): no login path may write users.password_hash — spy on every users
// write the login paths perform and on PasswordWriteService.
const HASH = bcrypt.hashSync('112233', 4).replace(/^\$2b\$/, '$2a$');
const ctx: Ctx = { traceId: 't', ip: '127.0.0.1' };

const profile = (over: Partial<profiles> = {}): profiles =>
  ({
    id: 'u1',
    role: 'member',
    is_active: true,
    phone_number: '+84900000003',
    full_name: 'X',
    birth_year: 1990,
    branch: 'Phái Ba',
    generation: 3,
    ...over,
  }) as profiles;

function build(user: { password_hash: string | null; email_confirmed_at: Date | null }, prof = profile()) {
  const usersUpdate = jest.fn().mockResolvedValue({});
  const usersUpdateMany = jest.fn().mockResolvedValue({ count: 0 });
  const setPassword = jest.fn();
  const prisma = {
    users: {
      findUnique: jest.fn().mockResolvedValue(user),
      findFirst: jest.fn().mockResolvedValue({ id: prof.id, ...user }),
      update: usersUpdate,
      updateMany: usersUpdateMany,
    },
  } as unknown as PrismaService;
  const svc = new AuthService(
    prisma,
    new PasswordService(),
    { setPassword } as unknown as PasswordWriteService,
    {
      issueRefresh: jest.fn().mockResolvedValue({ token: 'rt', familyId: 'f', id: 'r', userId: prof.id }),
      signAccess: jest.fn().mockReturnValue('at'),
      accessTtlSeconds: 900,
    } as unknown as TokenService,
    { consume: jest.fn().mockResolvedValue({ allowed: true, retryAfterSeconds: 0 }) } as unknown as RateLimitService,
    {} as OtpService,
    {} as OtpGatewayService,
    {} as UsersService,
    {
      findByPhone: jest.fn().mockResolvedValue(prof),
      findById: jest.fn().mockResolvedValue(prof),
    } as unknown as ProfilesService,
    { success: jest.fn(), failure: jest.fn() } as unknown as LoginAuditService,
  );
  const assertNoHashWrite = () => {
    expect(setPassword).not.toHaveBeenCalled();
    for (const call of [...usersUpdate.mock.calls, ...usersUpdateMany.mock.calls]) {
      expect(Object.keys((call[0] as { data: object }).data)).not.toContain('password_hash');
    }
  };
  return { svc, usersUpdate, assertNoHashWrite };
}

const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as HttpException).getStatus();
  }
};

describe('AuthService login paths never write password_hash (G-PW)', () => {
  it('phone login success: session issued, only last_sign_in_at written', async () => {
    const { svc, usersUpdate, assertNoHashWrite } = build({ password_hash: HASH, email_confirmed_at: new Date() });
    const r = await svc.phoneLogin({ phoneNumber: '0900000003', password: '112233' }, ctx);
    expect(r.session?.refreshToken).toBe('rt');
    expect(r.body).not.toHaveProperty('session');
    expect(usersUpdate).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { last_sign_in_at: expect.any(Date) } });
    assertNoHashWrite();
  });

  it('phone login wrong PIN / NULL hash -> 401, nothing written', async () => {
    for (const user of [
      { password_hash: HASH, email_confirmed_at: new Date() },
      { password_hash: null, email_confirmed_at: new Date() },
    ]) {
      const { svc, usersUpdate, assertNoHashWrite } = build(user);
      expect(await status(svc.phoneLogin({ phoneNumber: '0900000003', password: '999999' }, ctx))).toBe(401);
      expect(usersUpdate).not.toHaveBeenCalled();
      assertNoHashWrite();
    }
  });

  it('inactive profile cannot phone-login', async () => {
    const { svc } = build({ password_hash: HASH, email_confirmed_at: new Date() }, profile({ is_active: false }));
    expect(await status(svc.phoneLogin({ phoneNumber: '0900000003', password: '112233' }, ctx))).toBe(401);
  });
});
