// G-PW (plan 5.5, AC 36): `ops:migrate-default-password` without flags is a dry-run that performs
// ZERO writes. Runs the script against `giapha` and proves the checksum over id||password_hash is
// unchanged. Also checks that --execute without the confirm token / ALLOW_PASSWORD_RESET refuses.
// Prints counts / exit codes only, never hashes or identities. Skipped like password-compat.
import { spawnSync } from 'child_process';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import * as dotenv from 'dotenv';

const BACKEND_DIR = path.resolve(__dirname, '..', '..');
dotenv.config({ path: path.join(BACKEND_DIR, '.env') });

// SKIP_PROD_DB_TESTS=1 (CI): no restored prod copy `giapha` exists.
const enabled =
  !!process.env.DATABASE_URL && process.env.SKIP_DB_TESTS !== '1' && process.env.SKIP_PROD_DB_TESTS !== '1';
const SCRIPT = path.join(BACKEND_DIR, 'scripts', 'ops', 'migrate-default-password.ts');
const TS_NODE = path.join(BACKEND_DIR, 'node_modules', 'ts-node', 'dist', 'bin.js');

function urlFor(db: string): string {
  const u = new URL(process.env.DATABASE_URL as string);
  u.pathname = `/${db}`;
  return u.toString();
}

function run(args: string[]) {
  const env = { ...process.env };
  delete env.ALLOW_PASSWORD_RESET; // the reset must never be enabled from this test
  const r = spawnSync(process.execPath, [TS_NODE, '--transpile-only', SCRIPT, '--db=giapha', ...args], {
    cwd: BACKEND_DIR,
    env,
    encoding: 'utf8',
    timeout: 120000,
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

(enabled ? describe : describe.skip)('ops:migrate-default-password safety (G-PW, AC 36)', () => {
  const prisma = enabled ? new PrismaClient({ datasourceUrl: urlFor('giapha') }) : (null as unknown as PrismaClient);

  const checksum = async (): Promise<string> => {
    const rows = await prisma.$queryRawUnsafe<{ c: string }[]>(
      `SELECT md5(coalesce(string_agg(id::text || '|' || coalesce(password_hash, ''), ',' ORDER BY id), '')) AS c
         FROM public.users`,
    );
    return rows[0].c;
  };

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('without flags: dry-run, exit 0, zero writes', async () => {
    const before = await checksum();
    const r = run([]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('Writes: 0');
    expect(await checksum()).toBe(before);
  });

  it('--execute without confirm / ALLOW_PASSWORD_RESET: refuses, zero writes', async () => {
    const before = await checksum();
    expect(run(['--execute']).status).toBe(1);
    expect(run(['--execute', '--confirm=YES_I_UNDERSTAND']).status).toBe(1);
    expect(await checksum()).toBe(before);
  });
});
