// db:counts (plan 1.5, AC 4/6/26): row counts of the 15 prod public tables in the dump (COPY
// blocks, recorded by restore-raw.sh) vs giapha_raw vs giapha, documents per metadata->>'type',
// and auth.users id set == users id set. Any other public table is reported; exit 1 on mismatch.
import { connect, fail, log, one, q, readState } from './lib/db';

const KNOWN = [
  'additional_data_requests', 'auth_rate_limits', 'blog_categories', 'blog_post_categories',
  'blog_post_tags', 'blog_posts', 'blog_tags', 'chat_sessions', 'custom_events', 'documents',
  'person_details_private', 'persons', 'phone_otp_requests', 'profiles', 'relationships',
];
const NEW_TABLES = ['users', 'refresh_tokens', '_prisma_migrations'];

async function tables(c: ReturnType<typeof connect>): Promise<string[]> {
  const rows = await q<{ t: string }>(c,
    `SELECT table_name AS t FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`);
  return rows.map((r) => r.t);
}

async function main(): Promise<void> {
  const dump = readState().dump_counts ?? {};
  const raw = connect('giapha_raw');
  const giapha = connect('giapha');
  const problems: string[] = [];
  try {
    const rawTables = await tables(raw);
    const newTables = await tables(giapha);
    for (const t of KNOWN) {
      if (!rawTables.includes(t)) problems.push(`${t} missing in giapha_raw`);
      if (!newTables.includes(t)) problems.push(`${t} missing in giapha`);
    }
    const extraRaw = rawTables.filter((t) => !KNOWN.includes(t));
    const extraNew = newTables.filter((t) => !KNOWN.includes(t) && !NEW_TABLES.includes(t));
    if (extraRaw.length) problems.push(`unexpected tables in giapha_raw: ${extraRaw.join(', ')}`);
    if (extraNew.length) problems.push(`unexpected tables in giapha: ${extraNew.join(', ')}`);

    console.log('table                      dump    raw  giapha');
    for (const t of KNOWN) {
      const d = dump[`public.${t}`];
      const r = await one<number>(raw, `SELECT count(*)::int FROM public."${t}"`);
      const g = await one<number>(giapha, `SELECT count(*)::int FROM public."${t}"`);
      const ok = r === g && (d === undefined || d === r);
      if (!ok) problems.push(`${t}: dump=${d} raw=${r} giapha=${g}`);
      if (d === undefined) problems.push(`${t}: no dump count in .db-state.json (re-run db:restore)`);
      console.log(`${t.padEnd(26)} ${String(d ?? '?').padStart(5)} ${String(r).padStart(6)} ${String(g).padStart(7)}${ok ? '' : '  <-- MISMATCH'}`);
    }

    // documents per type (AC 6 / AI AC 5)
    const perType = async (c: typeof raw) =>
      Object.fromEntries((await q<{ t: string | null; n: number }>(c,
        `SELECT metadata->>'type' AS t, count(*)::int AS n FROM public.documents GROUP BY 1 ORDER BY 1`))
        .map((r) => [r.t ?? '<null>', r.n]));
    const rawTypes = await perType(raw);
    const newTypes = await perType(giapha);
    console.log(`documents per type: raw=${JSON.stringify(rawTypes)} giapha=${JSON.stringify(newTypes)}`);
    if (JSON.stringify(rawTypes) !== JSON.stringify(newTypes)) problems.push('documents per-type counts differ');
    const hasVector = await one<boolean>(giapha, `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector')`);
    if (!hasVector) problems.push('pg_extension has no vector in giapha');

    // users: id set equality with auth.users (AC 4)
    const idsSql = (tbl: string) => `SELECT count(*)::int AS n, md5(string_agg(id::text, ',' ORDER BY id)) AS h FROM ${tbl}`;
    const [a] = await q<{ n: number; h: string }>(raw, idsSql('auth.users'));
    const [u] = await q<{ n: number; h: string }>(giapha, idsSql('public.users'));
    const sameIds = a.n === u.n && a.h === u.h;
    console.log(`auth.users=${a.n} users=${u.n} id_set_equal=${sameIds}`);
    if (!sameIds) problems.push('auth.users id set != users id set');
    const rt = await one<number>(giapha, 'SELECT count(*)::int FROM public.refresh_tokens');
    console.log(`refresh_tokens=${rt} (new table)`);
  } finally {
    await raw.$disconnect();
    await giapha.$disconnect();
  }
  if (problems.length) fail(problems.join('; '));
  log(`PASS: ${KNOWN.length} tables + users id set`);
}

main().catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
