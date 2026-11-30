// US-006 3b: persons, person_details_private, relationships, genealogy graph against giapha_test.
// Writes only touch persons named "E2E-TMP …" (relationships cascade), removed before and after.
import { PrismaClient } from '@prisma/client';
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { fastPathSql } from '../scripts/db/search-parity';
import { PersonsController } from '../src/persons/persons.controller';
import { FEATURED_ROOT_IDS, PersonsService } from '../src/persons/persons.service';
import { tokenizeForSearch } from '../src/persons/text-search';
import type { PrismaService } from '../src/prisma/prisma.service';
import { RelationshipsController } from '../src/relationships/relationships.controller';
import { ReloadNotifier } from '../src/ai/reload-notifier.service';
import { listRoutes, type RouteInfo, undecoratedWriteRoutes } from './ai-reload-coverage.helper';
import { bootDomainApp, dbEnabled, type DomainApp, send } from './domain-e2e.helper';

if (!dbEnabled) console.warn('[persons.e2e] skipped: DATABASE_URL_TEST not set (or SKIP_DB_TESTS=1)');

const TMP = 'E2E-TMP';
const P = {
  to: '10000000-0000-4000-8000-000000000001',
  ba: '10000000-0000-4000-8000-000000000002',
  thiep: '10000000-0000-4000-8000-000000000003',
  hoa: '10000000-0000-4000-8000-000000000004',
  anh: '10000000-0000-4000-8000-000000000005',
  dau: '10000000-0000-4000-8000-000000000006',
  chau: '10000000-0000-4000-8000-000000000007',
};

/** giapha (dev copy of prod) URL straight from backend/.env, independent of process.env mutations. */
const envFile = path.resolve(__dirname, '..', '.env');
const giaphaUrl =
  process.env.SKIP_PROD_DB_TESTS !== '1' && fs.existsSync(envFile)
    ? dotenv.parse(fs.readFileSync(envFile)).DATABASE_URL
    : undefined;
const SNAPSHOT = path.resolve(__dirname, 'fixtures', 'search-snapshot.json');

