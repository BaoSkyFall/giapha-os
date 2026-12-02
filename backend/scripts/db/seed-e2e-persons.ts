// Synthetic AI-advisor persons for the Playwright e2e run (plan 6.3 / C6): upserts
// test/fixtures/db/e2e-ai-persons.json into giapha_e2e ONLY. Idempotent (fixed e2e00000- ids,
// ON CONFLICT). Called by db:seed-e2e after the template copy; also runnable alone
// (`npm run db:seed-e2e-persons`) to re-date the synthetic giỗ without recreating the DB.
// Never imported by src/ (not a prod code path).
import type { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { lunarToday } from './lib/amlich';
import { BACKEND_DIR, connect, fail, log } from './lib/db';

export const E2E_DB = 'giapha_e2e';
const FIXTURE = path.join(BACKEND_DIR, 'test', 'fixtures', 'db', 'e2e-ai-persons.json');

export interface E2EAiPerson {
  id: string;
  full_name: string;
  gender: 'male' | 'female' | 'other';
  generation?: number;
  branch?: string;
  birth_year?: number;
  birth_order?: number;
  death_year?: number;
  death_day?: number;
  death_month?: number;
  death_date_text?: string;
  /** "seed:today+3" -> death_day/death_month = today's lunar date + 3 (clamped to day 29). */
  death_lunar?: string;
  is_deceased: boolean;
  other_names?: string;
  note?: string;
}
export interface E2EAiFixture {
  persons: E2EAiPerson[];
  relationships: { type: 'biological_child' | 'adopted_child' | 'marriage'; person_a: string; person_b: string }[];
}

/** Lunar day/month a few days ahead, kept inside the current lunar month ("tháng này có giỗ ai"). */
export function giThuLunarDate(now = new Date()): { day: number; month: number } {
  const t = lunarToday(now);
  return { day: t.day + 3 <= 29 ? t.day + 3 : t.day, month: t.month };
}

export async function seedE2EPersons(c: PrismaClient, db: string): Promise<number> {
  if (db !== E2E_DB) throw new Error(`refusing to seed synthetic persons into "${db}" (only ${E2E_DB})`);
  const fx = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')) as E2EAiFixture;
  const gio = giThuLunarDate();
  await c.$transaction(async (tx) => {
    for (const p of fx.persons) {
      if (!p.id.startsWith('e2e00000-')) throw new Error(`fixture person id must start with e2e00000-: ${p.id}`);
      const seeded = p.death_lunar === 'seed:today+3';
      await tx.$executeRawUnsafe(
        `INSERT INTO public.persons (id, full_name, gender, generation, branch, birth_year, birth_order,
                                     death_year, death_day, death_month, death_date_text, is_deceased,
                                     other_names, note)
         VALUES ($1::uuid, $2, $3::public.gender_enum, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (id) DO UPDATE SET
           full_name = EXCLUDED.full_name, gender = EXCLUDED.gender, generation = EXCLUDED.generation,
           branch = EXCLUDED.branch, birth_year = EXCLUDED.birth_year, birth_order = EXCLUDED.birth_order,
           death_year = EXCLUDED.death_year, death_day = EXCLUDED.death_day, death_month = EXCLUDED.death_month,
           death_date_text = EXCLUDED.death_date_text, is_deceased = EXCLUDED.is_deceased,
           other_names = EXCLUDED.other_names, note = EXCLUDED.note`,
        p.id,
        p.full_name,
        p.gender,
        p.generation ?? null,
        p.branch ?? null,
        p.birth_year ?? null,
        p.birth_order ?? null,
        p.death_year ?? null,
        seeded ? gio.day : (p.death_day ?? null),
        seeded ? gio.month : (p.death_month ?? null),
        p.death_date_text ?? null,
        p.is_deceased,
        p.other_names ?? null,
        p.note ?? null,
      );
    }
    for (const r of fx.relationships) {
      await tx.$executeRawUnsafe(
        `INSERT INTO public.relationships (type, person_a, person_b)
         VALUES ($1::public.relationship_type_enum, $2::uuid, $3::uuid)
         ON CONFLICT (person_a, person_b, type) DO NOTHING`,
        r.type,
        r.person_a,
        r.person_b,
      );
    }
  });
  log(`${db}: upserted ${fx.persons.length} synthetic AI persons (giỗ thử = ${gio.day}/${gio.month} âm)`);
  return fx.persons.length;
}

if (require.main === module) {
  const c = connect(E2E_DB);
  seedE2EPersons(c, E2E_DB)
    .catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)))
    .finally(() => void c.$disconnect());
}
