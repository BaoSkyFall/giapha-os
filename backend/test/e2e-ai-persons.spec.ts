// Unit checks (no DB) for the db:seed-e2e AI persons: the TS lunar port used to date the synthetic
// giỗ, and the fixture's invariants (e2e00000- ids, only intended relationships).
import { readFileSync } from 'fs';
import * as path from 'path';
import { solarToLunar } from '../scripts/db/lib/amlich';
import { giThuLunarDate, type E2EAiFixture } from '../scripts/db/seed-e2e-persons';

const fixture = JSON.parse(
  readFileSync(path.join(__dirname, 'fixtures', 'db', 'e2e-ai-persons.json'), 'utf8'),
) as E2EAiFixture;

describe('amlich (tz +7) goldens', () => {
  it.each([
    [21, 1, 1985, { day: 1, month: 1, year: 1985, leap: false }], // Tết 1985: VN 21/1 (CN 20/2)
    [17, 2, 2007, { day: 1, month: 1, year: 2007, leap: false }], // Tết 2007: VN 17/2 (CN 18/2)
    [17, 2, 2026, { day: 1, month: 1, year: 2026, leap: false }],
    [22, 1, 2023, { day: 1, month: 1, year: 2023, leap: false }],
    [22, 3, 2023, { day: 1, month: 2, year: 2023, leap: true }], // tháng 2 nhuận 2023
    [2, 12, 2026, { day: 24, month: 10, year: 2026, leap: false }],
  ])('%i/%i/%i', (d, m, y, expected) => {
    expect(solarToLunar(d, m, y)).toEqual(expected);
  });
});

describe('e2e-ai-persons.json', () => {
  it('uses only e2e00000- ids and references only its own persons', () => {
    const ids = new Set(fixture.persons.map((p) => p.id));
    expect(ids.size).toBe(fixture.persons.length);
    for (const id of ids) expect(id).toMatch(/^e2e00000-0000-4000-8001-[0-9a-f]{12}$/);
    for (const r of fixture.relationships) {
      expect(ids.has(r.person_a) && ids.has(r.person_b)).toBe(true);
    }
  });

  it('has the named personas the Playwright spec expects', () => {
    const names = fixture.persons.map((p) => p.full_name);
    // Unique on purpose: the prod copy already has a real "Phạm Phú Thử" (đời 5), which made 3 candidates.
    expect(names.filter((n) => n === 'Phạm Phú Trùng Danh')).toHaveLength(2);
    for (const n of ['Phạm Phú Kiểm Cha', 'Phạm Phú Kiểm A', 'Phạm Phú Kiểm B', 'Phạm Phú Thần Chủ Mẫu', 'Phạm Phú Giỗ Thử', 'Phạm Phú Còn Sống']) {
      expect(names).toContain(n);
    }
    const tcm = fixture.persons.find((p) => p.full_name === 'Phạm Phú Thần Chủ Mẫu')!;
    expect(tcm.is_deceased).toBe(true);
    expect(tcm.note).toMatch(/Thần chủ:.*Đệ cửu thế/);
    expect(tcm.note).toMatch(/Gò Mả/);
    expect(tcm.note).toMatch(/ngày 24 tháng 11 âm lịch/);
    expect(fixture.persons.find((p) => p.full_name === 'Phạm Phú Còn Sống')!.is_deceased).toBe(false);
  });

  it('dates the synthetic giỗ inside the current lunar month, a few days ahead', () => {
    // 2026-12-02 = 24/10 âm -> 27/10; late in the month it clamps to today's lunar day.
    expect(giThuLunarDate(new Date('2026-12-02T05:00:00Z'))).toEqual({ day: 27, month: 10 });
    const late = new Date('2026-12-06T05:00:00Z'); // 28/10 âm
    expect(giThuLunarDate(late)).toEqual({ day: 28, month: 10 });
  });
});
