import type { Metadata } from "next";

/** Canonical origin of the production site (metadataBase, canonicals, sitemap, JSON-LD). */
export const SITE_URL = "https://tocphamphu.com";
export const SITE_NAME = "Tộc Phạm Phú";
export const DEFAULT_OG_IMAGE = {
  url: "/phamphuthu_og.jpg",
  width: 828,
  height: 1200,
  alt: "Phạm Phú Thứ",
};

/** Private/app routes: crawlable (so Google can read the tag) but never indexed. */
export const NOINDEX: Metadata["robots"] = { index: false, follow: false };

/**
 * Page metadata with a self-referencing canonical and matching OG/Twitter tags.
 * Child metadata replaces the layout's `openGraph` object wholesale, so every page sets its own.
 */
export function pageMetadata({
  title,
  description,
  path,
}: {
  title: string;
  description: string;
  path: string;
}): Metadata {
  return {
    title,
    description,
    alternates: { canonical: path },
    openGraph: {
      title,
      description,
      url: path,
      siteName: SITE_NAME,
      locale: "vi_VN",
      type: "website",
      images: [DEFAULT_OG_IMAGE],
    },
    twitter: { card: "summary_large_image", title, description, images: [DEFAULT_OG_IMAGE.url] },
  };
}

/** Serializes JSON-LD safely for inline <script> (escapes `<` so content can't close the tag). */
export function JsonLd({ data }: { data: object }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }}
    />
  );
}

export const ORGANIZATION_JSON_LD = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebSite",
      "@id": `${SITE_URL}/#website`,
      url: `${SITE_URL}/`,
      name: SITE_NAME,
      description: "Gia phả dòng họ Phạm Phú - Lưu giữ truyền thống, kết nối thế hệ.",
      inLanguage: "vi",
      publisher: { "@id": `${SITE_URL}/#organization` },
    },
    {
      "@type": "Organization",
      "@id": `${SITE_URL}/#organization`,
      name: SITE_NAME,
      url: `${SITE_URL}/`,
      logo: `${SITE_URL}/android-chrome-512x512.png`,
      description: "Gia phả dòng họ Phạm Phú, lưu giữ và kết nối thế hệ.",
    },
  ],
};
