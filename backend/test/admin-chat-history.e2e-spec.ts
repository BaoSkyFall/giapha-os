// Admin AI chat history + stats (spec deep-interview-admin-chat-history AC 1-7, 18-23) against
// giapha_test. Seeds three throwaway users (deleted in afterAll; sessions/profiles cascade) whose
// messages carry timestamps relative to "today" in Asia/Ho_Chi_Minh. Stats are global, so they are
// asserted as deltas against a baseline taken before seeding.
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import * as path from 'path';
import { bootDomainApp, dbEnabled, type DomainApp, send } from './domain-e2e.helper';
import { trackedSessions } from './session-cleanup.helper';

const BASE = '/v1/admin/chat-history';
const A = randomUUID(); // "Phạm Văn Chat", 2 sessions, newest
const B = randomUUID(); // "Nguyễn Thị Hỏi", 1 session
const C = randomUUID(); // no profile (fullName null), phone only on users, old session
const A1 = randomUUID();
const A2 = randomUUID();
const B1 = randomUUID();
const C1 = randomUUID();
const SEEDED: string[] = [A, B, C];

const vnToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
const TODAY = vnToday();
const [TY, TM, TD] = TODAY.split('-').map(Number);
/** ISO instant for local VN time `hh:mm` on (today - daysAgo). */
const vn = (daysAgo: number, hh: number, mm = 0) => new Date(Date.UTC(TY, TM - 1, TD - daysAgo, hh - 7, mm)).toISOString();
/** 'YYYY-MM-DD' of (today - daysAgo). */
const day = (daysAgo: number) => new Date(Date.UTC(TY, TM - 1, TD - daysAgo)).toISOString().slice(0, 10);
const user = (content: string, timestamp?: string) => ({ role: 'user', content, ...(timestamp ? { timestamp } : {}) });
const LONG = 'x'.repeat(300);

type Stats = {
  days: number;
  from: string;
  to: string;
  kpis: Record<string, { value: number; previous?: number; activeAccounts?: number }>;
  daily: { date: string; questions: number }[];
  hourly: { hour: number; questions: number }[];
  top: { userId: string; fullName: string | null; phone: string | null; questions: number; sessions: number; lastChatAt: string }[];
  recent: { sessionId: string; userId: string; fullName: string | null; question: string; at: string }[];
};

