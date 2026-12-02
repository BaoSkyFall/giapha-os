import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import { OtpService } from './otp.service';
import { buildOtpAliasEmail, normalizeVietnamPhone } from './phone';

// Vectors captured from frontend/utils/auth/{otp,reset-grant,phone}.ts with a fixed test salt
// (scripts/auth/capture-otp-vectors.ts) BEFORE this service was written (plan 2.4, AC 10).
const vectors = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '..', '..', 'test', 'fixtures', 'auth', 'otp-vectors.json'), 'utf8'),
) as {
  salt: string;
  hashOtpCode: { phoneNumber: string; code: string; hash: string }[];
  hashResetGrant: { resetGrant: string; hash: string }[];
  normalizeVietnamPhone: { input: string; output: string }[];
  buildOtpAliasEmail: { phoneNumber: string; email: string }[];
};

const service = (env: Record<string, string | undefined>) =>
  new OtpService({ get: (k: string) => env[k] } as unknown as ConfigService<never, true>);

describe('OtpService matches otp-vectors.json', () => {
  const otp = service({ OTP_CODE_SALT: vectors.salt });

  it.each(vectors.hashOtpCode)('hashOtpCode($phoneNumber, $code)', ({ phoneNumber, code, hash }) => {
    expect(otp.hashOtpCode(phoneNumber, code)).toBe(hash);
    expect(otp.verifyOtpCode(phoneNumber, code, hash)).toBe(true);
    expect(otp.verifyOtpCode(phoneNumber, `${code}x`, hash)).toBe(false);
  });

  it.each(vectors.hashResetGrant)('hashResetGrant falls back to OTP_CODE_SALT', ({ resetGrant, hash }) => {
    expect(otp.hashResetGrant(resetGrant)).toBe(hash);
  });

  it('RESET_GRANT_PEPPER overrides the salt for reset grants only', () => {
    const peppered = service({ OTP_CODE_SALT: vectors.salt, RESET_GRANT_PEPPER: 'other' });
    const v = vectors.hashResetGrant[0];
    expect(peppered.hashResetGrant(v.resetGrant)).not.toBe(v.hash);
    expect(peppered.hashOtpCode(vectors.hashOtpCode[0].phoneNumber, vectors.hashOtpCode[0].code)).toBe(
      vectors.hashOtpCode[0].hash,
    );
  });

  it('a different salt yields different hashes', () => {
    const v = vectors.hashOtpCode[0];
    expect(service({ OTP_CODE_SALT: 'nope' }).hashOtpCode(v.phoneNumber, v.code)).not.toBe(v.hash);
  });

  it('reset grants are 48 hex chars', () => {
    expect(otp.createResetGrant()).toMatch(/^[0-9a-f]{48}$/);
  });

  it.each(vectors.normalizeVietnamPhone)('normalizeVietnamPhone($input)', ({ input, output }) => {
    expect(normalizeVietnamPhone(input)).toBe(output);
  });

  it.each(vectors.buildOtpAliasEmail)('buildOtpAliasEmail($phoneNumber)', ({ phoneNumber, email }) => {
    expect(buildOtpAliasEmail(phoneNumber)).toBe(email);
  });
});
