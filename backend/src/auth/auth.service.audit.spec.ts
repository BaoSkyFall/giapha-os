// Login audit instrumentation of AuthService (admin login history, plan Step 2 / AC 1–7):
// every known success/failure site enqueues exactly one event with the right
// {method, reason, phone, userId}; a throwing audit service changes nothing; the login path makes
// no extra Prisma calls while audit writes are pending.
import { HttpException, Logger } from '@nestjs/common';
import type { profiles } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { LoginAuditService } from '../login-audit/login-audit.service';
import type { LoginEventWriter } from '../login-audit/login-event-writer';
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

const PIN = '112233';
const HASH = bcrypt.hashSync(PIN, 4).replace(/^\$2b\$/, '$2a$');
const PHONE_IN = '0988880001';
const PHONE = '+84988880001';
const ctx: Ctx = { traceId: 't', ip: '203.0.113.9', userAgent: 'jest-UA' };

const profile = (over: Partial<profiles> = {}): profiles =>
  ({
    id: 'u1',
    role: 'member',
    is_active: true,
    phone_number: PHONE,
    full_name: 'X',
    birth_year: 1990,
    branch: 'Phái Ba',
    generation: 3,
    ...over,
  }) as profiles;

interface Opts {
  prof?: profiles | null;
  user?: { password_hash: string | null; email_confirmed_at: Date | null };
  allowed?: boolean;
  challenge?: Record<string, unknown> | null;
  verify?: { ok: boolean; code?: string };
  locked?: boolean;
  grantOk?: boolean;
}

type AuditLike = Pick<LoginAuditService, 'success' | 'failure'>;

