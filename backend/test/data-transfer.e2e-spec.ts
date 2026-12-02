// Data transfer (plan 3f; AC 15) against giapha_test: admin-only export (JSON / CSV zip / GEDCOM,
// optional subtree root), transactional import with rollback on a bad row, JSON round-trip.
// Import replaces persons + relationships (cascading person_details_private and
// additional_data_requests), so the suite snapshots those tables and restores them afterwards.
import { inflateRawSync } from 'zlib';
import { ReloadNotifier } from '../src/ai/reload-notifier.service';
import { bootDomainApp, dbEnabled, type DomainApp, send } from './domain-e2e.helper';
import { trackedSessions } from './session-cleanup.helper';

const P = (n: number) => `10000000-0000-4000-8000-00000000000${n}`;

function unzip(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const csize = buf.readUInt32LE(p + 18);
    const nlen = buf.readUInt16LE(p + 26);
    const name = buf.subarray(p + 30, p + 30 + nlen).toString('utf8');
    const start = p + 30 + nlen;
    out[name] = inflateRawSync(buf.subarray(start, start + csize)).toString('utf8');
    p = start + csize;
  }
  return out;
}

type Row = Record<string, unknown>;
const omit = (r: Row, keys: string[]) => Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k)));
const relKey = (r: Row) => `${r.type}|${r.person_a}|${r.person_b}|${r.note ?? ''}`;

