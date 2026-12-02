import { Injectable } from '@nestjs/common';
import type { user_role_enum } from '@prisma/client';
import { buildOtpAliasEmail, normalizeVietnamPhone } from '../auth/phone';
import { TokenService } from '../auth/token.service';
import { LoginAuditService } from '../login-audit/login-audit.service';
import { badRequest, httpError, isPrismaError, notFound } from '../persons/validation';
import { PrismaService } from '../prisma/prisma.service';
import { isAllowedBranch, isAllowedGeneration } from '../profiles/profiles.service';
import { PasswordWriteService } from './password-write.service';
import { UsersService } from './users.service';

/** utils/auth/password.ts DEFAULT_MIGRATED_PASSWORD; admin_reset_user_password default. */
export const DEFAULT_RESET_PASSWORD = '000000';
const ROLES: user_role_enum[] = ['admin', 'editor', 'member'];

export interface AdminUserData {
  id: string;
  email: string;
  role: user_role_enum | null;
  created_at: Date;
  is_active: boolean | null;
  full_name: string | null;
  phone_number: string | null;
  branch: string | null;
  generation: number | null;
}

type Raw = Record<string, unknown>;

const text = (v: unknown): string | undefined =>
  v === null || v === undefined ? undefined : typeof v === 'string' ? v : String(v);

/** app/actions/user.ts parseOptionalInt: '' / missing → null, non-integer → NaN. */
const parseOptionalInt = (v: unknown): number | null => {
  const raw = text(v)?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : Number.NaN;
};

/**
 * Admin user management (plan 3a). Ports get_admin_users, set_user_role, set_user_active_status,
 * delete_user, admin_create_phone_user (+ app/actions/user.ts validation) and
 * admin_reset_user_password. Every change to role/active/password/existence revokes the target's
 * refresh-token families so its sessions die on the next request.
 */
