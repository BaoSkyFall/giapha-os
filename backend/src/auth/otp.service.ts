import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import type { Env } from '../config/env';

export const OTP_LENGTH = 6;
export const OTP_EXPIRES_MS = 5 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_COOLDOWN_MS = 30 * 1000;
export const OTP_SEND_LIMIT_HOUR = 5;
export const OTP_SEND_LIMIT_DAY = 10;
export const RESET_GRANT_TTL_MS = 10 * 60 * 1000;

/**
 * Port of frontend/utils/auth/{otp,reset-grant}.ts (plan 2.4). Byte-compatible with the
 * captured vectors in test/fixtures/auth/otp-vectors.json when OTP_CODE_SALT is the same value.
 * Reset-grant pepper: RESET_GRANT_PEPPER, else OTP_CODE_SALT (legacy: OTP_PASSWORD_PEPPER || OTP_CODE_SALT).
 */
@Injectable()
export class OtpService {
  private readonly salt: string;
  private readonly pepper: string;

  constructor(config: ConfigService<Env, true>) {
    this.salt = config.get('OTP_CODE_SALT', { infer: true });
    this.pepper = config.get('RESET_GRANT_PEPPER', { infer: true }) || this.salt;
  }

  hashOtpCode(phoneNumber: string, code: string): string {
    return createHash('sha256').update(`${phoneNumber}:${code}:${this.salt}`).digest('hex');
  }

  verifyOtpCode(phoneNumber: string, code: string, expectedHash: string): boolean {
    const actual = Buffer.from(this.hashOtpCode(phoneNumber, code), 'hex');
    const expected = Buffer.from(expectedHash, 'hex');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  createResetGrant(): string {
    return randomBytes(24).toString('hex');
  }

  hashResetGrant(resetGrant: string): string {
    return createHash('sha256').update(`${resetGrant}:${this.pepper}`).digest('hex');
  }
}
