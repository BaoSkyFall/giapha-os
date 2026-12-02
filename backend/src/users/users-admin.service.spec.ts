import { HttpException } from '@nestjs/common';
import type { TokenService } from '../auth/token.service';
import type { LoginAuditService } from '../login-audit/login-audit.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { PasswordWriteService } from './password-write.service';
import { UsersAdminService } from './users-admin.service';
import type { UsersService } from './users.service';

// setActive(actorId, targetId, active): no self (400), no other admin on lock (403, decided by the
// conditional update itself), unknown → 404, audit row written with the same tx.
function build(target: { role: string; phone_number: string | null } | null) {
  const tx = {
    profiles: {
      updateMany: jest.fn(({ where }: { where: { role?: { not: string } } }) =>
        Promise.resolve({ count: target && !(where.role && target.role === where.role.not) ? 1 : 0 }),
      ),
      findUnique: jest.fn().mockResolvedValue(target),
    },
  };
  const $transaction = jest.fn((fn: (t: typeof tx) => unknown) => fn(tx));
  const revokeAllForUser = jest.fn().mockResolvedValue(2);
  const adminAction = jest.fn().mockResolvedValue(undefined);
  const svc = new UsersAdminService(
    { $transaction } as unknown as PrismaService,
    {} as UsersService,
    {} as PasswordWriteService,
    { revokeAllForUser } as unknown as TokenService,
    { adminAction } as unknown as LoginAuditService,
  );
  return { svc, tx, $transaction, revokeAllForUser, adminAction };
}

const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e) {
    return (e as HttpException).getStatus();
  }
};

describe('UsersAdminService.setActive actor guard', () => {
  it('self -> 400 before any transaction', async () => {
    const { svc, $transaction } = build({ role: 'member', phone_number: '+84900000003' });
    expect(await status(svc.setActive('a1', 'a1', false))).toBe(400);
    expect(await status(svc.setActive('a1', 'a1', true))).toBe(400);
    expect($transaction).not.toHaveBeenCalled();
  });

  it('non-boolean -> 400', async () => {
    const { svc, $transaction } = build({ role: 'member', phone_number: null });
    expect(await status(svc.setActive('a1', 't1', 'yes'))).toBe(400);
    expect($transaction).not.toHaveBeenCalled();
  });

  it('locking another admin -> 403 via the count-0 re-read; nothing revoked or audited', async () => {
    const { svc, tx, revokeAllForUser, adminAction } = build({ role: 'admin', phone_number: '+84900000001' });
    const err = await svc.setActive('a1', 't1', false).catch((e: HttpException) => e);
    expect((err as HttpException).getStatus()).toBe(403);
    expect((err as HttpException).getResponse()).toEqual({
      error: 'Không thể khóa tài khoản quản trị viên khác. Hãy hạ vai trò trước.',
    });
    expect(tx.profiles.updateMany.mock.calls[0][0].where).toEqual({ id: 't1', role: { not: 'admin' } });
    expect(revokeAllForUser).not.toHaveBeenCalled();
    expect(adminAction).not.toHaveBeenCalled();
  });

  it('unknown target -> 404', async () => {
    const { svc, adminAction } = build(null);
    expect(await status(svc.setActive('a1', 't1', false))).toBe(404);
    expect(await status(svc.setActive('a1', 't1', true))).toBe(404);
    expect(adminAction).not.toHaveBeenCalled();
  });

  it('unlocking an admin is allowed (no role condition) and audited as admin_unlock', async () => {
    const { svc, tx, adminAction } = build({ role: 'admin', phone_number: '+84900000001' });
    expect(await status(svc.setActive('a1', 't1', true))).toBe(200);
    expect(tx.profiles.updateMany.mock.calls[0][0].where).toEqual({ id: 't1' });
    expect(adminAction).toHaveBeenCalledWith(tx, {
      type: 'admin_unlock',
      targetId: 't1',
      targetPhone: '+84900000001',
      actorId: 'a1',
    });
  });

  it('locking a member revokes sessions and audits admin_lock with the same tx', async () => {
    const { svc, tx, revokeAllForUser, adminAction } = build({ role: 'member', phone_number: '+84900000003' });
    expect(await status(svc.setActive('a1', 't1', false))).toBe(200);
    expect(revokeAllForUser).toHaveBeenCalledWith('t1', 'admin_set_active', tx);
    expect(adminAction).toHaveBeenCalledTimes(1);
    expect(adminAction.mock.calls[0][0]).toBe(tx);
    expect(adminAction.mock.calls[0][1]).toMatchObject({ type: 'admin_lock', actorId: 'a1', targetId: 't1' });
  });
});
