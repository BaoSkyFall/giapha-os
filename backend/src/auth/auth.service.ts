import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Prisma, type profiles } from '@prisma/client';
import type { AuthUser } from '../common/auth-user';
import { LoginAuditService } from '../login-audit/login-audit.service';
import type { LoginMethod } from '../login-audit/login-audit.types';
import { PrismaService } from '../prisma/prisma.service';
import {
  type CompleteProfileInput,
  isAllowedBranch,
  isAllowedGeneration,
  profileCompleteClaim,
  ProfilesService,
} from '../profiles/profiles.service';
import { PasswordWriteService } from '../users/password-write.service';
import { UsersService } from '../users/users.service';
import { OtpGatewayService } from './otp-gateway.service';
import {
  OTP_EXPIRES_MS,
  OTP_LENGTH,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_MS,
  OTP_SEND_LIMIT_DAY,
  OTP_SEND_LIMIT_HOUR,
  OtpService,
  RESET_GRANT_TTL_MS,
} from './otp.service';
import { isValidPhonePassword, PasswordService, PHONE_PASSWORD_LENGTH } from './password.service';
import { buildOtpAliasEmail, maskPhoneNumber, normalizeVietnamPhone } from './phone';
import { RateLimitService } from './rate-limit.service';
import { TokenService } from './token.service';

export type Body = Record<string, unknown>;
export interface Ctx {
  traceId: string;
  ip: string;
  userAgent?: string;
}
export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}
/** Response body + optional new session (the controller turns it into gp_at/gp_rt cookies). */
export interface AuthResult {
  body: Record<string, unknown>;
  session?: SessionTokens;
}

