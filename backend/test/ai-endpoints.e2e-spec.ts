// AC 25 (AI 4): /v1/ai/* service-key endpoints against giapha_test, plus a read-only
// vector-search = match_documents parity check on the restored `giapha` (7,857 docs, HNSW).
// giapha_test `documents` are captured first and restored afterwards (PUT is a full replace).
// Skipped when DATABASE_URL_TEST is absent after loading backend/.env, or when SKIP_DB_TESTS=1.
import type { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import { createHash, createHmac, randomBytes } from 'crypto';
import * as dotenv from 'dotenv';
import * as path from 'path';
import request from 'supertest';
import { gzipSync } from 'zlib';

const BACKEND_DIR = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(BACKEND_DIR, '.env') });

const enabled = !!process.env.DATABASE_URL_TEST && process.env.SKIP_DB_TESTS !== '1';
if (!enabled) console.warn('[ai-endpoints] skipped: DATABASE_URL_TEST not set (or SKIP_DB_TESTS=1)');

// read-only parity on the restored DB; skipped in CI (SKIP_PROD_DB_TESTS=1, no prod copy)
const GIAPHA_URL = process.env.SKIP_PROD_DB_TESTS === '1' ? undefined : process.env.DATABASE_URL;
const SERVICE_KEY = `test-ai-key-${randomBytes(12).toString('hex')}`;
const PRIVATE_ALLOW_LIST = ['person_id', 'phone_number', 'occupation', 'current_residence'];
const DIM = 384;

