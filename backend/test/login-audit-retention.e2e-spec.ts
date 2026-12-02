// Admin login history, 90-day retention (spec AC 8) against giapha_test: batch purge inside a
// transaction guarded by pg_try_advisory_xact_lock. Rows created here carry ip 'retention-e2e'.
import { LoginAuditRetentionService } from '../src/login-audit/login-audit-retention.service';
import { bootDomainApp, dbEnabled, type DomainApp } from './domain-e2e.helper';

if (!dbEnabled) console.warn('[login-audit-retention.e2e] skipped: DATABASE_URL_TEST not set (or SKIP_DB_TESTS=1)');

const MARK = 'retention-e2e';
const DAY = 24 * 60 * 60 * 1000;

(dbEnabled ? describe : describe.skip)('login_events retention (AC 8)', () => {
  let d: DomainApp;
  let retention: LoginAuditRetentionService;

  const insert = (daysAgo: number, phone: string) =>
    d.prisma.login_events.create({
      data: {
        event_type: 'login_failed',
        method: 'password',
        failure_reason: 'account_not_found',
        phone_number: phone,
        ip: MARK,
        created_at: new Date(Date.now() - daysAgo * DAY),
      },
    });
  const remaining = async () =>
    (await d.prisma.login_events.findMany({ where: { ip: MARK }, select: { phone_number: true } }))
      .map((r) => r.phone_number)
      .sort();

  beforeAll(async () => {
    d = await bootDomainApp();
    retention = d.app.get(LoginAuditRetentionService);
    await d.prisma.login_events.deleteMany({ where: { ip: MARK } });
  });

  afterAll(async () => {
    if (!d) return;
    await d.prisma.login_events.deleteMany({ where: { ip: MARK } });
    await d.app.close();
  });

  it('deletes only rows older than 90 days; a sequential re-run works (lock released)', async () => {
    await insert(91, 'old-91');
    const aging = await insert(89, 'young-89');
    await insert(0, 'now');

    expect(await retention.purgeOlderThan(90)).toBeGreaterThanOrEqual(1);
    expect(await remaining()).toEqual(['now', 'young-89']);

    // the -89 d row has aged: a second purge must delete it (the xact lock did not leak)
    await d.prisma.login_events.update({ where: { id: aging.id }, data: { created_at: new Date(Date.now() - 92 * DAY) } });
    expect(await retention.purgeOlderThan(90)).toBeGreaterThanOrEqual(1);
    expect(await remaining()).toEqual(['now']);
  });

  it('a concurrent purge returns early without error while another holds the lock', async () => {
    await insert(120, 'old-120');
    let onLocked!: () => void;
    const locked = new Promise<void>((r) => (onLocked = r));
    const holder = d.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('login_events_purge'))`;
        onLocked();
        await tx.$executeRaw`SELECT pg_sleep(1.5)`;
      },
      { timeout: 10_000 },
    );
    await Promise.race([locked, holder]);
    expect(await retention.purgeOlderThan(90)).toBe(0);
    expect(await remaining()).toEqual(['now', 'old-120']);
    await holder;

    expect(await retention.purgeOlderThan(90)).toBeGreaterThanOrEqual(1);
    expect(await remaining()).toEqual(['now']);
  });
});
