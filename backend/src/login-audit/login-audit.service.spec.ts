import { Logger } from '@nestjs/common';
import type { LoginEventInput, LoginEventWriter } from './login-event-writer';
import { BATCH_SIZE, FLUSH_AT, LoginAuditService, MAX_QUEUE } from './login-audit.service';

const ctx = { ip: '203.0.113.7', userAgent: 'UA' };
const PHONE = '+84988880001';

type Deferred = { resolve: () => void; reject: (e: unknown) => void };

function setup(mode: 'ok' | 'fail' | 'manual' = 'ok') {
  const calls: LoginEventInput[][] = [];
  const pending: Deferred[] = [];
  const writer: LoginEventWriter = {
    write: jest.fn((rows: LoginEventInput[]) => {
      calls.push(rows);
      if (mode === 'fail') return Promise.reject(Object.assign(new Error('boom'), { code: 'P2003' }));
      if (mode === 'manual') return new Promise<void>((resolve, reject) => pending.push({ resolve, reject }));
      return Promise.resolve();
    }),
  };
  const svc = new LoginAuditService(writer);
  const fail = (i: number) =>
    svc.failure({ method: 'password', reason: 'wrong_password', phone: `+8498888${String(i).padStart(4, '0')}`, userId: null, ctx });
  return { svc, writer, calls, pending, fail };
}