(dbEnabled ? describe : describe.skip)('admin chat history e2e (giapha_test)', () => {
  let d: DomainApp;
  const s = trackedSessions(() => d);
  let admin: string;
  const base: Record<number, Stats> = {};

  const get = async (path: string) => send(d, 'GET', BASE + path, admin);
  const stats = async (days: number): Promise<Stats> => {
    const r = await get(`/stats?days=${days}`);
    expect(r.status).toBe(200);
    return r.body as Stats;
  };
  const cleanup = () => d.prisma.users.deleteMany({ where: { id: { in: SEEDED } } });

  beforeAll(async () => {
    d = await bootDomainApp();
    await cleanup();
    admin = await s.cookie('admin');
    base[30] = await stats(30);
    base[7] = await stats(7);

    const now = Date.now();
    await d.prisma.users.create({
      data: {
        id: A,
        email: `chat-history-a-${A}@fixture.test`,
        phone: '+84966660001',
        profiles: { create: { full_name: 'Phạm Văn Chat', phone_number: '+84966660001', is_active: true } },
      },
    });
    await d.prisma.users.create({
      data: {
        id: B,
        email: `chat-history-b-${B}@fixture.test`,
        profiles: { create: { full_name: 'Nguyễn Thị Hỏi', phone_number: '+84966660002', is_active: true } },
      },
    });
    await d.prisma.users.create({ data: { id: C, email: `chat-history-c-${C}@fixture.test`, phone: '+84966660003' } });
    await d.prisma.chat_sessions.createMany({
      data: [
        {
          id: A1,
          user_id: A,
          title: 'Phiên A1',
          created_at: new Date(now - 3 * 86400_000),
          updated_at: new Date(now - 60_000),
          messages: [
            user('A hỏi 1', vn(1, 9, 15)),
            { role: 'assistant', content: 'Trả lời', timestamp: vn(1, 9, 16) },
            user('A hỏi 2', vn(1, 9, 40)),
            user('A hỏi 3', vn(3, 21, 5)),
            user('ngày hỏng', 'not-a-date'),
            user('không có giờ'),
            user('A hỏi cũ', vn(40, 10)),
          ],
        },
        {
          id: A2,
          user_id: A,
          title: 'Phiên A2',
          created_at: new Date(now - 10 * 86400_000),
          updated_at: new Date(now - 2 * 86400_000),
          messages: [user('A2 hỏi', vn(2, 9, 30)), user('A2 cũ', vn(10, 8))],
        },
        {
          id: B1,
          user_id: B,
          title: null,
          created_at: new Date(now - 86400_000),
          updated_at: new Date(now - 5 * 60_000),
          messages: [user(LONG, vn(1, 14))],
        },
        {
          id: C1,
          user_id: C,
          title: 'Phiên C1',
          created_at: new Date(now - 45 * 86400_000),
          updated_at: new Date(now - 45 * 86400_000),
          messages: [user('C hỏi', vn(45, 9))],
        },
      ],
    });
  });

  afterAll(async () => {
    if (!d) return;
    await cleanup();
    await s.cleanup();
    await d.app.close();
  });

  describe('authz (admin only)', () => {
    const routes: [string, string][] = [
      ['GET', '/members'],
      ['GET', `/members/${randomUUID()}/sessions`],
      ['GET', `/sessions/${randomUUID()}`],
      ['DELETE', `/sessions/${randomUUID()}`],
      ['GET', '/stats'],
    ];
    it.each(routes)('%s %s: 401 anon, 403 member/editor', async (method, path) => {
      expect((await send(d, method, BASE + path, '')).status).toBe(401);
      expect((await send(d, method, BASE + path, await s.cookie('member'))).status).toBe(403);
      expect((await send(d, method, BASE + path, await s.cookie('editor'))).status).toBe(403);
    });
    it('admin reaches every route', async () => {
      expect((await get('/members')).status).toBe(200);
      expect((await get(`/members/${A}/sessions`)).status).toBe(200);
      expect((await get(`/sessions/${A1}`)).status).toBe(200);
      expect((await get('/stats')).status).toBe(200);
      expect((await send(d, 'DELETE', `${BASE}/sessions/${randomUUID()}`, admin)).status).toBe(404);
    });
  });

  describe('members', () => {
    it('lists only users with sessions, newest chat first, with counts', async () => {
      const r = await get('/members?limit=100');
      expect(r.status).toBe(200);
      const ours = (r.body.items as { userId: string }[]).filter((m) => SEEDED.includes(m.userId));
      expect(ours.map((m) => m.userId)).toEqual([A, B, C]);
      expect(ours[0]).toEqual({
        userId: A,
        fullName: 'Phạm Văn Chat',
        phone: '+84966660001',
        sessionCount: 2,
        lastChatAt: expect.any(String),
      });
      expect(ours[2]).toMatchObject({ userId: C, fullName: null, phone: '+84966660003', sessionCount: 1 });
      expect(r.body.total).toBeGreaterThanOrEqual(3);
    });

    it('search is accent/case-insensitive on the name', async () => {
      for (const q of ['pham', 'PHẠM văn', 'van chat']) {
        const ids = (await get(`/members?search=${encodeURIComponent(q)}`)).body.items.map((m: { userId: string }) => m.userId);
        expect(ids).toContain(A);
        expect(ids).not.toContain(B);
      }
      const hoi = (await get(`/members?search=${encodeURIComponent('nguyen thi hoi')}`)).body;
      expect(hoi.items.map((m: { userId: string }) => m.userId)).toEqual([B]);
    });

    it('search by phone digits matches local 0xxx and stored +84 formats, and paginates', async () => {
      const local = (await get('/members?search=0966660002')).body;
      expect(local).toEqual({ items: [expect.objectContaining({ userId: B })], total: 1, nextOffset: null });
      const intl = (await get(`/members?search=${encodeURIComponent('+84 966 660 003')}`)).body;
      expect(intl.items.map((m: { userId: string }) => m.userId)).toEqual([C]);

      const p1 = (await get('/members?search=096666000&limit=2')).body;
      expect(p1.items.map((m: { userId: string }) => m.userId)).toEqual([A, B]);
      expect(p1).toMatchObject({ total: 3, nextOffset: 2 });
      const p2 = (await get('/members?search=096666000&limit=2&offset=2')).body;
      expect(p2).toMatchObject({ items: [expect.objectContaining({ userId: C })], total: 3, nextOffset: null });
    });

    it('validates offset/limit', async () => {
      for (const q of ['limit=0', 'limit=101', 'limit=abc', 'offset=-1', 'offset=1.5']) {
        expect((await get(`/members?${q}`)).status).toBe(400);
      }
    });
  });

  describe('sessions', () => {
    it("member's sessions: newest first, never messages, messageCount", async () => {
      const r = await get(`/members/${A}/sessions`);
      expect(r.status).toBe(200);
      expect(r.body.member).toMatchObject({ userId: A, fullName: 'Phạm Văn Chat', sessionCount: 2 });
      expect(r.body.sessions.map((x: { id: string }) => x.id)).toEqual([A1, A2]);
      expect(Object.keys(r.body.sessions[0]).sort()).toEqual(['createdAt', 'id', 'messageCount', 'title', 'updatedAt']);
      expect(r.body.sessions.map((x: { messageCount: number }) => x.messageCount)).toEqual([7, 2]);
      expect(r.body.sessions[0].title).toBe('Phiên A1');
    });

    it('unknown member -> 404, malformed uuid -> 400', async () => {
      expect((await get(`/members/${randomUUID()}/sessions`)).status).toBe(404);
      expect((await get('/members/not-a-uuid/sessions')).status).toBe(400);
    });

    it('session detail has messages and owner', async () => {
      const r = await get(`/sessions/${B1}`);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({
        id: B1,
        title: null,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        messages: [{ role: 'user', content: LONG, timestamp: vn(1, 14) }],
        owner: { userId: B, fullName: 'Nguyễn Thị Hỏi', phone: '+84966660002' },
      });
      const a = (await get(`/sessions/${A1}`)).body;
      expect(a.messages).toHaveLength(7);
      expect(a.messages[1]).toEqual({ role: 'assistant', content: 'Trả lời', timestamp: vn(1, 9, 16) });
      expect((await get(`/sessions/${randomUUID()}`)).status).toBe(404);
      expect((await get('/sessions/nope')).status).toBe(400);
    });

    it('session detail normalises malformed messages (bad timestamp, non-string content, unknown role)', async () => {
      const a1 = (await get(`/sessions/${A1}`)).body.messages;
      expect(a1[4]).toEqual({ role: 'user', content: 'ngày hỏng', timestamp: null });
      expect(a1[5]).toEqual({ role: 'user', content: 'không có giờ', timestamp: null });
      const id = randomUUID();
      await d.prisma.chat_sessions.create({
        data: {
          id,
          user_id: C,
          title: 'Hỏng',
          messages: [{ role: 'assistant', content: 123 }, { role: 'system', content: { x: 1 }, timestamp: 42 }, 'rác', null],
        },
      });
      try {
        const r = await get(`/sessions/${id}`);
        expect(r.status).toBe(200);
        expect(r.body.messages).toEqual([
          { role: 'assistant', content: '123', timestamp: null },
          { role: 'assistant', content: '{"x":1}', timestamp: null },
        ]);
      } finally {
        await d.prisma.chat_sessions.delete({ where: { id } });
      }
    });

    it('session detail passes a valid structured + mode through, omits an invalid one; question stats unchanged', async () => {
      const fixture = (n: string) =>
        JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'structured', `${n}.json`), 'utf8'));
      const before = (await stats(30)).kpis.totalQuestions.value;
      const id = randomUUID();
      await d.prisma.chat_sessions.create({
        data: {
          id,
          user_id: C,
          title: 'Structured',
          messages: [
            { role: 'assistant', content: 'ok', mode: 'lunar', structured: fixture('lunar_conversion') },
            { role: 'assistant', content: 'hỏng', mode: 'chat', structured: fixture('bad_version') },
            { role: 'assistant', content: 'rác', structured: { schema_version: 1, type: 'person' } },
          ],
        },
      });
      try {
        const r = await get(`/sessions/${id}`);
        expect(r.status).toBe(200);
        expect(r.body.messages).toEqual([
          { role: 'assistant', content: 'ok', timestamp: null, mode: 'lunar', structured: fixture('lunar_conversion') },
          { role: 'assistant', content: 'hỏng', timestamp: null },
          { role: 'assistant', content: 'rác', timestamp: null },
        ]);
        expect((await stats(30)).kpis.totalQuestions.value).toBe(before);
      } finally {
        await d.prisma.chat_sessions.delete({ where: { id } });
      }
    });
  });

  describe('stats', () => {
    const delta = (after: Stats, before: Stats) => ({
      sessions: [after.kpis.totalSessions.value - before.kpis.totalSessions.value,
        after.kpis.totalSessions.previous! - before.kpis.totalSessions.previous!],
      questions: [after.kpis.totalQuestions.value - before.kpis.totalQuestions.value,
        after.kpis.totalQuestions.previous! - before.kpis.totalQuestions.previous!],
      members: [after.kpis.membersUsedAi.value - before.kpis.membersUsedAi.value,
        after.kpis.membersUsedAi.activeAccounts! - before.kpis.membersUsedAi.activeAccounts!],
      active7d: [after.kpis.active7d.value - before.kpis.active7d.value,
        after.kpis.active7d.previous! - before.kpis.active7d.previous!],
    });
    const bucket = (st: Stats, date: string) => st.daily.find((x) => x.date === date)?.questions ?? NaN;
    const hour = (st: Stats, h: number) => st.hourly.find((x) => x.hour === h)?.questions ?? NaN;

    it('30 days: range, kpis, daily, hourly (Asia/Ho_Chi_Minh)', async () => {
      const st = await stats(30);
      expect(st).toMatchObject({ days: 30, from: day(29), to: TODAY });
      expect(delta(st, base[30])).toEqual({
        sessions: [3, 1],
        questions: [6, 2],
        members: [3, 2],
        active7d: [2, 1],
      });
      expect(st.daily).toHaveLength(30);
      expect(st.daily[0].date).toBe(day(29));
      expect(st.daily[29].date).toBe(TODAY);
      expect([1, 2, 3, 10].map((n) => bucket(st, day(n)) - bucket(base[30], day(n)))).toEqual([3, 1, 1, 1]);
      expect(st.hourly.map((x) => x.hour)).toEqual([...Array(24).keys()]);
      expect([8, 9, 14, 21].map((h) => hour(st, h) - hour(base[30], h))).toEqual([1, 3, 1, 1]);
    });

    it('7 days: period-scoped counts', async () => {
      const st = await stats(7);
      expect(st).toMatchObject({ days: 7, from: day(6), to: TODAY });
      expect(st.daily).toHaveLength(7);
      expect(st.hourly).toHaveLength(24);
      const dl = delta(st, base[7]);
      expect(dl.questions).toEqual([5, 1]);
      expect(dl.sessions).toEqual([3, 0]);
    });

    it('top: questions desc within the period, total sessions per user', async () => {
      const st = await stats(30);
      const ours = st.top.filter((t) => SEEDED.includes(t.userId));
      expect(ours).toEqual([
        { userId: A, fullName: 'Phạm Văn Chat', phone: '+84966660001', questions: 5, sessions: 2, lastChatAt: expect.any(String) },
        { userId: B, fullName: 'Nguyễn Thị Hỏi', phone: '+84966660002', questions: 1, sessions: 1, lastChatAt: expect.any(String) },
      ]);
      const qs = st.top.map((t) => t.questions);
      expect(qs).toEqual([...qs].sort((x, y) => y - x));
    });

    it('recent: newest user questions first, text truncated to 200 chars', async () => {
      const st = await stats(30);
      expect(st.recent.length).toBeLessThanOrEqual(10);
      const ours = st.recent.filter((x) => SEEDED.includes(x.userId)).slice(0, 5);
      expect(ours.map((x) => [x.sessionId, x.question.slice(0, 10), x.at])).toEqual([
        [B1, 'x'.repeat(10), vn(1, 14)],
        [A1, 'A hỏi 2', vn(1, 9, 40)],
        [A1, 'A hỏi 1', vn(1, 9, 15)],
        [A2, 'A2 hỏi', vn(2, 9, 30)],
        [A1, 'A hỏi 3', vn(3, 21, 5)],
      ]);
      expect(ours[0].question).toHaveLength(200);
      expect(ours[1].fullName).toBe('Phạm Văn Chat');
    });

    it('days must be 7, 30 or 90', async () => {
      expect((await stats(90)).daily).toHaveLength(90);
      for (const q of ['14', 'abc', '0']) expect((await get(`/stats?days=${q}`)).status).toBe(400);
      expect((await get('/stats')).body.days).toBe(30);
    });
  });

  describe('delete', () => {
    it('hard-deletes the session; a second delete is 404', async () => {
      const r = await send(d, 'DELETE', `${BASE}/sessions/${A2}`, admin);
      expect(r.status).toBe(204);
      expect(await d.prisma.chat_sessions.findUnique({ where: { id: A2 } })).toBeNull();
      expect((await send(d, 'DELETE', `${BASE}/sessions/${A2}`, admin)).status).toBe(404);
      const after = (await get(`/members/${A}/sessions`)).body;
      expect(after.member.sessionCount).toBe(1);
      expect(after.sessions.map((x: { id: string }) => x.id)).toEqual([A1]);
    });
  });
});
