// db:seed-test (plan 1.7): giapha_test := fresh DB + `prisma migrate deploy` (0_baseline: D11
// extensions + search_path) + synthetic fixtures (test/fixtures/db/seed-test.json):
//  - users/profiles with bcrypt $2a$ hashes of known test PINs (generated at seed time);
//  - up to 3 REAL $2a$ hashes sampled from giapha that verify the documented default PIN
//    ('000000'), re-keyed to anonymized fixture ids/emails (skipped when giapha is absent);
//  - persons/relationships/private details/events/blog;
//  - 20 documents with deterministic 384-d embeddings, content_hash/source_key per iteration 7.
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { BACKEND_DIR, bcrypt2a, connect, fail, log, migrateDeploy, one, q, recreateDatabase } from './lib/db';

// Target DB: the database named in DATABASE_URL_TEST (CI uses its own), default giapha_test.
const DB = process.env.DATABASE_URL_TEST
  ? decodeURIComponent(new URL(process.env.DATABASE_URL_TEST).pathname.slice(1))
  : 'giapha_test';
if (['giapha', 'giapha_raw', 'postgres', ''].includes(DB)) {
  throw new Error(`refusing to recreate database "${DB}" (DATABASE_URL_TEST must name a scratch test DB)`);
}
/** CI has no restored prod copy: never touch `giapha` when the prod-dump tests are skipped. */
const SKIP_PROD_DB = process.env.SKIP_PROD_DB_TESTS === '1';
export const FIXTURE_FILE = path.join(BACKEND_DIR, 'test', 'fixtures', 'db', 'seed-test.json');
const DEFAULT_PIN = '000000';
const SAMPLED_PREFIX = '00000000-0000-4000-8000-0000000001';

type Fixture = {
  users: { id: string; email: string; pin: string; role: string; is_active: boolean; phone: string | null;
           email_confirmed: boolean; full_name: string | null }[];
  persons: { id: string; full_name: string; gender: string; birth_year: number | null; generation: number | null;
             is_deceased: boolean; is_in_law?: boolean; branch: string | null }[];
  relationships: { type: string; person_a: string; person_b: string }[];
  person_details_private: { person_id: string; phone_number: string; occupation: string; current_residence: string }[];
  custom_events: { id: string; name: string; event_date: string; status: string; created_by: string }[];
  blog: { categories: { id: string; name: string; slug: string }[]; tags: { id: string; name: string }[];
          posts: { id: string; title: string; slug: string; status: string; author_id: string }[] };
  documents: { count: number; dimensions: number };
};

/** Deterministic unit vector for fixture document i. */
export function fixtureEmbedding(i: number, dims: number): number[] {
  const v = Array.from({ length: dims }, (_, j) => Math.sin((i + 1) * (j + 1) * 0.013) + Math.cos((j + 3) * 0.07));
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => Number((x / norm).toFixed(6)));
}

async function sampleRealHashes(): Promise<string[]> {
  if (SKIP_PROD_DB) return [];
  const giapha = connect('giapha');
  try {
    const ok = await one<boolean>(giapha, `SELECT to_regclass('public.users') IS NOT NULL`);
    if (!ok) return [];
    const rows = await q<{ h: string }>(giapha,
      `SELECT password_hash AS h FROM public.users
        WHERE password_hash LIKE '$2a$%' AND extensions.crypt($1, password_hash) = password_hash
        ORDER BY md5(id::text) LIMIT 3`, DEFAULT_PIN);
    return rows.map((r) => r.h);
  } catch {
    return [];
  } finally {
    await giapha.$disconnect();
  }
}

