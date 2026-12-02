// Admin login history, login audit e2e (spec AC 1–5, 7) against giapha_test (db:seed-test fixtures).
// OTP gateway in stub mode. Accounts created here use the +8498887xxxx range and are deleted, with
// their login_events and rate-limit rows, before and after the run.
import type { INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import * as dotenv from 'dotenv';
import * as path from 'path';
import request from 'supertest';
import type { LoginAuditService } from '../src/login-audit/login-audit.service';
import type { PrismaService } from '../src/prisma/prisma.service';

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });
const enabled = !!process.env.DATABASE_URL_TEST && process.env.SKIP_DB_TESTS !== '1';
if (!enabled) console.warn('[login-audit.e2e] skipped: DATABASE_URL_TEST not set (or SKIP_DB_TESTS=1)');

const STUB_CODE = '123456';
const RANGE = '+8498887%';
const MEMBER = { id: '00000000-0000-4000-8000-000000000003', phone: '0900000003', e164: '+84900000003', pin: '112233' };
const INACTIVE = { phone: '0900000004', e164: '+84900000004' };

type Res = request.Response;
const setCookies = (r: Res): string[] => {
  const h = r.headers['set-cookie'] as unknown;
  return Array.isArray(h) ? (h as string[]) : h ? [String(h)] : [];
};
const cookieValue = (r: Res, name: string) =>
  setCookies(r)
    .map((c) => c.split(';')[0])
    .find((kv) => kv.startsWith(`${name}=`))
    ?.slice(name.length + 1);
const sidOf = (r: Res): string | undefined => {
  const at = cookieValue(r, 'gp_at');
  return at ? (JSON.parse(Buffer.from(at.split('.')[1], 'base64url').toString()) as { sid: string }).sid : undefined;
};

interface Booted {
  app: INestApplication;
  prisma: PrismaService;
  audit: LoginAuditService;
  http: () => ReturnType<typeof request>;
}

async function boot(writer?: { write: () => Promise<void> }): Promise<Booted> {
  const { Test } = await import('@nestjs/testing');
  const { AppModule } = await import('../src/app.module');
  const { PrismaService } = await import('../src/prisma/prisma.service');
  const { LoginAuditService } = await import('../src/login-audit/login-audit.service');
  const { LOGIN_EVENT_WRITER } = await import('../src/login-audit/login-event-writer');
  let builder = Test.createTestingModule({ imports: [AppModule] });
  if (writer) builder = builder.overrideProvider(LOGIN_EVENT_WRITER).useValue(writer);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication({ logger: ['error'] });
  app.setGlobalPrefix('v1');
  app.use(cookieParser());
  await app.init();
  return { app, prisma: app.get(PrismaService), audit: app.get(LoginAuditService), http: () => request(app.getHttpServer()) };
}

