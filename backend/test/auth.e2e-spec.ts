// Phase 2 auth e2e (plan 2.2–2.6; AC 8–12, 36-partial) against giapha_test (db:seed-test fixtures).
// OTP gateway runs in stub mode (accepts OTP_STUB_CODE). Accounts created here use the
// +8498888xxxx range and are deleted before and after the run.
// Skipped when DATABASE_URL_TEST is absent after loading backend/.env, or when SKIP_DB_TESTS=1.
import type { INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import * as dotenv from 'dotenv';
import * as path from 'path';
import request from 'supertest';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { UsersService } from '../src/users/users.service';

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });
const enabled = !!process.env.DATABASE_URL_TEST && process.env.SKIP_DB_TESTS !== '1';
if (!enabled) console.warn('[auth.e2e] skipped: DATABASE_URL_TEST not set (or SKIP_DB_TESTS=1)');

const STUB_CODE = '123456';
const TEST_PHONE_LIKE = '+8498888%';
const FX = {
  admin: { id: '00000000-0000-4000-8000-000000000001', phone: '0900000001', pin: '135790' },
  editor: { email: 'editor@fixture.test', pin: '246801' },
  member: { id: '00000000-0000-4000-8000-000000000003', phone: '0900000003', pin: '112233' },
  inactive: { phone: '0900000004', pin: '000000' },
  unconfirmed: { email: 'unconfirmed@fixture.test', pin: '998877' },
};

type Res = request.Response;
const setCookies = (r: Res): string[] => {
  const h = r.headers['set-cookie'] as unknown;
  return Array.isArray(h) ? (h as string[]) : h ? [String(h)] : [];
};
/** Cookie header from a response's Set-Cookie (only non-empty values). */
const jar = (r: Res): string =>
  setCookies(r)
    .map((c) => c.split(';')[0])
    .filter((kv) => !kv.endsWith('='))
    .join('; ');
const cookieValue = (r: Res, name: string) =>
  setCookies(r)
    .map((c) => c.split(';')[0])
    .find((kv) => kv.startsWith(`${name}=`))
    ?.slice(name.length + 1);
const clearsCookies = (r: Res) =>
  ['gp_at', 'gp_rt'].every((n) => setCookies(r).some((c) => c.startsWith(`${n}=;`) && /Expires=Thu, 01 Jan 1970/.test(c)));

