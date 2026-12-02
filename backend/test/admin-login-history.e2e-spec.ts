// Admin login history API e2e (spec AC 9–13, 20–25) against giapha_test. Accounts and events created
// here use the +8498886xxxx range and are deleted (with their login_events) before and after the run.
import { randomBytes, randomUUID } from 'crypto';
import { LoginAuditService } from '../src/login-audit/login-audit.service';
import { LOGIN_HISTORY_LIMITS } from '../src/login-history/login-history.service';
import { bootDomainApp, dbEnabled, type DomainApp, FX, send } from './domain-e2e.helper';

if (!dbEnabled) console.warn('[admin-login-history.e2e] skipped: DATABASE_URL_TEST not set (or SKIP_DB_TESTS=1)');

const BASE = '/v1/admin/login-history';
const A_PHONE = '+84988860001';
const B_PHONE = '+84988860002';
const NOBODY = '+84988869999';
const A_NAME = 'Đặng Thử Lịchsửđn';
const B_NAME = 'Lịchsửđn Bê';
const DAY = 24 * 60 * 60 * 1000;

/** YYYY-MM-DD of `t` in Asia/Ho_Chi_Minh. */
const vnDate = (t: number) => new Date(t + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + DAY).toISOString().slice(0, 10);

type Ev = { id: string; eventType: string; createdAt: string; user: { id: string; fullName: string | null } | null };

