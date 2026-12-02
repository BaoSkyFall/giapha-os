// Blog (plan 3d) against giapha_test: public published reads, view counter (replaces RPC
// increment_blog_views), editor/admin CRUD with @NotifiesAiReload(), blog stats.
import { ReloadNotifier } from '../src/ai/reload-notifier.service';
import { BlogAdminController } from '../src/blog/blog.controller';
import { undecoratedWriteRoutes } from './ai-reload-coverage.helper';
import { bootDomainApp, dbEnabled, type DomainApp, send } from './domain-e2e.helper';
import { trackedSessions } from './session-cleanup.helper';

const PUBLISHED = '32000000-0000-4000-8000-000000000001';
const DRAFT = '32000000-0000-4000-8000-000000000002';
const CATEGORY = '30000000-0000-4000-8000-000000000001';
const TAG = '31000000-0000-4000-8000-000000000001';
const SLUG_PREFIX = 'e2e-blog-';

const POST_KEYS = [
  'author', 'author_id', 'categories', 'content', 'cover_image_url', 'created_at', 'excerpt', 'id',
  'is_featured', 'published_at', 'slug', 'status', 'tags', 'title', 'updated_at', 'views',
];

(dbEnabled ? describe : describe.skip)('blog e2e (giapha_test)', () => {
  let d: DomainApp;
  const s = trackedSessions(() => d);
  let editor: string;
  let member: string;
  let admin: string;
  let viewsBefore: Map<string, number>;

  const cleanup = () => d.prisma.blog_posts.deleteMany({ where: { slug: { startsWith: SLUG_PREFIX } } });

  beforeAll(async () => {
    d = await bootDomainApp();
    [editor, member, admin] = await Promise.all([s.cookie('editor'), s.cookie('member'), s.cookie('admin')]);
    await cleanup();
    await d.prisma.blog_tags.deleteMany({ where: { name: { startsWith: SLUG_PREFIX } } });
    const rows = await d.prisma.blog_posts.findMany({ select: { id: true, views: true } });
    viewsBefore = new Map(rows.map((r) => [r.id, r.views]));
  });

  afterAll(async () => {
    if (!d) return;
    await cleanup();
    await d.prisma.blog_tags.deleteMany({ where: { name: { startsWith: SLUG_PREFIX } } });
    for (const [id, views] of viewsBefore) await d.prisma.blog_posts.updateMany({ where: { id }, data: { views } });
    await s.cleanup();
    await d.app.close();
  });

  it('anonymous list returns only published posts in the mapPostsWithDetails shape', async () => {
    const r = await send(d, 'GET', '/v1/blog', '');
    expect(r.status).toBe(200);
    const ids = r.body.posts.map((p: { id: string }) => p.id);
    expect(ids).toContain(PUBLISHED);
    expect(ids).not.toContain(DRAFT);
    expect(r.body.total).toBeGreaterThanOrEqual(1);
    const post = r.body.posts.find((p: { id: string }) => p.id === PUBLISHED);
    expect(Object.keys(post).sort()).toEqual(POST_KEYS);
    expect(post.categories[0]).toMatchObject({ id: CATEGORY, slug: 'tin-tuc' });
    expect(post.tags[0]).toMatchObject({ id: TAG });
    expect(post.author).toEqual({ id: post.author_id });
    expect(post).not.toHaveProperty('blog_post_categories');

    const filtered = await send(d, 'GET', '/v1/blog?category=no-such-category', '');
    expect(filtered.body).toEqual({ posts: [], total: 0 });
    const searched = await send(d, 'GET', `/v1/blog?search=${encodeURIComponent('đã đăng')}`, '');
    expect(searched.body.posts.map((p: { id: string }) => p.id)).toEqual([PUBLISHED]);
  });

  it('slug: drafts are 404 for anon/member, visible to editors', async () => {
    expect((await send(d, 'GET', '/v1/blog/slug/bai-da-dang', '')).status).toBe(200);
    expect((await send(d, 'GET', '/v1/blog/slug/ban-nhap', '')).status).toBe(404);
    expect((await send(d, 'GET', '/v1/blog/slug/ban-nhap', member)).status).toBe(404);
    const r = await send(d, 'GET', '/v1/blog/slug/ban-nhap', editor);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: DRAFT, status: 'draft' });
  });

  it('categories, tags and related posts are public', async () => {
    expect((await send(d, 'GET', '/v1/blog/categories', '')).body.map((c: { id: string }) => c.id)).toContain(CATEGORY);
    expect((await send(d, 'GET', '/v1/blog/tags', '')).body.map((t: { id: string }) => t.id)).toContain(TAG);
    const rel = await send(d, 'GET', `/v1/blog/related?postId=${DRAFT}&categoryIds=${CATEGORY}`, '');
    expect(rel.body.map((p: { id: string }) => p.id)).toEqual([PUBLISHED]);
    expect((await send(d, 'GET', `/v1/blog/related?postId=${PUBLISHED}&categoryIds=${CATEGORY}`, '')).body).toEqual([]);
  });

  it('POST /blog/:id/views increments published posts only and never notifies the AI', async () => {
    const spy = jest.spyOn(d.app.get(ReloadNotifier), 'notify');
    const before = await d.prisma.blog_posts.findMany({ where: { id: { in: [PUBLISHED, DRAFT] } } });
    const v = (id: string, rows: { id: string; views: number }[]) => rows.find((r) => r.id === id)!.views;
    expect((await send(d, 'POST', `/v1/blog/${PUBLISHED}/views`, '')).body).toEqual({ ok: true });
    expect((await send(d, 'POST', `/v1/blog/${DRAFT}/views`, '')).status).toBe(200);
    expect((await send(d, 'POST', `/v1/blog/not-a-uuid/views`, '')).status).toBe(400);
    const after = await d.prisma.blog_posts.findMany({ where: { id: { in: [PUBLISHED, DRAFT] } } });
    expect(v(PUBLISHED, after)).toBe(v(PUBLISHED, before) + 1);
    expect(v(DRAFT, after)).toBe(v(DRAFT, before));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('editor CRUD with category/tag links; every write notifies the AI reload', async () => {
    const spy = jest.spyOn(d.app.get(ReloadNotifier), 'notify').mockImplementation(() => undefined);
    const created = await send(d, 'POST', '/v1/blog', editor, {
      post: { title: 'E2E bài', slug: `${SLUG_PREFIX}1`, content: '<p>x</p>', status: 'published', author_id: null },
      categoryIds: [CATEGORY],
      tagIds: [TAG],
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ slug: `${SLUG_PREFIX}1`, status: 'published', views: 0 });
    expect(created.body.published_at).toBeTruthy(); // handle_blog_publish trigger
    const id = created.body.id as string;

    const dup = await send(d, 'POST', '/v1/blog', editor, { post: { title: 'x', slug: `${SLUG_PREFIX}1` } });
    expect(dup.status).toBe(409);
    expect(dup.body).toEqual({ error: 'Failed to create post' });

    const updated = await send(d, 'PUT', `/v1/blog/${id}`, admin, {
      post: { title: 'E2E bài (sửa)', status: 'draft' },
      categoryIds: [],
      tagIds: [TAG],
    });
    expect(updated.status).toBe(200);
    expect(updated.body.title).toBe('E2E bài (sửa)');
    const detail = await send(d, 'GET', `/v1/blog/admin/${id}`, editor);
    expect(detail.body.categories).toEqual([]);
    expect(detail.body.tags.map((t: { id: string }) => t.id)).toEqual([TAG]);

    const list = await send(d, 'GET', `/v1/blog/admin?status=draft&search=${encodeURIComponent('(sửa)')}`, editor);
    expect(list.body.posts.map((p: { id: string }) => p.id)).toEqual([id]);

    const tag = await send(d, 'POST', '/v1/blog/tags', editor, { name: `${SLUG_PREFIX}tag` });
    expect(tag.status).toBe(201);
    expect(tag.body.name).toBe(`${SLUG_PREFIX}tag`);

    expect((await send(d, 'DELETE', `/v1/blog/${id}`, editor)).body).toEqual({ ok: true });
    expect((await send(d, 'DELETE', `/v1/blog/${id}`, editor)).status).toBe(404);
    expect((await send(d, 'PUT', `/v1/blog/${id}`, editor, { post: { title: 'x' } })).status).toBe(404);

    // create, update, tag, delete succeeded -> 4 notifications (failed writes do not notify)
    expect(spy).toHaveBeenCalledTimes(4);
    spy.mockRestore();
  });

  it('members and anonymous callers cannot write', async () => {
    const body = { post: { title: 'x', slug: `${SLUG_PREFIX}denied` } };
    expect((await send(d, 'POST', '/v1/blog', member, body)).status).toBe(403);
    expect((await send(d, 'POST', '/v1/blog', '', body)).status).toBe(401);
    expect((await send(d, 'GET', '/v1/blog/admin', member)).status).toBe(403);
    expect(await d.prisma.blog_posts.count({ where: { slug: `${SLUG_PREFIX}denied` } })).toBe(0);
  });

  it('every blog management write route carries @NotifiesAiReload()', () => {
    expect(undecoratedWriteRoutes(d.app, [BlogAdminController])).toEqual([]);
  });

  it('GET /stats/blog returns SQL aggregates', async () => {
    const r = await send(d, 'GET', '/v1/stats/blog', editor);
    expect(r.status).toBe(200);
    const [total, published, draft] = await Promise.all([
      d.prisma.blog_posts.count(),
      d.prisma.blog_posts.count({ where: { status: 'published' } }),
      d.prisma.blog_posts.count({ where: { status: 'draft' } }),
    ]);
    expect(r.body).toEqual({ total, published, draft });
    expect((await send(d, 'GET', '/v1/stats/blog', member)).status).toBe(403);
  });
});
