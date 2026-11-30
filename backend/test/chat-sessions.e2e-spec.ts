// chat_sessions (plan 3g; AC 14/16) against giapha_test: owner-only CRUD (foreign -> 404, never
// reassigned), scoped chat grant mint (cookie) + grant-only internal upsert, legacy
// session_source "supabase".
import { randomUUID } from 'crypto';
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
    it('upsert creates, then updates the caller\'s own session', async () => {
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
      expect(Object.keys(list.body.sessions[0]).sort()).toEqual(['created_at', 'id', 'title', 'updated_at']);
      const one = await send(d, 'GET', `/v1/chat-sessions/${memberSession}`, member);
      expect(one.body.session).toMatchObject({ id: memberSession, messages: msgs('lần 2'), scratchpad: {} });
    });

    it('foreign session -> 404 on get, delete and upsert; the row is never reassigned', async () => {
      for (const [m, body] of [['GET', undefined], ['DELETE', undefined]] as const) {
        const r = await send(d, m, `/v1/chat-sessions/${memberSession}`, editor, body);
        expect(r.status).toBe(404);
        expect(r.body).toEqual({ error: 'Session not found' });
      }
      const hijack = await send(d, 'POST', '/v1/chat-sessions', editor, { id: memberSession, messages: msgs('hijack') });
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
      const r = await internal(`Bearer ${grant}`, { session_id: id, messages: msgs('qua grant'), title: 'G', scratchpad: {}, session_source: 'supabase' });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ id });
      expect(await d.prisma.chat_sessions.findUniqueOrThrow({ where: { id } })).toMatchObject({ user_id: FX.member, title: 'G' });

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
});