(dbEnabled ? describe : describe.skip)('persons / relationships / genealogy e2e (3b)', () => {
  let d: DomainApp;
  let editor: string;
  let member: string;

  const cleanup = () => d.prisma.persons.deleteMany({ where: { full_name: { startsWith: TMP } } });
  const tmpPerson = async (name: string, extra: Record<string, unknown> = {}) =>
    (await send(d, 'POST', '/v1/persons', editor, { full_name: `${TMP} ${name}`, gender: 'male', ...extra })).body
      .id as string;

  beforeAll(async () => {
    d = await bootDomainApp();
    await cleanup();
    editor = 'editor';
    member = 'member';
  });

  afterAll(async () => {
    if (!d) return;
    await cleanup();
    await d.cleanupSessions();
    await d.app.close();
  });

  // ---------------------------------------------------------------- reads
  describe('reads', () => {
    it('GET /v1/persons?all=1 returns every person in one response, birth_year/id ordered', async () => {
      const r = await send(d, 'GET', '/v1/persons?all=1', member);
      expect(r.status).toBe(200);
      expect(r.body.persons).toHaveLength(await d.prisma.persons.count());
      const ids = r.body.persons.map((p: { id: string }) => p.id);
      const expected = await d.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id::text AS id FROM public.persons ORDER BY birth_year ASC NULLS LAST, id ASC`,
      );
      expect(ids).toEqual(expected.map((x) => x.id));
    });

    it('GET /v1/persons?page= paginates with total (members list semantics)', async () => {
      const total = await d.prisma.persons.count();
      const r = await send(d, 'GET', '/v1/persons?page=1&pageSize=3&sort=birth_asc', member);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ total, page: 1, pageSize: 3 });
      expect(r.body.persons.map((p: { id: string }) => p.id)).toEqual([P.to, P.ba, P.thiep]);
      const p2 = await send(d, 'GET', '/v1/persons?page=3&pageSize=3&sort=birth_asc', member);
      expect(p2.body.persons.map((p: { id: string }) => p.id)).toEqual([P.chau]); // null birth_year last

      const def = await send(d, 'GET', '/v1/persons', member);
      expect(def.body.pageSize).toBe(24);
      expect(def.body.page).toBe(1);
    });

    it('list filters / search / generation / branch', async () => {
      const ids = async (qs: string) =>
        (await send(d, 'GET', `/v1/persons?${qs}`, member)).body.persons.map((p: { id: string }) => p.id).sort();
      expect(await ids('filter=in_law_female')).toEqual([P.ba, P.dau].sort());
      expect(await ids('filter=deceased')).toEqual([P.to, P.ba, P.thiep].sort());
      expect(await ids('q=pham%20van')).toEqual([P.to, P.thiep].sort());
      expect(await ids('q=Ph%E1%BA%A1m%201930')).toEqual([P.thiep]);
      expect(await ids('generation=3')).toEqual([P.anh, P.dau].sort());
      expect(await ids('branch=chi%20nh%E1%BA%A5t')).toEqual([P.thiep, P.anh].sort());
      const r = await send(d, 'GET', '/v1/persons?q=pham&sort=name_desc', member);
      const names = r.body.persons.map((p: { full_name: string }) => p.full_name);
      expect(r.body.total).toBe(names.length);
      const expected = await d.prisma.$queryRawUnsafe<{ full_name: string }[]>(
        `SELECT full_name FROM public.persons WHERE name_search ILIKE '%pham%' ORDER BY full_name DESC, id ASC`,
      );
      expect(names).toEqual(expected.map((x) => x.full_name));
    });

    it('GET /v1/persons/search equals the db:search-parity fast-path SQL', async () => {
      for (const q of ['pham', 'Phạm Văn', 'hoa 1933', 'thi', 'zzz', 'đức']) {
        const r = await send(d, 'GET', `/v1/persons/search?q=${encodeURIComponent(q)}`, member);
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ ok: true, traceId: expect.any(String) });
        const tokens = tokenizeForSearch(q);
        const rows = await d.prisma.$queryRawUnsafe<{ id: string }[]>(
          fastPathSql(tokens.length),
          ...tokens.map((t) => `%${t}%`),
          60,
        );
        expect(r.body.persons.map((p: { id: string }) => p.id)).toEqual(rows.map((x) => x.id));
      }
      const empty = await send(d, 'GET', '/v1/persons/search?limit=3', member);
      expect(empty.body.persons.map((p: { id: string }) => p.id)).toEqual([P.to, P.ba, P.thiep]);
    });

    (giaphaUrl && fs.existsSync(SNAPSHOT) ? it : it.skip)(
      'search fast path on giapha reproduces search-snapshot.json (db:search-parity)',
      async () => {
        const snap = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8')) as {
          path?: string;
          topN?: number;
          queries: { q: string; ids: string[] }[];
        };
        const client = new PrismaClient({ datasources: { db: { url: giaphaUrl } } });
        try {
          const svc = new PersonsService(client as unknown as PrismaService);
          const topN = snap.topN ?? 10;
          for (const { q, ids } of snap.queries) {
            const got = (await svc.search(q, String(topN))).map((p) => p.id);
            if (snap.path === 'legacy') expect([...got].sort()).toEqual([...ids.slice(0, topN)].sort());
            else expect({ q, ids: got }).toEqual({ q, ids: ids.slice(0, topN) });
          }
        } finally {
          await client.$disconnect();
        }
      },
    );

    it('featured roots constant matches the frontend route', () => {
      expect(FEATURED_ROOT_IDS).toHaveLength(5);
    });

    it('lookup: name ILIKE (limit 5, excluding self) or 10 most recent', async () => {
      const r = await send(d, 'GET', `/v1/persons/lookup?q=Ph%E1%BA%A1m&exclude=${P.to}`, member);
      expect(r.status).toBe(200);
      expect(r.body.persons.length).toBeLessThanOrEqual(5);
      expect(r.body.persons.map((p: { id: string }) => p.id)).not.toContain(P.to);
      expect(Object.keys(r.body.persons[0]).sort()).toEqual(
        ['birth_day', 'birth_month', 'birth_year', 'full_name', 'gender', 'id'].sort(),
      );
      const recent = await send(d, 'GET', '/v1/persons/lookup', member);
      expect(recent.body.persons.length).toBe(Math.min(10, await d.prisma.persons.count()));
    });

    it('GET /v1/persons/:id and /private (editor+admin only)', async () => {
      const r = await send(d, 'GET', `/v1/persons/${P.anh}`, member);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ id: P.anh, full_name: 'Phạm Đức Anh', gender: 'male', generation: 3 });
      expect(r.body).not.toHaveProperty('phone_number');
      const priv = await send(d, 'GET', `/v1/persons/${P.anh}/private`, editor);
      expect(priv.body).toMatchObject({ person_id: P.anh, occupation: 'Kỹ sư', current_residence: 'Hà Nội' });
      expect((await send(d, 'GET', `/v1/persons/${P.to}/private`, editor)).body).toEqual({});
      expect((await send(d, 'GET', `/v1/persons/${P.anh}/private`, member)).status).toBe(403);
      const missing = await send(d, 'GET', '/v1/persons/10000000-0000-4000-8000-0000000000ff', member);
      expect(missing.status).toBe(404);
      expect(missing.body.error).toBe('Không tìm thấy thành viên.');
      expect((await send(d, 'GET', '/v1/persons/nope', member)).status).toBe(400);
    });

    it('GET /v1/persons/:id/relationships is enriched like RelationshipManager (incl. in-laws)', async () => {
      const r = await send(d, 'GET', `/v1/persons/${P.thiep}/relationships`, member);
      expect(r.status).toBe(200);
      const rels = r.body.relationships as { direction: string; targetPerson: { id: string }; note: string | null }[];
      expect(rels.find((x) => x.direction === 'parent')?.targetPerson.id).toBe(P.to);
      expect(rels.find((x) => x.direction === 'child')?.targetPerson.id).toBe(P.anh);
      const inLaw = rels.find((x) => x.direction === 'child_in_law');
      expect(inLaw).toMatchObject({ targetPerson: { id: P.dau }, note: 'Con dâu (vợ của Phạm Đức Anh)', type: 'marriage' });
      expect(Object.keys(inLaw!.targetPerson).sort()).toEqual(['avatar_url', 'full_name', 'gender', 'id']);
    });

    it('GET /v1/relationships and /v1/genealogy/graph return the whole graph', async () => {
      const rels = await send(d, 'GET', '/v1/relationships', member);
      expect(rels.body.relationships).toHaveLength(await d.prisma.relationships.count());
      const full = await send(d, 'GET', '/v1/genealogy/graph', member);
      expect(full.body.persons).toHaveLength(await d.prisma.persons.count());
      expect(full.body.relationships).toHaveLength(rels.body.relationships.length);
      const kin = await send(d, 'GET', '/v1/genealogy/graph?view=kinship', member);
      expect(Object.keys(kin.body.persons[0]).sort()).toEqual(
        ['avatar_url', 'birth_order', 'birth_year', 'full_name', 'gender', 'generation', 'id', 'is_in_law'].sort(),
      );
      expect(Object.keys(kin.body.relationships[0]).sort()).toEqual(['person_a', 'person_b', 'type']);
      const byId = await send(d, 'GET', '/v1/genealogy/graph?order=id', member);
      const ids = byId.body.persons.map((p: { id: string }) => p.id);
      expect(ids).toEqual([...ids].sort());
    });
  });

  // ---------------------------------------------------------------- writes
  describe('writes', () => {
    it('create with private details, update, validation messages, delete', async () => {
      const c = await send(d, 'POST', '/v1/persons', editor, {
        full_name: `${TMP} Một`,
        gender: 'female',
        birth_year: 1950,
        is_deceased: true,
        death_year: 2000,
        private: { phone_number: '0911', occupation: 'Giáo viên' },
      });
      expect(c.status).toBe(201);
      expect(c.body).toMatchObject({ full_name: `${TMP} Một`, gender: 'female', birth_year: 1950, is_in_law: false });
      expect(c.body.name_search).toContain('mot');
      const id = c.body.id as string;
      expect((await send(d, 'GET', `/v1/persons/${id}/private`, editor)).body).toMatchObject({ occupation: 'Giáo viên' });

      const u = await send(d, 'PATCH', `/v1/persons/${id}`, editor, { generation: 4, private: { occupation: 'Hưu trí' } });
      expect(u.status).toBe(200);
      expect(u.body.generation).toBe(4);
      expect((await send(d, 'GET', `/v1/persons/${id}/private`, editor)).body.occupation).toBe('Hưu trí');
      const pv = await send(d, 'PUT', `/v1/persons/${id}/private`, editor, { current_residence: 'Huế' });
      expect(pv.body).toMatchObject({ occupation: 'Hưu trí', current_residence: 'Huế' });

      const bad = async (body: unknown, msg: string) => {
        const r = await send(d, 'PATCH', `/v1/persons/${id}`, editor, body);
        expect(r.status).toBe(400);
        expect(r.body.error).toBe(msg);
      };
      await bad({ death_year: 1940 }, 'Năm mất phải lớn hơn hoặc bằng năm sinh.');
      await bad({ birth_month: 2, birth_day: 30 }, 'Ngày sinh không hợp lệ. Vui lòng kiểm tra lại.');
      await bad({ death_month: 13 }, 'Ngày mất không hợp lệ. Vui lòng kiểm tra lại.');
      await bad({ gender: 'x' }, 'Giới tính không hợp lệ.');
      const noName = await send(d, 'POST', '/v1/persons', editor, { gender: 'male' });
      expect(noName.status).toBe(400);
      expect(noName.body.error).toBe('Vui lòng nhập họ và tên.');
      expect((await send(d, 'POST', '/v1/persons', editor, { full_name: 'x', gender: 'male', name_search: 'x' })).status).toBe(400);

      const other = await tmpPerson('Hai');
      const rel = await send(d, 'POST', '/v1/relationships', editor, { person_a: id, person_b: other, type: 'marriage' });
      expect(rel.status).toBe(201);
      const blocked = await send(d, 'DELETE', `/v1/persons/${id}`, editor);
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toBe('Không thể xoá. Vui lòng xoá hết các mối quan hệ gia đình của người này trước.');
      expect((await send(d, 'DELETE', `/v1/relationships/${rel.body.id}`, editor)).status).toBe(200);
      expect((await send(d, 'DELETE', `/v1/persons/${id}`, editor)).status).toBe(200);
      expect(await d.prisma.person_details_private.findUnique({ where: { person_id: id } })).toBeNull();
    });

    it('relationships: duplicate 409, self 400, bad type 400, unknown person 404', async () => {
      const a = await tmpPerson('Ba');
      const b = await tmpPerson('Bốn');
      const body = { person_a: a, person_b: b, type: 'biological_child', note: 'n' };
      expect((await send(d, 'POST', '/v1/relationships', editor, body)).status).toBe(201);
      const dup = await send(d, 'POST', '/v1/relationships', editor, body);
      expect(dup.status).toBe(409);
      expect(dup.body.error).toBe('Mối quan hệ này đã tồn tại.');
      expect((await send(d, 'POST', '/v1/relationships', editor, { ...body, person_b: a })).status).toBe(400);
      const t = await send(d, 'POST', '/v1/relationships', editor, { ...body, type: 'friend' });
      expect(t.body.error).toBe('Loại quan hệ không hợp lệ.');
      const unknown = { ...body, person_b: '10000000-0000-4000-8000-0000000000ff' };
      expect((await send(d, 'POST', '/v1/relationships', editor, unknown)).status).toBe(404);
    });

    it('PATCH /v1/persons/bulk applies LineageManager updates atomically', async () => {
      const a = await tmpPerson('Năm');
      const b = await tmpPerson('Sáu');
      const r = await send(d, 'PATCH', '/v1/persons/bulk', editor, {
        updates: [
          { id: a, generation: 5, birth_order: 1 },
          { id: b, generation: 5, birth_order: 2 },
        ],
      });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ updated: 2 });
      expect((await d.prisma.persons.findUniqueOrThrow({ where: { id: b } })).birth_order).toBe(2);
      const missing = await send(d, 'PATCH', '/v1/persons/bulk', editor, {
        updates: [
          { id: a, generation: 9, birth_order: 9 },
          { id: '10000000-0000-4000-8000-0000000000ff', generation: 1, birth_order: 1 },
        ],
      });
      expect(missing.status).toBe(404);
      expect((await d.prisma.persons.findUniqueOrThrow({ where: { id: a } })).generation).toBe(5); // rolled back
    });

    it('children + spouse quick-add and sync-family (RelationshipManager / SyncFamilyButton)', async () => {
      const parent = await tmpPerson('Cha', { generation: 3, branch: 'Phái Ba' });
      const sp = await send(d, 'POST', `/v1/persons/${parent}/spouse`, editor, { full_name: `${TMP} Mẹ`, birth_year: '1960' });
      expect(sp.status).toBe(201);
      expect(sp.body.person).toMatchObject({ gender: 'female', birth_year: 1960 });
      expect(sp.body.relationship).toMatchObject({ person_a: parent, type: 'marriage' });
      const spouseId = sp.body.person.id as string;

      const ch = await send(d, 'POST', `/v1/persons/${parent}/children`, editor, {
        spouseId,
        children: [
          { name: `${TMP} Con1`, gender: 'male', birthYear: '1985' },
          { name: '  ', gender: 'male' },
          { name: `${TMP} Con2`, gender: 'female' },
          { name: `${TMP} Con3`, gender: 'male' },
        ],
      });
      expect(ch.status).toBe(201);
      expect(ch.body.created).toBe(3);
      const kids = ch.body.persons as { id: string; generation: number; birth_order: number; branch: string }[];
      expect(kids.map((k) => [k.generation, k.birth_order, k.branch])).toEqual([
        [4, 1, 'Phái Ba'],
        [4, 1, 'Phái Ba'],
        [4, 2, 'Phái Ba'],
      ]);
      expect(await d.prisma.relationships.count({ where: { person_b: kids[0].id } })).toBe(2);
      const none = await send(d, 'POST', `/v1/persons/${parent}/children`, editor, { children: [{ name: '', gender: 'male' }] });
      expect(none.body.error).toBe('Vui lòng nhập ít nhất tên của 1 người con.');

      await d.prisma.persons.update({ where: { id: parent }, data: { generation: 6, branch: 'Phái Nhì - Chi Ba' } });
      const sync = await send(d, 'POST', `/v1/persons/${parent}/sync-family`, editor);
      expect(sync.status).toBe(200);
      expect(sync.body).toEqual({ updated: 4, spouses: 1, children: 3 });
      const spouse = await d.prisma.persons.findUniqueOrThrow({ where: { id: spouseId } });
      expect([spouse.generation, spouse.branch]).toEqual([6, 'Phái Nhì - Chi Ba']);
      const k0 = await d.prisma.persons.findUniqueOrThrow({ where: { id: kids[0].id } });
      expect([k0.generation, k0.branch]).toEqual([7, 'Phái Nhì - Chi Ba']);
    });

    it('every person/relationship write route notifies the AI reload (plan 7.3)', async () => {
      const invoke = async (route: RouteInfo) => {
        const id = await tmpPerson(`Reload ${route.handler}`);
        const other = await tmpPerson(`Reload other ${route.handler}`);
        const url = (p: string) => '/v1' + p.replace(':id', id);
        const key = `${route.method} ${route.path}`;
        const bodies: Record<string, unknown> = {
          'POST /persons': { full_name: `${TMP} Reload new`, gender: 'male' },
          'PATCH /persons/bulk': { updates: [{ id, generation: 1, birth_order: 1 }] },
          'PATCH /persons/:id': { note: 'x' },
          'PUT /persons/:id/private': { occupation: 'x' },
          'POST /persons/:id/children': { children: [{ name: `${TMP} Reload kid`, gender: 'male' }] },
          'POST /persons/:id/spouse': { full_name: `${TMP} Reload spouse` },
          'POST /relationships': { person_a: id, person_b: other, type: 'marriage' },
        };
        let path = route.path;
        if (key === 'DELETE /relationships/:id') {
          const rel = await d.prisma.relationships.create({ data: { person_a: id, person_b: other, type: 'marriage' } });
          path = `/relationships/${rel.id}`;
        }
        const r = await send(d, route.method, url(path), editor, bodies[key]);
        expect(r.status).toBeLessThan(300);
      };
      const controllers = [PersonsController, RelationshipsController];
      expect(undecoratedWriteRoutes(d.app, controllers).map((r) => `${r.method} ${r.path}`)).toEqual([]);
      const notifier = d.app.get(ReloadNotifier);
      const decorated = listRoutes(d.app).filter((r) => r.notifies && controllers.includes(r.controller as never));
      expect(decorated.length).toBe(10);
      const silent: string[] = [];
      for (const route of decorated) {
        const spy = jest.spyOn(notifier, 'notify').mockImplementation(() => undefined);
        try {
          await invoke(route);
          if (spy.mock.calls.length === 0) silent.push(`${route.method} ${route.path}`);
        } finally {
          spy.mockRestore();
        }
      }
      expect(silent).toEqual([]);
    });
  });
});
