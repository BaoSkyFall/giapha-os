import * as bcrypt from 'bcryptjs';
import { PasswordWriteService } from '../users/password-write.service';
import { PasswordService } from './password.service';

/** $2a$ hash as GoTrue/pgcrypto produce it (bcryptjs emits $2b$; identical for PINs). */
const hash2a = (pin: string) => bcrypt.hashSync(pin, 4).replace(/^\$2b\$/, '$2a$');

describe('PasswordService (G-PW)', () => {
  const svc = new PasswordService();

  it('verifies existing $2a$ hashes with the 6-digit PIN', async () => {
    const h = hash2a('135790');
    expect(h.startsWith('$2a$')).toBe(true);
    await expect(svc.verify('135790', h)).resolves.toBe(true);
    await expect(svc.verify('135791', h)).resolves.toBe(false);
  });

  it('verifies $2b$ hashes too', async () => {
    await expect(svc.verify('000000', bcrypt.hashSync('000000', 4))).resolves.toBe(true);
  });

  it('fails closed on NULL / empty / malformed hashes', async () => {
    await expect(svc.verify('000000', null)).resolves.toBe(false);
    await expect(svc.verify('000000', undefined)).resolves.toBe(false);
    await expect(svc.verify('000000', '')).resolves.toBe(false);
    await expect(svc.verify('000000', 'not-a-hash')).resolves.toBe(false);
  });

  it('PasswordWriteService emits $2a$ hashes that verify', async () => {
    const h = PasswordWriteService.hash('246801');
    expect(h).toMatch(/^\$2a\$10\$/);
    await expect(svc.verify('246801', h)).resolves.toBe(true);
  });
});
