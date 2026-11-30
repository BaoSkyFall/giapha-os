// US-007 AC 17: avatar + blog image upload with the fake media driver (no network, no Cloudinary).
import { FakeMediaDriver, MediaDriver } from '../src/media';
import { bootDomainApp, dbEnabled, type DomainApp } from './domain-e2e.helper';

if (!dbEnabled) console.warn('[media.e2e] skipped: DATABASE_URL_TEST not set (or SKIP_DB_TESTS=1)');

const TMP = 'E2E-TMP media';
const png = Buffer.from('89504e470d0a1a0a', 'hex');

(dbEnabled ? describe : describe.skip)('media e2e (US-007)', () => {
  let d: DomainApp;
  let driver: FakeMediaDriver;
  let editorCookie: string;
  let memberCookie: string;
  let id: string;

  const cleanup = () => d.prisma.persons.deleteMany({ where: { full_name: { startsWith: TMP } } });
  const avatar = async () =>
    (await d.prisma.persons.findUniqueOrThrow({ where: { id }, select: { avatar_url: true } }))
      .avatar_url;

  beforeAll(async () => {
    d = await bootDomainApp();
    driver = d.app.get(MediaDriver) as FakeMediaDriver;
    expect(driver).toBeInstanceOf(FakeMediaDriver);
    await cleanup();
    editorCookie = await d.cookie('editor');
    memberCookie = await d.cookie('member');
    id = (await d.prisma.persons.create({ data: { full_name: TMP, gender: 'male' } })).id;
  });
  afterAll(async () => {
    if (!d) return;
    await cleanup();
    await d.cleanupSessions();
    await d.app.close();
  });
  beforeEach(() => {
    driver.uploads.length = 0;
    driver.destroyed.length = 0;
  });

  it('PUT avatar twice then DELETE: deterministic public_id, overwrite, column set then NULL', async () => {
    const put = () =>
      d.http().put(`/v1/persons/${id}/avatar`).set('Cookie', editorCookie).attach('file', png, {
        filename: 'a.png',
        contentType: 'image/png',
      });
    const r1 = await put();
    expect(r1.status).toBe(200);
    const url1 = await avatar();
    expect(url1).toBe(r1.body.avatar_url);
    expect(url1).toContain(`avatars/${id}`);
    const r2 = await put();
    expect(r2.status).toBe(200);
    expect(await avatar()).toBe(r2.body.avatar_url);
    expect(r2.body.avatar_url).not.toBe(url1);
    expect(driver.uploads).toHaveLength(2);
    for (const u of driver.uploads) {
      expect(u.opts).toMatchObject({
        folder: 'avatars',
        publicId: id,
        overwrite: true,
        invalidate: true,
      });
    }
    const del = await d.http().delete(`/v1/persons/${id}/avatar`).set('Cookie', editorCookie);
    expect(del.status).toBe(200);
    expect(driver.destroyed).toEqual([`avatars/${id}`]);
    expect(await avatar()).toBeNull();
  });

  it('avatar routes: member 403, anon 401, unknown person 404, non-image 400', async () => {
    const put = (cookie: string, pid = id, type = 'image/png') => {
      const r = d.http().put(`/v1/persons/${pid}/avatar`);
      return (cookie ? r.set('Cookie', cookie) : r).attach('file', png, {
        filename: 'a',
        contentType: type,
      });
    };
    expect((await put(memberCookie)).status).toBe(403);
    expect((await put('')).status).toBe(401);
    expect((await put(editorCookie, '00000000-0000-4000-8000-0000000000ff')).status).toBe(404);
    expect((await put(editorCookie, id, 'text/plain')).status).toBe(400);
    expect((await d.http().delete(`/v1/persons/${id}/avatar`).set('Cookie', memberCookie)).status).toBe(403);
    expect(driver.uploads).toHaveLength(0);
    expect(driver.destroyed).toHaveLength(0);
  });

  it('POST /media/upload: folder allow-list, image/* only, editor/admin only', async () => {
    const up = (cookie: string, folder: string | undefined, type = 'image/png') => {
      let r = d.http().post('/v1/media/upload').set('Cookie', cookie);
      if (folder) r = r.field('folder', folder);
      return r.attach('file', png, { filename: 'x.png', contentType: type });
    };
    const ok = await up(editorCookie, 'blog/covers');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ public_id: expect.stringContaining('blog/covers/') });
    expect((await up(editorCookie, undefined)).body.public_id).toContain('blog/content/');
    expect((await up(editorCookie, 'avatars')).status).toBe(400);
    expect((await up(editorCookie, '../etc')).status).toBe(400);
    expect((await up(editorCookie, 'blog/covers', 'application/pdf')).status).toBe(400);
    expect((await up(memberCookie, 'blog/covers')).status).toBe(403);
    const big = await d
      .http()
      .post('/v1/media/upload')
      .set('Cookie', editorCookie)
      .attach('file', Buffer.alloc(10 * 1024 * 1024 + 10), { filename: 'b.png', contentType: 'image/png' });
    expect(big.status).toBe(400);
  });
});
