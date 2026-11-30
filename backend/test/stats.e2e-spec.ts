// Dashboard stats (plan 3g; AC 15): SQL aggregates must equal what components/FamilyStats.tsx
// computed client-side from the full persons/relationships lists (reference copied below).
import { bootDomainApp, dbEnabled, type DomainApp, send } from './domain-e2e.helper';
import { trackedSessions } from './session-cleanup.helper';

type P = { id: string; gender: string; is_in_law: boolean; is_deceased: boolean; birth_order: number | null; generation: number | null };
type R = { type: string; person_a: string; person_b: string };

/** Reference: the useMemo body of frontend/components/FamilyStats.tsx. */
function familyStats(persons: P[], relationships: R[]) {
  const total = persons.length;
  const male = persons.filter((p) => p.gender === 'male').length;
  const female = persons.filter((p) => p.gender === 'female').length;
  const daughtersInLaw = persons.filter((p) => p.is_in_law && p.gender === 'female').length;
  const sonsInLaw = persons.filter((p) => p.is_in_law && p.gender === 'male').length;
  const deceased = persons.filter((p) => p.is_deceased).length;
  const firstBorn = persons.filter((p) => p.birth_order === 1).length;
  const marriedIds = new Set<string>();
  relationships.filter((r) => r.type === 'marriage').forEach((r) => (marriedIds.add(r.person_a), marriedIds.add(r.person_b)));
  const married = persons.filter((p) => marriedIds.has(p.id)).length;
  const genMap = new Map<number, number>();
  persons.forEach((p) => p.generation != null && genMap.set(p.generation, (genMap.get(p.generation) ?? 0) + 1));
  const generationBreakdown = [...genMap.entries()].sort(([a], [b]) => a - b).map(([gen, count]) => ({ gen, count }));
  return { total, male, female, daughtersInLaw, sonsInLaw, deceased, firstBorn, married, unmarried: total - married, generationBreakdown };
}

(dbEnabled ? describe : describe.skip)('stats e2e (giapha_test)', () => {
  let d: DomainApp;
  const s = trackedSessions(() => d);

  beforeAll(async () => {
    d = await bootDomainApp();
  });
  afterAll(async () => {
    if (!d) return;
    await s.cleanup();
    await d.app.close();
  });

  it('GET /stats/family equals the FamilyStats reference for every signed-in role', async () => {
    const [persons, relationships] = await Promise.all([d.prisma.persons.findMany(), d.prisma.relationships.findMany()]);
    const expected = familyStats(persons, relationships);
    expect(expected.total).toBeGreaterThan(0);
    expect(expected.married).toBeGreaterThan(0);
    for (const who of ['member', 'editor', 'admin'] as const) {
      const r = await send(d, 'GET', '/v1/stats/family', await s.cookie(who));
      expect(r.status).toBe(200);
      expect(r.body).toEqual(expected);
    }
    expect((await send(d, 'GET', '/v1/stats/family', '')).status).toBe(401);
  });
});
