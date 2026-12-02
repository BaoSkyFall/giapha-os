// db:smoke — Phase 1 exit probes on `giapha` (AC 5, AC 25 basis, iteration 7):
//  - the connection's search_path is `public, extensions`;
//  - f_unaccent('Phạm') = 'Pham';
//  - members-search fast path uses an index; a selective token uses idx_persons_name_search_trgm;
//    the trigram index is usable for '%pham%' (forced, since ~80% of rows match);
//  - match_documents runs through Prisma's own connection ($queryRaw) and equals the
//    schema-qualified OPERATOR(<vector schema>.<=>) query; the kNN query uses the HNSW index.
import { Prisma } from '@prisma/client';
import { connect, fail, log, one, q, readState } from './lib/db';
import { fastPathSql } from './search-parity';

async function plan(c: ReturnType<typeof connect>, sql: string, ...p: unknown[]): Promise<string> {
  const rows = await q<{ 'QUERY PLAN': string }>(c, `EXPLAIN ${sql}`, ...p);
  return rows.map((r) => r['QUERY PLAN']).join('\n');
}

async function main(): Promise<void> {
  const op = readState().vector_distance_operator ?? 'OPERATOR(public.<=>)';
  const c = connect('giapha');
  const problems: string[] = [];
  const check = (ok: boolean, msg: string) => {
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${msg}`);
    if (!ok) problems.push(msg);
  };
  try {
    const sp = await one<string>(c, 'SHOW search_path');
    check(sp === 'public, extensions', `search_path = ${sp}`);
    const un = await one<string>(c, `SELECT f_unaccent('Phạm')`);
    check(un === 'Pham', `f_unaccent('Phạm') = ${un}`);

    const fast = await plan(c, fastPathSql(1), '%pham%', 60);
    check(/Index Scan|Bitmap Index Scan|Index Only Scan/.test(fast),
      `fast path '%pham%' uses an index: ${(fast.match(/using (\w+)/) ?? [])[1] ?? 'none'}`);
    const selective = await plan(c, `SELECT id FROM public.persons WHERE name_search ILIKE $1`, '%thiep%');
    check(selective.includes('idx_persons_name_search_trgm'), `'%thiep%' uses idx_persons_name_search_trgm`);
    await c.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      const rows = await tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
        `EXPLAIN SELECT id FROM public.persons WHERE name_search ILIKE $1`, '%pham%');
      const forced = rows.map((r) => r['QUERY PLAN']).join('\n');
      check(forced.includes('idx_persons_name_search_trgm'), `'%pham%' can use idx_persons_name_search_trgm (seqscan off)`);
    });

    // match_documents through Prisma's own connection (tagged $queryRaw)
    const viaFn = await c.$queryRaw<{ id: string; similarity: number }[]>(Prisma.sql`
      SELECT id::text AS id, similarity FROM match_documents(
        (SELECT embedding FROM public.documents ORDER BY source_key LIMIT 1), 10, '{}'::jsonb)`);
    const viaOp = await q<{ id: string }>(c, `
      SELECT id::text AS id FROM public.documents
       ORDER BY embedding ${op} (SELECT embedding FROM public.documents ORDER BY source_key LIMIT 1)
       LIMIT 10`);
    check(viaFn.length === 10 && Math.abs(viaFn[0].similarity - 1) < 1e-6,
      `match_documents via $queryRaw: ${viaFn.length} rows, top similarity ${viaFn[0]?.similarity.toFixed(4)}`);
    check(JSON.stringify(viaFn.map((r) => r.id)) === JSON.stringify(viaOp.map((r) => r.id)),
      `match_documents ids/order == ORDER BY embedding ${op}`);
    const knn = await plan(c, `SELECT id FROM public.documents
       ORDER BY embedding ${op} (SELECT embedding FROM public.documents LIMIT 1) LIMIT 10`);
    check(knn.includes('documents_embedding_idx'), 'kNN ORDER BY ... LIMIT 10 uses HNSW documents_embedding_idx');
  } finally {
    await c.$disconnect();
  }
  if (problems.length) fail(problems.join('; '));
  log('PASS');
}

main().catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