(dbEnabled ? describe : describe.skip)('admin login history API', () => {
  let d: DomainApp;
  let A = '';
  let B = '';
  const seeded: Record<string, string> = {};
  const day = vnDate(Date.now() - 10 * DAY);
  const day2 = nextDay(day);

  const cleanup = async () => {
    await d.prisma.login_events.deleteMany({
      where: { OR: [{ phone_number: { startsWith: '+8498886' } }, { user_id: { in: [A, B].filter(Boolean) } }] },
    });
    await d.prisma.$executeRawUnsafe(`DELETE FROM public.users WHERE id IN
      (SELECT id FROM public.profiles WHERE phone_number LIKE '+8498886%')`);
  };
  const get = (path: string, as = 'admin') => send(d, 'GET', `${BASE}${path}`, as);
  const post = (path: string, as = 'admin') => send(d, 'POST', `${BASE}${path}`, as);
  const adminRows = (type: string, userId: string) =>
    d.prisma.login_events.findMany({ where: { event_type: type, user_id: userId }, orderBy: { created_at: 'asc' } });
  const ev = (data: Record<string, unknown>) =>
    d.prisma.login_events.create({ data: data as never, select: { id: true } }).then((r) => r.id);
  const sidOf = (cookie: string) =>
    (JSON.parse(Buffer.from(cookie.replace(/^gp_at=/, '').split('.')[1], 'base64url').toString()) as { sid: string }).sid;

  beforeAll(async () => {
    d = await bootDomainApp();
    await cleanup();
    for (const [phone, name] of [
      [A_PHONE, A_NAME],
      [B_PHONE, B_NAME],
    ]) {
      const r = await send(d, 'POST', '/v1/users/phone', 'admin', { phone_number: phone.replace('+84', '0') });
      expect(r.status).toBe(201);
      await d.prisma.profiles.update({ where: { id: r.body.id }, data: { full_name: name } });
      if (phone === A_PHONE) A = r.body.id;
      else B = r.body.id;
    }
    await d.app.get(LoginAuditService).drain();
    const now = Date.now();
    const at = (ms: number) => new Date(now - ms);
    seeded.success = await ev({ event_type: 'login_success', method: 'password', user_id: A, phone_number: A_PHONE, created_at: at(3 * 3600e3), ip: '10.1.1.1', user_agent: 'UA-1', family_id: randomUUID() });
    seeded.wrong = await ev({ event_type: 'login_failed', method: 'password', failure_reason: 'wrong_password', user_id: A, phone_number: A_PHONE, created_at: at(2 * 3600e3) });
    seeded.otp = await ev({ event_type: 'login_failed', method: 'otp', failure_reason: 'otp_invalid', user_id: null, phone_number: A_PHONE, created_at: at(3600e3) });
    seeded.nobody = await ev({ event_type: 'login_failed', method: 'password', failure_reason: 'account_not_found', user_id: null, phone_number: NOBODY, created_at: at(1800e3) });
    seeded.dayLate = await ev({ event_type: 'login_success', method: 'password', user_id: A, phone_number: A_PHONE, created_at: new Date(`${day}T23:30:00+07:00`) });
    seeded.dayNext = await ev({ event_type: 'login_success', method: 'password', user_id: A, phone_number: A_PHONE, created_at: new Date(`${day2}T00:30:00+07:00`) });
  });

  afterAll(async () => {
    if (!d) return;
    LOGIN_HISTORY_LIMITS.nameIds = 200;
    await cleanup();
    await d.cleanupSessions();
    await d.app.close();
  });

  describe('GET /events (AC 9)', () => {
    it('newest first with limit / offset / nextOffset', async () => {
      const all = await get('/events?search=098886&limit=100');
      expect(all.status).toBe(200);
      const items = all.body.items as Ev[];
      const ids = items.map((e) => e.id);
      expect(ids).toEqual([seeded.nobody, seeded.otp, seeded.wrong, seeded.success, seeded.dayNext, seeded.dayLate]);
      const times = items.map((e) => Date.parse(e.createdAt));
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      expect(all.body).toMatchObject({ nextOffset: null, truncated: false });

      const p1 = await get('/events?search=098886&limit=4');
      expect(p1.body.items.map((e: Ev) => e.id)).toEqual(ids.slice(0, 4));
      expect(p1.body.nextOffset).toBe(4);
      const p2 = await get('/events?search=098886&limit=4&offset=4');
      expect(p2.body.items.map((e: Ev) => e.id)).toEqual(ids.slice(4));
      expect(p2.body.nextOffset).toBeNull();

      const unfiltered = await get('/events');
      expect(unfiltered.status).toBe(200);
      expect(unfiltered.body.items.length).toBeLessThanOrEqual(50);
    });

    it('row shape: account-less row keeps the entered phone with user null; OTP row resolved by phone', async () => {
      const r = await get('/events?search=098886&limit=100');
      const byId = new Map((r.body.items as (Ev & Record<string, unknown>)[]).map((e) => [e.id, e]));
      expect(byId.get(seeded.nobody)).toMatchObject({
        eventType: 'login_failed',
        failureReason: 'account_not_found',
        method: 'password',
        phoneNumber: NOBODY,
        user: null,
        actor: null,
      });
      expect(byId.get(seeded.otp)).toMatchObject({ user: { id: A, fullName: A_NAME, phone: A_PHONE }, failureReason: 'otp_invalid' });
      expect(Object.keys(byId.get(seeded.success) as object).sort()).toEqual(
        ['actor', 'createdAt', 'droppedCount', 'eventType', 'failureReason', 'familyId', 'id', 'ip', 'method', 'phoneNumber', 'user', 'userAgent'].sort(),
      );
      expect(byId.get(seeded.success)).toMatchObject({ ip: '10.1.1.1', userAgent: 'UA-1', user: { id: A } });
    });

    it('result filter', async () => {
      const failed = await get('/events?search=098886&result=failed&limit=100');
      expect(failed.body.items.map((e: Ev) => e.id).sort()).toEqual([seeded.nobody, seeded.otp, seeded.wrong].sort());
      const ok = await get('/events?search=098886&result=success&limit=100');
      expect(ok.body.items.every((e: Ev) => e.eventType === 'login_success')).toBe(true);
      expect(ok.body.items).toHaveLength(3);
      expect((await get('/events?result=bogus')).status).toBe(400);
    });

    it('VN day bounds, `to` inclusive', async () => {
      const onDay = await get(`/events?search=098886&from=${day}&to=${day}`);
      expect(onDay.body.items.map((e: Ev) => e.id)).toEqual([seeded.dayLate]);
      const onNext = await get(`/events?search=098886&from=${day2}&to=${day2}`);
      expect(onNext.body.items.map((e: Ev) => e.id)).toEqual([seeded.dayNext]);
      const both = await get(`/events?search=098886&from=${day}&to=${day2}`);
      expect(both.body.items).toHaveLength(2);
      expect((await get('/events?from=2026-02-30')).status).toBe(400);
      expect((await get('/events?to=yesterday')).status).toBe(400);
      expect((await get('/events?limit=101')).status).toBe(400);
    });

    it('search by name (accent-insensitive) includes phone-joined rows; by 0xxx; by an account-less phone', async () => {
      const byName = await get(`/events?search=${encodeURIComponent('dang thu lichsudn')}&limit=100`);
      expect(byName.status).toBe(200);
      const ids = byName.body.items.map((e: Ev) => e.id);
      expect(ids).toEqual(expect.arrayContaining([seeded.success, seeded.wrong, seeded.otp]));
      expect(ids).not.toContain(seeded.nobody);

      const byPhone = await get('/events?search=0988860001&limit=100');
      expect(byPhone.body.items).toHaveLength(5);
      const nobody = await get('/events?search=0988869999');
      expect(nobody.body.items).toEqual([expect.objectContaining({ id: seeded.nobody, user: null, phoneNumber: NOBODY })]);

      expect((await get('/events?search=12')).status).toBe(400);
      expect((await get('/events?search=12')).body.error).toBe('Từ khóa tìm kiếm quá ngắn.');
      expect((await get('/events?search=zzqxnomatch')).body).toEqual({ items: [], nextOffset: null, truncated: false });
    });

    it('name lookup cap sets truncated', async () => {
      LOGIN_HISTORY_LIMITS.nameIds = 1;
      try {
        const r = await get(`/events?search=${encodeURIComponent('lichsudn')}&limit=100`);
        expect(r.status).toBe(200);
        expect(r.body.truncated).toBe(true);
      } finally {
        LOGIN_HISTORY_LIMITS.nameIds = 200;
      }
      const full = await get(`/events?search=${encodeURIComponent('lichsudn')}&limit=100`);
      expect(full.body.truncated).toBe(false);
    });
  });

  describe('GET /users/:userId (AC 10, 12, 24)', () => {
    it('live sessions only, loginAt/lastActiveAt after a rotation, last events incl. phone-joined rows', async () => {
      const c1 = await d.cookieFor(A);
      const c2 = await d.cookieFor(A);
      const dead = await d.cookieFor(A);
      const [s1, s2, s3] = [sidOf(c1), sidOf(c2), sidOf(dead)];
      await d.prisma.refresh_tokens.updateMany({ where: { family_id: s3 }, data: { revoked_at: new Date() } });
      // simulated rotation in family s1: a newer token from another device/IP
      await d.prisma.refresh_tokens.create({
        data: {
          user_id: A,
          family_id: s1,
          token_hash: randomBytes(32).toString('hex'),
          expires_at: new Date(Date.now() + DAY),
          created_at: new Date(Date.now() + 5000),
          ip: '10.9.9.9',
          user_agent: 'rotated-UA',
        },
      });

      const r = await get(`/users/${A}`);
      expect(r.status).toBe(200);
      expect(r.body.user).toMatchObject({ id: A, fullName: A_NAME, phone: A_PHONE, role: 'member', isActive: true });
      expect(r.body.user).toHaveProperty('lastSignInAt');
      const fams = r.body.sessions.map((s: { familyId: string }) => s.familyId);
      expect(fams).toEqual(expect.arrayContaining([s1, s2]));
      expect(fams).not.toContain(s3);
      const rot = r.body.sessions.find((s: { familyId: string }) => s.familyId === s1);
      expect(Date.parse(rot.lastActiveAt)).toBeGreaterThan(Date.parse(rot.loginAt));
      expect(rot).toMatchObject({ ip: '10.9.9.9', userAgent: 'rotated-UA', isCurrent: false });
      expect(fams[0]).toBe(s1); // most recently active first

      const evIds = r.body.events.map((e: Ev) => e.id);
      expect(evIds).toEqual(expect.arrayContaining([seeded.otp, seeded.wrong, seeded.success]));
      expect(evIds).not.toContain(seeded.nobody);
      expect(r.body.events.length).toBeLessThanOrEqual(20);

      const body = JSON.stringify(r.body);
      expect(body).not.toMatch(/token_hash|tokenHash/);
    });

    it('isCurrent marks only the caller session', async () => {
      const mine = await d.cookieFor(FX.admin);
      const r = await send(d, 'GET', `${BASE}/users/${FX.admin}`, mine);
      expect(r.status).toBe(200);
      const cur = r.body.sessions.filter((s: { isCurrent: boolean }) => s.isCurrent);
      expect(cur).toEqual([expect.objectContaining({ familyId: sidOf(mine) })]);
    });

    it('404 unknown, 400 malformed ids', async () => {
      expect((await get(`/users/${randomUUID()}`)).status).toBe(404);
      const bad = await get('/users/not-a-uuid');
      expect(bad.status).toBe(400);
      expect(bad.body.error).toBe('Mã không hợp lệ.');
      expect((await post(`/users/${A}/sessions/not-a-uuid/revoke`)).status).toBe(400);
      expect((await post(`/users/not-a-uuid/sessions/${randomUUID()}/revoke`)).status).toBe(400);
      expect((await post('/users/not-a-uuid/lock')).status).toBe(400);
    });
  });

  describe('session actions (AC 20, 21, 24, 25)', () => {
    it('revoke one: target session dies, audited with actor; re-revoke -> 404 with no new row', async () => {
      const target = await d.cookieFor(A);
      const fam = sidOf(target);
      expect((await send(d, 'GET', '/v1/auth/me', target)).status).toBe(200);
      const r = await post(`/users/${A}/sessions/${fam}/revoke`);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ revoked: 1, isSelf: false });
      expect((await send(d, 'GET', '/v1/auth/me', target)).status).toBe(401);
      const rows = await adminRows('admin_revoke_session', A);
      expect(rows).toEqual([
        expect.objectContaining({ actor_id: FX.admin, family_id: fam, phone_number: A_PHONE, user_id: A }),
      ]);
      expect((await post(`/users/${A}/sessions/${fam}/revoke`)).status).toBe(404);
      expect(await adminRows('admin_revoke_session', A)).toHaveLength(1);
    });

    it("cross-user: B's family under A's path -> 404, still live, no audit row", async () => {
      const bCookie = await d.cookieFor(B);
      const r = await post(`/users/${A}/sessions/${sidOf(bCookie)}/revoke`);
      expect(r.status).toBe(404);
      expect((await send(d, 'GET', '/v1/auth/me', bCookie)).status).toBe(200);
      expect(await adminRows('admin_revoke_session', B)).toHaveLength(0);
      expect(await adminRows('admin_revoke_session', A)).toHaveLength(1);
    });

    it('an expired family -> 404, no audit row', async () => {
      const c = await d.cookieFor(A);
      await d.prisma.refresh_tokens.updateMany({ where: { family_id: sidOf(c) }, data: { expires_at: new Date(Date.now() - 1000) } });
      expect((await post(`/users/${A}/sessions/${sidOf(c)}/revoke`)).status).toBe(404);
      expect(await adminRows('admin_revoke_session', A)).toHaveLength(1);
    });

    it("revoking the caller's own session -> isSelf true", async () => {
      const mine = await d.cookieFor(FX.admin);
      const r = await send(d, 'POST', `${BASE}/users/${FX.admin}/sessions/${sidOf(mine)}/revoke`, mine);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ revoked: 1, isSelf: true });
      expect((await send(d, 'GET', '/v1/auth/me', mine)).status).toBe(401);
      await d.prisma.login_events.deleteMany({ where: { event_type: 'admin_revoke_session', user_id: FX.admin } });
    });

    it('revoke all: every session of the user dies, audited even with nothing live; 404 unknown', async () => {
      const c1 = await d.cookieFor(B);
      const c2 = await d.cookieFor(B);
      const r = await post(`/users/${B}/sessions/revoke-all`);
      expect(r.status).toBe(200);
      expect(r.body.isSelf).toBe(false);
      expect(r.body.revoked).toBeGreaterThanOrEqual(2);
      expect((await send(d, 'GET', '/v1/auth/me', c1)).status).toBe(401);
      expect((await send(d, 'GET', '/v1/auth/me', c2)).status).toBe(401);
      const again = await post(`/users/${B}/sessions/revoke-all`);
      expect(again.body).toEqual({ revoked: 0, isSelf: false });
      const rows = await adminRows('admin_revoke_all', B);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ actor_id: FX.admin, phone_number: B_PHONE });
      expect((await post(`/users/${randomUUID()}/sessions/revoke-all`)).status).toBe(404);
    });

    it('revoke all on self -> isSelf true', async () => {
      const mine = await d.cookieFor(FX.admin);
      const r = await send(d, 'POST', `${BASE}/users/${FX.admin}/sessions/revoke-all`, mine);
      expect(r.status).toBe(200);
      expect(r.body.isSelf).toBe(true);
      await d.prisma.login_events.deleteMany({ where: { event_type: 'admin_revoke_all', user_id: FX.admin } });
    });
  });

  describe('lock / unlock (AC 22, 23)', () => {
    it('lock + unlock a member: is_active, sessions revoked, audit rows; visible in the admin feed', async () => {
      const c = await d.cookieFor(A);
      const lock = await post(`/users/${A}/lock`);
      expect(lock.status).toBe(200);
      expect(lock.body).toEqual({ success: true });
      expect((await d.prisma.profiles.findUniqueOrThrow({ where: { id: A } })).is_active).toBe(false);
      expect((await send(d, 'GET', '/v1/auth/me', c)).status).toBe(401);
      expect((await post(`/users/${A}/unlock`)).status).toBe(200);
      expect((await d.prisma.profiles.findUniqueOrThrow({ where: { id: A } })).is_active).toBe(true);
      expect(await adminRows('admin_lock', A)).toEqual([expect.objectContaining({ actor_id: FX.admin })]);
      expect(await adminRows('admin_unlock', A)).toEqual([expect.objectContaining({ actor_id: FX.admin })]);

      const feed = await get('/events?search=0988860001&result=admin&limit=100');
      const types = feed.body.items.map((e: Ev) => e.eventType);
      expect(types).toEqual(expect.arrayContaining(['admin_lock', 'admin_unlock', 'admin_revoke_session']));
      expect(types.every((t: string) => t.startsWith('admin_'))).toBe(true);
      const lockRow = feed.body.items.find((e: Ev) => e.eventType === 'admin_lock');
      expect(lockRow.actor).toMatchObject({ id: FX.admin, fullName: 'Admin Fixture' });
      expect(lockRow.user).toMatchObject({ id: A });
    });

    it('self -> 400; another admin -> 403 on both routes; unlocking an admin is allowed', async () => {
      const self = await post(`/users/${FX.admin}/lock`);
      expect(self.status).toBe(400);
      expect(self.body.error).toBe('Không thể tự khóa tài khoản của bạn.');
      expect((await send(d, 'PATCH', `/v1/users/${FX.admin}/active`, 'admin', { is_active: false })).status).toBe(400);

      await d.prisma.profiles.update({ where: { id: B }, data: { role: 'admin' } });
      try {
        const viaNew = await post(`/users/${B}/lock`);
        expect(viaNew.status).toBe(403);
        expect(viaNew.body.error).toBe('Không thể khóa tài khoản quản trị viên khác. Hãy hạ vai trò trước.');
        expect((await send(d, 'PATCH', `/v1/users/${B}/active`, 'admin', { is_active: false })).status).toBe(403);
        expect((await d.prisma.profiles.findUniqueOrThrow({ where: { id: B } })).is_active).toBe(true);
        expect(await adminRows('admin_lock', B)).toHaveLength(0);
        expect((await post(`/users/${B}/unlock`)).status).toBe(200);
      } finally {
        await d.prisma.profiles.update({ where: { id: B }, data: { role: 'member' } });
      }
      expect((await post(`/users/${randomUUID()}/lock`)).status).toBe(404);
    });
  });

  it('feed never exposes token material (AC 12)', async () => {
    const r = await get('/events?search=098886&limit=100');
    expect(JSON.stringify(r.body)).not.toMatch(/token_hash|tokenHash/);
  });

  it('the four login_events indexes exist (AC 13)', async () => {
    const rows = await d.prisma.$queryRaw<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'login_events'`;
    expect(rows.map((r) => r.indexname)).toEqual(
      expect.arrayContaining([
        'idx_login_events_created_at',
        'idx_login_events_user_created',
        'idx_login_events_ip',
        'idx_login_events_phone_trgm',
      ]),
    );
  });
});
