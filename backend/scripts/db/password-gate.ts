// G-PW password gate (plan 1.3, AC 34/36). Prints counts only — never hashes or identities.
//   db:password-gate            giapha_raw.auth.users vs giapha.public.users:
//                               count equal, 0 per-id hash mismatches (only ''->NULL allowed),
//                               md5(id||':'||hash) checksum equal; stores the checksum in
//                               .db-state.json and lists ''-hash users in .reports/empty-hash-users.csv
//   db:password-gate --recheck  giapha.public.users checksum == .db-state.json password_checksum
//                               (proves no step changed any hash since the transform)
import * as fs from 'fs';
import * as path from 'path';
import { REPORTS_DIR, connect, fail, log, mergeState, one, q, readState } from './lib/db';

const CHECKSUM_USERS = `SELECT md5(string_agg(id::text || ':' || coalesce(password_hash, ''), ',' ORDER BY id)) FROM public.users`;
const CHECKSUM_AUTH = `SELECT md5(string_agg(id::text || ':' || coalesce(NULLIF(encrypted_password, ''), ''), ',' ORDER BY id)) FROM auth.users`;

async function recheck(): Promise<void> {
  const stored = readState().password_checksum;
  if (!stored) fail('no password_checksum in .db-state.json (run db:transform / db:password-gate first)');
  const giapha = connect('giapha');
  try {
    const now = await one<string>(giapha, CHECKSUM_USERS);
    const users = await one<number>(giapha, 'SELECT count(*)::int FROM public.users');
    if (now !== stored) fail(`checksum CHANGED since transform (users=${users})`);
    log(`PASS --recheck: users=${users}, checksum unchanged since transform`);
  } finally {
    await giapha.$disconnect();
  }
}

async function gate(): Promise<void> {
  const raw = connect('giapha_raw');
  const giapha = connect('giapha');
  try {
    const nAuth = await one<number>(raw, 'SELECT count(*)::int FROM auth.users');
    const nUsers = await one<number>(giapha, 'SELECT count(*)::int FROM public.users');

    // per-id comparison across the two databases (kept in memory, never printed)
    const authRows = await q<{ id: string; h: string | null }>(
      raw, `SELECT id::text AS id, NULLIF(encrypted_password, '') AS h FROM auth.users`);
    const userRows = await q<{ id: string; h: string | null }>(
      giapha, `SELECT id::text AS id, password_hash AS h FROM public.users`);
    const byId = new Map(userRows.map((r) => [r.id, r.h]));
    let mismatches = 0;
    for (const a of authRows) {
      if (!byId.has(a.id) || byId.get(a.id) !== a.h) mismatches++;
    }
    const authIds = new Set(authRows.map((r) => r.id));
    mismatches += userRows.filter((u) => !authIds.has(u.id)).length;

    const cAuth = await one<string>(raw, CHECKSUM_AUTH);
    const cUsers = await one<string>(giapha, CHECKSUM_USERS);

    const empty = await q<{ id: string; email: string }>(
      raw, `SELECT id::text AS id, email FROM auth.users WHERE encrypted_password = '' ORDER BY id`);
    fs.mkdirSync(REPORTS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(REPORTS_DIR, 'empty-hash-users.csv'),
      ['id,email', ...empty.map((r) => `${r.id},${r.email}`)].join('\n') + '\n',
    );

    const ok = nAuth === nUsers && mismatches === 0 && cAuth === cUsers;
    log(`auth.users=${nAuth} users=${nUsers} mismatches=${mismatches} checksum_equal=${cAuth === cUsers} empty_hash_users=${empty.length} (.reports/empty-hash-users.csv)`);
    if (!ok) fail('G-PW gate FAILED');
    mergeState({
      password_checksum: cUsers,
      password_gate: { users: nUsers, mismatches, empty_hash_users: empty.length, checked_at: new Date().toISOString() },
    });
    log('PASS: checksum stored in .db-state.json');
  } finally {
    await raw.$disconnect();
    await giapha.$disconnect();
  }
}

(process.argv.includes('--recheck') ? recheck() : gate()).catch((e: unknown) =>
  fail(e instanceof Error ? e.message : String(e)),
);