(enabled ? describe : describe.skip)('auth e2e (giapha_test)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let users: UsersService;
  let http: () => ReturnType<typeof request>;
  let hashesBefore: Map<string, string | null>;

  const cleanup = async () => {
    await prisma.$executeRawUnsafe(`DELETE FROM public.users WHERE id IN
      (SELECT id FROM public.profiles WHERE phone_number LIKE '${TEST_PHONE_LIKE}')`);
    await prisma.$executeRawUnsafe(`DELETE FROM public.users WHERE email LIKE 'member-8498888%@otp.giapha.local'`);
    await prisma.$executeRawUnsafe(`DELETE FROM public.phone_otp_requests WHERE phone_number LIKE '${TEST_PHONE_LIKE}'`);
    await prisma.$executeRawUnsafe(`DELETE FROM public.auth_rate_limits`);
  };

  const phoneLogin = (phone: string, pin: string) =>
    http().post('/v1/auth/phone/login').send({ phoneNumber: phone, password: pin });

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
    process.env.OTP_CODE_SALT = 'giapha-test-otp-salt';
    process.env.OTP_GATEWAY_MODE = 'stub';
    process.env.OTP_STUB_CODE = STUB_CODE;
    process.env.REFRESH_REUSE_GRACE_SECONDS = '30';
    process.env.AI_RELOAD_ENABLED = 'false';
    process.env.COOKIE_SECURE = 'false';

    const { Test } = await import('@nestjs/testing');
    const { ValidationPipe } = await import('@nestjs/common');
    const { AppModule } = await import('../src/app.module');
    const { PrismaService } = await import('../src/prisma/prisma.service');
    const { UsersService } = await import('../src/users/users.service');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    users = app.get(UsersService);
    http = () => request(app.getHttpServer());

    await cleanup();
    const rows = await prisma.$queryRawUnsafe<{ id: string; h: string | null }[]>(
      `SELECT id::text AS id, password_hash AS h FROM public.users`,
    );
    hashesBefore = new Map(rows.map((r) => [r.id, r.h]));
  });

  afterAll(async () => {
    if (!app) return;
    await cleanup();
    await prisma.$executeRawUnsafe(`UPDATE public.profiles SET is_active = true WHERE id = $1::uuid`, FX.member.id);
    await prisma.$executeRawUnsafe(`DELETE FROM public.refresh_tokens`);
    await app.close();
  });

  // ---------------------------------------------------------------- AC 8: admin-role phone account
  describe('admin-role phone login (AC 8)', () => {
    it('admin-role phone account logs in with its PIN and /me returns role=admin', async () => {
      const r = await phoneLogin(FX.admin.phone, FX.admin.pin);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ ok: true, profile: { id: FX.admin.id, role: 'admin' } });
      expect(JSON.stringify(r.body)).not.toMatch(/accessToken|refreshToken/);
      const sc = setCookies(r);
      expect(sc.find((c) => c.startsWith('gp_at='))).toMatch(/HttpOnly/);
      expect(sc.find((c) => c.startsWith('gp_rt='))).toMatch(/HttpOnly/);
      expect(sc.find((c) => c.startsWith('gp_rt='))).toMatch(/SameSite=Lax/);
      const me = await http().get('/v1/auth/me').set('Cookie', jar(r));
      expect(me.status).toBe(200);
      expect(me.body.profile).toMatchObject({ id: FX.admin.id, role: 'admin' });
    });

    it('wrong admin PIN -> 401', async () => {
      expect((await phoneLogin(FX.admin.phone, '000001')).status).toBe(401);
    });
  });

  // ---------------------------------------------------------------- AC 9: phone check/login/register + me
  describe('phone check / login / register (AC 9)', () => {
    it('check reports exists/canLogin', async () => {
      const a = await http().post('/v1/auth/phone/check').send({ phoneNumber: FX.member.phone });
      expect(a.body).toMatchObject({ ok: true, exists: true, canLogin: true });
      const b = await http().post('/v1/auth/phone/check').send({ phoneNumber: FX.inactive.phone });
      expect(b.body).toMatchObject({ ok: true, exists: true, canLogin: false });
      const c = await http().post('/v1/auth/phone/check').send({ phoneNumber: '0988880099' });
      expect(c.body).toMatchObject({ ok: true, exists: false, canLogin: false });
    });

    it('member logs in with the existing $2a$ PIN, /me returns {user (user_metadata), profile}', async () => {
      const r = await phoneLogin(FX.member.phone, FX.member.pin);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ ok: true, profile: { id: FX.member.id, role: 'member' } });
      const me = await http().get('/v1/auth/me').set('Cookie', jar(r));
      expect(me.status).toBe(200);
      expect(me.body.user).toMatchObject({ id: FX.member.id, user_metadata: { phone_number: '+84900000003' } });
      expect(me.body.user).not.toHaveProperty('password_hash');
      expect(me.body.profile).toMatchObject({ id: FX.member.id, role: 'member', is_active: true });
    });

    it('wrong PIN / inactive / bad format', async () => {
      expect((await phoneLogin(FX.member.phone, '000001')).status).toBe(401);
      expect((await phoneLogin(FX.inactive.phone, FX.inactive.pin)).status).toBe(401);
      const fmt = await phoneLogin(FX.member.phone, '12345');
      expect(fmt.status).toBe(400);
      expect(fmt.body.error).toBe('Mật khẩu phải gồm đúng 6 chữ số.');
    });

    it('/me without a session -> 401', async () => {
      expect((await http().get('/v1/auth/me')).status).toBe(401);
    });

    it('register creates an active member with a $2a$ hash, then 409 on repeat', async () => {
      const r = await http().post('/v1/auth/phone/register').send({ phoneNumber: '0988880001', password: '654321' });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ ok: true, profile: { phoneNumber: '+84988880001' } });
      expect(cookieValue(r, 'gp_rt')).toBeTruthy();
      const row = await prisma.users.findUnique({
        where: { email: 'member-84988880001@otp.giapha.local' },
        include: { profiles: true },
      });
      expect(row?.password_hash?.startsWith('$2a$')).toBe(true);
      expect(row?.email_confirmed_at).toBeTruthy();
      expect(row?.profiles).toMatchObject({ role: 'member', is_active: true, phone_number: '+84988880001' });

      const again = await http().post('/v1/auth/phone/register').send({ phoneNumber: '0988880001', password: '654321' });
      expect(again.status).toBe(409);
      expect((await phoneLogin('0988880001', '654321')).status).toBe(200);
    });
  });

  // ---------------------------------------------------------------- AC 10: OTP, forgot/reset, change
  describe('OTP register, forgot/reset, change password (AC 10)', () => {
    const phone = '0988880003';

    it('OTP register: send, cooldown, wrong code, correct code creates the account', async () => {
      const send = await http().post('/v1/auth/otp/send').send({ phoneNumber: phone, purpose: 'register' });
      expect(send.status).toBe(200);
      expect(send.body).toMatchObject({ ok: true, resendAvailableIn: 30, expiresIn: 300 });
      const row = await prisma.phone_otp_requests.findFirst({ where: { phone_number: '+84988880003' } });
      expect(row?.provider_request_id).toMatch(/^stub-/);

      const again = await http().post('/v1/auth/otp/send').send({ phoneNumber: phone, purpose: 'register' });
      expect(again.status).toBe(429);

      const wrong = await http()
        .post('/v1/auth/otp/verify')
        .send({ phoneNumber: phone, code: '000000', purpose: 'register', password: '111111' });
      expect(wrong.status).toBe(400);
      expect(wrong.body).toMatchObject({ error: 'Ma OTP khong dung.', remainingAttempts: 4 });

      const ok = await http()
        .post('/v1/auth/otp/verify')
        .send({ phoneNumber: phone, code: STUB_CODE, purpose: 'register', password: '111111' });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ ok: true, profile: { phoneNumber: '+84988880003' } });
      expect(cookieValue(ok, 'gp_at')).toBeTruthy();
    });

    let resetGrant = '';
    it('forgot password: OTP verify returns a reset grant', async () => {
      const send = await http().post('/v1/auth/otp/send').send({ phoneNumber: phone, purpose: 'forgot_password' });
      expect(send.status).toBe(200);
      const v = await http()
        .post('/v1/auth/otp/verify')
        .send({ phoneNumber: phone, code: STUB_CODE, purpose: 'forgot_password' });
      expect(v.status).toBe(200);
      expect(v.body.resetGrant).toMatch(/^[0-9a-f]{48}$/);
      resetGrant = v.body.resetGrant;
    });

    it('reset consumes the grant once and sets the new PIN', async () => {
      const r = await http()
        .post('/v1/auth/password/reset')
        .send({ phoneNumber: phone, resetGrant, newPassword: '222222' });
      expect(r.status).toBe(200);
      expect(cookieValue(r, 'gp_rt')).toBeTruthy();
      const reuse = await http()
        .post('/v1/auth/password/reset')
        .send({ phoneNumber: phone, resetGrant, newPassword: '444444' });
      expect(reuse.status).toBe(401);
      expect((await phoneLogin(phone, '111111')).status).toBe(401);
      expect((await phoneLogin(phone, '222222')).status).toBe(200);
    });

    it('change password requires the current PIN', async () => {
      const login = await phoneLogin(phone, '222222');
      const cookie = jar(login);
      const bad = await http()
        .post('/v1/auth/password/change')
        .set('Cookie', cookie)
        .send({ currentPassword: '999999', newPassword: '333333' });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toBe('Mat khau hien tai khong dung.');
      const ok = await http()
        .post('/v1/auth/password/change')
        .set('Cookie', cookie)
        .send({ currentPassword: '222222', newPassword: '333333' });
      expect(ok.status).toBe(200);
      expect((await phoneLogin(phone, '333333')).status).toBe(200);
      const anon = await http().post('/v1/auth/password/change').send({ currentPassword: '1', newPassword: '2' });
      expect(anon.status).toBe(401);
    });

    it('profile/complete updates the profile and re-issues gp_at with pc=true', async () => {
      const login = await phoneLogin(phone, '333333');
      const payload = { fullName: 'Thử Nghiệm', birthYear: 1990, branch: 'Phái Ba', generation: 5 };
      const r = await http().post('/v1/auth/profile/complete').set('Cookie', jar(login)).send(payload);
      expect(r.status).toBe(200);
      const at = cookieValue(r, 'gp_at') as string;
      expect(JSON.parse(Buffer.from(at.split('.')[1], 'base64url').toString()).pc).toBe(true);
      const admin = await phoneLogin(FX.admin.phone, FX.admin.pin);
      const forbidden = await http().post('/v1/auth/profile/complete').set('Cookie', jar(admin)).send(payload);
      expect(forbidden.status).toBe(403);
    });

    it('profile/complete with deferBranch skips branch/generation and still sets pc=true', async () => {
      const login = await phoneLogin(phone, '333333');
      const missing = await http()
        .post('/v1/auth/profile/complete')
        .set('Cookie', jar(login))
        .send({ fullName: 'Bổ Sung Sau', birthYear: 1992 });
      expect(missing.status).toBe(400);

      const r = await http()
        .post('/v1/auth/profile/complete')
        .set('Cookie', jar(login))
        .send({ fullName: 'Bổ Sung Sau', birthYear: 1992, branch: 'Phái Ba', generation: 5, deferBranch: true });
      expect(r.status).toBe(200);
      const at = cookieValue(r, 'gp_at') as string;
      expect(JSON.parse(Buffer.from(at.split('.')[1], 'base64url').toString()).pc).toBe(true);
      const row = await prisma.profiles.findFirst({ where: { full_name: 'Bổ Sung Sau' } });
      expect(row?.branch).toBeNull();
      expect(row?.generation).toBeNull();
      expect(row?.profile_completed_at).not.toBeNull();
    });
  });

  // ---------------------------------------------------------------- AC 11: rate limits
  describe('rate limits (AC 11)', () => {
    it('11th phone login within 5 min -> 429', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) statuses.push((await phoneLogin('0988880002', '123123')).status);
      expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
      expect(statuses[10]).toBe(429);
    });

    it('6th OTP verify -> locked (5 wrong attempts invalidate the challenge)', async () => {
      const phone = '0988880004';
      expect((await http().post('/v1/auth/otp/send').send({ phoneNumber: phone, purpose: 'register' })).status).toBe(200);
      const verify = (code: string) =>
        http().post('/v1/auth/otp/verify').send({ phoneNumber: phone, code, purpose: 'register', password: '111111' });
      const remaining: number[] = [];
      for (let i = 0; i < 5; i++) {
        const r = await verify('000000');
        expect(r.status).toBe(400);
        remaining.push(r.body.remainingAttempts);
      }
      expect(remaining).toEqual([4, 3, 2, 1, 0]);
      const sixth = await verify(STUB_CODE); // even the right code is refused now
      expect(sixth.status).toBe(400);
      expect(sixth.body.error).toBe('Khong tim thay yeu cau OTP hop le. Vui long gui lai ma.');
      const row = await prisma.phone_otp_requests.findFirst({ where: { phone_number: '+84988880004' } });
      expect(row?.failure_reason).toBe('attempt_limit_reached');
    });
  });

  // ---------------------------------------------------------------- AC 12: sessions
  describe('refresh / logout / first user / deactivate (AC 12)', () => {
    const refresh = (rt: string) => http().post('/v1/auth/refresh').set('Cookie', `gp_rt=${rt}`);
    const login = () => phoneLogin('0988880001', '654321');

    it('rotation: each refresh returns a new gp_rt and a valid gp_at', async () => {
      const l = await login();
      const rt1 = cookieValue(l, 'gp_rt') as string;
      const r1 = await refresh(rt1);
      expect(r1.status).toBe(200);
      const rt2 = cookieValue(r1, 'gp_rt') as string;
      expect(rt2).toBeTruthy();
      expect(rt2).not.toBe(rt1);
      expect((await http().get('/v1/auth/me').set('Cookie', jar(r1))).status).toBe(200);
      expect((await refresh(rt2)).status).toBe(200);
    });

    it('parallel refresh with the same token: both succeed (row lock + sibling in grace)', async () => {
      const rt = cookieValue(await login(), 'gp_rt') as string;
      const [a, b] = await Promise.all([refresh(rt), refresh(rt)]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(cookieValue(a, 'gp_rt')).not.toBe(cookieValue(b, 'gp_rt'));
      const parent = await prisma.refresh_tokens.findFirst({
        where: { token_hash: (await import('../src/auth/token.service')).TokenService.hashRefresh(rt) },
      });
      const children = await prisma.refresh_tokens.count({ where: { parent_id: parent!.id, revoked_at: null } });
      expect(children).toBe(2);
    });

    it('replay after the grace window revokes the whole family', async () => {
      const { TokenService } = await import('../src/auth/token.service');
      const rt1 = cookieValue(await login(), 'gp_rt') as string;
      const r1 = await refresh(rt1);
      const rt2 = cookieValue(r1, 'gp_rt') as string;
      await prisma.refresh_tokens.update({
        where: { token_hash: TokenService.hashRefresh(rt1) },
        data: { rotated_at: new Date(Date.now() - 60_000) },
      });
      const replay = await refresh(rt1);
      expect(replay.status).toBe(401);
      expect(clearsCookies(replay)).toBe(true);
      expect((await refresh(rt2)).status).toBe(401);
      expect((await http().get('/v1/auth/me').set('Cookie', jar(r1))).status).toBe(401);
      const fam = await prisma.refresh_tokens.findFirst({ where: { token_hash: TokenService.hashRefresh(rt2) } });
      expect(fam?.revoked_reason).toBe('reuse_detected');
    });

    it('logout revokes the session and clears cookies', async () => {
      const l = await login();
      const out = await http().post('/v1/auth/logout').set('Cookie', jar(l));
      expect(out.status).toBe(200);
      expect(clearsCookies(out)).toBe(true);
      expect((await http().get('/v1/auth/me').set('Cookie', jar(l))).status).toBe(401);
      expect((await refresh(cookieValue(l, 'gp_rt') as string)).status).toBe(401);
    });

    it('deactivate -> session dies (401 + cleared cookies on /me and refresh)', async () => {
      const l = await phoneLogin(FX.member.phone, FX.member.pin);
      expect((await http().get('/v1/auth/me').set('Cookie', jar(l))).status).toBe(200);
      await prisma.profiles.update({ where: { id: FX.member.id }, data: { is_active: false } });
      try {
        const me = await http().get('/v1/auth/me').set('Cookie', jar(l));
        expect(me.status).toBe(401);
        expect(clearsCookies(me)).toBe(true);
        expect((await refresh(cookieValue(l, 'gp_rt') as string)).status).toBe(401);
      } finally {
        await prisma.profiles.update({ where: { id: FX.member.id }, data: { is_active: true } });
      }
    });

    it('first user ever becomes a confirmed, active admin; later users are members', async () => {
      class Rollback extends Error {}
      let seen: unknown[] = [];
      await prisma
        .$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe('TRUNCATE public.users CASCADE');
            const first = await users.createUser({ email: 'first@fixture.test', password: '101010' }, tx);
            const second = await users.createUser({ email: 'second@fixture.test', password: '202020' }, tx);
            const rows = await tx.users.findMany({
              where: { id: { in: [first.id, second.id] } },
              include: { profiles: true },
              orderBy: { email: 'asc' },
            });
            seen = rows.map((u) => ({
              email: u.email,
              confirmed: !!u.email_confirmed_at,
              role: u.profiles?.role,
              active: u.profiles?.is_active,
              hash2a: u.password_hash?.startsWith('$2a$'),
            }));
            throw new Rollback();
          },
          { timeout: 30_000 },
        )
        .catch((e) => {
          if (!(e instanceof Rollback)) throw e;
        });
      expect(seen).toEqual([
        { email: 'first@fixture.test', confirmed: true, role: 'admin', active: true, hash2a: true },
        { email: 'second@fixture.test', confirmed: false, role: 'member', active: true, hash2a: true },
      ]);
      expect(await prisma.users.count({ where: { id: FX.admin.id } })).toBe(1); // rolled back
    });
  });

  // ---------------------------------------------------------------- AC 36 (partial)
  it('no login changed any pre-existing password_hash (G-PW)', async () => {
    const rows = await prisma.$queryRawUnsafe<{ id: string; h: string | null }[]>(
      `SELECT id::text AS id, password_hash AS h FROM public.users WHERE id = ANY($1::uuid[])`,
      [...hashesBefore.keys()],
    );
    expect(rows.length).toBe(hashesBefore.size);
    for (const r of rows) expect(r.h).toBe(hashesBefore.get(r.id));
  });
});
