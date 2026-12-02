import { SITE_URL } from "@/lib/seo";
import type { MetadataRoute } from "next";

/**
 * /login and /ai-advisor are NOT disallowed on purpose: they carry `noindex`, and Google has to
 * crawl a page to see that tag (a robots.txt block alone does not remove a URL from the index).
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: [
          "/dashboard",
          "/complete-profile",
          "/setup",
          "/missing-db-config",
          "/api/",
          "/blog?*search=",
        ],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
