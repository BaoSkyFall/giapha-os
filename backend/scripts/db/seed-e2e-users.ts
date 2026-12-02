// db:seed-e2e (plan 1.7): giapha_e2e := TEMPLATE giapha (full transformed prod copy), then adds
// the synthetic e2e accounts from test/fixtures/db/e2e-users.json (bcrypt $2a$ of test PINs).
// Existing users and their hashes are never modified (G-PW); the gate checksum is re-verified
// on giapha_e2e for the copied prod users. Then upserts the synthetic AI-advisor persons
// (test/fixtures/db/e2e-ai-persons.json, see seed-e2e-persons.ts).
import * as fs from 'fs';
import * as path from 'path';
import { BACKEND_DIR, bcrypt2a, connect, fail, log, migrateDeploy, one, readState, recreateDatabase } from './lib/db';
import { E2E_DB, seedE2EPersons } from './seed-e2e-persons';

type E2EUser = { id: string; email: string; pin: string; role: string; phone: string | null; full_name: string };
const FIXTURE = path.join(BACKEND_DIR, 'test', 'fixtures', 'db', 'e2e-users.json');

async function main(): Promise<void> {
  const users = (JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as { users: E2EUser[] }).users;
  log('recreate giapha_e2e from template giapha');
  await recreateDatabase('giapha_e2e', 'giapha');
  // The template may lag behind the branch (e.g. new chat_sessions columns): bring giapha_e2e up to date.
  log('prisma migrate deploy on giapha_e2e');
  migrateDeploy('giapha_e2e');
  const c = connect('giapha_e2e');
  try {
    const ids = users.map((u) => u.id);
    const before = await one<string>(c,
      `SELECT md5(string_agg(id::text || ':' || coalesce(password_hash, ''), ',' ORDER BY id)) FROM public.users`);
    const stored = readState().password_checksum;
    if (stored && before !== stored) fail('giapha_e2e copy does not match the G-PW checksum of giapha');
    await c.$transaction(async (tx) => {
      for (const u of users) {
        const clash = await tx.$queryRawUnsafe<{ n: number }[]>(
          `SELECT count(*)::int AS n FROM public.users u LEFT JOIN public.profiles p ON p.id = u.id
            WHERE u.id = $1::uuid OR u.email = $2 OR ($3::text IS NOT NULL AND p.phone_number = $3)`,
          u.id, u.email, u.phone);
        if (clash[0].n > 0) throw new Error(`e2e fixture user collides with an existing user (${u.role})`);
        await tx.$executeRawUnsafe(
          `INSERT INTO public.users (id, email, password_hash, phone, email_confirmed_at, user_metadata)
           VALUES ($1::uuid, $2, $3, NULL, now(), $4::jsonb)`,
          u.id, u.email, bcrypt2a(u.pin),
          JSON.stringify(u.phone ? { phone_number: u.phone, auth_method: 'phone_password' } : {}));
        await tx.$executeRawUnsafe(
          `INSERT INTO public.profiles (id, role, is_active, phone_number, full_name, profile_completed_at)
           VALUES ($1::uuid, $2::public.user_role_enum, true, $3, $4, now())`,
          u.id, u.role, u.phone, u.full_name);
      }
    });
    const after = await one<string>(c,
      `SELECT md5(string_agg(id::text || ':' || coalesce(password_hash, ''), ',' ORDER BY id)) FROM public.users
        WHERE id <> ALL($1::uuid[])`, ids);
    if (after !== before) fail('existing user hashes changed on giapha_e2e');
    await seedE2EPersons(c, E2E_DB);
    const n = await one<number>(c, 'SELECT count(*)::int FROM public.users');
    log(`giapha_e2e ready: users=${n} (+${users.length} e2e accounts); prod hashes unchanged`);
  } finally {
    await c.$disconnect();
  }
}

main().catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
