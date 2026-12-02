// db:search-parity (plan 1.6, AC 7): replays the members-search FAST PATH of
// frontend/app/api/members/search/route.ts (main) as SQL on `giapha` and compares the top-N ids
// with backend/test/fixtures/search-snapshot.json ({ path, topN, queries: [{ q, ids }] }),
// captured from the live app before cutover. Ordered comparison when the dump has
// persons.name_search (`fast`, from .db-state.json), set comparison when `legacy`.
// Skips (exit 0) with a message when the snapshot file does not exist yet.
//
// Fast path on main:  .from('persons').select('*')
//   .order('birth_year', { ascending: true, nullsFirst: false }).order('id', { ascending: true })
//   .limit(limit) + .ilike('name_search', `%${token}%`) for every token of tokenizeForSearch(q)
// Empty query: FEATURED_ROOT_IDS first (in that order), then the rest by birth_year/id.
import * as fs from 'fs';
import * as path from 'path';
import { BACKEND_DIR, connect, fail, log, q, readState } from './lib/db';

const SNAPSHOT = path.join(BACKEND_DIR, 'test', 'fixtures', 'search-snapshot.json');
const FEATURED_ROOT_IDS = [
  '0911c310-31cd-43c2-a705-67770bd074df',
  'c8ff761c-4a1d-47ac-9df8-43e27c3c7d0d',
  'ca91c50e-cb44-47a5-adda-9be76dc7ff9f',
  '935408e0-42e6-4a1b-a0f6-7025529e93b5',
  '1442c6b5-ca05-409f-b532-3585fbb2110f',
];

/** utils/textSearch.ts normalizeForSearch (main). */
export function normalizeForSearch(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[đĐ]/g, 'd')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .trim();
}

export const tokenizeForSearch = (value: string | null | undefined): string[] =>
  normalizeForSearch(value).split(' ').filter(Boolean);

/** The fast-path query: AND of `name_search ILIKE '%token%'`, ordered like PostgREST. */
export function fastPathSql(tokenCount: number): string {
  const where = Array.from({ length: tokenCount }, (_, i) => `name_search ILIKE $${i + 1}`).join(' AND ');
  return `SELECT id::text AS id FROM public.persons
           ${where ? `WHERE ${where}` : ''}
           ORDER BY birth_year ASC NULLS LAST, id ASC
           LIMIT $${tokenCount + 1}`;
}

type Snapshot = { path?: 'fast' | 'legacy'; topN?: number; queries: { q: string; ids: string[] }[] };

async function main(): Promise<void> {
  if (!fs.existsSync(SNAPSHOT)) {
    log(`SKIP: ${path.relative(BACKEND_DIR, SNAPSHOT)} not found (captured by frontend/scripts/capture-search-snapshot.mjs)`);
    return;
  }
  const snap = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8')) as Snapshot;
  const hasNameSearch = readState().has_name_search;
  const mode = hasNameSearch === false ? 'legacy' : 'fast';
  if (snap.path && snap.path !== mode) log(`note: snapshot path=${snap.path}, dump path=${mode}`);
  const topN = snap.topN ?? 10;

  const c = connect('giapha');
  const failures: string[] = [];
  try {
    for (const { q: query, ids: expected } of snap.queries) {
      const tokens = tokenizeForSearch(query);
      let got: string[];
      if (tokens.length === 0) {
        const rest = await q<{ id: string }>(c,
          `SELECT id::text AS id FROM public.persons WHERE NOT (id = ANY($1::uuid[]))
            ORDER BY birth_year ASC NULLS LAST, id ASC LIMIT $2`, FEATURED_ROOT_IDS, topN);
        const featured = await q<{ id: string }>(c,
          `SELECT id::text AS id FROM public.persons WHERE id = ANY($1::uuid[])`, FEATURED_ROOT_IDS);
        const present = new Set(featured.map((r) => r.id));
        got = [...FEATURED_ROOT_IDS.filter((id) => present.has(id)), ...rest.map((r) => r.id)].slice(0, topN);
      } else {
        got = (await q<{ id: string }>(c, fastPathSql(tokens.length), ...tokens.map((t) => `%${t}%`), topN))
          .map((r) => r.id);
      }
      const exp = expected.slice(0, topN);
      const same = mode === 'fast'
        ? JSON.stringify(got) === JSON.stringify(exp)
        : got.length === exp.length && exp.every((id) => got.includes(id));
      console.log(`${same ? 'OK  ' : 'DIFF'} ${JSON.stringify(query).padEnd(24)} expected=${exp.length} got=${got.length}`);
      if (!same) failures.push(query);
    }
  } finally {
    await c.$disconnect();
  }
  if (failures.length) fail(`${failures.length}/${snap.queries.length} queries differ (${mode}): ${failures.map((f) => JSON.stringify(f)).join(', ')}`);
  log(`PASS: ${snap.queries.length} queries, top-${topN} ${mode === 'fast' ? 'ordered' : 'set-equal'}`);
}

if (require.main === module) {
  main().catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
}
