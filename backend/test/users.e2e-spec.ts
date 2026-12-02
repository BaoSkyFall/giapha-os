// US-006 3a: admin user management against giapha_test. Mutations only touch users created here
// (phone range +8497777xxxx), which are deleted before and after the run; fixture hashes stay intact.
import * as bcrypt from 'bcryptjs';
import { bootDomainApp, dbEnabled, type DomainApp, FX, send } from './domain-e2e.helper';

if (!dbEnabled) console.warn('[users.e2e] skipped: DATABASE_URL_TEST not set (or SKIP_DB_TESTS=1)');

const PHONE_LIKE = '+8497777%';
const EMAIL_LIKE = 'member-8497777%@otp.giapha.local';

(dbEnabled ? describe : describe.skip)('users admin e2e (3a)', () => {
  let d: DomainApp;
  let admin: string;
  let fixtureHashes: Map<string, string | null>;

  const cleanup = async () => {
    await d.prisma.$executeRawUnsafe(`DELETE FROM public.login_events WHERE phone_number LIKE '${PHONE_LIKE}'`);
    await d.prisma.$executeRawUnsafe(`DELETE FROM public.users WHERE email LIKE '${EMAIL_LIKE}'`);
    await d.prisma.$executeRawUnsafe(`DELETE FROM public.users WHERE id IN
      (SELECT id FROM public.profiles WHERE phone_number LIKE '${PHONE_LIKE}')`);
  };
  const createPhoneUser = (body: Record<string, unknown>) => send(d, 'POST', '/v1/users/phone', admin, body);
  const created = (phone: string) =>
    d.prisma.profiles.findUniqueOrThrow({ where: { phone_number: phone }, include: { users: true } });
  const liveFamilies = (userId: string) =>
    d.prisma.refresh_tokens.count({ where: { user_id: userId, revoked_at: null } });

  beforeAll(async () => {
    d = await bootDomainApp();
    await cleanup();
    admin = 'admin';
    const rows = await d.prisma.users.findMany({ select: { id: true, password_hash: true } });
    fixtureHashes = new Map(rows.map((r) => [r.id, r.password_hash]));
  });

  afterAll(async () => {
    if (!d) return;
    await cleanup();
    // no fixture password hash changed
    const rows = await d.prisma.users.findMany({ where: { id: { in: [...fixtureHashes.keys()] } } });
    for (const r of rows) expect(r.password_hash).toBe(fixtureHashes.get(r.id));
    await d.cleanupSessions();
    await d.app.close();
  });

  it('GET /v1/users lists users newest first with merged profile columns', async () => {
    const r = await send(d, 'GET', '/v1/users', admin);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    const me = r.body.find((u: { id: string }) => u.id === FX.admin);
    expect(me).toMatchObject({ email: 'admin@fixture.test', role: 'admin', is_active: true, full_name: 'Admin Fixture' });
    expect(Object.keys(me).sort()).toEqual(
      ['branch', 'created_at', 'email', 'full_name', 'generation', 'id', 'is_active', 'phone_number', 'role'].sort(),
    );
    const times = r.body.map((u: { created_at: string }) => Date.parse(u.created_at));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });

  describe('POST /v1/users/phone (admin_create_phone_user)', () => {
    it('basic mode creates an active member with the default PIN and an alias email', async () => {
      const r = await createPhoneUser({ phone_number: '0977770001' });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ success: true, id: expect.any(String) });
      const p = await created('+84977770001');
      expect(p).toMatchObject({ id: r.body.id, role: 'member', is_active: true, full_name: null, profile_completed_at: null });
      expect(p.users.email).toBe('member-84977770001@otp.giapha.local');
      expect(p.users.email_confirmed_at).not.toBeNull();
      expect(p.users.user_metadata).toEqual({ phone_number: '+84977770001', auth_method: 'phone_password' });
      expect(p.users.password_hash).toMatch(/^\$2a\$10\$/);
      expect(bcrypt.compareSync('000000', p.users.password_hash as string)).toBe(true);
    });

    it('advanced mode stores the profile and marks it completed', async () => {
      const r = await createPhoneUser({
        creation_mode: 'advanced',
        phone_number: '+84977770002',
        role: 'editor',
        is_active: 'false',
        full_name: '  Phạm Văn Mới ',
        birth_year: '1990',
        birth_month: '2',
        birth_day: '28',
        branch: 'Phái Ba',
        generation: '7',
        address: ' Hà Nội ',
      });
      expect(r.status).toBe(201);
      const p = await created('+84977770002');
      expect(p).toMatchObject({
        role: 'editor',
        is_active: false,
        full_name: 'Phạm Văn Mới',
        birth_year: 1990,
        birth_month: 2,
        birth_day: 28,
        branch: 'Phái Ba',
        generation: 7,
        address: 'Hà Nội',
      });
      expect(p.profile_completed_at).not.toBeNull();
    });

    it.each([
      [{ phone_number: '0977770009', role: 'owner' }, 'Vai trò không hợp lệ.'],
      [{}, 'Số điện thoại là bắt buộc.'],
      [{ phone_number: '12' }, 'Số điện thoại không hợp lệ.'],
      [{ phone_number: '0977770009', creation_mode: 'advanced' }, 'Họ và tên là bắt buộc ở chế độ nâng cao.'],
      [{ phone_number: '0977770009', creation_mode: 'advanced', full_name: 'A', birth_year: '1800' }, 'Năm sinh không hợp lệ (1900-2100).'],
      [
        { phone_number: '0977770009', creation_mode: 'advanced', full_name: 'A', birth_year: '1990', birth_day: '3' },
        'Cần nhập tháng nếu có ngày sinh.',
      ],
      [
        { phone_number: '0977770009', creation_mode: 'advanced', full_name: 'A', birth_year: '1990', birth_month: '2', birth_day: '30' },
        'Ngày sinh không tồn tại trong tháng đã chọn.',
      ],
      [
        { phone_number: '0977770009', creation_mode: 'advanced', full_name: 'A', birth_year: '1990', branch: 'X' },
        'Nhánh không hợp lệ.',
      ],
      [
        { phone_number: '0977770009', creation_mode: 'advanced', full_name: 'A', birth_year: '1990', branch: 'Phái Ba', generation: '16' },
        'Đời thứ không hợp lệ (1-15).',
      ],
    ])('rejects %j with "%s"', async (body, message) => {
      const r = await createPhoneUser(body);
      expect(r.status).toBe(400);
      expect(r.body.error).toBe(message);
    });

    it('duplicate phone -> 409', async () => {
      const r = await createPhoneUser({ phone_number: '0977770001' });
      expect(r.status).toBe(409);
      expect(r.body.error).toBe('So dien thoai da ton tai.');
    });
  });

  describe('role / active / reset / delete revoke the target sessions', () => {
    let target: string;
    beforeAll(async () => {
      await createPhoneUser({ phone_number: '0977770003' });
      target = (await created('+84977770003')).id;
    });

    it('PATCH role changes the role and kills existing sessions', async () => {
      const session = await d.cookieFor(target);
      expect((await send(d, 'GET', '/v1/auth/me', session)).status).toBe(200);
      const r = await send(d, 'PATCH', `/v1/users/${target}/role`, admin, { role: 'editor' });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ success: true });
      expect((await d.prisma.profiles.findUniqueOrThrow({ where: { id: target } })).role).toBe('editor');
      expect(await liveFamilies(target)).toBe(0);
      expect((await send(d, 'GET', '/v1/auth/me', session)).status).toBe(401);
      const bad = await send(d, 'PATCH', `/v1/users/${target}/role`, admin, { role: 'root' });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toBe('Vai trò không hợp lệ.');
    });

    it('PATCH active toggles is_active and kills existing sessions', async () => {
      const session = await d.cookieFor(target);
      const r = await send(d, 'PATCH', `/v1/users/${target}/active`, admin, { is_active: false });
      expect(r.status).toBe(200);
      expect((await d.prisma.profiles.findUniqueOrThrow({ where: { id: target } })).is_active).toBe(false);
      expect(await liveFamilies(target)).toBe(0);
      expect((await send(d, 'GET', '/v1/auth/me', session)).status).toBe(401);
      expect((await send(d, 'PATCH', `/v1/users/${target}/active`, admin, { is_active: true })).status).toBe(200);
      expect((await send(d, 'PATCH', `/v1/users/${target}/active`, admin, { is_active: 'yes' })).status).toBe(400);
      // admin login history: both toggles are audited with the acting admin
      const rows = await d.prisma.login_events.findMany({
        where: { user_id: target, event_type: { in: ['admin_lock', 'admin_unlock'] } },
        orderBy: { created_at: 'asc' },
      });
      expect(rows.map((r) => [r.event_type, r.actor_id])).toEqual([
        ['admin_lock', FX.admin],
        ['admin_unlock', FX.admin],
      ]);
    });

    it('PATCH active refuses self (400) and another admin (403, demote first)', async () => {
      const self = await send(d, 'PATCH', `/v1/users/${FX.admin}/active`, admin, { is_active: false });
      expect(self.status).toBe(400);
      expect(self.body.error).toBe('Không thể tự khóa tài khoản của bạn.');
      await d.prisma.profiles.update({ where: { id: target }, data: { role: 'admin' } });
      try {
        const other = await send(d, 'PATCH', `/v1/users/${target}/active`, admin, { is_active: false });
        expect(other.status).toBe(403);
        expect((await d.prisma.profiles.findUniqueOrThrow({ where: { id: target } })).is_active).toBe(true);
      } finally {
        await d.prisma.profiles.update({ where: { id: target }, data: { role: 'editor' } });
      }
    });

    it('POST reset-password sets 000000 through PasswordWriteService and revokes', async () => {
      await d.prisma.users.update({ where: { id: target }, data: { password_hash: null } });
      await d.cookieFor(target);
      const r = await send(d, 'POST', `/v1/users/${target}/reset-password`, admin);
      expect(r.status).toBe(200);
      const u = await d.prisma.users.findUniqueOrThrow({ where: { id: target } });
      expect(u.password_hash).toMatch(/^\$2a\$10\$/);
      expect(bcrypt.compareSync('000000', u.password_hash as string)).toBe(true);
      expect(await liveFamilies(target)).toBe(0);
    });

    it('self reset / self delete are refused; unknown ids -> 404', async () => {
      const self1 = await send(d, 'POST', `/v1/users/${FX.admin}/reset-password`, admin);
      expect(self1.status).toBe(400);
      expect(self1.body.error).toBe('Cannot reset your own password.');
      const self2 = await send(d, 'DELETE', `/v1/users/${FX.admin}`, admin);
      expect(self2.status).toBe(400);
      expect(self2.body.error).toBe('Cannot delete yourself.');
      const unknown = '00000000-0000-4000-8000-00000000ffff';
      expect((await send(d, 'DELETE', `/v1/users/${unknown}`, admin)).status).toBe(404);
      expect((await send(d, 'POST', `/v1/users/${unknown}/reset-password`, admin)).status).toBe(404);
      expect((await send(d, 'PATCH', `/v1/users/not-a-uuid/role`, admin, { role: 'member' })).status).toBe(400);
    });

    it('DELETE removes the user and its profile', async () => {
      const r = await send(d, 'DELETE', `/v1/users/${target}`, admin);
      expect(r.status).toBe(200);
      expect(await d.prisma.users.findUnique({ where: { id: target } })).toBeNull();
      expect(await d.prisma.profiles.findUnique({ where: { id: target } })).toBeNull();
    });
  });
});
