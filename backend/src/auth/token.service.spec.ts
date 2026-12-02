import { ConfigService } from '@nestjs/config';
import { createHmac } from 'crypto';
import type { PrismaService } from '../prisma/prisma.service';
import { TokenService } from './token.service';

const SECRET = 's'.repeat(40);
const config = {
  get: (k: string) =>
    ({ JWT_ACCESS_SECRET: SECRET, JWT_ACCESS_TTL_SECONDS: 900, REFRESH_TTL_DAYS: 30, REFRESH_REUSE_GRACE_SECONDS: 30 })[
      k
    ],
} as unknown as ConfigService<never, true>;

describe('TokenService access tokens', () => {
  const svc = new TokenService({} as PrismaService, config);
  const claims = { sub: 'u1', role: 'member' as const, pc: true, sid: 'f1' };

  it('round-trips {sub, role, pc, sid} with a 15 min expiry', () => {
    const now = Date.now();
    const t = svc.signAccess(claims, now);
    const c = svc.verifyAccess(t, now);
    expect(c).toMatchObject(claims);
    expect(c!.exp - c!.iat).toBe(900);
  });

  it('is a standard HS256 JWT (verifiable by jose in the frontend proxy)', () => {
    const [h, p, s] = svc.signAccess(claims).split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')).toBe(s);
  });

  it('rejects expired, tampered, foreign-secret and alg=none tokens', () => {
    const now = Date.now();
    const t = svc.signAccess(claims, now);
    expect(svc.verifyAccess(t, now + 901_000)).toBeNull();

    const [h, , s] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ ...claims, role: 'admin', exp: 9e9 })).toString('base64url');
    expect(svc.verifyAccess(`${h}.${forged}.${s}`)).toBeNull();

    const other = new TokenService({} as PrismaService, {
      get: (k: string) => (k === 'JWT_ACCESS_SECRET' ? 'x'.repeat(40) : 900),
    } as unknown as ConfigService<never, true>);
    expect(svc.verifyAccess(other.signAccess(claims))).toBeNull();

    const none = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    expect(svc.verifyAccess(`${none}.${t.split('.')[1]}.`)).toBeNull();
    expect(svc.verifyAccess('garbage')).toBeNull();
  });

  it('hashes refresh tokens (sha256 hex), never storing the raw value', () => {
    expect(TokenService.hashRefresh('abc')).toMatch(/^[0-9a-f]{64}$/);
    expect(TokenService.hashRefresh('abc')).not.toContain('abc');
  });
});

describe('TokenService.revokeFamily scope', () => {
  const build = () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const svc = new TokenService({ refresh_tokens: { updateMany } } as unknown as PrismaService, config);
    return { svc, updateMany };
  };

  it('without opts the where is unchanged (family, unrevoked)', async () => {
    const { svc, updateMany } = build();
    await svc.revokeFamily('f1', 'logout');
    expect(updateMany.mock.calls[0][0].where).toEqual({ family_id: 'f1', revoked_at: null });
  });

  it('{ userId } adds user_id; { unexpiredOnly } adds expires_at > now', async () => {
    const { svc, updateMany } = build();
    await svc.revokeFamily('f1', 'admin_revoke', undefined, { userId: 'u1' });
    expect(updateMany.mock.calls[0][0].where).toEqual({ family_id: 'f1', revoked_at: null, user_id: 'u1' });
    await svc.revokeFamily('f1', 'admin_revoke', undefined, { userId: 'u1', unexpiredOnly: true });
    expect(updateMany.mock.calls[1][0].where).toEqual({
      family_id: 'f1',
      revoked_at: null,
      user_id: 'u1',
      expires_at: { gt: expect.any(Date) },
    });
  });
});