(dbEnabled ? describe : describe.skip)('data-transfer e2e (giapha_test)', () => {
  let d: DomainApp;
  const s = trackedSessions(() => d);
  let admin: string;
  let snapshot: { persons: Row[]; relationships: Row[]; privates: Row[]; requests: Row[] };
  /** set once a committed import ran; only then is the fixture snapshot restored */
  let mutated = false;

  const counts = async () => ({
    persons: await d.prisma.persons.count(),
    relationships: await d.prisma.relationships.count(),
    privates: await d.prisma.person_details_private.count(),
  });

  beforeAll(async () => {
    d = await bootDomainApp();
    admin = await s.cookie('admin');
    const [persons, relationships, privates, requests] = await Promise.all([
      d.prisma.persons.findMany(),
      d.prisma.relationships.findMany(),
      d.prisma.person_details_private.findMany(),
      d.prisma.additional_data_requests.findMany(),
    ]);
    snapshot = {
      persons: persons.map((p) => omit(p as unknown as Row, ['name_search'])),
      relationships: relationships as unknown as Row[],
      privates: privates as unknown as Row[],
      requests: requests as unknown as Row[],
    };
  });

  afterAll(async () => {
    if (!d) return;
    const snap = snapshot;
    if (mutated) await d.prisma.$transaction([
      d.prisma.relationships.deleteMany({}),
      d.prisma.persons.deleteMany({}),
      d.prisma.persons.createMany({ data: snap.persons as never }),
      d.prisma.relationships.createMany({ data: snap.relationships as never }),
      d.prisma.person_details_private.createMany({ data: snap.privates as never }),
      d.prisma.additional_data_requests.createMany({ data: snap.requests as never }),
    ]);
    await s.cleanup();
    await d.app.close();
  });

  it('export/import are admin only', async () => {
    for (const who of ['member', 'editor'] as const) {
      const c = await s.cookie(who);
      expect((await send(d, 'GET', '/v1/data-transfer/export', c)).status).toBe(403);
      expect((await send(d, 'POST', '/v1/data-transfer/import', c, { persons: [], relationships: [] })).status).toBe(403);
    }
    expect((await send(d, 'GET', '/v1/data-transfer/export', '')).status).toBe(401);
  });

  it('JSON export: BackupPayload v2 with every person and relationship', async () => {
    const r = await send(d, 'GET', '/v1/data-transfer/export', admin);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ version: 2, timestamp: expect.any(String) });
    expect(r.body.persons).toHaveLength(snapshot.persons.length);
    expect(r.body.relationships).toHaveLength(snapshot.relationships.length);
    expect(Object.keys(r.body.persons[0]).sort()).toEqual(
      [
        'id', 'full_name', 'gender', 'birth_year', 'birth_month', 'birth_day', 'death_year', 'death_month', 'death_day',
        'is_deceased', 'is_in_law', 'birth_order', 'generation', 'other_names', 'avatar_url', 'note', 'branch',
        'birth_date_text', 'death_date_text', 'created_at', 'updated_at',
      ].sort(),
    );
    expect(Object.keys(r.body.relationships[0]).sort()).toEqual(
      ['id', 'type', 'person_a', 'person_b', 'note', 'created_at', 'updated_at'].sort(),
    );
  });

  it('subtree export: descendants (biological + adopted) plus spouses', async () => {
    const r = await send(d, 'GET', `/v1/data-transfer/export?root=${P(3)}`, admin);
    expect(r.body.persons.map((p: Row) => p.id).sort()).toEqual([P(3), P(5), P(6), P(7)]);
    expect(r.body.relationships.map(relKey).sort()).toEqual(
      [`adopted_child|${P(5)}|${P(7)}|`, `biological_child|${P(3)}|${P(5)}|`, `marriage|${P(5)}|${P(6)}|`].sort(),
    );
    // unknown root -> full export (old behaviour)
    const all = await send(d, 'GET', `/v1/data-transfer/export?root=10000000-0000-4000-8000-0000000000ff`, admin);
    expect(all.body.persons).toHaveLength(snapshot.persons.length);
  });

  it('CSV export is a zip with persons.csv + relationships.csv', async () => {
    const r = await d
      .http()
      .get('/v1/data-transfer/export?format=csv')
      .set('Cookie', admin)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/zip');
    expect(r.headers['content-disposition']).toMatch(/attachment; filename="giapha-export-\d{4}-\d{2}-\d{2}\.zip"/);
    const files = unzip(r.body as Buffer);
    expect(Object.keys(files).sort()).toEqual(['persons.csv', 'relationships.csv']);
    const lines = files['persons.csv'].split('\r\n');
    expect(lines[0].startsWith('id,full_name,gender,')).toBe(true);
    expect(lines).toHaveLength(snapshot.persons.length + 1);
    expect(files['persons.csv']).toContain('Phạm Văn Tổ');
    expect(files['relationships.csv'].split('\r\n')).toHaveLength(snapshot.relationships.length + 1);
  });

  it('GEDCOM export', async () => {
    const r = await send(d, 'GET', '/v1/data-transfer/export?format=gedcom', admin);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/^text\/plain/);
    expect(r.text.startsWith('0 HEAD\n1 GEDC\n2 VERS 7.0\n')).toBe(true);
    expect(r.text.endsWith('0 TRLR\n')).toBe(true);
    expect(r.text).toContain(`0 @I${P(1).replace(/-/g, '')}@ INDI`);
    expect(r.text).toContain('1 NAME Phạm Văn /Tổ/');
  });

  it('rejects malformed / empty payloads', async () => {
    const bad = await send(d, 'POST', '/v1/data-transfer/import', admin, { persons: 'x' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'Dữ liệu không hợp lệ. Vui lòng kiểm tra lại file JSON.' });
    const empty = await send(d, 'POST', '/v1/data-transfer/import', admin, { persons: [], relationships: [] });
    expect(empty.body).toEqual({ error: 'File backup trống — không có thành viên nào để phục hồi.' });
  });

  it('a bad row rolls the whole import back (nothing deleted, nothing inserted)', async () => {
    const before = await counts();
    const exported = (await send(d, 'GET', '/v1/data-transfer/export', admin)).body;
    const spy = jest.spyOn(d.app.get(ReloadNotifier), 'notify').mockImplementation(() => undefined);

    const badRel = { ...exported, relationships: [...exported.relationships, { type: 'marriage', person_a: P(1), person_b: '10000000-0000-4000-8000-0000000000ee' }] };
    const r1 = await send(d, 'POST', '/v1/data-transfer/import', admin, badRel);
    expect(r1.status).toBe(400);
    expect(r1.body.error).toMatch(/^Lỗi khi import relationships \(chunk 1\): /);

    const badPerson = { ...exported, persons: [...exported.persons, { id: 'not-a-uuid', full_name: 'X', gender: 'male' }] };
    const r2 = await send(d, 'POST', '/v1/data-transfer/import', admin, badPerson);
    expect(r2.status).toBe(400);
    expect(r2.body.error).toMatch(/^Lỗi khi import persons \(chunk 1\): /);

    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(await counts()).toEqual(before);
    expect(before.privates).toBeGreaterThan(0); // cascade did not fire either
  });

  it('JSON round-trip: import(export) reproduces the same tree; AI reload notified', async () => {
    const exported = (await send(d, 'GET', '/v1/data-transfer/export', admin)).body;
    const spy = jest.spyOn(d.app.get(ReloadNotifier), 'notify').mockImplementation(() => undefined);
    mutated = true;
    const r = await send(d, 'POST', '/v1/data-transfer/import', admin, exported);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      success: true,
      imported: { persons: exported.persons.length, relationships: exported.relationships.length },
    });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();

    const again = (await send(d, 'GET', '/v1/data-transfer/export', admin)).body;
    const strip = (rows: Row[]) =>
      rows.map((p) => omit(p, ['created_at', 'updated_at'])).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    expect(strip(again.persons)).toEqual(strip(exported.persons));
    expect(again.relationships.map(relKey).sort()).toEqual(exported.relationships.map(relKey).sort());
  });
});