/** Deterministic PRNG so failures reproduce. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32 - 0.5;
  };
}
const randomEmbedding = (r: () => number) => Array.from({ length: DIM }, () => Number(r().toFixed(6)));
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const vec = (e: number[]) => `[${e.join(',')}]`;

function docRow(source: string, content: string, r: () => number, extra: object = {}) {
  return {
    source_key: `${source}#${sha256(content)}`,
    content,
    metadata: { source, type: source.split(':')[0], ...extra },
    embedding: randomEmbedding(r),
    content_hash: sha256(content),
  };
}

/** An HS256 access-token-shaped cookie: the AI endpoints must ignore user sessions. */
function userCookie(): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub: '00000000-0000-0000-0000-000000000001',
    role: 'admin',
    exp: Math.floor(Date.now() / 1000) + 600,
  })}`;
  const sig = createHmac('sha256', process.env.JWT_ACCESS_SECRET ?? 'x').update(head).digest('base64url');
  return `gp_at=${head}.${sig}`;
}

interface StoredDoc {
  id: string;
  content: string | null;
  metadata: unknown;
  embedding: string | null;
  source_key: string | null;
  content_hash: string | null;
}

(enabled ? describe : describe.skip)('AI endpoints (AC 25)', () => {
  jest.setTimeout(120_000);
  let app: INestApplication;
  let prisma: PrismaClient;
  let original: StoredDoc[] = [];
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.DATABASE_URL_TEST;
    process.env.AI_SNAPSHOT_SERVICE_KEY = SERVICE_KEY;
    process.env.AI_RELOAD_ENABLED = 'false';
    // imported after env setup: ConfigModule.forRoot validates at import time
    const { Test } = await import('@nestjs/testing');
    const { AppModule } = await import('../src/app.module');
    const { useAiDocumentsBodyParser } = await import('../src/ai/ai-body-parser');
    const { PrismaService } = await import('../src/prisma/prisma.service');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: ['error'] });
    app.setGlobalPrefix('v1');
    app.use(cookieParser());
    app.use(compression());
    useAiDocumentsBodyParser(app, '64mb');
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    original = await prisma.$queryRaw<StoredDoc[]>`
      SELECT id, content, metadata, embedding::text AS embedding, source_key, content_hash
      FROM documents`;
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`DELETE FROM documents`;
        for (const d of original) {
          await tx.$executeRaw`
            INSERT INTO documents (id, content, metadata, embedding, source_key, content_hash)
            VALUES (${d.id}::uuid, ${d.content}, ${JSON.stringify(d.metadata)}::jsonb,
                    ${d.embedding}::public.vector, ${d.source_key}, ${d.content_hash})`;
        }
      });
    }
    await app?.close();
  });

  const routes: { method: 'get' | 'post' | 'put' | 'patch'; url: string; body?: object }[] = [
    { method: 'get', url: '/v1/ai/graph-snapshot' },
    { method: 'get', url: '/v1/ai/graph-snapshot?include=blog' },
    { method: 'post', url: '/v1/ai/vector-search', body: { embedding: new Array(DIM).fill(0.01), k: 3 } },
    { method: 'get', url: '/v1/ai/documents/index' },
    { method: 'put', url: '/v1/ai/documents', body: { documents: [] } },
    { method: 'patch', url: '/v1/ai/documents', body: { upserts: [], deletes: [] } },
  ];

  describe('auth: X-AI-Service-Key only', () => {
    it.each(routes)('$method $url -> 401 without key / wrong key / user cookie only', async (r) => {
      const send = (req: request.Test) => (r.body ? req.send(r.body) : req);
      await send(http()[r.method](r.url)).expect(401);
      await send(http()[r.method](r.url).set('X-AI-Service-Key', 'wrong')).expect(401);
      const sameLength = SERVICE_KEY.slice(0, -1) + (SERVICE_KEY.endsWith('a') ? 'b' : 'a');
      await send(http()[r.method](r.url).set('X-AI-Service-Key', sameLength)).expect(401);
      await send(http()[r.method](r.url).set('Cookie', userCookie())).expect(401);
      await send(
        http()[r.method](r.url).set('Cookie', userCookie()).set('Authorization', 'Bearer x'),
      ).expect(401);
    });

    it.each(routes.filter((r) => r.method !== 'put'))('$method $url -> 200 with key', async (r) => {
      const req = http()[r.method](r.url).set('X-AI-Service-Key', SERVICE_KEY);
      await (r.body ? req.send(r.body) : req).expect(200);
    });
  });

  describe('graph-snapshot', () => {
    it('returns persons (no name_search), relationships, allow-listed private columns; gzip', async () => {
      const res = await http()
        .get('/v1/ai/graph-snapshot?include=blog')
        .set('X-AI-Service-Key', SERVICE_KEY)
        .set('Accept-Encoding', 'gzip')
        .expect(200);
      expect(res.headers['content-encoding']).toBe('gzip');
      const body = res.body as Record<string, Record<string, unknown>[]>;
      const [persons, rels, priv, posts] = await Promise.all([
        prisma.persons.count(),
        prisma.relationships.count(),
        prisma.person_details_private.count(),
        prisma.blog_posts.count({ where: { status: 'published' } }),
      ]);
      expect(body.persons).toHaveLength(persons);
      expect(body.relationships).toHaveLength(rels);
      expect(body.person_details_private).toHaveLength(priv);
      expect(body.blog_posts).toHaveLength(posts);

      for (const p of body.persons) {
        expect(p).not.toHaveProperty('name_search');
        expect(p).toHaveProperty('id');
        expect(p).toHaveProperty('full_name');
      }
      for (const r of body.relationships) {
        for (const f of ['id', 'person_a', 'person_b', 'type', 'note']) expect(r).toHaveProperty(f);
      }
      const privateKeys = new Set(body.person_details_private.flatMap((r) => Object.keys(r)));
      for (const k of privateKeys) expect(PRIVATE_ALLOW_LIST).toContain(k);
      for (const b of body.blog_posts) {
        for (const f of ['id', 'title', 'excerpt', 'content']) expect(b).toHaveProperty(f);
        expect(Array.isArray(b.categories) && (b.categories as unknown[]).every((c) => typeof c === 'string')).toBe(true);
        expect(Array.isArray(b.tags) && (b.tags as unknown[]).every((t) => typeof t === 'string')).toBe(true);
      }

      const noBlog = await http().get('/v1/ai/graph-snapshot').set('X-AI-Service-Key', SERVICE_KEY);
      expect(noBlog.body).not.toHaveProperty('blog_posts');
    });
  });

  describe('documents PUT / PATCH / index round-trip', () => {
    const r = rng(42);
    const persons = Array.from({ length: 40 }, (_, i) => docRow(`person:p${i}`, `Thành viên ${i}`, r));
    const blogs = Array.from({ length: 15 }, (_, i) => docRow(`blog:b${i}`, `Bài viết ${i}`, r));
    const faq = docRow('faq:1', 'FAQ không thuộc ingest', r); // non-owned source
    const noHash = { ...docRow('relationship:r0', 'Mối quan hệ 0', r), content_hash: undefined };
    const all = [...persons, ...blogs, faq, noHash];

    const index = async () =>
      (await http().get('/v1/ai/documents/index').set('X-AI-Service-Key', SERVICE_KEY).expect(200))
        .body as { source_key: string; content_hash: string }[];

    it('PUT (gzip, > default 100 kb body) fully replaces documents', async () => {
      const raw = Buffer.from(JSON.stringify({ documents: all }));
      expect(raw.length).toBeGreaterThan(100 * 1024);
      // fetch, not supertest: superagent re-encodes a Buffer body sent as application/json
      const res = await fetch(`${await app.getUrl()}/v1/ai/documents`, {
        method: 'PUT',
        headers: {
          'X-AI-Service-Key': SERVICE_KEY,
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
        },
        body: gzipSync(raw),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deleted: original.length, inserted: all.length });

      const idx = await index(); // ordered by DB collation; compare in JS order
      expect([...idx].sort((a, b) => (a.source_key < b.source_key ? -1 : 1))).toEqual(
        all
          .map((d) => ({ source_key: d.source_key, content_hash: sha256(d.content) }))
          .sort((a, b) => (a.source_key < b.source_key ? -1 : 1)),
      );
      expect(await prisma.documents.count()).toBe(all.length);
    });

    it('rejects malformed bodies with 400 and writes nothing', async () => {
      const before = await index();
      await http()
        .patch('/v1/ai/documents')
        .set('X-AI-Service-Key', SERVICE_KEY)
        .send({ upserts: [{ ...persons[0], embedding: [1, 2, 3] }], deletes: [] })
        .expect(400);
      await http()
        .put('/v1/ai/documents')
        .set('X-AI-Service-Key', SERVICE_KEY)
        .send({ documents: [persons[0], persons[0]] })
        .expect(400);
      await http()
        .post('/v1/ai/vector-search')
        .set('X-AI-Service-Key', SERVICE_KEY)
        .send({ embedding: new Array(DIM).fill(0), k: 41 })
        .expect(400);
      expect(await index()).toEqual(before);
    });

    it('PATCH upserts + deletes only the keys in the payload', async () => {
      const before = await prisma.$queryRaw<{ source_key: string; id: string; embedding: string }[]>`
        SELECT source_key, id, embedding::text AS embedding FROM documents`;
      const beforeByKey = new Map(before.map((d) => [d.source_key, d]));

      const changed = { ...persons[1], content: 'Thành viên 1 (đổi tên)', embedding: randomEmbedding(r) };
      changed.content_hash = sha256(changed.content);
      changed.source_key = `person:p1#${changed.content_hash}`;
      const sameKeyUpdated = { ...persons[2], embedding: randomEmbedding(r) }; // upsert on existing key
      const bulk = Array.from({ length: 30 }, (_, i) => docRow(`person:new${i}`, `Mới ${i}`, r));
      const deletes = [persons[1].source_key, persons[3].source_key, 'person:missing#0'];

      const res = await http()
        .patch('/v1/ai/documents')
        .set('X-AI-Service-Key', SERVICE_KEY)
        .send({ upserts: [changed, sameKeyUpdated, ...bulk], deletes }) // > 100 kb, not gzipped
        .expect(200);
      expect(res.body).toEqual({ upserted: 32, deleted: 2 });

      const after = await prisma.$queryRaw<{ source_key: string; id: string; embedding: string }[]>`
        SELECT source_key, id, embedding::text AS embedding FROM documents`;
      const afterByKey = new Map(after.map((d) => [d.source_key, d]));
      const expectedKeys = new Set(
        [...beforeByKey.keys()].filter((k) => !deletes.includes(k)).concat(
          changed.source_key,
          bulk.map((b) => b.source_key),
        ),
      );
      expect(new Set(afterByKey.keys())).toEqual(expectedKeys);
      expect(afterByKey.has(faq.source_key)).toBe(true);
      // untouched rows keep id and embedding
      for (const [k, d] of beforeByKey) {
        if (deletes.includes(k) || k === sameKeyUpdated.source_key) continue;
        expect(afterByKey.get(k)).toEqual(d);
      }
      // same-key upsert updated in place
      const upd = afterByKey.get(sameKeyUpdated.source_key)!;
      expect(upd.id).toBe(beforeByKey.get(sameKeyUpdated.source_key)!.id);
      expect(upd.embedding).not.toBe(beforeByKey.get(sameKeyUpdated.source_key)!.embedding);
    });

    it('PATCH with only deletes never touches other keys; empty PATCH is a no-op', async () => {
      const before = await index();
      await http()
        .patch('/v1/ai/documents')
        .set('X-AI-Service-Key', SERVICE_KEY)
        .send({ upserts: [], deletes: [] })
        .expect(200, { upserted: 0, deleted: 0 });
      expect(await index()).toEqual(before);
      await http()
        .patch('/v1/ai/documents')
        .set('X-AI-Service-Key', SERVICE_KEY)
        .send({ deletes: [blogs[0].source_key] })
        .expect(200, { upserted: 0, deleted: 1 });
      expect(await index()).toEqual(before.filter((d) => d.source_key !== blogs[0].source_key));
    });

    it('vector-search (exact mode) equals an exact-scan ORDER BY embedding <=> q LIMIT k (ids, order, similarity)', async () => {
      const q = rng(7);
      for (const filter of [undefined, {}, { type: 'person' }, { type: 'blog' }, { source: 'faq:1' }]) {
        for (const k of [1, 5, 10, 40]) {
          const embedding = randomEmbedding(q);
          const res = await http()
            .post('/v1/ai/vector-search')
            .set('X-AI-Service-Key', SERVICE_KEY)
            .send(filter ? { embedding, k, filter } : { embedding, k })
            .expect(200);
          const hits = res.body as { id: string; content: string; metadata: object; similarity: number }[];
          const ref = await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL enable_indexscan = off`;
            await tx.$executeRaw`SET LOCAL enable_bitmapscan = off`;
            return tx.$queryRaw<{ id: string; similarity: number }[]>`
              SELECT id, 1 - (embedding OPERATOR(public.<=>) ${vec(embedding)}::public.vector) AS similarity
              FROM documents WHERE metadata @> ${JSON.stringify(filter ?? {})}::jsonb
              ORDER BY embedding OPERATOR(public.<=>) ${vec(embedding)}::public.vector
              LIMIT ${k}`;
          });
          expect(hits.map((h) => h.id)).toEqual(ref.map((x) => x.id));
          hits.forEach((h, i) => expect(h.similarity).toBeCloseTo(ref[i].similarity, 9));
          for (const h of hits) expect(Object.keys(h).sort()).toEqual(['content', 'id', 'metadata', 'similarity']);
          if (filter && 'type' in filter) {
            for (const h of hits) expect(h.metadata).toMatchObject(filter);
          }
        }
      }
    });
  });

  (GIAPHA_URL ? describe : describe.skip)('vector-search parity on restored giapha (read-only)', () => {
    let giapha: PrismaClient;
    beforeAll(() => {
      giapha = new PrismaClient({ datasourceUrl: GIAPHA_URL });
    });
    afterAll(async () => {
      await giapha?.$disconnect();
    });

    it('ids/order identical to match_documents for real embeddings (hnsw mode)', async () => {
      const { AiService } = await import('../src/ai/ai.service');
      const svc = new AiService(giapha as never, { get: () => 'hnsw' } as never);
      // Person docs as seeds so the {type:'person'} filter has in-range neighbours; the stored
      // corpus changes with every incremental ingest (blog chunks sort first by source_key).
      const seeds = await giapha.$queryRaw<{ embedding: string }[]>`
        SELECT embedding::text AS embedding FROM documents
         WHERE metadata->>'type' = 'person' ORDER BY source_key LIMIT 6`;
      expect(seeds.length).toBeGreaterThan(0);
      const r = rng(99);
      for (const s of seeds) {
        const base = JSON.parse(s.embedding) as number[];
        const embedding = base.map((x) => x + r() * 0.02);
        for (const [k, filter] of [
          [10, {}],
          [40, {}],
          [10, { type: 'person' }],
        ] as [number, Record<string, unknown>][]) {
          const hits = await svc.vectorSearch({ embedding, k, filter });
          const ref = await giapha.$queryRaw<{ id: string }[]>(
            Prisma.sql`SELECT id FROM match_documents(${vec(embedding)}::public.vector, ${k}::int, ${JSON.stringify(filter)}::jsonb)`,
          );
          expect(hits.map((h) => h.id)).toEqual(ref.map((x) => x.id));
          // HNSW (ef_search 40) may return fewer than k rows once the index holds dead tuples
          // after an ingest, exactly like match_documents; the parity above is the contract.
          expect(hits.length).toBeGreaterThan(0);
          expect(hits.length).toBeLessThanOrEqual(k);
        }
      }
    });
  });
});