describe('LoginAuditService (buffer + single writer)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    jest.useFakeTimers();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    warn.mockRestore();
  });

  it('enqueue never calls the writer synchronously; the 1 s tick flushes', async () => {
    const { svc, writer, calls } = setup();
    svc.success('u1', 'password', 'f1', PHONE, ctx);
    svc.failure({ method: 'otp', reason: 'otp_invalid', phone: PHONE, userId: null, ctx });
    expect(writer.write).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(999);
    expect(writer.write).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      expect.objectContaining({
        event_type: 'login_success',
        user_id: 'u1',
        method: 'password',
        family_id: 'f1',
        phone_number: PHONE,
        ip: ctx.ip,
        user_agent: 'UA',
        created_at: expect.any(Date),
      }),
      expect.objectContaining({ event_type: 'login_failed', method: 'otp', failure_reason: 'otp_invalid', user_id: null }),
    ]);
    await svc.onModuleDestroy();
  });

  it('truncates the user agent to 512 chars', async () => {
    const { svc, calls } = setup();
    svc.success('u1', 'password', 'f1', PHONE, { ip: '1.1.1.1', userAgent: 'x'.repeat(2000) });
    await svc.drain();
    expect(String(calls[0][0].user_agent)).toHaveLength(512);
    await svc.onModuleDestroy();
  });

  it(`flushes right away once ${FLUSH_AT} rows are queued`, async () => {
    const { svc, calls, fail } = setup();
    for (let i = 0; i < FLUSH_AT; i++) fail(i);
    expect(calls).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(1); // setImmediate, long before the 1 s tick
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(FLUSH_AT);
    await svc.onModuleDestroy();
  });

  it('keeps at most one write in flight (concurrency 1), batches of 100', async () => {
    const { svc, calls, pending, fail } = setup('manual');
    for (let i = 0; i < 300; i++) fail(i);
    await jest.advanceTimersByTimeAsync(5000);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(BATCH_SIZE);
    pending[0].resolve();
    await jest.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    pending[1].resolve();
    await jest.advanceTimersByTimeAsync(1);
    pending[2].resolve();
    await jest.advanceTimersByTimeAsync(1000);
    expect(calls.map((c) => c.length)).toEqual([100, 100, 100]);
    await svc.onModuleDestroy();
  });

  it(`drops the oldest past ${MAX_QUEUE} and persists one audit_dropped row`, async () => {
    const { svc, calls, fail } = setup();
    for (let i = 0; i < MAX_QUEUE + 5; i++) fail(i);
    await svc.drain();
    const all = calls.flat();
    const events = all.filter((r) => r.event_type === 'login_failed');
    expect(events).toHaveLength(MAX_QUEUE);
    expect(events[0].phone_number).toBe('+84988880005'); // 0..4 dropped
    const dropped = all.filter((r) => r.event_type === 'audit_dropped');
    expect(dropped).toEqual([expect.objectContaining({ event_type: 'audit_dropped', dropped_count: 5 })]);
    expect(calls[0]).toContainEqual(expect.objectContaining({ event_type: 'audit_dropped' }));
    await svc.onModuleDestroy();
  });

  it('a failing batch is dropped (no retry), counted, and logged without IP or raw phone', async () => {
    const calls: LoginEventInput[][] = [];
    let failing = true;
    const svc = new LoginAuditService({
      write: (rows) => {
        calls.push(rows);
        return failing ? Promise.reject(Object.assign(new Error('boom'), { code: 'P2003' })) : Promise.resolve();
      },
    });
    svc.failure({ method: 'password', reason: 'wrong_password', phone: PHONE, userId: null, ctx });
    svc.success('u1', 'password', 'f1', PHONE, ctx);
    await jest.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(1);
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('login_audit.write_failed');
    expect(logged).toContain('P2003');
    expect(logged).not.toContain(ctx.ip);
    expect(logged).not.toContain(PHONE);
    expect(logged).toContain('+84 *** *** 001');

    // the failed rows are not retried; the loss is persisted once the writer recovers
    failing = false;
    await jest.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual([expect.objectContaining({ event_type: 'audit_dropped', dropped_count: 2 })]);
    await jest.advanceTimersByTimeAsync(3000);
    expect(calls).toHaveLength(2);
    await svc.onModuleDestroy();
  });

  it('a failed audit_dropped write keeps the count for the next flush', async () => {
    const calls: LoginEventInput[][] = [];
    let n = 0;
    const svc = new LoginAuditService({
      write: (rows) => {
        calls.push(rows);
        n++;
        return n <= 2 ? Promise.reject(new Error('down')) : Promise.resolve();
      },
    });
    svc.success('u1', 'password', 'f1', PHONE, ctx);
    await jest.advanceTimersByTimeAsync(1000); // batch of 1 fails -> dropped 1
    svc.success('u2', 'password', 'f2', PHONE, ctx);
    await jest.advanceTimersByTimeAsync(1000); // batch of 1 + audit_dropped(1) fails -> dropped 2
    await jest.advanceTimersByTimeAsync(1000); // audit_dropped(2) succeeds
    expect(calls[2]).toEqual([expect.objectContaining({ event_type: 'audit_dropped', dropped_count: 2 })]);
    await svc.onModuleDestroy();
  });

  it('drain() empties the queue; onModuleDestroy flushes what is left', async () => {
    const { svc, calls, fail } = setup();
    for (let i = 0; i < 250; i++) fail(i);
    await svc.drain();
    expect(calls.flat()).toHaveLength(250);

    fail(999);
    await svc.onModuleDestroy();
    expect(calls.flat()).toHaveLength(251);
  });

  it('onModuleDestroy is bounded (3 s) when the writer never resolves', async () => {
    const { svc, fail } = setup('manual');
    fail(1);
    let done = false;
    void svc.onModuleDestroy().then(() => (done = true));
    await jest.advanceTimersByTimeAsync(2999);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it('adminAction writes inside the given transaction (not buffered)', async () => {
    const { svc, writer } = setup();
    const create = jest.fn().mockResolvedValue({ id: 'e1' });
    const tx = { login_events: { create } } as never;
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    await svc.adminAction(tx, { type: 'admin_lock', targetId: 't1', targetPhone: PHONE, actorId: 'a1' });
    expect(create).toHaveBeenCalledWith({
      data: { event_type: 'admin_lock', user_id: 't1', phone_number: PHONE, actor_id: 'a1', family_id: null },
      select: { id: true },
    });
    expect(writer.write).not.toHaveBeenCalled();
    await svc.onModuleDestroy();
  });
});
