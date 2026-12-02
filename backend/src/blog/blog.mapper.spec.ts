// Snapshot of the mapPostsWithDetails output shape (plan 3d): written before the port so the
// NestJS response stays byte-compatible with what the Supabase-era frontend rendered.
import { mapPostsWithDetails } from './blog.mapper';

/* Verbatim copy of frontend/utils/supabase/blog.ts mapPostsWithDetails (reference). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function referenceMap(rawPosts: any[]): any[] {
  return rawPosts.map((post) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const categories = (post.blog_post_categories || []).map((pc: any) => pc.blog_categories).filter(Boolean);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tags = (post.blog_post_tags || []).map((pt: any) => pt.blog_tags).filter(Boolean);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { blog_post_categories: _pc, blog_post_tags: _pt, ...postData } = post;
    return { ...postData, categories, tags, author: post.author_id ? { id: post.author_id } : null };
  });
}

const category = {
  id: 'c1000000-0000-4000-8000-000000000001',
  name: 'Tin tức',
  slug: 'tin-tuc',
  color: 'bg-slate-100 text-slate-800',
  created_at: '2025-01-01T00:00:00.000Z',
};
const tag = { id: 't1000000-0000-4000-8000-000000000001', name: 'giỗ tổ', created_at: '2025-01-01T00:00:00.000Z' };

/** Rows as the Supabase nested select (and the Prisma POST_DETAILS include) return them. */
const fixtureRows = [
  {
    id: 'b1000000-0000-4000-8000-000000000001',
    title: 'Lễ giỗ Tổ',
    slug: 'le-gio-to',
    content: '<p>Nội dung</p>',
    excerpt: 'Tóm tắt',
    cover_image_url: null,
    status: 'published',
    is_featured: true,
    author_id: '00000000-0000-4000-8000-000000000001',
    published_at: '2025-02-01T00:00:00.000Z',
    views: 7,
    created_at: '2025-01-15T00:00:00.000Z',
    updated_at: '2025-02-01T00:00:00.000Z',
    blog_post_categories: [
      { category_id: category.id, blog_categories: category },
      { category_id: 'gone', blog_categories: null },
    ],
    blog_post_tags: [{ tag_id: tag.id, blog_tags: tag }],
  },
  {
    id: 'b1000000-0000-4000-8000-000000000002',
    title: 'Bản nháp',
    slug: 'ban-nhap',
    content: null,
    excerpt: null,
    cover_image_url: null,
    status: 'draft',
    is_featured: false,
    author_id: null,
    published_at: null,
    views: 0,
    created_at: '2025-01-16T00:00:00.000Z',
    updated_at: '2025-01-16T00:00:00.000Z',
    blog_post_categories: [],
    blog_post_tags: null,
  },
];

describe('mapPostsWithDetails', () => {
  it('matches the frontend reference output for fixture rows', () => {
    expect(mapPostsWithDetails(structuredClone(fixtureRows))).toEqual(referenceMap(structuredClone(fixtureRows)));
  });

  it('output shape snapshot', () => {
    const out = mapPostsWithDetails(structuredClone(fixtureRows));
    expect(out.map((p) => Object.keys(p).sort())).toEqual([
      [
        'author', 'author_id', 'categories', 'content', 'cover_image_url', 'created_at', 'excerpt', 'id',
        'is_featured', 'published_at', 'slug', 'status', 'tags', 'title', 'updated_at', 'views',
      ],
      [
        'author', 'author_id', 'categories', 'content', 'cover_image_url', 'created_at', 'excerpt', 'id',
        'is_featured', 'published_at', 'slug', 'status', 'tags', 'title', 'updated_at', 'views',
      ],
    ]);
    expect(out[0]).toMatchObject({ categories: [category], tags: [tag], author: { id: fixtureRows[0].author_id } });
    expect(out[1]).toMatchObject({ categories: [], tags: [], author: null });
    expect(out).toMatchSnapshot();
  });
});
