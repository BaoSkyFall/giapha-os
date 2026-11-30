import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { BOOTSTRAP_BASE_DELAY_MS, ReloadNotifier } from './reload-notifier.service';

const baseEnv = {
  AI_RELOAD_ENABLED: true,
  AI_ADMIN_API_KEY: 'admin-key-for-tests',
  AI_SERVICE_URL: 'http://ai.local:5000/',
  AI_RELOAD_DEBOUNCE_MS: 30_000,
  AI_RELOAD_MAX_WAIT_MS: 120_000,
};

function makeNotifier(overrides: Partial<typeof baseEnv> = {}): ReloadNotifier {
  const env: Record<string, unknown> = { ...baseEnv, ...overrides };
  const config = { get: (k: string) => env[k] } as unknown as ConfigService<Env, true>;
  return new ReloadNotifier(config);
}

/** Let pending promise callbacks (fetch resolution, logging) run. */
const drain = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('ReloadNotifier', () => {
  let fetchMock: jest.SpyInstance;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('debounces a burst into one POST /admin/reload with X-Admin-Key', async () => {
    const n = makeNotifier();
    n.notify();
    jest.advanceTimersByTime(10_000);
    n.notify();
    jest.advanceTimersByTime(10_000);
    n.notify();
    jest.advanceTimersByTime(29_999);
    expect(fetchMock).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    await drain();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://ai.local:5000/admin/reload');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'X-Admin-Key': 'admin-key-for-tests' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    n.onModuleDestroy();
  });

  it('fires at maxWait during a continuous stream of notifies', async () => {
    const n = makeNotifier();
    for (let t = 0; t < 119_000; t += 10_000) {
      n.notify();
      jest.advanceTimersByTime(10_000);
    }
    // t = 120 s since the first notify: maxWait reached despite notifies every 10 s
    await drain();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // the next burst starts a fresh window
    n.notify();
    jest.advanceTimersByTime(30_000);
    await drain();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    n.onModuleDestroy();
  });

  it('logs ai.reload.failed on network error and on non-2xx, never throws', async () => {
    const n = makeNotifier();
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(() => n.notify()).not.toThrow();
    jest.advanceTimersByTime(30_000);
    await drain();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ai.reload.failed'));
    expect(warn.mock.calls[0][0]).not.toContain('admin-key-for-tests');

    fetchMock.mockResolvedValueOnce(new Response('no', { status: 401 }));
    await expect(n.push('manual')).resolves.toBe(false);
    expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/ai\.reload\.failed.*status=401/));
  });

  it('does nothing when disabled or when AI_ADMIN_API_KEY is missing', async () => {
    for (const n of [
      makeNotifier({ AI_RELOAD_ENABLED: false }),
      makeNotifier({ AI_ADMIN_API_KEY: '' }),
    ]) {
      n.notify();
      n.onApplicationBootstrap();
      jest.advanceTimersByTime(200_000);
      await drain();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('pushes once on bootstrap, retrying with exponential backoff until success', async () => {
    fetchMock
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValue(new Response('{}', { status: 200 }));
    const n = makeNotifier();
    n.onApplicationBootstrap();
    await drain();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(BOOTSTRAP_BASE_DELAY_MS);
    await drain();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(BOOTSTRAP_BASE_DELAY_MS * 2 - 1);
    await drain();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(1);
    await drain();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    jest.advanceTimersByTime(600_000);
    await drain();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
