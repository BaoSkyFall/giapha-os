// US-006 3c: custom_events CRUD + anonymous public façade against giapha_test.
// Created events are named "E2E-TMP …" and removed before and after the run.
import { bootDomainApp, dbEnabled, type DomainApp, FX, send } from './domain-e2e.helper';

if (!dbEnabled) console.warn('[events.e2e] skipped: DATABASE_URL_TEST not set (or SKIP_DB_TESTS=1)');

const TMP = 'E2E-TMP';
const EV = { published: '20000000-0000-4000-8000-000000000001', draft: '20000000-0000-4000-8000-000000000002' };
const EVENT_KEYS = ['content', 'created_by', 'event_date', 'id', 'location', 'name', 'status'];

(dbEnabled ? describe : describe.skip)('custom events + public façade e2e (3c)', () => {
  let d: DomainApp;
  let editor: string;
  let member: string;

  const cleanup = () => d.prisma.custom_events.deleteMany({ where: { name: { startsWith: TMP } } });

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

  it('members see published events only; editors also see drafts (manage page)', async () => {
    const m = await send(d, 'GET', '/v1/events', member);
    expect(m.status).toBe(200);
    const mIds = m.body.events.map((e: { id: string }) => e.id);
    expect(mIds).toContain(EV.published);
    expect(mIds).not.toContain(EV.draft);
    const pub = m.body.events.find((e: { id: string }) => e.id === EV.published);
    expect(Object.keys(pub).sort()).toEqual(EVENT_KEYS);
    expect(pub).toMatchObject({ name: 'Giỗ Tổ', event_date: '2026-04-10', status: 'published', created_by: FX.admin });

    const e = await send(d, 'GET', '/v1/events', editor);
    expect(e.body.events.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([EV.published, EV.draft]));
    const dates = e.body.events.map((x: { event_date: string }) => x.event_date);
    expect([...dates].sort()).toEqual(dates);
    const onlyPublished = await send(d, 'GET', '/v1/events?status=published', editor);
    expect(onlyPublished.body.events.map((x: { id: string }) => x.id)).not.toContain(EV.draft);
  });

  it('create sets created_by from the session; update; delete', async () => {
    const c = await send(d, 'POST', '/v1/events', editor, {
      name: `  ${TMP} Họp mặt `,
      event_date: '2027-01-15',
      location: ' ',
      content: ' Nội dung ',
      status: 'draft',
      created_by: FX.admin,
    });
    expect(c.status).toBe(201);
    expect(c.body.success).toBe(true);
    expect(c.body.event).toMatchObject({
      name: `${TMP} Họp mặt`,
      event_date: '2027-01-15',
      location: null,
      content: 'Nội dung',
      status: 'draft',
      created_by: FX.editor,
    });
    const id = c.body.event.id as string;

    const u = await send(d, 'PATCH', `/v1/events/${id}`, editor, { name: `${TMP} Họp mặt 2`, event_date: '2027-02-28', status: 'x' });
    expect(u.status).toBe(200);
    expect(u.body.event).toMatchObject({ name: `${TMP} Họp mặt 2`, event_date: '2027-02-28', status: 'published', created_by: FX.editor });

    expect((await send(d, 'DELETE', `/v1/events/${id}`, editor)).status).toBe(200);
    expect((await send(d, 'DELETE', `/v1/events/${id}`, editor)).status).toBe(404);
  });

  it('validation messages', async () => {
    const missing = await send(d, 'POST', '/v1/events', editor, { name: ' ', event_date: '2027-01-01' });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('Thiếu tên sự kiện hoặc ngày diễn ra.');
    const bad = await send(d, 'POST', '/v1/events', editor, { name: `${TMP} x`, event_date: '2027-02-30' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('Ngày diễn ra không hợp lệ.');
    expect((await send(d, 'POST', '/v1/events', member, { name: `${TMP} x`, event_date: '2027-01-01' })).status).toBe(403);
  });

  it('public landing/events are anonymous and expose minimal fields only', async () => {
    const landing = await send(d, 'GET', '/v1/public/landing', '');
    expect(landing.status).toBe(200);
    expect(landing.body.persons).toHaveLength(await d.prisma.persons.count({ where: { is_deceased: true } }));
    // Living members' names/birth dates are never exposed anonymously.
    expect(landing.body.persons.every((p: { is_deceased: boolean }) => p.is_deceased)).toBe(true);
    expect(Object.keys(landing.body.persons[0]).sort()).toEqual(
      ['birth_day', 'birth_month', 'birth_year', 'death_day', 'death_month', 'death_year', 'full_name', 'id', 'is_deceased'].sort(),
    );
    const ids = landing.body.customEvents.map((e: { id: string }) => e.id);
    expect(ids).toContain(EV.published);
    expect(ids).not.toContain(EV.draft);
    expect(JSON.stringify(landing.body)).not.toMatch(/phone_number|occupation|note|other_names/);

    const events = await send(d, 'GET', '/v1/public/events', '');
    expect(events.status).toBe(200);
    expect(Object.keys(events.body.persons[0])).toContain('avatar_url');
    expect(events.body.persons.every((p: { is_deceased: boolean }) => p.is_deceased)).toBe(true);
    expect(events.body.customEvents.map((e: { id: string }) => e.id)).not.toContain(EV.draft);
  });
});