function build(o: Opts = {}, audit: AuditLike = { success: jest.fn(), failure: jest.fn() }) {
  const prof = o.prof === undefined ? profile() : o.prof;
  const user = o.user ?? { password_hash: HASH, email_confirmed_at: new Date() };
  const challenge =
    o.challenge === undefined
      ? {
          id: 'c1',
          expires_at: new Date(Date.now() + 60_000),
          attempts: 0,
          max_attempts: 5,
          provider_request_id: 'stub-1',
        }
      : o.challenge;
  const tx = {
    phone_otp_requests: { updateMany: jest.fn().mockResolvedValue({ count: o.grantOk === false ? 0 : 1 }) },
    users: { findUnique: jest.fn().mockResolvedValue({ user_metadata: {} }), update: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    users: { findUnique: jest.fn().mockResolvedValue(user), update: jest.fn().mockResolvedValue({}) },
    phone_otp_requests: { findFirst: jest.fn().mockResolvedValue(challenge), update: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const findByPhone = jest.fn().mockResolvedValue(prof);
  const passwords = new PasswordService();
  const verify = jest.spyOn(passwords, 'verify');
  const svc = new AuthService(
    prisma as unknown as PrismaService,
    passwords,
    { setPassword: jest.fn() } as unknown as PasswordWriteService,
    {
      issueRefresh: jest.fn().mockResolvedValue({ token: 'rt', familyId: 'fam-1', id: 'r', userId: 'u1' }),
      signAccess: jest.fn().mockReturnValue('at'),
      accessTtlSeconds: 900,
    } as unknown as TokenService,
    {
      consume: jest.fn().mockResolvedValue({ allowed: o.allowed ?? true, retryAfterSeconds: 7 }),
      consumeOtpAttempt: jest.fn().mockResolvedValue({ locked: !!o.locked, remainingAttempts: o.locked ? 0 : 3 }),
    } as unknown as RateLimitService,
    { createResetGrant: () => 'grant', hashResetGrant: (g: string) => `h:${g}` } as unknown as OtpService,
    { verify: jest.fn().mockResolvedValue(o.verify ?? { ok: true }) } as unknown as OtpGatewayService,
    { createUser: jest.fn().mockResolvedValue({ id: 'u-new' }) } as unknown as UsersService,
    {
      findByPhone,
      findById: jest.fn().mockResolvedValue(profile({ id: 'u-new' })),
    } as unknown as ProfilesService,
    audit as LoginAuditService,
  );
  return { svc, audit, prisma, tx, findByPhone, verify };
}

const outcome = async (p: Promise<{ body: unknown; session?: unknown }>) => {
  try {
    const r = await p;
    return { status: 200, body: r.body, session: r.session };
  } catch (e) {
    if (!(e instanceof HttpException)) throw e;
    return { status: e.getStatus(), body: e.getResponse() };
  }
};

type Run = (svc: AuthService) => Promise<{ body: unknown; session?: unknown }>;
const login: Run = (s) => s.phoneLogin({ phoneNumber: PHONE_IN, password: PIN }, ctx);
const register: Run = (s) => s.phoneRegister({ phoneNumber: PHONE_IN, password: PIN }, ctx);
const otpReg: Run = (s) =>
  s.otpVerify({ phoneNumber: PHONE_IN, code: '123456', purpose: 'register', password: PIN }, ctx);
const otpForgot: Run = (s) => s.otpVerify({ phoneNumber: PHONE_IN, code: '123456', purpose: 'forgot_password' }, ctx);
const reset: Run = (s) => s.passwordReset({ phoneNumber: PHONE_IN, resetGrant: 'grant', newPassword: '445566' }, ctx);

const expired = { id: 'c1', expires_at: new Date(Date.now() - 1000), attempts: 0, max_attempts: 5, provider_request_id: 'stub-1' };
const exhausted = { id: 'c1', expires_at: new Date(Date.now() + 60_000), attempts: 5, max_attempts: 5, provider_request_id: 'stub-1' };

type F = { method: string; reason: string; userId: string | null; status: number };
const FAILURES: [string, Run, Opts, F][] = [
  ['phoneLogin 429', login, { allowed: false }, { method: 'password', reason: 'rate_limited', userId: null, status: 429 }],
  ['phoneLogin unknown phone', login, { prof: null }, { method: 'password', reason: 'account_not_found', userId: null, status: 401 }],
  ['phoneLogin inactive', login, { prof: profile({ is_active: false }) }, { method: 'password', reason: 'account_inactive', userId: 'u1', status: 401 }],
  ['phoneLogin wrong PIN', (s) => s.phoneLogin({ phoneNumber: PHONE_IN, password: '999999' }, ctx), {}, { method: 'password', reason: 'wrong_password', userId: 'u1', status: 401 }],
  ['phoneLogin email unconfirmed', login, { user: { password_hash: HASH, email_confirmed_at: null } }, { method: 'password', reason: 'email_unconfirmed', userId: 'u1', status: 401 }],
  ['phoneRegister 429', register, { allowed: false }, { method: 'register', reason: 'rate_limited', userId: null, status: 429 }],
  ['phoneRegister existing phone', register, {}, { method: 'register', reason: 'account_exists', userId: 'u1', status: 409 }],
  ['otpVerify(register) 429', otpReg, { allowed: false }, { method: 'otp', reason: 'rate_limited', userId: null, status: 429 }],
  ['otpVerify(register) no challenge', otpReg, { challenge: null }, { method: 'otp', reason: 'otp_not_found', userId: null, status: 400 }],
  ['otpVerify(register) expired', otpReg, { challenge: expired }, { method: 'otp', reason: 'otp_expired', userId: null, status: 400 }],
  ['otpVerify(register) attempt limit', otpReg, { challenge: exhausted }, { method: 'otp', reason: 'otp_attempts_exceeded', userId: null, status: 429 }],
  ['otpVerify(register) wrong code', otpReg, { verify: { ok: false, code: 'invalid_otp' } }, { method: 'otp', reason: 'otp_invalid', userId: null, status: 400 }],
  ['otpVerify(register) wrong code, now locked', otpReg, { verify: { ok: false, code: 'invalid_otp' }, locked: true }, { method: 'otp', reason: 'otp_attempts_exceeded', userId: null, status: 400 }],
  ['otpVerify(register) provider request_not_found', otpReg, { verify: { ok: false, code: 'request_not_found' } }, { method: 'otp', reason: 'otp_not_found', userId: null, status: 400 }],
  ['otpVerify(register) phone taken', otpReg, {}, { method: 'otp', reason: 'account_exists', userId: 'u1', status: 409 }],
  ['otpVerify(forgot) 429', otpForgot, { allowed: false }, { method: 'password_reset', reason: 'rate_limited', userId: null, status: 429 }],
  ['otpVerify(forgot) wrong code', otpForgot, { verify: { ok: false, code: 'invalid_otp' } }, { method: 'password_reset', reason: 'otp_invalid', userId: null, status: 400 }],
  ['otpVerify(forgot) expired', otpForgot, { challenge: expired }, { method: 'password_reset', reason: 'otp_expired', userId: null, status: 400 }],
  ['otpVerify(forgot) unknown phone', otpForgot, { prof: null }, { method: 'password_reset', reason: 'account_not_found', userId: null, status: 404 }],
  ['otpVerify(forgot) inactive', otpForgot, { prof: profile({ is_active: false }) }, { method: 'password_reset', reason: 'account_inactive', userId: 'u1', status: 404 }],
  ['passwordReset 429', reset, { allowed: false }, { method: 'password_reset', reason: 'rate_limited', userId: null, status: 429 }],
  ['passwordReset unknown phone', reset, { prof: null }, { method: 'password_reset', reason: 'account_not_found', userId: null, status: 404 }],
  ['passwordReset inactive', reset, { prof: profile({ is_active: false }) }, { method: 'password_reset', reason: 'account_inactive', userId: 'u1', status: 404 }],
  ['passwordReset bad grant', reset, { grantOk: false }, { method: 'password_reset', reason: 'reset_grant_invalid', userId: 'u1', status: 401 }],
];

const SUCCESSES: [string, Run, Opts, { method: string; userId: string }][] = [
  ['phoneLogin', login, {}, { method: 'password', userId: 'u1' }],
  ['phoneRegister', register, { prof: null }, { method: 'register', userId: 'u-new' }],
  ['otpVerify(register)', otpReg, { prof: null }, { method: 'otp', userId: 'u-new' }],
  ['passwordReset', reset, {}, { method: 'password_reset', userId: 'u1' }],
];

describe('AuthService login audit sites', () => {
  it.each(FAILURES)('%s -> one login_failed event', async (_n, run, opts, f) => {
    const { svc, audit } = build(opts);
    const r = await outcome(run(svc));
    expect(r.status).toBe(f.status);
    expect(audit.success).not.toHaveBeenCalled();
    expect(audit.failure).toHaveBeenCalledTimes(1);
    expect(audit.failure).toHaveBeenCalledWith({ method: f.method, reason: f.reason, phone: PHONE, userId: f.userId, ctx });
  });

  it.each(SUCCESSES)('%s success -> one login_success event with the family id', async (_n, run, opts, s) => {
    const { svc, audit } = build(opts);
    const r = await outcome(run(svc));
    expect(r.status).toBe(200);
    expect(audit.failure).not.toHaveBeenCalled();
    expect(audit.success).toHaveBeenCalledTimes(1);
    expect(audit.success).toHaveBeenCalledWith(s.userId, s.method, 'fam-1', PHONE, ctx);
  });

  it('otpVerify(forgot_password) success issues no session and logs nothing', async () => {
    const { svc, audit } = build();
    const r = await outcome(otpForgot(svc));
    expect(r.status).toBe(200);
    expect(audit.success).not.toHaveBeenCalled();
    expect(audit.failure).not.toHaveBeenCalled();
  });

  it('400 validation errors are not logged', async () => {
    const { svc, audit } = build();
    expect((await outcome(svc.phoneLogin({ phoneNumber: PHONE_IN, password: '12' }, ctx))).status).toBe(400);
    expect((await outcome(svc.phoneLogin({ phoneNumber: 'abc', password: PIN }, ctx))).status).toBe(400);
    expect(audit.failure).not.toHaveBeenCalled();
  });

  it('wrong PIN: one bcrypt call and reason wrong_password even when the email is unconfirmed', async () => {
    const { svc, audit, verify } = build({ user: { password_hash: HASH, email_confirmed_at: null } });
    await outcome(svc.phoneLogin({ phoneNumber: PHONE_IN, password: '999999' }, ctx));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(audit.failure).toHaveBeenCalledWith(expect.objectContaining({ reason: 'wrong_password' }));
  });
});

describe('AuthService responses do not depend on audit (AC 6/7)', () => {
  let warn: jest.SpyInstance;
  beforeAll(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterAll(() => warn.mockRestore());

  const throwing: AuditLike = {
    success: () => {
      throw new Error('audit down');
    },
    failure: () => {
      throw new Error('audit down');
    },
  };

  it.each([...FAILURES, ...SUCCESSES].map(([n, run, opts]) => [n, run, opts] as const))(
    '%s: identical {status, body, session} with a throwing audit service',
    async (_n, run, opts) => {
      const baseline = await outcome(run(build(opts).svc));
      const withThrowing = await outcome(run(build(opts, throwing).svc));
      expect(withThrowing).toEqual(baseline);
    },
  );

  it('with a writer that never resolves, login resolves and makes exactly the baseline Prisma calls', async () => {
    jest.useFakeTimers();
    try {
      const write = jest.fn(() => new Promise<void>(() => undefined));
      const real = new LoginAuditService({ write } as LoginEventWriter);
      const base = build();
      const withReal = build({}, real);

      const b = await outcome(login(base.svc));
      const r = await outcome(login(withReal.svc));
      expect(r).toEqual(b);
      const counts = (x: ReturnType<typeof build>) => ({
        usersFindUnique: x.prisma.users.findUnique.mock.calls.length,
        usersUpdate: x.prisma.users.update.mock.calls.length,
        findByPhone: x.findByPhone.mock.calls.length,
        tx: x.prisma.$transaction.mock.calls.length,
      });
      expect(counts(withReal)).toEqual(counts(base));
      expect(write).not.toHaveBeenCalled(); // nothing written before the 1 s tick

      // a second login while the first write hangs still resolves
      await jest.advanceTimersByTimeAsync(1000);
      expect(write).toHaveBeenCalledTimes(1);
      expect((await outcome(login(withReal.svc))).status).toBe(200);
      jest.clearAllTimers();
    } finally {
      jest.useRealTimers();
    }
  });
});
