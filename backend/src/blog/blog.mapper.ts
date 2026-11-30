// Port of frontend/utils/supabase/blog.ts mapPostsWithDetails (shape locked by blog.mapper.spec.ts).
// Input rows carry the junction arrays exactly as the Supabase nested select returned them
// (`blog_post_categories: [{category_id, blog_categories: {...}}]`), which is also what the
// Prisma `POST_DETAILS` include below produces.

export const POST_DETAILS = {
  blog_post_categories: { select: { category_id: true, blog_categories: true } },
  blog_post_tags: { select: { tag_id: true, blog_tags: true } },
} as const;

type Row = Record<string, unknown> & {
  author_id?: string | null;
  blog_post_categories?: { blog_categories?: unknown }[] | null;
  blog_post_tags?: { blog_tags?: unknown }[] | null;
};

export type PostWithDetails = Record<string, unknown> & {
  categories: unknown[];
  tags: unknown[];
  author: { id: string } | null;
};

export function mapPostsWithDetails(rawPosts: Row[]): PostWithDetails[] {
  return rawPosts.map((post) => {
    const categories = (post.blog_post_categories || []).map((pc) => pc.blog_categories).filter(Boolean);
    const tags = (post.blog_post_tags || []).map((pt) => pt.blog_tags).filter(Boolean);

    // Remove junction data from result
    const { blog_post_categories: _pc, blog_post_tags: _pt, ...postData } = post;
    void _pc;
    void _pt;

    return {
      ...postData,
      categories,
      tags,
      author: post.author_id ? { id: post.author_id } : null,
    };
  });
}
