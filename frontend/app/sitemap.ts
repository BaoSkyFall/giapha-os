import { getPublishedPosts } from "@/lib/api/blog";
import { SITE_URL } from "@/lib/seo";
import type { MetadataRoute } from "next";

/**
 * Public, indexable pages only. Private app routes (/dashboard, /login, /ai-advisor…), blog
 * filter/search variants and the placeholder /gallery are deliberately left out.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const limit = 100; // backend caps page size at 100
  const posts: Awaited<ReturnType<typeof getPublishedPosts>>["posts"] = [];
  for (let page = 1; page <= 50; page++) {
    const { posts: batch, total } = await getPublishedPosts(page, limit);
    posts.push(...batch);
    if (batch.length === 0 || posts.length >= total) break;
  }

  const modified = (p: (typeof posts)[number]) =>
    new Date(p.updated_at || p.published_at || Date.now());
  const latest = posts.reduce<Date | undefined>(
    (acc, p) => (!acc || modified(p) > acc ? modified(p) : acc),
    undefined,
  );

  return [
    { url: `${SITE_URL}/`, lastModified: latest },
    { url: `${SITE_URL}/about` },
    { url: `${SITE_URL}/blog`, lastModified: latest },
    { url: `${SITE_URL}/events` },
    ...posts.map((p) => ({
      url: `${SITE_URL}/blog/${encodeURIComponent(p.slug)}`,
      lastModified: modified(p),
    })),
  ];
}
