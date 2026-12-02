import { Logger } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { ChatGrantService } from './chat-grant.service';
import { appendSchema, ChatSessionsService, listQuerySchema, patchSchema } from './chat-sessions.service';
import { checkStructured, MAX_STRUCTURED_BYTES, sanitizeElement } from './message-element';

const FIX = join(__dirname, '..', '..', 'test', 'fixtures', 'structured');
const fixture = (n: string): Record<string, any> => JSON.parse(readFileSync(join(FIX, `${n}.json`), 'utf8'));
const TS = '2026-01-01T00:00:00.000Z';

describe('sanitizeElement (never rejects)', () => {
  it('keeps a legacy element without timestamp and with extra keys unchanged', () => {
    const el = { role: 'user', content: 'hi', subject_id: 'abc', metadata: { query_type: 'x' } };
    expect(sanitizeElement(el)).toEqual(el);
  });

  it.each([['a string'], [42], [null], [['nested']]])('stores non-object element %p as-is', (el) => {
    expect(sanitizeElement(el)).toEqual(el);
  });

  it('keeps a valid assistant structured (key-stripped) and a valid mode', () => {
    const s = { ...fixture('person'), extra_top_level: 1 };
    const out = sanitizeElement({
      role: 'assistant',
      content: 'x',
      timestamp: TS,
      mode: 'genealogy',
      structured: s,
    }) as any;
    expect(out.mode).toBe('genealogy');
    expect(out.structured).toEqual(fixture('person'));
  });

  it('drops invalid structured, keeps the text, reports the drop', () => {
    const drops: unknown[] = [];
    const out = sanitizeElement(
      { role: 'assistant', content: 'kept', structured: fixture('bad_version') },
      (d) => drops.push(d),
    ) as any;
    expect(out).toEqual({ role: 'assistant', content: 'kept' });
    expect(drops).toEqual([{ reason: 'invalid', size: expect.any(Number) }]);
  });

  it('drops oversized structured (> 64 KB) even if otherwise valid', () => {
    const big: Record<string, any> = { ...fixture('answer_llm_fallback'), message: 'x'.repeat(19000) };
    big.suggestions = Array(6).fill('y'.repeat(200));
    big.data = {
      related_persons: Array.from({ length: 100 }, (_, i) => ({
        id: `p${i}`,
        full_name: 'z'.repeat(200),
        than_chu: 't'.repeat(300),
        other_names: 'o'.repeat(300),
      })),
    };
    expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(MAX_STRUCTURED_BYTES);
    expect(checkStructured(big)).toMatchObject({ ok: false, drop: { reason: 'oversize' } });
    const drops: any[] = [];
    const out = sanitizeElement({ role: 'assistant', content: 'kept', structured: big }, (d) =>
      drops.push(d),
    ) as any;
    expect(out).toEqual({ role: 'assistant', content: 'kept' });
    expect(drops[0].reason).toBe('oversize');
  });

  it('strips structured from user messages and drops an invalid mode', () => {
    const drops: any[] = [];
    const out = sanitizeElement(
      { role: 'user', content: 'q', mode: 'chat', structured: fixture('person') },
      (d) => drops.push(d),
    );
    expect(out).toEqual({ role: 'user', content: 'q' });
    expect(drops[0].reason).toBe('user_message');
  });

  it('silently removes structured: null', () => {
    const drops: unknown[] = [];
    expect(
      sanitizeElement({ role: 'assistant', content: 'a', structured: null }, (d) => drops.push(d)),
    ).toEqual({
      role: 'assistant',
      content: 'a',
    });
    expect(drops).toEqual([]);
  });
});

