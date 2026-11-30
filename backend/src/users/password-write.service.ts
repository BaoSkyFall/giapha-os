import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service';

type Db = Prisma.TransactionClient | PrismaService;

/**
 * The ONLY writer of users.password_hash (G-PW). Called exclusively from explicit user/admin
 * actions: register, change, forgot/reset, admin reset. Never from a login path.
 * Hashes use the `$2a$` tag (cost 10) like GoTrue/pgcrypto; for 6-digit PINs $2a$ and $2b$
 * compute identically, so only the version tag differs from bcryptjs' default output.
 */
@Injectable()
export class PasswordWriteService {
  constructor(private readonly prisma: PrismaService) {}

  static hash(plain: string): string {
    return bcrypt.hashSync(plain, 10).replace(/^\$2[aby]\$/, '$2a$');
  }

  async setPassword(userId: string, plain: string, db: Db = this.prisma): Promise<void> {
    await db.users.update({
      where: { id: userId },
      data: { password_hash: PasswordWriteService.hash(plain), updated_at: new Date() },
    });
  }
}
