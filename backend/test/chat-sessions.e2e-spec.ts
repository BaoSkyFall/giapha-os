// chat_sessions (plan 3g; AC 14/16) against giapha_test: owner-only CRUD (foreign -> 404, never
// reassigned), scoped chat grant mint (cookie) + grant-only internal upsert, legacy
// session_source "supabase".
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import * as path from 'path';
import { ChatGrantService } from '../src/chat-sessions/chat-grant.service';
import { bootDomainApp, dbEnabled, type DomainApp, FX, send } from './domain-e2e.helper';
import { trackedSessions } from './session-cleanup.helper';

const INACTIVE_MEMBER = '00000000-0000-4000-8000-000000000004';
const FIXTURE_USERS = [FX.admin, FX.editor, FX.member, INACTIVE_MEMBER];
const msgs = (text: string) => [{ role: 'user', content: text, timestamp: '2026-01-01T00:00:00.000Z' }];

(dbEnabled ? describe : describe.skip)('chat-sessions e2e (giapha_test)', () => {
  let d: DomainApp;
  const s = trackedSessions(() => d);
  let member: string;
  let editor: string;
  let grants: ChatGrantService;
  let memberSession: string;
  let editorSession: string;

  const cleanup = () => d.prisma.chat_sessions.deleteMany({ where: { user_id: { in: FIXTURE_USERS } } });
  const internal = (auth: string | null, body: unknown, cookie = '') => {
    let req = d.http().post('/v1/internal/chat-sessions');
    if (auth !== null) req = req.set('Authorization', auth);
    if (cookie) req = req.set('Cookie', cookie);
    return req.send(body as object);
  };

  beforeAll(async () => {
    d = await bootDomainApp();
    grants = d.app.get(ChatGrantService);
    [member, editor] = await Promise.all([s.cookie('member'), s.cookie('editor')]);
    await cleanup();
  });

  afterAll(async () => {
    if (!d) return;
    await cleanup();
    await s.cleanup();
    await d.app.close();
  });

  describe('owner-only CRUD (cookie)', () => {
    it("upsert creates, then updates the caller's own session", async () => {
      const r = await send(d, 'POST', '/v1/chat-sessions', member, { messages: msgs('xin chào'), title: 'Phiên 1' });
      expect(r.status).toBe(200);
      memberSession = r.body.id;
      const u = await send(d, 'POST', '/v1/chat-sessions', member, { id: memberSession, messages: msgs('lần 2') });
      expect(u.body).toEqual({ id: memberSession });
      const row = await d.prisma.chat_sessions.findUniqueOrThrow({ where: { id: memberSession } });
      expect(row).toMatchObject({ user_id: FX.member, title: 'Phiên 1', messages: msgs('lần 2'), scratchpad: {} });

      editorSession = (await send(d, 'POST', '/v1/chat-sessions', editor, { messages: msgs('editor') })).body.id;
      expect(editorSession).toEqual(expect.any(String));
    });

    it('list (no messages) and get (full) are scoped to the owner', async () => {
      const list = await send(d, 'GET', '/v1/chat-sessions', member);
      expect(list.body.sessions.map((s: { id: string }) => s.id)).toEqual([memberSession]);
      expect(Object.keys(list.body.sessions[0]).sort()).toEqual([
        'archived',
        'created_at',
        'id',
        'pinned',
        'title',
        'updated_at',
      ]);
      const one = await send(d, 'GET', `/v1/chat-sessions/${memberSession}`, member);
      expect(one.body.session).toMatchObject({ id: memberSession, messages: msgs('lần 2'), scratchpad: {} });
    });

    it('foreign session -> 404 on get, delete and upsert; the row is never reassigned', async () => {
      for (const [m, body] of [
        ['GET', undefined],
        ['DELETE', undefined],
      ] as const) {
        const r = await send(d, m, `/v1/chat-sessions/${memberSession}`, editor, body);
        expect(r.status).toBe(404);
        expect(r.body).toEqual({ error: 'Session not found' });
      }
      const hijack = await send(d, 'POST', '/v1/chat-sessions', editor, {
        id: memberSession,
        messages: msgs('hijack'),
      });
      expect(hijack.status).toBe(404);
      const row = await d.prisma.chat_sessions.findUniqueOrThrow({ where: { id: memberSession } });
      expect(row).toMatchObject({ user_id: FX.member, messages: msgs('lần 2') });
      expect((await send(d, 'GET', '/v1/chat-sessions/not-a-uuid', member)).status).toBe(404);
    });

    it('anonymous callers have no persistence', async () => {
      expect((await send(d, 'GET', '/v1/chat-sessions', '')).status).toBe(401);
      expect((await send(d, 'POST', '/v1/chat-sessions', '', { messages: [] })).status).toBe(401);
    });
  });

  describe('scoped chat grant', () => {
    it('mint with cookie: {scope:"chat:upsert", sub, sessionId?, exp ≈ 1h}', async () => {
      const r = await send(d, 'POST', '/v1/chat-sessions/grant', member, { sessionId: memberSession });
      expect(r.status).toBe(200);
      const claims = grants.verify(r.body.grant)!;
      expect(claims).toMatchObject({ scope: 'chat:upsert', sub: FX.member, sessionId: memberSession });
      expect(Math.abs(claims.exp - claims.iat - grants.ttlSeconds)).toBeLessThanOrEqual(1);
      expect(new Date(r.body.expiresAt).getTime()).toBe(claims.exp * 1000);

      const noSession = await send(d, 'POST', '/v1/chat-sessions/grant', member, {});
      expect(grants.verify(noSession.body.grant)).not.toHaveProperty('sessionId');
      const unused = await send(d, 'POST', '/v1/chat-sessions/grant', member, { sessionId: randomUUID() });
      expect(unused.status).toBe(200);
    });

    it('mint for a foreign sessionId -> 404; anonymous -> 401; bad id -> 400', async () => {
      expect((await send(d, 'POST', '/v1/chat-sessions/grant', member, { sessionId: editorSession })).status).toBe(404);
      expect((await send(d, 'POST', '/v1/chat-sessions/grant', '', {})).status).toBe(401);
      expect((await send(d, 'POST', '/v1/chat-sessions/grant', member, { sessionId: 'x' })).status).toBe(400);
    });

    it('internal upsert: missing / wrong / expired / non-grant credentials -> 401', async () => {
      const body = { messages: msgs('x'), session_source: 'supabase' };
      const accessToken = member.replace(/^gp_at=/, '');
      const expired = grants.sign({ sub: FX.member }, Date.now() - 2 * 3600 * 1000).grant;
      const forged = new ChatGrantService({
        get: (k: string) => (k === 'CHAT_GRANT_SECRET' ? 'x'.repeat(40) : 3600),
      } as never).sign({ sub: FX.member }).grant;
      const cases: [string | null, string][] = [
        [null, ''], // missing
        [null, member], // cookie session only
        [`Bearer ${accessToken}`, ''], // a user access token is not a grant
        ['Bearer not.a.jwt', ''],
        [`Bearer ${expired}`, ''],
        [`Bearer ${forged}`, ''],
        [`Basic ${grants.sign({ sub: FX.member }).grant}`, ''],
      ];
      for (const [auth, cookie] of cases) {
        const r = await internal(auth, body, cookie);
        expect([auth?.slice(0, 12), r.status]).toEqual([auth?.slice(0, 12), 401]);
      }
      expect(await d.prisma.chat_sessions.count({ where: { user_id: FX.member } })).toBe(1);
    });

    it('internal upsert with a valid grant (legacy session_source "supabase") creates/updates own rows', async () => {
      const { grant } = (await send(d, 'POST', '/v1/chat-sessions/grant', member, {})).body;
      const id = randomUUID();
      const r = await internal(`Bearer ${grant}`, {
        session_id: id,
        messages: msgs('qua grant'),
        title: 'G',
        scratchpad: {},
        session_source: 'supabase',
      });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ id });
      expect(await d.prisma.chat_sessions.findUniqueOrThrow({ where: { id } })).toMatchObject({
        user_id: FX.member,
        title: 'G',
      });

      const fresh = await internal(`Bearer ${grant}`, { messages: msgs('id do server sinh') });
      expect(fresh.status).toBe(200);
      expect(fresh.body.id).not.toBe(id);

      expect((await internal(`Bearer ${grant}`, { messages: [], session_source: 'bogus' })).status).toBe(400);
    });

    it('internal upsert of a foreign id -> 404, row untouched', async () => {
      const { grant } = (await send(d, 'POST', '/v1/chat-sessions/grant', member, {})).body;
      const r = await internal(`Bearer ${grant}`, { session_id: editorSession, messages: msgs('hijack') });
      expect(r.status).toBe(404);
      expect(await d.prisma.chat_sessions.findUniqueOrThrow({ where: { id: editorSession } })).toMatchObject({
        user_id: FX.editor,
        messages: msgs('editor'),
      });
    });

    it('a session-scoped grant only covers that session', async () => {
      const { grant } = (await send(d, 'POST', '/v1/chat-sessions/grant', member, { sessionId: memberSession })).body;
      const implicit = await internal(`Bearer ${grant}`, { messages: msgs('lần 3') });
      expect(implicit.body).toEqual({ id: memberSession });
      expect((await internal(`Bearer ${grant}`, { session_id: randomUUID(), messages: [] })).status).toBe(401);
    });

    it('re-checks the user at upsert time: inactive user -> 401', async () => {
      const { grant } = grants.sign({ sub: INACTIVE_MEMBER });
      expect((await internal(`Bearer ${grant}`, { messages: msgs('x') })).status).toBe(401);
      const ghost = grants.sign({ sub: randomUUID() }).grant;
      expect((await internal(`Bearer ${ghost}`, { messages: msgs('x') })).status).toBe(401);
      expect(await d.prisma.chat_sessions.count({ where: { user_id: INACTIVE_MEMBER } })).toBe(0);
    });

    it('owner can delete', async () => {
      expect((await send(d, 'DELETE', `/v1/chat-sessions/${memberSession}`, member)).body).toEqual({ ok: true });
      expect((await send(d, 'GET', `/v1/chat-sessions/${memberSession}`, member)).status).toBe(404);
    });
  });

  describe('v2: list filters, PATCH, append / replace_last, sanitising (ai-advisor-v2 P2.5)', () => {
    const FIX = path.join(__dirname, 'fixtures', 'structured');
    const fixture = (n: string) => JSON.parse(readFileSync(path.join(FIX, `${n}.json`), 'utf8'));
    const ts = '2026-02-01T00:00:00.000Z';
    const pair = (q: string, a: string, structured?: unknown) => [
      { role: 'user', content: q, timestamp: ts, mode: 'genealogy' },
      { role: 'assistant', content: a, timestamp: ts, mode: 'genealogy', ...(structured ? { structured } : {}) },
    ];
    const append = (grant: string, body: unknown) =>
      d
        .http()
        .post('/v1/internal/chat-sessions/append')
        .set('Authorization', `Bearer ${grant}`)
        .send(body as object);
    const grantFor = async (sessionId?: string) =>
      (await send(d, 'POST', '/v1/chat-sessions/grant', member, sessionId ? { sessionId } : {})).body.grant as string;
    const rowOf = (id: string) => d.prisma.chat_sessions.findUniqueOrThrow({ where: { id } });
    const create = async (title: string, who = member) =>
      (await send(d, 'POST', '/v1/chat-sessions', who, { messages: msgs(title), title })).body.id as string;

    beforeAll(cleanup);

    it('legacy text-only row: GET works and reads pinned=false, archived=false', async () => {
      const id = await create('Văn bản cũ');
      const r = await send(d, 'GET', `/v1/chat-sessions/${id}`, member);
      expect(r.status).toBe(200);
      expect(r.body.session).toMatchObject({ id, pinned: false, archived: false, messages: msgs('Văn bản cũ') });
    });

    it('PATCH rename / pin / archive; does not bump updated_at; foreign -> 404, row untouched', async () => {
      const id = await create('Tên cũ');
      const before = await rowOf(id);
      const r = await send(d, 'PATCH', `/v1/chat-sessions/${id}`, member, { title: '  Tên mới ', pinned: true });
      expect(r.status).toBe(200);
      expect(r.body.session).toMatchObject({ id, title: 'Tên mới', pinned: true, archived: false });
      const after = await rowOf(id);
      expect(after.updated_at.getTime()).toBe(before.updated_at.getTime());

      expect((await send(d, 'PATCH', `/v1/chat-sessions/${id}`, member, {})).status).toBe(400);
      expect((await send(d, 'PATCH', `/v1/chat-sessions/${id}`, member, { title: '' })).status).toBe(400);
      expect((await send(d, 'PATCH', `/v1/chat-sessions/${id}`, member, { user_id: FX.editor })).status).toBe(400);

      const foreign = await send(d, 'PATCH', `/v1/chat-sessions/${id}`, editor, { title: 'hijack', archived: true });
      expect(foreign.status).toBe(404);
      expect(await rowOf(id)).toMatchObject({ user_id: FX.member, title: 'Tên mới', pinned: true, archived: false });
      expect((await send(d, 'PATCH', '/v1/chat-sessions/not-a-uuid', member, { pinned: true })).status).toBe(404);
    });

    it('list: pinned first then updated_at desc; archived filter; q is accent-insensitive', async () => {
      await cleanup();
      const a = await create('Hỏi về Phạm Phú Thứ');
      const b = await create('Giỗ tổ');
      const c = await create('Lưu trữ');
      await send(d, 'PATCH', `/v1/chat-sessions/${a}`, member, { pinned: true });
      await send(d, 'PATCH', `/v1/chat-sessions/${c}`, member, { archived: true });

      const list = await send(d, 'GET', '/v1/chat-sessions', member);
      expect(list.body.sessions.map((s: { id: string }) => s.id)).toEqual([a, b]);
      const archived = await send(d, 'GET', '/v1/chat-sessions?archived=true', member);
      expect(archived.body.sessions.map((s: { id: string }) => s.id)).toEqual([c]);

      const q = await send(d, 'GET', '/v1/chat-sessions?q=pham', member);
      expect(q.body.sessions.map((s: { id: string }) => s.id)).toEqual([a]);
      const meta = await send(d, 'GET', `/v1/chat-sessions?q=${encodeURIComponent('%_')}`, member);
      expect(meta.status).toBe(200);
      expect((await send(d, 'GET', `/v1/chat-sessions?q=${'x'.repeat(101)}`, member)).status).toBe(400);
      expect((await send(d, 'GET', '/v1/chat-sessions', editor)).body.sessions).toEqual([]);
    });

    it('foreign DELETE -> 404, row kept', async () => {
      const id = await create('Giữ lại');
      expect((await send(d, 'DELETE', `/v1/chat-sessions/${id}`, editor)).status).toBe(404);
      await rowOf(id);
    });

    it('append creates, then appends and preserves an earlier structured', async () => {
      const grant = await grantFor();
      const first = await append(grant, {
        op: 'append',
        title: 'Phiên AI',
        messages: pair('ai là cụ A?', 'Cụ A...', fixture('person')),
      });
      expect(first.status).toBe(200);
      const id = first.body.id;
      const second = await append(grant, {
        id,
        op: 'append',
        title: 'Bỏ qua',
        messages: pair('giỗ khi nào?', 'Ngày...', fixture('lunar_anniversaries')),
      });
      expect(second.body).toEqual({ id });
      const row = await rowOf(id);
      const m = row.messages as any[];
      expect(m).toHaveLength(4);
      expect(row.title).toBe('Phiên AI');
      expect(m[1].structured).toEqual(fixture('person'));
      expect(m[3].structured).toEqual(fixture('lunar_anniversaries'));
      expect(m[0]).not.toHaveProperty('structured');
    });

    it('append: grant sessionId != body id -> 401; foreign id -> 404; invalid op -> 400', async () => {
      const own = await create('Own');
      const other = await create('Other');
      const scoped = await grantFor(own);
      expect((await append(scoped, { id: other, op: 'append', messages: pair('q', 'a') })).status).toBe(401);
      expect((await rowOf(other)).messages).toEqual(msgs('Other'));

      const editorSession = await create('Editor', editor);
      const grant = await grantFor();
      expect((await append(grant, { id: editorSession, op: 'append', messages: pair('q', 'a') })).status).toBe(404);
      expect(await rowOf(editorSession)).toMatchObject({ user_id: FX.editor, messages: msgs('Editor') });

      expect((await append(grant, { op: 'genealogy', messages: pair('q', 'a') })).status).toBe(400);
      expect((await append(grant, { op: 'append', messages: pair('q', 'a').slice(0, 1) })).status).toBe(400);
      expect(
        (
          await d
            .http()
            .post('/v1/internal/chat-sessions/append')
            .send({ op: 'append', messages: pair('q', 'a') })
        ).status,
      ).toBe(401);
    });

    it('append with oversized or invalid structured -> 200, text kept, no structured', async () => {
      const big = {
        ...fixture('answer_llm_fallback'),
        data: {
          related_persons: Array.from({ length: 100 }, (_, i) => ({
            id: `p${i}`,
            full_name: 'z'.repeat(200),
            than_chu: 't'.repeat(300),
            other_names: 'o'.repeat(300),
          })),
        },
      };
      const grant = await grantFor();
      const r = await append(grant, { op: 'append', messages: pair('to', 'văn bản vẫn lưu', big) });
      expect(r.status).toBe(200);
      const bad = await append(grant, {
        id: r.body.id,
        op: 'append',
        messages: pair('x', 'y', fixture('bad_version')),
      });
      expect(bad.status).toBe(200);
      const m = (await rowOf(r.body.id)).messages as any[];
      expect(m[1]).toMatchObject({ role: 'assistant', content: 'văn bản vẫn lưu' });
      expect(m[1]).not.toHaveProperty('structured');
      expect(m[3]).not.toHaveProperty('structured');
    });

    it('replace_last swaps only the last assistant; mismatched user content -> 409, row unchanged', async () => {
      const grant = await grantFor();
      const id = (await append(grant, { op: 'append', messages: pair('q1', 'a1', fixture('person')) })).body.id;
      await append(grant, { id, op: 'append', messages: pair('q2', 'a2') });

      const r = await append(grant, {
        id,
        op: 'replace_last',
        messages: pair('q2', 'a2-regen', fixture('relationship')),
      });
      expect(r.status).toBe(200);
      const m = (await rowOf(id)).messages as any[];
      expect(m.map((x) => x.content)).toEqual(['q1', 'a1', 'q2', 'a2-regen']);
      expect(m[1].structured).toEqual(fixture('person'));
      expect(m[3].structured).toEqual(fixture('relationship'));

      const before = await rowOf(id);
      const mismatch = await append(grant, { id, op: 'replace_last', messages: pair('not q2', 'zzz') });
      expect(mismatch.status).toBe(409);
      expect((await rowOf(id)).messages).toEqual(before.messages);
    });

    it('replace_last with no prior pair -> 409; foreign id -> 409 too (no oracle), row untouched', async () => {
      const grant = await grantFor();
      const empty = (await send(d, 'POST', '/v1/chat-sessions', member, { messages: [] })).body.id;
      expect((await append(grant, { id: empty, op: 'replace_last', messages: pair('q', 'a') })).status).toBe(409);
      expect((await append(grant, { id: randomUUID(), op: 'replace_last', messages: pair('q', 'a') })).status).toBe(
        409,
      );
      expect((await append(grant, { op: 'replace_last', messages: pair('q', 'a') })).status).toBe(409);
      const editorSession = (await send(d, 'POST', '/v1/chat-sessions', editor, { messages: pair('q', 'a') })).body.id;
      expect((await append(grant, { id: editorSession, op: 'replace_last', messages: pair('q', 'b') })).status).toBe(
        409,
      );
      expect(((await rowOf(editorSession)).messages as any[])[1].content).toBe('a');
    });

    it('legacy upsert: malformed structured stripped; no-timestamp + extra keys + non-object kept (200)', async () => {
      const messages = [
        { role: 'user', content: 'không có timestamp', subject_id: 'abc', metadata: { query_type: 'x' } },
        { role: 'assistant', content: 'trả lời', timestamp: ts, structured: { schema_version: 1, type: 'Bad Type' } },
        'chuỗi lạ',
        { role: 'assistant', content: 'hợp lệ', timestamp: ts, structured: fixture('not_found') },
      ];
      const r = await send(d, 'POST', '/v1/chat-sessions', member, { messages });
      expect(r.status).toBe(200);
      expect((await rowOf(r.body.id)).messages).toEqual([
        messages[0],
        { role: 'assistant', content: 'trả lời', timestamp: ts },
        'chuỗi lạ',
        messages[3],
      ]);
    });
  });
});