@Injectable()
export class UsersAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly passwords: PasswordWriteService,
    private readonly tokens: TokenService,
    private readonly audit: LoginAuditService,
  ) {}

  /** get_admin_users() merged with the profile columns the users page joins in. */
  async list(): Promise<AdminUserData[]> {
    const rows = await this.prisma.users.findMany({
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        email: true,
        created_at: true,
        profiles: {
          select: { role: true, is_active: true, full_name: true, phone_number: true, branch: true, generation: true },
        },
      },
    });
    return rows.map((u) => ({
      id: u.id,
      email: u.email,
      role: u.profiles?.role ?? null,
      created_at: u.created_at,
      is_active: u.profiles?.is_active ?? null,
      full_name: u.profiles?.full_name ?? null,
      phone_number: u.profiles?.phone_number ?? null,
      branch: u.profiles?.branch ?? null,
      generation: u.profiles?.generation ?? null,
    }));
  }

  async setRole(targetId: string, roleRaw: unknown): Promise<void> {
    const role = text(roleRaw) as user_role_enum;
    if (!ROLES.includes(role)) badRequest('Vai trò không hợp lệ.');
    await this.prisma.$transaction(async (tx) => {
      const r = await tx.profiles.updateMany({ where: { id: targetId }, data: { role, updated_at: new Date() } });
      if (r.count === 0) notFound('User not found.');
      await this.tokens.revokeAllForUser(targetId, 'admin_role_change', tx);
    });
  }

  /**
   * Lock/unlock for both PATCH /users/:id/active and /admin/login-history/users/:userId/lock|unlock.
   * No self (400); locking another admin is refused (403, "demote first" — a speed bump, setRole is
   * unguarded on purpose). The role check is the conditional update itself (no read-then-write race);
   * the admin_lock/admin_unlock audit row is written in the same transaction.
   */
  async setActive(actorId: string, targetId: string, activeRaw: unknown): Promise<void> {
    if (typeof activeRaw !== 'boolean') badRequest('Trạng thái không hợp lệ.');
    const active = activeRaw as boolean;
    if (actorId === targetId) badRequest('Không thể tự khóa tài khoản của bạn.');
    await this.prisma.$transaction(async (tx) => {
      const r = await tx.profiles.updateMany({
        where: { id: targetId, ...(active ? {} : { role: { not: 'admin' as const } }) },
        data: { is_active: active, updated_at: new Date() },
      });
      if (r.count === 0) {
        const exists = await tx.profiles.findUnique({ where: { id: targetId }, select: { role: true } });
        if (!exists) notFound('User not found.');
        httpError(403, 'Không thể khóa tài khoản quản trị viên khác. Hãy hạ vai trò trước.');
      }
      await this.tokens.revokeAllForUser(targetId, 'admin_set_active', tx);
      const target = await tx.profiles.findUnique({ where: { id: targetId }, select: { phone_number: true } });
      await this.audit.adminAction(tx, {
        type: active ? 'admin_unlock' : 'admin_lock',
        targetId,
        targetPhone: target?.phone_number ?? null,
        actorId,
      });
    });
  }

  async remove(actorId: string, targetId: string): Promise<void> {
    if (actorId === targetId) badRequest('Cannot delete yourself.');
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.tokens.revokeAllForUser(targetId, 'admin_delete', tx);
        const r = await tx.users.deleteMany({ where: { id: targetId } });
        if (r.count === 0) notFound('User not found.');
      });
    } catch (e) {
      if (isPrismaError(e, 'P2003')) {
        httpError(409, 'Không thể xoá người dùng vì vẫn còn bài viết hoặc sự kiện do người này tạo.');
      }
      throw e;
    }
  }

  /** admin_reset_user_password(target, '000000'): an explicit admin action through PasswordWriteService. */
  async resetPassword(actorId: string, targetId: string): Promise<void> {
    if (actorId === targetId) badRequest('Cannot reset your own password.');
    await this.prisma.$transaction(async (tx) => {
      const exists = await tx.users.findUnique({ where: { id: targetId }, select: { id: true } });
      if (!exists) notFound('User not found.');
      await this.passwords.setPassword(targetId, DEFAULT_RESET_PASSWORD, tx);
      await this.tokens.revokeAllForUser(targetId, 'admin_reset_password', tx);
    });
  }

  /** app/actions/user.ts adminCreateUser + admin_create_phone_user (initial PIN 000000). */
  async createPhoneUser(body: Raw): Promise<{ id: string }> {
    const creationMode = text(body.creation_mode) === 'advanced' ? 'advanced' : 'basic';
    const roleRaw = text(body.role) || 'member';
    const isActive = body.is_active !== false && text(body.is_active) !== 'false';
    const phoneInput = text(body.phone_number);

    if (!ROLES.includes(roleRaw as user_role_enum)) badRequest('Vai trò không hợp lệ.');
    if (!phoneInput) badRequest('Số điện thoại là bắt buộc.');

    let phone = '';
    try {
      phone = normalizeVietnamPhone(phoneInput as string);
    } catch (e) {
      badRequest(e instanceof Error ? e.message : 'Số điện thoại không hợp lệ.');
    }
    if (!/^\+84[0-9]{9,10}$/.test(phone)) badRequest('So dien thoai phai theo dinh dang +84xxxxxxxxx.');

    let profile: {
      full_name: string | null;
      birth_year: number | null;
      birth_month: number | null;
      birth_day: number | null;
      branch: string | null;
      generation: number | null;
      address: string | null;
      profile_completed_at: Date | null;
    } = {
      full_name: null,
      birth_year: null,
      birth_month: null,
      birth_day: null,
      branch: null,
      generation: null,
      address: null,
      profile_completed_at: null,
    };

    if (creationMode === 'advanced') {
      const fullName = text(body.full_name)?.trim() || null;
      const birthYear = parseOptionalInt(body.birth_year);
      const birthMonth = parseOptionalInt(body.birth_month);
      const birthDay = parseOptionalInt(body.birth_day);
      const branch = text(body.branch)?.trim() || null;
      const generation = parseOptionalInt(body.generation);
      const address = text(body.address)?.trim() || null;

      if (!fullName) badRequest('Họ và tên là bắt buộc ở chế độ nâng cao.');
      if (!Number.isInteger(birthYear) || (birthYear || 0) < 1900 || (birthYear || 0) > 2100) {
        badRequest('Năm sinh không hợp lệ (1900-2100).');
      }
      if (birthMonth !== null && (!Number.isInteger(birthMonth) || birthMonth < 1 || birthMonth > 12)) {
        badRequest('Tháng sinh không hợp lệ (1-12).');
      }
      if (birthDay !== null && birthMonth === null) badRequest('Cần nhập tháng nếu có ngày sinh.');
      if (birthDay !== null && (!Number.isInteger(birthDay) || birthDay < 1 || birthDay > 31)) {
        badRequest('Ngày sinh không hợp lệ (1-31).');
      }
      if (birthDay !== null && birthMonth !== null) {
        const daysInMonth = new Date(birthYear || 2000, birthMonth, 0).getDate();
        if (birthDay > daysInMonth) badRequest('Ngày sinh không tồn tại trong tháng đã chọn.');
      }
      if (!branch || !isAllowedBranch(branch)) badRequest('Nhánh không hợp lệ.');
      if (!Number.isInteger(generation) || !isAllowedGeneration(generation || 0)) {
        badRequest('Đời thứ không hợp lệ (1-15).');
      }
      profile = {
        full_name: fullName,
        birth_year: birthYear,
        birth_month: birthMonth,
        birth_day: birthDay,
        branch,
        generation,
        address,
        profile_completed_at: new Date(),
      };
    }

    if (await this.prisma.profiles.findUnique({ where: { phone_number: phone }, select: { id: true } })) {
      httpError(409, 'So dien thoai da ton tai.');
    }
    const email = buildOtpAliasEmail(phone);
    if (await this.prisma.users.findUnique({ where: { email }, select: { id: true } })) {
      httpError(409, 'Tai khoan voi so dien thoai nay da ton tai.');
    }

    try {
      const created = await this.users.createUser({
        email,
        password: DEFAULT_RESET_PASSWORD,
        emailConfirmed: true,
        userMetadata: { phone_number: phone, auth_method: 'phone_password' },
        role: roleRaw as user_role_enum,
        isActive,
        profile: { ...profile, phone_number: phone, phone_auth_expires_at: null },
      });
      return { id: created.id };
    } catch (e) {
      if (isPrismaError(e, 'P2002')) httpError(409, 'So dien thoai da ton tai.');
      throw e;
    }
  }
}
