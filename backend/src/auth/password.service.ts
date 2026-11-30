import { Injectable } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';

export const PHONE_PASSWORD_LENGTH = 6;
export const isValidPhonePassword = (value: string): boolean =>
  new RegExp(`^\\d{${PHONE_PASSWORD_LENGTH}}$`).test(value);

/**
 * G-PW (plan 2.1): verification only. bcryptjs.compare against the hash copied byte-identically
 * from auth.users ($2a$ from GoTrue/pgcrypto). This service never writes, rehashes or "upgrades"
 * a hash — writes live exclusively in users/password-write.service.ts.
 */
@Injectable()
export class PasswordService {
  async verify(plain: string, hash: string | null | undefined): Promise<boolean> {
    if (!hash) return false;
    try {
      return await bcrypt.compare(plain, hash);
    } catch {
      return false;
    }
  }
}