async function main(): Promise<void> {
  const fx = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8')) as Fixture;
  const sampled = await sampleRealHashes();

  log(`recreate ${DB} + prisma migrate deploy (0_baseline)`);
  await recreateDatabase(DB);
  migrateDeploy(DB);

  const c = connect(DB);
  try {
    // users + profiles (the first fixture user is the admin, like the first prod user)
    const users = [
      ...fx.users.map((u) => ({ ...u, hash: bcrypt2a(u.pin) })),
      ...sampled.map((h, i) => ({
        id: `${SAMPLED_PREFIX}${String(i + 1).padStart(2, '0')}`, email: `sampled-${i + 1}@fixture.test`,
        pin: DEFAULT_PIN, role: 'member', is_active: true, phone: null, email_confirmed: true, full_name: null, hash: h,
      })),
    ];
    await c.$transaction(async (tx) => {
      const run = (sql: string, ...p: unknown[]) => tx.$executeRawUnsafe(sql, ...p);
      for (const u of users) {
        await run(
          `INSERT INTO public.users (id, email, password_hash, phone, email_confirmed_at, user_metadata)
           VALUES ($1::uuid, $2, $3, $4, CASE WHEN $5 THEN now() END, $6::jsonb)`,
          u.id, u.email, u.hash, u.phone, u.email_confirmed,
          JSON.stringify(u.phone ? { phone_number: u.phone, auth_method: 'phone_password' } : {}));
        await run(
          `INSERT INTO public.profiles (id, role, is_active, phone_number, full_name, profile_completed_at)
           VALUES ($1::uuid, $2::public.user_role_enum, $3, $4, $5, CASE WHEN $5::text IS NOT NULL THEN now() END)`,
          u.id, u.role, u.is_active, u.phone, u.full_name);
      }
      for (const p of fx.persons) {
        await run(
          `INSERT INTO public.persons (id, full_name, gender, birth_year, generation, is_deceased, is_in_law, branch)
           VALUES ($1::uuid, $2, $3::public.gender_enum, $4, $5, $6, $7, $8)`,
          p.id, p.full_name, p.gender, p.birth_year, p.generation, p.is_deceased, p.is_in_law ?? false, p.branch);
      }
      for (const r of fx.relationships) {
        await run(`INSERT INTO public.relationships (type, person_a, person_b)
                   VALUES ($1::public.relationship_type_enum, $2::uuid, $3::uuid)`, r.type, r.person_a, r.person_b);
      }
      for (const d of fx.person_details_private) {
        await run(`INSERT INTO public.person_details_private (person_id, phone_number, occupation, current_residence)
                   VALUES ($1::uuid, $2, $3, $4)`, d.person_id, d.phone_number, d.occupation, d.current_residence);
      }
      for (const e of fx.custom_events) {
        await run(`INSERT INTO public.custom_events (id, name, event_date, status, created_by)
                   VALUES ($1::uuid, $2, $3::date, $4, $5::uuid)`, e.id, e.name, e.event_date, e.status, e.created_by);
      }
      for (const k of fx.blog.categories) {
        await run(`INSERT INTO public.blog_categories (id, name, slug) VALUES ($1::uuid, $2, $3)`, k.id, k.name, k.slug);
      }
      for (const t of fx.blog.tags) {
        await run(`INSERT INTO public.blog_tags (id, name) VALUES ($1::uuid, $2)`, t.id, t.name);
      }
      for (const b of fx.blog.posts) {
        await run(`INSERT INTO public.blog_posts (id, title, slug, content, status, author_id)
                   VALUES ($1::uuid, $2, $3, $2, $4::public.blog_post_status, $5::uuid)`,
          b.id, b.title, b.slug, b.status, b.author_id);
        await run(`INSERT INTO public.blog_post_categories (post_id, category_id) VALUES ($1::uuid, $2::uuid)`,
          b.id, fx.blog.categories[0].id);
        await run(`INSERT INTO public.blog_post_tags (post_id, tag_id) VALUES ($1::uuid, $2::uuid)`,
          b.id, fx.blog.tags[0].id);
      }
      const types = ['person', 'relationship', 'blog_post'];
      for (let i = 0; i < fx.documents.count; i++) {
        const type = types[i % types.length];
        const source = `fixture/${type}/${i}`;
        const content = `Tài liệu kiểm thử số ${i} (${type})`;
        const hash = createHash('sha256').update(content, 'utf8').digest('hex');
        await run(
          `INSERT INTO public.documents (content, metadata, embedding, content_hash, source_key)
           VALUES ($1, $2::jsonb, $3::public.vector, $4, $5)`,
          content, JSON.stringify({ source, type }), `[${fixtureEmbedding(i, fx.documents.dimensions).join(',')}]`,
          hash, `${source}#${hash}`);
      }
    });

    // post-seed assertions
    const hashRule = await one<number>(c,
      `SELECT count(*)::int FROM public.documents
        WHERE content_hash <> encode(extensions.digest(convert_to(content, 'UTF8'), 'sha256'), 'hex')
           OR source_key <> (metadata->>'source') || '#' || content_hash`);
    if (hashRule !== 0) fail(`${hashRule} documents violate the content_hash/source_key rule`);
    const top = await q<{ id: string }>(c,
      `SELECT id::text AS id FROM match_documents((SELECT embedding FROM public.documents ORDER BY source_key LIMIT 1), 3, '{}')`);
    if (top.length !== 3) fail('match_documents returned no rows on giapha_test');
    const counts = await q<{ t: string; n: number }>(c, `
      SELECT 'users' t, count(*)::int n FROM public.users UNION ALL
      SELECT 'persons', count(*)::int FROM public.persons UNION ALL
      SELECT 'relationships', count(*)::int FROM public.relationships UNION ALL
      SELECT 'documents', count(*)::int FROM public.documents`);
    log(`seeded ${counts.map((r) => `${r.t}=${r.n}`).join(' ')} (sampled real $2a$ hashes: ${sampled.length})`);
  } finally {
    await c.$disconnect();
  }
}

main().catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