describe('request schemas', () => {
  it('PATCH: at least one key; title 1..120; no unknown keys', () => {
    expect(patchSchema.safeParse({}).success).toBe(false);
    expect(patchSchema.safeParse({ title: '   ' }).success).toBe(false);
    expect(patchSchema.safeParse({ title: 'x'.repeat(121) }).success).toBe(false);
    expect(patchSchema.safeParse({ pinned: 'yes' }).success).toBe(false);
    expect(patchSchema.safeParse({ user_id: 'x', pinned: true }).success).toBe(false);
    expect(patchSchema.parse({ title: '  Phiên mới ' })).toEqual({ title: 'Phiên mới' });
    expect(patchSchema.parse({ pinned: true, archived: false })).toEqual({ pinned: true, archived: false });
  });

  it('list query: q ≤ 100, archived flag', () => {
    expect(listQuerySchema.safeParse({ q: 'x'.repeat(101) }).success).toBe(false);
    expect(listQuerySchema.safeParse({ archived: 'maybe' }).success).toBe(false);
    expect(listQuerySchema.parse({ q: 'pham', archived: 'true' })).toEqual({ q: 'pham', archived: 'true' });
  });

  it('append: op enum and exactly [user, assistant]', () => {
    const pair = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a' },
    ];
    expect(appendSchema.safeParse({ op: 'append', messages: pair }).success).toBe(true);
    expect(appendSchema.safeParse({ op: 'genealogy', messages: pair }).success).toBe(false);
    expect(appendSchema.safeParse({ op: 'append', messages: [pair[0]] }).success).toBe(false);
    expect(appendSchema.safeParse({ op: 'append', messages: [...pair, pair[1]] }).success).toBe(false);
    expect(appendSchema.safeParse({ op: 'append', messages: [pair[1], pair[0]] }).success).toBe(false);
    expect(
      appendSchema.safeParse({
        op: 'append',
        messages: [pair[0], { role: 'assistant', content: 'a'.repeat(20001) }],
      }).success,
    ).toBe(false);
  });
});

describe('ChatSessionsService write paths (prisma stubbed)', () => {
  const make = () => {
    const calls: { sql: string; values: unknown[] }[] = [];
    const prisma = {
      $queryRaw: jest.fn(
        async (strings: TemplateStringsArray | { sql: string; values: unknown[] }, ...values: unknown[]) => {
          const sql = Array.isArray(strings)
            ? (strings as unknown as string[]).join('?')
            : (strings as any).sql;
          calls.push({ sql, values });
          return [{ id: '11111111-1111-4111-8111-111111111111' }];
        },
      ),
    };
    const svc = new ChatSessionsService(prisma as never, {} as ChatGrantService);
    return { svc, calls };
  };
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  const jsonValues = (values: unknown[]) =>
    values.filter((v): v is string => typeof v === 'string' && v.startsWith('[')).map((v) => JSON.parse(v));

  it('upsert sanitises elements, never rejects, and warns structured_dropped', async () => {
    const { svc, calls } = make();
    const messages = [
      { role: 'user', content: 'no timestamp', subject_id: 's1' },
      'legacy string element',
      { role: 'assistant', content: 'a', timestamp: TS, structured: { schema_version: 1, type: 'bogus' } },
    ];
    await expect(svc.upsert('00000000-0000-4000-8000-000000000003', { messages })).resolves.toEqual({
      id: '11111111-1111-4111-8111-111111111111',
    });
    expect(jsonValues(calls[0].values)[0]).toEqual([
      { role: 'user', content: 'no timestamp', subject_id: 's1' },
      'legacy string element',
      { role: 'assistant', content: 'a', timestamp: TS },
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('chat-sessions structured_dropped {"reason":"invalid"'),
    );
  });

  it('append builds both elements server-side (timestamp default, structured only on assistant)', async () => {
    const { svc, calls } = make();
    await svc.append('00000000-0000-4000-8000-000000000003', {
      op: 'append',
      messages: [
        { role: 'user', content: 'q', mode: 'lunar', structured: fixture('person') },
        {
          role: 'assistant',
          content: 'a',
          timestamp: 'not a date',
          mode: 'lunar',
          structured: fixture('lunar_conversion'),
        },
      ],
    });
    const [pair] = jsonValues(calls[0].values);
    expect(pair[0]).toEqual({ role: 'user', content: 'q', timestamp: expect.any(String), mode: 'lunar' });
    expect(pair[1]).toEqual({
      role: 'assistant',
      content: 'a',
      timestamp: expect.any(String),
      mode: 'lunar',
      structured: fixture('lunar_conversion'),
    });
    expect(Number.isNaN(Date.parse(pair[1].timestamp))).toBe(false);
  });

  it('append with a session-scoped grant and a different id -> 401, nothing written', async () => {
    const { svc, calls } = make();
    await expect(
      svc.append(
        'u',
        {
          id: '22222222-2222-4222-8222-222222222222',
          op: 'append',
          messages: [
            { role: 'user', content: 'q' },
            { role: 'assistant', content: 'a' },
          ],
        },
        '11111111-1111-4111-8111-111111111111',
      ),
    ).rejects.toMatchObject({ status: 401 });
    expect(calls).toHaveLength(0);
  });

  it('replace_last without any session id -> 409', async () => {
    const { svc } = make();
    await expect(
      svc.append('u', {
        op: 'replace_last',
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: 'a' },
        ],
      }),
    ).rejects.toMatchObject({ status: 409 });
  });
});
