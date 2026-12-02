import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { parseStructured, structuredPayloadSchema } from './structured.schema';

const DIR = join(__dirname, '..', '..', 'test', 'fixtures', 'structured');
const load = (name: string): unknown => JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8'));

const VALID = [
  'person',
  'person_public_living',
  'relationship',
  'disambiguation',
  'not_found',
  'lunar_conversion',
  'lunar_anniversaries',
  'answer_llm_fallback',
  'unknown_type',
];

describe('structured contract v1 (shared fixtures)', () => {
  it('has exactly the canonical fixture set', () => {
    const files = readdirSync(DIR)
      .filter((f) => f.endsWith('.json'))
      .sort();
    expect(files).toEqual([...VALID, 'bad_version'].map((n) => `${n}.json`).sort());
  });

  it.each(VALID)('%s parses', (name) => {
    expect(parseStructured(load(name))).not.toBeNull();
  });

  it('bad_version (schema_version 2) -> null', () => {
    expect(parseStructured(load('bad_version'))).toBeNull();
  });

  it('unknown_type keeps its unknown type (client falls back to markdown)', () => {
    expect(parseStructured(load('unknown_type'))?.type).toBe('future_card');
  });

  it('round-trips valid fixtures without losing contract fields', () => {
    for (const name of VALID) {
      const raw = load(name);
      expect(parseStructured(raw)).toEqual(raw);
    }
  });

  it('fixtures are LF-only (byte-identical across repos)', () => {
    for (const f of readdirSync(DIR)) {
      const buf = readFileSync(join(DIR, f));
      expect(buf.includes('\r')).toBe(false);
      expect(createHash('sha256').update(buf).digest('hex')).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe('structured schema hardening', () => {
  const base = () => load('person') as Record<string, any>;

  it('strips non-contract keys (note, phone_number, reasoning_steps)', () => {
    const p = base();
    p.reasoning_steps = [{ step: 'x' }];
    p.data.primary_person.note = '<p>secret</p>';
    p.data.primary_person.phone_number = '0900000000';
    const out = parseStructured(p) as Record<string, any>;
    expect(out).not.toHaveProperty('reasoning_steps');
    expect(out.data.primary_person).not.toHaveProperty('note');
    expect(out.data.primary_person).not.toHaveProperty('phone_number');
  });

  it.each([
    ['non-object', 'hello'],
    ['null', null],
    ['missing schema_version', { mode: 'genealogy', type: 'answer', message: 'x' }],
    ['bad mode', { schema_version: 1, mode: 'chat', type: 'answer', message: 'x' }],
    ['bad type token', { schema_version: 1, mode: 'genealogy', type: 'Bad Type', message: 'x' }],
    [
      '7 suggestions',
      {
        schema_version: 1,
        mode: 'genealogy',
        type: 'answer',
        message: 'x',
        suggestions: Array(7).fill('s'),
      },
    ],
    [
      'than_chu > 300',
      (() => {
        const p = base();
        p.data.primary_person.than_chu = 'x'.repeat(301);
        return p;
      })(),
    ],
    [
      'bad person id',
      (() => {
        const p = base();
        p.data.primary_person.id = 'javascript:alert(1)';
        return p;
      })(),
    ],
  ])('rejects %s', (_label, input) => {
    expect(parseStructured(input)).toBeNull();
    expect(structuredPayloadSchema.safeParse(input).success).toBe(false);
  });
});
