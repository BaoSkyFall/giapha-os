import { Injectable } from '@nestjs/common';
import { Prisma, user_role_enum } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PasswordWriteService } from './password-write.service';

type Db = Prisma.TransactionClient;

export interface CreateUserInput {
  email: string;
  password: string;
  phone?: string | null;
  userMetadata?: Record<string, unknown>;
  role?: user_role_enum;
  isActive?: boolean;
  emailConfirmed?: boolean;
  profile?: Omit<Prisma.profilesUncheckedCreateInput, 'id' | 'role' | 'is_active'>;
}

/**
 * Plan 2.5: replaces the auth.users triggers handle_new_user + handle_first_user_confirmation
 * (bodies in scripts/db/legacy-functions.sql): the first user ever is an active, confirmed admin;
 * everyone else gets a profile with the requested role (default member, active by default).
 */
@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordWriteService,
  ) {}

  createUser(input: CreateUserInput, db?: Db): Promise<{ id: string; role: user_role_enum; isFirst: boolean }> {
    if (db) return this.createIn(db, input);
    return this.prisma.$transaction((tx) => this.createIn(tx, input));
  }

  private async createIn(tx: Db, input: CreateUserInput) {
    // serialize the "is this the first user?" decision across concurrent registrations
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('giapha.users.create'))`;
    const isFirst = (await tx.users.count()) === 0;
    const now = new Date();
    const user = await tx.users.create({
      data: {
        email: input.email,
        phone: input.phone ?? null,
        email_confirmed_at: isFirst || input.emailConfirmed ? now : null,
        last_sign_in_at: isFirst ? now : null,
        user_metadata: (input.userMetadata ?? {}) as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    await this.passwords.setPassword(user.id, input.password, tx);
    const role: user_role_enum = isFirst ? 'admin' : (input.role ?? 'member');
    await tx.profiles.create({
      data: { ...(input.profile ?? {}), id: user.id, role, is_active: isFirst ? true : (input.isActive ?? true) },
    });
    return { id: user.id, role, isFirst };
  }
}