(enabled ? describe : describe.skip)('login audit e2e (giapha_test)', () => {
  let b: Booted;
  let startedAt: Date;
  const http = () => b.http();

  const cleanup = async () => {
    const p = b.prisma;
    await p.$executeRawUnsafe(`DELETE FROM public.users WHERE id IN
      (SELECT id FROM public.profiles WHERE phone_number LIKE '${RANGE}')`);
    await p.$executeRawUnsafe(`DELETE FROM public.users WHERE email LIKE 'member-8498887%@otp.giapha.local'`);
    await p.$executeRawUnsafe(`DELETE FROM public.phone_otp_requests WHERE phone_number LIKE '${RANGE}'`);
    await p.$executeRawUnsafe(`DELETE FROM public.auth_rate_limits WHERE key LIKE '%+8498887%'
      OR key LIKE '%${MEMBER.e164}%' OR key LIKE '%${INACTIVE.e164}%'`);
    await p.login_events.deleteMany({
      where: {
        OR: [
          { phone_number: { startsWith: '+8498887' } },
          { phone_number: { in: [MEMBER.e164, INACTIVE.e164] }, created_at: { gte: startedAt } },
        ],
      },
    });
  };

  /** Events for a phone written by this suite, oldest first, after flushing the buffer. */
  const eventsFor = async (e164: string) => {
    await b.audit.drain();
    return b.prisma.login_events.findMany({
      where: { phone_number: e164, created_at: { gte: startedAt } },
      orderBy: { created_at: 'asc' },
    });
  };

  const phoneLogin = (phone: string, pin: string) =>
    http().post('/v1/auth/phone/login').set('User-Agent', 'audit-e2e/1.0').send({ phoneNumber: phone, password: pin });

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
    process.env.OTP_CODE_SALT = process.env.OTP_CODE_SALT || 'giapha-test-otp-salt';
    process.env.OTP_GATEWAY_MODE = 'stub';
    process.env.OTP_STUB_CODE = STUB_CODE;
    process.env.AI_RELOAD_ENABLED = 'false';
    process.env.COOKIE_SECURE = 'false';
    process.env.MEDIA_DRIVER = 'fake';
    b = await boot();
    startedAt = new Date(Date.now() - 1000);
    await cleanup();
  });

  afterAll(async () => {
    if (!b) return;
    await b.audit.drain();
    await cleanup();
    // member sessions minted by this suite's logins
    await b.prisma.refresh_tokens.deleteMany({ where: { user_id: MEMBER.id, created_at: { gte: startedAt } } });
    await b.app.close();
  });

  describe('AC 1: one login_success per method, family_id = the session cookie sid', () => {
    it('password', async () => {
      const r = await phoneLogin(MEMBER.phone, MEMBER.pin);
      expect(r.status).toBe(200);
      const sid = sidOf(r);
      const rows = (await eventsFor(MEMBER.e164)).filter((e) => e.family_id === sid);
      expect(rows).toEqual([
        expect.objectContaining({
          event_type: 'login_success',
          method: 'password',
          user_id: MEMBER.id,
          failure_reason: null,
          user_agent: 'audit-e2e/1.0',
          ip: expect.any(String),
        }),
      ]);
    });

    it('register', async () => {
      const r = await http().post('/v1/auth/phone/register').send({ phoneNumber: '0988870001', password: '111111' });
      expect(r.status).toBe(200);
      expect(await eventsFor('+84988870001')).toEqual([
        expect.objectContaining({ event_type: 'login_success', method: 'register', user_id: r.body.profile.id, family_id: sidOf(r) }),
      ]);
    });

    it('OTP register, then forgot-password reset', async () => {
      const phone = '0988870002';
      const e164 = '+84988870002';
      expect((await http().post('/v1/auth/otp/send').send({ phoneNumber: phone, purpose: 'register' })).status).toBe(200);
      const v = await http()
        .post('/v1/auth/otp/verify')
        .send({ phoneNumber: phone, code: STUB_CODE, purpose: 'register', password: '111111' });
      expect(v.status).toBe(200);

      expect((await http().post('/v1/auth/otp/send').send({ phoneNumber: phone, purpose: 'forgot_password' })).status).toBe(200);
      const g = await http().post('/v1/auth/otp/verify').send({ phoneNumber: phone, code: STUB_CODE, purpose: 'forgot_password' });
      expect(g.status).toBe(200);
      const r = await http()
        .post('/v1/auth/password/reset')
        .send({ phoneNumber: phone, resetGrant: g.body.resetGrant, newPassword: '222222' });
      expect(r.status).toBe(200);

      const rows = await eventsFor(e164);
      expect(rows.map((e) => [e.event_type, e.method, e.family_id])).toEqual([
        ['login_success', 'otp', sidOf(v)],
        ['login_success', 'password_reset', sidOf(r)],
      ]);
      expect(rows.every((e) => e.user_id === v.body.profile.id)).toBe(true);
    });
  });

  it('AC 2: wrong password -> login_failed wrong_password with the account id', async () => {
    const r = await phoneLogin(MEMBER.phone, '999999');
    expect(r.status).toBe(401);
    const rows = (await eventsFor(MEMBER.e164)).filter((e) => e.event_type === 'login_failed');
    expect(rows).toEqual([
      expect.objectContaining({ method: 'password', failure_reason: 'wrong_password', user_id: MEMBER.id }),
    ]);
  });

  it('AC 3: wrong and expired OTP', async () => {
    const phone = '0988870003';
    const e164 = '+84988870003';
    expect((await http().post('/v1/auth/otp/send').send({ phoneNumber: phone, purpose: 'register' })).status).toBe(200);
    const wrong = await http()
      .post('/v1/auth/otp/verify')
      .send({ phoneNumber: phone, code: '000000', purpose: 'register', password: '111111' });
    expect(wrong.status).toBe(400);
    await b.prisma.phone_otp_requests.updateMany({
      where: { phone_number: e164, verified_at: null, invalidated_at: null },
      data: { expires_at: new Date(Date.now() - 60_000) },
    });
    const expired = await http()
      .post('/v1/auth/otp/verify')
      .send({ phoneNumber: phone, code: STUB_CODE, purpose: 'register', password: '111111' });
    expect(expired.status).toBe(400);
    const rows = await eventsFor(e164);
    expect(rows.map((e) => [e.event_type, e.method, e.failure_reason, e.user_id])).toEqual([
      ['login_failed', 'otp', 'otp_invalid', null],
      ['login_failed', 'otp', 'otp_expired', null],
    ]);
  });

  it('AC 4: unknown phone -> account_not_found, normalized phone, user_id NULL', async () => {
    const r = await phoneLogin('0988879999', '123456');
    expect(r.status).toBe(401);
    expect(await eventsFor('+84988879999')).toEqual([
      expect.objectContaining({ event_type: 'login_failed', failure_reason: 'account_not_found', user_id: null, method: 'password' }),
    ]);
  });

  it('AC 5: 11th login in 5 min -> rate_limited; inactive account -> account_inactive', async () => {
    const phone = '0988870099';
    for (let i = 0; i < 10; i++) expect((await phoneLogin(phone, '123456')).status).toBe(401);
    expect((await phoneLogin(phone, '123456')).status).toBe(429);
    const rows = await eventsFor('+84988870099');
    expect(rows.filter((e) => e.failure_reason === 'account_not_found')).toHaveLength(10);
    expect(rows.filter((e) => e.failure_reason === 'rate_limited')).toEqual([
      expect.objectContaining({ user_id: null, method: 'password' }),
    ]);

    expect((await phoneLogin(INACTIVE.phone, '000000')).status).toBe(401);
    const inactive = await eventsFor(INACTIVE.e164);
    expect(inactive).toEqual([expect.objectContaining({ failure_reason: 'account_inactive', user_id: expect.any(String) })]);
  });

  it('AC 7: with a writer that always fails, login outcomes are unchanged', async () => {
    const before = {
      ok: await phoneLogin(MEMBER.phone, MEMBER.pin),
      bad: await phoneLogin(MEMBER.phone, '999999'),
    };
    await b.prisma.$executeRawUnsafe(`DELETE FROM public.auth_rate_limits WHERE key LIKE '%${MEMBER.e164}%'`);

    const write = jest.fn(() => Promise.reject(new Error('boom')));
    const broken = await boot({ write });
    try {
      const ok = await broken.http().post('/v1/auth/phone/login').send({ phoneNumber: MEMBER.phone, password: MEMBER.pin });
      expect(ok.status).toBe(200);
      expect(cookieValue(ok, 'gp_at')).toBeTruthy();
      expect(cookieValue(ok, 'gp_rt')).toBeTruthy();
      expect(Object.keys(ok.body).sort()).toEqual(Object.keys(before.ok.body).sort());

      const bad = await broken.http().post('/v1/auth/phone/login').send({ phoneNumber: MEMBER.phone, password: '999999' });
      expect(bad.status).toBe(401);
      const strip = (x: Record<string, unknown>) => ({ ...x, traceId: undefined });
      expect(strip(bad.body)).toEqual(strip(before.bad.body));

      await broken.audit.drain();
      expect(write).toHaveBeenCalled();
    } finally {
      await broken.app.close();
    }
  });
});