/** Throws the legacy route-handler JSON shape `{ error, ..., traceId }` with the given status. */
export function fail(status: number, error: string, ctx: { traceId: string }, extra: Body = {}): never {
  throw new HttpException({ error, ...extra, traceId: ctx.traceId }, status);
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Invalid phone formats are client errors (legacy returned them as 500). */
function normalizePhoneOr400(raw: string, ctx: Ctx): string {
  try {
    return normalizeVietnamPhone(raw);
  } catch (e) {
    return fail(400, e instanceof Error ? e.message : 'Số điện thoại không hợp lệ.', ctx);
  }
}

/**
 * Ports frontend/app/api/auth/** (same messages / JSON; tokens go to cookies, never the body)
 * plus refresh, logout and me (plan 2.2).
 * G-PW: no login path writes users.password_hash — only PasswordWriteService does, and only from
 * register / change / reset.
 */
@Injectable()
export class AuthService {
  private readonly logger = new Logger('otp-auth');

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly passwordWriter: PasswordWriteService,
    private readonly tokens: TokenService,
    private readonly rateLimit: RateLimitService,
    private readonly otp: OtpService,
    private readonly gateway: OtpGatewayService,
    private readonly users: UsersService,
    private readonly profiles: ProfilesService,
    private readonly loginAudit: LoginAuditService,
  ) {}

  /** safeAudit: login audit only observes — a throwing audit call never changes control flow. */
  private audit(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.logger.warn(JSON.stringify({ event: 'login_audit.enqueue_failed', error: String(e) }));
    }
  }

  // ------------------------------------------------------------------ sessions
  async createSession(profile: profiles, ctx: Ctx, method: LoginMethod): Promise<SessionTokens> {
    const refresh = await this.tokens.issueRefresh(profile.id, { userAgent: ctx.userAgent, ip: ctx.ip });
    // last_sign_in_at only — never password_hash (G-PW)
    await this.prisma.users.update({ where: { id: profile.id }, data: { last_sign_in_at: new Date() } });
    this.audit(() => this.loginAudit.success(profile.id, method, refresh.familyId, profile.phone_number, ctx));
    return this.sessionFor(profile, refresh.familyId, refresh.token);
  }

  private sessionFor(profile: profiles, familyId: string, refreshToken: string): SessionTokens {
    const now = Date.now();
    const accessToken = this.tokens.signAccess(
      { sub: profile.id, role: profile.role, pc: profileCompleteClaim(profile), sid: familyId },
      now,
    );
    return { accessToken, refreshToken, expiresAt: Math.floor(now / 1000) + this.tokens.accessTtlSeconds };
  }

  // ------------------------------------------------------------------ phone check / login / register
  async phoneCheck(body: Body, ctx: Ctx): Promise<AuthResult> {
    const raw = str(body.phoneNumber);
    if (raw === undefined) fail(400, 'Số điện thoại không hợp lệ.', ctx);
    const phoneNumber = normalizePhoneOr400(raw, ctx);

    const limiter = await this.rateLimit.consume(`phone_check:${phoneNumber}`, 40, 10 * 60);
    const ipLimiter = await this.rateLimit.consume(`phone_check_ip:${ctx.ip}:${phoneNumber}`, 80, 10 * 60);
    if (!limiter.allowed || !ipLimiter.allowed) {
      fail(429, 'Bạn đã kiểm tra quá nhiều lần. Vui lòng thử lại sau.', ctx, {
        retryAfterSeconds: limiter.retryAfterSeconds || ipLimiter.retryAfterSeconds || 60,
      });
    }
    const profile = await this.profiles.findByPhone(phoneNumber);
    const exists = !!profile?.id;
    return { body: { ok: true, exists, canLogin: exists && !!profile?.is_active, traceId: ctx.traceId } };
  }

  async phoneLogin(body: Body, ctx: Ctx): Promise<AuthResult> {
    const raw = str(body.phoneNumber);
    const password = str(body.password);
    if (raw === undefined || password === undefined) fail(400, 'Thông tin đăng nhập không hợp lệ.', ctx);
    if (!isValidPhonePassword(password)) fail(400, `Mật khẩu phải gồm đúng ${PHONE_PASSWORD_LENGTH} chữ số.`, ctx);
    const phoneNumber = normalizePhoneOr400(raw, ctx);

    const limiter = await this.rateLimit.consume(`phone_login:${phoneNumber}`, 10, 5 * 60);
    const ipLimiter = await this.rateLimit.consume(`phone_login_ip:${ctx.ip}:${phoneNumber}`, 20, 5 * 60);
    for (const l of [limiter, ipLimiter]) {
      if (!l.allowed) {
        this.audit(() =>
          this.loginAudit.failure({ method: 'password', reason: 'rate_limited', phone: phoneNumber, userId: null, ctx }),
        );
        fail(429, 'Bạn đã thử đăng nhập quá nhiều lần. Vui lòng thử lại sau.', ctx, {
          retryAfterSeconds: l.retryAfterSeconds,
        });
      }
    }

    const invalid = 'Số điện thoại hoặc mật khẩu không đúng.';
    const profile = await this.profiles.findByPhone(phoneNumber);
    if (!profile?.id || !profile.is_active) {
      this.audit(() =>
        this.loginAudit.failure({
          method: 'password',
          reason: profile?.id ? 'account_inactive' : 'account_not_found',
          phone: phoneNumber,
          userId: profile?.id ?? null,
          ctx,
        }),
      );
      fail(401, invalid, ctx);
    }

    const user = await this.prisma.users.findUnique({
      where: { id: profile.id },
      select: { password_hash: true, email_confirmed_at: true },
    });
    if (!user) fail(500, 'Không thể tải thông tin đăng nhập.', ctx);
    // short-circuit preserved: one bcrypt call, email_confirmed_at read only after the PIN passes
    const pinOk = await this.passwords.verify(password, user.password_hash);
    if (!pinOk || !user.email_confirmed_at) {
      const reason = !pinOk ? 'wrong_password' : 'email_unconfirmed';
      this.audit(() =>
        this.loginAudit.failure({ method: 'password', reason, phone: phoneNumber, userId: profile.id, ctx }),
      );
      fail(401, invalid, ctx);
    }

    const session = await this.createSession(profile, ctx, 'password');
    return { body: { ok: true, profile: { id: profile.id, role: profile.role }, traceId: ctx.traceId }, session };
  }

  private async registerPhoneUser(phoneNumber: string, password: string, ctx: Ctx, tx?: Prisma.TransactionClient) {
    try {
      return await this.users.createUser(
        {
          email: buildOtpAliasEmail(phoneNumber),
          password,
          emailConfirmed: true,
          userMetadata: { phone_number: phoneNumber, auth_method: 'phone_password' },
          isActive: true,
          profile: { phone_number: phoneNumber, phone_auth_expires_at: null },
        },
        tx,
      );
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        fail(409, 'So dien thoai da ton tai.', ctx);
      }
      throw e;
    }
  }

  async phoneRegister(body: Body, ctx: Ctx): Promise<AuthResult> {
    const raw = str(body.phoneNumber);
    const password = str(body.password);
    if (raw === undefined || password === undefined) fail(400, 'Thong tin dang ky khong hop le.', ctx);
    if (!isValidPhonePassword(password)) fail(400, `Mat khau phai gom dung ${PHONE_PASSWORD_LENGTH} chu so.`, ctx);
    const phoneNumber = normalizePhoneOr400(raw, ctx);

    const limiter = await this.rateLimit.consume(`phone_register:${phoneNumber}`, 5, 10 * 60);
    const ipLimiter = await this.rateLimit.consume(`phone_register_ip:${ctx.ip}:${phoneNumber}`, 10, 10 * 60);
    for (const l of [limiter, ipLimiter]) {
      if (!l.allowed) {
        this.audit(() =>
          this.loginAudit.failure({ method: 'register', reason: 'rate_limited', phone: phoneNumber, userId: null, ctx }),
        );
        fail(429, 'Ban da thu dang ky qua nhieu lan. Vui long thu lai sau.', ctx, {
          retryAfterSeconds: l.retryAfterSeconds,
        });
      }
    }
    const existing = await this.profiles.findByPhone(phoneNumber);
    if (existing) {
      this.audit(() =>
        this.loginAudit.failure({
          method: 'register',
          reason: 'account_exists',
          phone: phoneNumber,
          userId: existing.id ?? null,
          ctx,
        }),
      );
      fail(409, 'So dien thoai da ton tai.', ctx);
    }

    const created = await this.registerPhoneUser(phoneNumber, password, ctx);
    const profile = (await this.profiles.findById(created.id)) as profiles;
    const session = await this.createSession(profile, ctx, 'register');
    return { body: { ok: true, profile: { id: created.id, phoneNumber }, traceId: ctx.traceId }, session };
  }

  // ------------------------------------------------------------------ OTP send / verify
  async otpSend(body: Body, ctx: Ctx): Promise<AuthResult> {
    const purpose = body.purpose;
    if (purpose !== 'register' && purpose !== 'forgot_password') {
      fail(400, 'OTP chi duoc su dung cho dang ky va quen mat khau.', ctx);
    }
    const raw = str(body.phoneNumber);
    if (raw === undefined) fail(400, 'So dien thoai khong hop le.', ctx);
    const phoneNumber = normalizePhoneOr400(raw, ctx);
    const maskedPhone = maskPhoneNumber(phoneNumber);

    const ipLimiter = await this.rateLimit.consume(`otp_send:ip:${ctx.ip}`, 20, 10 * 60);
    if (!ipLimiter.allowed) {
      fail(429, 'Ban da yeu cau OTP qua nhieu lan. Vui long thu lai sau.', ctx, {
        resendAvailableIn: ipLimiter.retryAfterSeconds,
      });
    }
    const ipPhone = await this.rateLimit.consume(`otp_send:ip_phone:${ctx.ip}:${phoneNumber}`, 8, 10 * 60);
    const hour = await this.rateLimit.consume(`otp_send:phone_hour:${phoneNumber}`, OTP_SEND_LIMIT_HOUR, 60 * 60);
    const day = await this.rateLimit.consume(`otp_send:phone_day:${phoneNumber}`, OTP_SEND_LIMIT_DAY, 24 * 60 * 60);
    if (!ipPhone.allowed) {
      fail(429, 'Ban da yeu cau OTP qua nhieu lan. Vui long thu lai sau.', ctx, {
        resendAvailableIn: ipPhone.retryAfterSeconds,
      });
    }
    if (!hour.allowed) {
      fail(429, `Ban da vuot qua ${OTP_SEND_LIMIT_HOUR} lan gui OTP trong 1 gio.`, ctx, {
        resendAvailableIn: hour.retryAfterSeconds,
      });
    }
    if (!day.allowed) {
      fail(429, `Ban da vuot qua ${OTP_SEND_LIMIT_DAY} lan gui OTP trong 1 ngay.`, ctx, {
        resendAvailableIn: day.retryAfterSeconds,
      });
    }

    const profile = await this.profiles.findByPhone(phoneNumber);
    if (purpose === 'register' && profile?.id) fail(409, 'So dien thoai da duoc dang ky.', ctx);
    if (purpose === 'forgot_password' && (!profile?.id || !profile.is_active)) {
      fail(404, 'Khong tim thay tai khoan dang hoat dong voi so dien thoai nay.', ctx);
    }

    const nowMs = Date.now();
    const latest = await this.prisma.phone_otp_requests.findFirst({
      where: { phone_number: phoneNumber, verified_at: null, invalidated_at: null },
      orderBy: { sent_at: 'desc' },
      select: { resend_available_at: true },
    });
    if (latest && latest.resend_available_at.getTime() > nowMs) {
      fail(429, 'Vui long cho truoc khi gui lai OTP.', ctx, {
        resendAvailableIn: Math.ceil((latest.resend_available_at.getTime() - nowMs) / 1000),
      });
    }

    let providerRequestId: string;
    try {
      providerRequestId = (await this.gateway.send(phoneNumber, ctx.traceId)).requestId;
    } catch (e) {
      this.logger.error(
        JSON.stringify({ event: 'otp_send.sms_failed', traceId: ctx.traceId, maskedPhone, smsError: String(e) }),
      );
      fail(502, 'Khong the gui OTP. Vui long thu lai sau.', ctx);
    }

    const now = new Date(nowMs);
    await this.prisma.phone_otp_requests.updateMany({
      where: { phone_number: phoneNumber, verified_at: null, invalidated_at: null },
      data: { invalidated_at: now },
    });
    await this.prisma.phone_otp_requests.create({
      data: {
        phone_number: phoneNumber,
        provider_request_id: providerRequestId,
        otp_hash: this.otp.hashOtpCode(phoneNumber, providerRequestId),
        sent_at: now,
        expires_at: new Date(nowMs + OTP_EXPIRES_MS),
        resend_available_at: new Date(nowMs + OTP_RESEND_COOLDOWN_MS),
        attempts: 0,
        max_attempts: OTP_MAX_ATTEMPTS,
      },
    });

    return {
      body: {
        ok: true,
        message: 'Da gui ma OTP.',
        maskedPhoneNumber: maskedPhone,
        resendAvailableIn: Math.floor(OTP_RESEND_COOLDOWN_MS / 1000),
        expiresIn: Math.floor(OTP_EXPIRES_MS / 1000),
        traceId: ctx.traceId,
      },
    };
  }

  async otpVerify(body: Body, ctx: Ctx): Promise<AuthResult> {
    const raw = str(body.phoneNumber);
    const code = str(body.code);
    const purpose = body.purpose;
    const password = body.password;
    const requiresPassword = purpose === 'register';
    if (
      raw === undefined ||
      code === undefined ||
      (requiresPassword && typeof password !== 'string') ||
      (purpose !== 'register' && purpose !== 'forgot_password')
    ) {
      fail(400, 'Thong tin xac thuc khong hop le.', ctx);
    }
    if (!new RegExp(`^\\d{${OTP_LENGTH}}$`).test(code)) fail(400, `Ma OTP phai gom dung ${OTP_LENGTH} chu so.`, ctx);
    if (purpose === 'forgot_password' && typeof password === 'string' && password.length > 0) {
      fail(400, 'Buoc xac thuc OTP khong nhan mat khau.', ctx);
    }
    if (requiresPassword && !isValidPhonePassword(password as string)) {
      fail(400, `Mat khau phai gom dung ${PHONE_PASSWORD_LENGTH} chu so.`, ctx);
    }
    const phoneNumber = normalizePhoneOr400(raw, ctx);

    const limiter = await this.rateLimit.consume(`otp_verify:phone:${phoneNumber}`, 15, 10 * 60);
    const ipLimiter = await this.rateLimit.consume(`otp_verify:ip_phone:${ctx.ip}:${phoneNumber}`, 30, 10 * 60);
    const method: LoginMethod = purpose === 'register' ? 'otp' : 'password_reset';
    const otpFailure = (reason: 'rate_limited' | 'otp_not_found' | 'otp_expired' | 'otp_attempts_exceeded' | 'otp_invalid') =>
      this.audit(() => this.loginAudit.failure({ method, reason, phone: phoneNumber, userId: null, ctx }));
    for (const l of [limiter, ipLimiter]) {
      if (!l.allowed) {
        otpFailure('rate_limited');
        fail(429, 'Ban da thu xac minh OTP qua nhieu lan. Vui long thu lai sau.', ctx, {
          retryAfterSeconds: l.retryAfterSeconds,
        });
      }
    }

    const challenge = await this.prisma.phone_otp_requests.findFirst({
      where: { phone_number: phoneNumber, verified_at: null, invalidated_at: null },
      orderBy: { sent_at: 'desc' },
    });
    if (!challenge) {
      otpFailure('otp_not_found');
      fail(400, 'Khong tim thay yeu cau OTP hop le. Vui long gui lai ma.', ctx);
    }

    if (challenge.expires_at.getTime() < Date.now()) {
      await this.prisma.phone_otp_requests.update({
        where: { id: challenge.id },
        data: { invalidated_at: new Date(), failure_reason: 'expired' },
      });
      otpFailure('otp_expired');
      fail(400, 'Ma OTP da het han. Vui long gui lai ma moi.', ctx);
    }

    const maxAttempts = challenge.max_attempts || OTP_MAX_ATTEMPTS;
    if ((challenge.attempts || 0) >= maxAttempts) {
      await this.prisma.phone_otp_requests.update({
        where: { id: challenge.id },
        data: { invalidated_at: new Date(), failure_reason: 'attempt_limit_reached' },
      });
      otpFailure('otp_attempts_exceeded');
      fail(429, 'Ban da nhap sai OTP qua so lan cho phep. Vui long gui lai ma.', ctx);
    }
    if (!challenge.provider_request_id) {
      fail(500, 'Yeu cau OTP hien tai khong co request_id cua nha cung cap. Vui long gui lai OTP.', ctx);
    }

    let verify: Awaited<ReturnType<OtpGatewayService['verify']>>;
    try {
      verify = await this.gateway.verify(challenge.provider_request_id, code);
    } catch {
      fail(502, 'Khong the xac minh OTP. Vui long thu lai sau.', ctx);
    }
    if (!verify.ok && verify.code === 'invalid_otp') {
      const consumed = await this.rateLimit.consumeOtpAttempt(challenge.id, maxAttempts);
      otpFailure(consumed.locked ? 'otp_attempts_exceeded' : 'otp_invalid');
      fail(
        400,
        consumed.locked ? 'Ban da nhap sai OTP qua so lan cho phep. Vui long gui lai ma.' : 'Ma OTP khong dung.',
        ctx,
        { remainingAttempts: consumed.locked ? 0 : consumed.remainingAttempts },
      );
    }
    if (!verify.ok && verify.code === 'request_not_found') {
      await this.prisma.phone_otp_requests.update({
        where: { id: challenge.id },
        data: { invalidated_at: new Date(), failure_reason: 'provider_request_not_found' },
      });
      otpFailure('otp_not_found');
      fail(400, 'Yeu cau OTP khong con hop le. Vui long gui lai ma moi.', ctx);
    }
    if (!verify.ok) fail(502, 'Khong the xac minh OTP. Vui long thu lai sau.', ctx);

    if (purpose === 'register') {
      const taken = await this.profiles.findByPhone(phoneNumber);
      if (taken) {
        this.audit(() =>
          this.loginAudit.failure({ method, reason: 'account_exists', phone: phoneNumber, userId: taken.id ?? null, ctx }),
        );
        fail(409, 'So dien thoai da ton tai.', ctx);
      }
      const created = await this.registerPhoneUser(phoneNumber, password as string, ctx);
      await this.prisma.phone_otp_requests.update({
        where: { id: challenge.id },
        data: { verified_at: new Date(), failure_reason: null },
      });
      const profile = (await this.profiles.findById(created.id)) as profiles;
      const session = await this.createSession(profile, ctx, 'otp');
      return { body: { ok: true, profile: { id: created.id, phoneNumber }, traceId: ctx.traceId }, session };
    }

    const existing = await this.profiles.findByPhone(phoneNumber);
    if (!existing?.id || !existing.is_active) {
      this.audit(() =>
        this.loginAudit.failure({
          method,
          reason: existing?.id ? 'account_inactive' : 'account_not_found',
          phone: phoneNumber,
          userId: existing?.id ?? null,
          ctx,
        }),
      );
      fail(404, 'Khong tim thay tai khoan voi so dien thoai nay.', ctx);
    }

    const resetGrant = this.otp.createResetGrant();
    const resetGrantExpiresAt = new Date(Date.now() + RESET_GRANT_TTL_MS);
    await this.prisma.phone_otp_requests.update({
      where: { id: challenge.id },
      data: {
        verified_at: new Date(),
        failure_reason: null,
        reset_grant_hash: this.otp.hashResetGrant(resetGrant),
        reset_grant_expires_at: resetGrantExpiresAt,
        reset_grant_used_at: null,
      },
    });
    return {
      body: {
        ok: true,
        resetGrant,
        resetGrantExpiresAt: resetGrantExpiresAt.toISOString(),
        profile: { id: existing.id, phoneNumber },
        traceId: ctx.traceId,
      },
    };
  }

  // ------------------------------------------------------------------ password change / reset
  async passwordChange(user: AuthUser, body: Body, ctx: Ctx): Promise<AuthResult> {
    const currentPassword = str(body.currentPassword);
    const newPassword = str(body.newPassword);
    if (currentPassword === undefined || newPassword === undefined) {
      fail(400, 'Thong tin doi mat khau khong hop le.', ctx);
    }
    if (!isValidPhonePassword(currentPassword) || !isValidPhonePassword(newPassword)) {
      fail(400, `Mat khau phai gom dung ${PHONE_PASSWORD_LENGTH} chu so.`, ctx);
    }
    if (currentPassword === newPassword) fail(400, 'Mat khau moi phai khac mat khau hien tai.', ctx);

    const limiter = await this.rateLimit.consume(`password_change:user:${user.id}`, 5, 10 * 60);
    const ipLimiter = await this.rateLimit.consume(`password_change:ip_user:${ctx.ip}:${user.id}`, 10, 10 * 60);
    if (!limiter.allowed || !ipLimiter.allowed) {
      fail(429, 'Ban da thu doi mat khau qua nhieu lan. Vui long thu lai sau.', ctx, {
        retryAfterSeconds: Math.max(limiter.retryAfterSeconds, ipLimiter.retryAfterSeconds),
      });
    }

    const row = await this.prisma.users.findUnique({ where: { id: user.id }, select: { password_hash: true } });
    if (!row) fail(500, 'Khong the tai thong tin dang nhap.', ctx);
    if (!(await this.passwords.verify(currentPassword, row.password_hash))) {
      fail(400, 'Mat khau hien tai khong dung.', ctx);
    }
    await this.passwordWriter.setPassword(user.id, newPassword);
    return { body: { ok: true, message: 'Doi mat khau thanh cong.', traceId: ctx.traceId } };
  }

  async passwordReset(body: Body, ctx: Ctx): Promise<AuthResult> {
    const raw = str(body.phoneNumber);
    const resetGrant = str(body.resetGrant);
    const newPassword = str(body.newPassword);
    if (raw === undefined || resetGrant === undefined || newPassword === undefined) {
      fail(400, 'Thong tin dat lai mat khau khong hop le.', ctx);
    }
    if (!isValidPhonePassword(newPassword)) fail(400, `Mat khau phai gom dung ${PHONE_PASSWORD_LENGTH} chu so.`, ctx);
    const phoneNumber = normalizePhoneOr400(raw, ctx);

    const limiter = await this.rateLimit.consume(`password_reset:phone:${phoneNumber}`, 8, 10 * 60);
    const ipLimiter = await this.rateLimit.consume(`password_reset:ip_phone:${ctx.ip}:${phoneNumber}`, 16, 10 * 60);
    if (!limiter.allowed || !ipLimiter.allowed) {
      this.audit(() =>
        this.loginAudit.failure({ method: 'password_reset', reason: 'rate_limited', phone: phoneNumber, userId: null, ctx }),
      );
      fail(429, 'Ban da thu dat lai mat khau qua nhieu lan. Vui long thu lai sau.', ctx, {
        retryAfterSeconds: limiter.retryAfterSeconds || ipLimiter.retryAfterSeconds || 60,
      });
    }

    const profile = await this.profiles.findByPhone(phoneNumber);
    if (!profile?.id || !profile.is_active) {
      this.audit(() =>
        this.loginAudit.failure({
          method: 'password_reset',
          reason: profile?.id ? 'account_inactive' : 'account_not_found',
          phone: phoneNumber,
          userId: profile?.id ?? null,
          ctx,
        }),
      );
      fail(404, 'Khong tim thay tai khoan dang hoat dong voi so dien thoai nay.', ctx);
    }

    const now = new Date();
    const consumed = await this.prisma.$transaction(async (tx) => {
      const r = await tx.phone_otp_requests.updateMany({
        where: {
          phone_number: phoneNumber,
          reset_grant_hash: this.otp.hashResetGrant(resetGrant),
          verified_at: { not: null },
          invalidated_at: null,
          reset_grant_used_at: null,
          reset_grant_expires_at: { gt: now },
        },
        data: { reset_grant_used_at: now, invalidated_at: now },
      });
      if (r.count === 0) return false;
      const u = await tx.users.findUnique({ where: { id: profile.id }, select: { user_metadata: true } });
      const metadata = {
        ...((u?.user_metadata as Record<string, unknown> | null) ?? {}),
        phone_number: phoneNumber,
        auth_method: 'phone_password',
      };
      await this.passwordWriter.setPassword(profile.id, newPassword, tx);
      await tx.users.update({
        where: { id: profile.id },
        data: { email_confirmed_at: now, user_metadata: metadata },
      });
      return true;
    });
    if (!consumed) {
      this.audit(() =>
        this.loginAudit.failure({
          method: 'password_reset',
          reason: 'reset_grant_invalid',
          phone: phoneNumber,
          userId: profile.id,
          ctx,
        }),
      );
      fail(401, 'Reset grant khong hop le hoac da het han.', ctx);
    }

    const session = await this.createSession(profile, ctx, 'password_reset');
    return { body: { ok: true, profile: { id: profile.id, phoneNumber }, traceId: ctx.traceId }, session };
  }

  // ------------------------------------------------------------------ profile completion
  async completeProfile(user: AuthUser, body: Body, ctx: Ctx): Promise<{ result: AuthResult; profile: profiles }> {
    const parseOptionalInt = (v: unknown) => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      return Number.isInteger(n) ? n : Number.NaN;
    };
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
    const birthYear = parseOptionalInt(body.birthYear);
    const birthMonth = parseOptionalInt(body.birthMonth);
    const birthDay = parseOptionalInt(body.birthDay);
    const branch = typeof body.branch === 'string' ? body.branch.trim() : '';
    const generation = parseOptionalInt(body.generation);
    const address = typeof body.address === 'string' && body.address.trim() ? body.address.trim() : null;

    if (!fullName) fail(400, 'Ho va ten la bat buoc.', ctx);
    if (birthYear === null || !Number.isInteger(birthYear) || birthYear < 1900 || birthYear > 2100) {
      fail(400, 'Nam sinh khong hop le (1900-2100).', ctx);
    }
    if (birthMonth !== null && (!Number.isInteger(birthMonth) || birthMonth < 1 || birthMonth > 12)) {
      fail(400, 'Thang sinh khong hop le (1-12).', ctx);
    }
    if (birthDay !== null && (!Number.isInteger(birthDay) || birthDay < 1 || birthDay > 31)) {
      fail(400, 'Ngay sinh khong hop le (1-31).', ctx);
    }
    if (birthDay !== null && birthMonth === null) fail(400, 'Can nhap thang neu co ngay sinh.', ctx);
    if (birthDay !== null && birthMonth !== null && birthDay > new Date(birthYear, birthMonth, 0).getDate()) {
      fail(400, 'Ngay sinh khong ton tai trong thang da chon.', ctx);
    }
    // "Tôi chưa rõ Nhánh/Đời thứ, sẽ bổ sung sau": branch/generation stay empty for now.
    const deferBranch = body.deferBranch === true;
    if (!deferBranch) {
      if (!branch) fail(400, 'Nhanh la bat buoc.', ctx);
      if (!isAllowedBranch(branch)) fail(400, 'Nhanh khong hop le.', ctx);
      if (generation === null || !isAllowedGeneration(generation)) fail(400, 'Doi thu khong hop le (1-15).', ctx);
    }

    const current = await this.profiles.findById(user.id);
    if (current?.role === 'admin') fail(403, 'Tai khoan quan tri khong dung luong onboarding OTP.', ctx);
    if (!current) fail(404, 'Khong tim thay ho so nguoi dung.', ctx);

    const input: CompleteProfileInput = {
      full_name: fullName,
      birth_year: birthYear,
      birth_month: birthMonth,
      birth_day: birthDay,
      branch: deferBranch ? null : branch,
      generation: deferBranch ? null : generation,
      address,
    };
    const profile = await this.profiles.complete(user.id, input);
    return {
      result: { body: { ok: true, message: 'Cap nhat thong tin thanh cong.', traceId: ctx.traceId } },
      profile,
    };
  }

  /** New gp_at reflecting a changed profile (pc/role) for the same session family. */
  reissueAccess(profile: profiles, sid: string): string {
    return this.tokens.signAccess({ sub: profile.id, role: profile.role, pc: profileCompleteClaim(profile), sid });
  }

  // ------------------------------------------------------------------ refresh / logout / me
  async refresh(raw: string | undefined, ctx: Ctx): Promise<SessionTokens | null> {
    if (!raw) return null;
    const r = await this.tokens.rotate(raw, { userAgent: ctx.userAgent, ip: ctx.ip });
    if (!r.ok) return null;
    const profile = await this.profiles.findById(r.refresh.userId);
    if (!profile || !profile.is_active) {
      await this.tokens.revokeFamily(r.refresh.familyId, 'inactive');
      return null;
    }
    return this.sessionFor(profile, r.refresh.familyId, r.refresh.token);
  }

  async logout(rawRefresh: string | undefined, accessSid: string | undefined): Promise<void> {
    const families = new Set<string>();
    if (accessSid) families.add(accessSid);
    if (rawRefresh) {
      const f = await this.tokens.findFamilyByToken(rawRefresh);
      if (f) families.add(f);
    }
    for (const f of families) await this.tokens.revokeFamily(f, 'logout');
  }

  async me(user: AuthUser) {
    const [u, profile] = await Promise.all([
      this.prisma.users.findUnique({
        where: { id: user.id },
        select: {
          id: true,
          email: true,
          phone: true,
          email_confirmed_at: true,
          last_sign_in_at: true,
          user_metadata: true,
          created_at: true,
          updated_at: true,
        },
      }),
      this.profiles.findById(user.id),
    ]);
    if (!u) return null;
    return { user: { ...u, role: profile?.role ?? user.role }, profile };
  }
}
