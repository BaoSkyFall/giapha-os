import { validateEnv } from './env';

const minimal = {
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5434/giapha',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  CHAT_GRANT_SECRET: 'b'.repeat(32),
  OTP_CODE_SALT: 'salt',
};

describe('validateEnv', () => {
  it('applies defaults for optional settings', () => {
    const env = validateEnv(minimal);
    expect(env.PORT).toBe(4000);
    expect(env.COOKIE_SECURE).toBe(false);
    expect(env.AI_RELOAD_ENABLED).toBe(true);
  });

  it('rejects a missing OTP_CODE_SALT (startup must fail, AC 3)', () => {
    const { OTP_CODE_SALT: _omit, ...rest } = minimal;
    expect(() => validateEnv(rest)).toThrow(/OTP_CODE_SALT/);
    expect(() => validateEnv({ ...rest, OTP_CODE_SALT: '' })).toThrow(/OTP_CODE_SALT/);
  });

  it('defaults the OTP gateway to stub mode', () => {
    expect(validateEnv(minimal).OTP_GATEWAY_MODE).toBe('stub');
  });

  it('requires EDGE_SHARED_SECRET (>= 32 chars) only in production', () => {
    expect(validateEnv(minimal).EDGE_SHARED_SECRET).toBeUndefined();
    const prod = { ...minimal, NODE_ENV: 'production' };
    expect(() => validateEnv(prod)).toThrow(/EDGE_SHARED_SECRET/);
    expect(() => validateEnv({ ...prod, EDGE_SHARED_SECRET: 'short' })).toThrow(/EDGE_SHARED_SECRET/);
    expect(validateEnv({ ...prod, EDGE_SHARED_SECRET: 'e'.repeat(32) }).NODE_ENV).toBe('production');
  });

  it('rejects a missing DATABASE_URL', () => {
    const { DATABASE_URL: _omit, ...rest } = minimal;
    expect(() => validateEnv(rest)).toThrow(/DATABASE_URL/);
  });
});
