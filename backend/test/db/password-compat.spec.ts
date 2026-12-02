// G-PW real-hash bcrypt compatibility (plan 2.7, AC 35). Read-only against `giapha`.
//  (a) prefix census over users.password_hash: only $2a$/$2b$/$2y$/NULL allowed;
//  (b) for EVERY non-null hash, bcryptjs.compare('000000', h) === (extensions.crypt('000000', h) = h)
//      — pgcrypto has no $2b$/$2y$ support, those are checked with bcryptjs only;
//  (c) giapha_test $2a$ fixtures (incl. sampled real hashes) verify with their known test PINs.
// Prints counts only, never hashes or identities. Skipped (with a message) when DATABASE_URL is
// absent after loading backend/.env, or when SKIP_DB_TESTS=1.
import * as fs from 'fs';
import * as path from 'path';
import * as bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';
import * as dotenv from 'dotenv';

const BACKEND_DIR = path.resolve(__dirname, '..', '..');
dotenv.config({ path: path.join(BACKEND_DIR, '.env') });

const DEFAULT_MIGRATED_PASSWORD = '000000'; // frontend utils/auth/password.ts:2 on main
const ALLOWED = new Set(['$2a$', '$2b$', '$2y$', 'NULL']);
// SKIP_PROD_DB_TESTS=1 (CI): no restored prod copy `giapha` exists.
const enabled =
  !!process.env.DATABASE_URL && process.env.SKIP_DB_TESTS !== '1' && process.env.SKIP_PROD_DB_TESTS !== '1';
if (!enabled) {
  console.warn('[password-compat] skipped: DATABASE_URL not set (or SKIP_DB_TESTS=1); needs the local giapha DB');
}

function urlFor(db: string): string {
  const u = new URL(process.env.DATABASE_URL as string);
  u.pathname = `/${db}`;
  return u.toString();
}

(enabled ? describe : describe.skip)('password-compat (G-PW, AC 35)', () => {
  jest.setTimeout(300_000);
  let giapha: PrismaClient;

  beforeAll(() => {
    giapha = new PrismaClient({ datasourceUrl: urlFor('giapha') });
  });
  afterAll(async () => {
    await giapha?.$disconnect();
  });

  it('(a) prefix census: only bcrypt prefixes or NULL', async () => {
    const rows = await giapha.$queryRawUnsafe<{ p: string; n: number }[]>(
      `SELECT coalesce(substr(password_hash, 1, 4), 'NULL') AS p, count(*)::int AS n
         FROM public.users GROUP BY 1 ORDER BY 1`);
    console.log(`[password-compat] prefix census: ${rows.map((r) => `${r.p}=${r.n}`).join(' ')}`);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => !ALLOWED.has(r.p))).toEqual([]);
  });

  it("(b) bcryptjs agrees with pgcrypto extensions.crypt for '000000' on every real hash", async () => {
    const rows = await giapha.$queryRawUnsafe<{ h: string; pg: boolean | null }[]>(
      `SELECT password_hash AS h,
              CASE WHEN password_hash LIKE '$2a$%'
                   THEN extensions.crypt($1, password_hash) = password_hash END AS pg
         FROM public.users WHERE password_hash IS NOT NULL`, DEFAULT_MIGRATED_PASSWORD);
    let agree = 0;
    let jsOnly = 0;
    let defaultMatches = 0;
    for (const r of rows) {
      const js = await bcrypt.compare(DEFAULT_MIGRATED_PASSWORD, r.h);
      if (js) defaultMatches++;
      if (r.pg === null) {
        jsOnly++; // $2b$/$2y$: pgcrypto cannot evaluate; bcryptjs result is authoritative
        agree++;
      } else if (r.pg === js) {
        agree++;
      }
    }
    console.log(`[password-compat] hashes=${rows.length} agree=${agree} bcryptjs_only=${jsOnly} still_default_pin=${defaultMatches}`);
    expect(rows.length).toBeGreaterThan(0);
    expect(agree).toBe(rows.length);
  });

  it('(c) giapha_test $2a$ fixtures verify with their known test PINs', async () => {
    const fixture = JSON.parse(
      fs.readFileSync(path.join(BACKEND_DIR, 'test', 'fixtures', 'db', 'seed-test.json'), 'utf8'),
    ) as { users: { email: string; pin: string }[] };
    const test = new PrismaClient({ datasourceUrl: urlFor('giapha_test') });
    try {
      const rows = await test.$queryRawUnsafe<{ email: string; h: string }[]>(
        `SELECT email, password_hash AS h FROM public.users WHERE email LIKE '%fixture.test' OR email LIKE 'member-849000000%'`);
      if (rows.length === 0) {
        console.warn('[password-compat] (c) giapha_test has no fixtures (run npm run db:seed-test)');
      }
      const pins = new Map(fixture.users.map((u) => [u.email, u.pin]));
      let verified = 0;
      for (const r of rows) {
        expect(r.h.startsWith('$2a$')).toBe(true);
        const pin = pins.get(r.email) ?? (r.email.startsWith('sampled-') ? DEFAULT_MIGRATED_PASSWORD : undefined);
        expect(pin).toBeDefined();
        const [{ ok }] = await test.$queryRawUnsafe<{ ok: boolean }[]>(
          `SELECT extensions.crypt($1, $2) = $2 AS ok`, pin, r.h);
        expect(await bcrypt.compare(pin as string, r.h)).toBe(true);
        expect(ok).toBe(true);
        verified++;
      }
      console.log(`[password-compat] giapha_test fixtures verified=${verified}`);
    } finally {
      await test.$disconnect();
    }
  });
});
