// Captures OTP / reset-grant / phone vectors from the legacy frontend helpers (plan 2.4) into
// test/fixtures/auth/otp-vectors.json, so the NestJS OtpService can be proven byte-compatible.
// Run with a FIXED test salt (never the prod one):
//   OTP_CODE_SALT=giapha-test-otp-salt npx ts-node --transpile-only scripts/auth/capture-otp-vectors.ts
import * as fs from 'fs';
import * as path from 'path';

const SALT = process.env.OTP_CODE_SALT;
if (!SALT) throw new Error('set OTP_CODE_SALT to the fixed test value');
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.OTP_PASSWORD_PEPPER;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const otp = require('../../../frontend/utils/auth/otp');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const grant = require('../../../frontend/utils/auth/reset-grant');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const phone = require('../../../frontend/utils/auth/phone');

const phones = ['+84900000003', '+84912345678', '+841234567890'];
const codes = ['000000', '123456', '987654', 'req_abc123', '5f2b1c9e-provider-id'];
const hashes = phones.flatMap((p) =>
  codes.map((c) => ({ phoneNumber: p, code: c, hash: otp.hashOtpCode(p, c) as string })),
);
const grants = ['a'.repeat(48), '0123456789abcdef0123456789abcdef0123456789abcdef', 'deadbeef'].map((g) => ({
  resetGrant: g,
  hash: grant.hashResetGrant(g) as string,
}));
const normalize = ['0900000003', '+84900000003', '84900000003', ' 090 000 0003 ', '0123456789'].map((input) => ({
  input,
  output: phone.normalizeVietnamPhone(input) as string,
}));
const aliases = phones.map((p) => ({ phoneNumber: p, email: otp.buildOtpAliasEmail(p) as string }));

const out = {
  _comment:
    'Captured from frontend/utils/auth/{otp,reset-grant,phone}.ts with a fixed TEST salt (not prod). Regenerate via scripts/auth/capture-otp-vectors.ts.',
  salt: SALT,
  hashOtpCode: hashes,
  hashResetGrant: grants,
  normalizeVietnamPhone: normalize,
  buildOtpAliasEmail: aliases,
};
const file = path.resolve(__dirname, '..', '..', 'test', 'fixtures', 'auth', 'otp-vectors.json');
fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
console.log(`wrote ${hashes.length} otp + ${grants.length} grant vectors -> ${path.relative(process.cwd(), file)}`);
