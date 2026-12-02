import {
    getPostBySlug,
    getRelatedPosts,
    incrementViews,
} from "@/lib/api/blog";
import { DEFAULT_OG_IMAGE, JsonLd, SITE_NAME, SITE_URL } from "@/lib/seo";
import type { BlogPostWithDetails } from "@/types";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import ArticleContent from "./ArticleContent";

type Params = Promise<{ slug: string }>;

/** Plain-text summary for meta description: the excerpt, else the start of the article body. */
function summarize(post: BlogPostWithDetails, max = 155): string {
    const source =
        post.excerpt?.trim() ||
        (post.content ?? "")
            .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/&nbsp;/g, " ");
    const text = source.replace(/\s+/g, " ").trim();
    if (text.length <= max) return text;
    const cut = text.slice(0, max - 1);
    return `${cut.slice(0, cut.lastIndexOf(" ") > 80 ? cut.lastIndexOf(" ") : cut.length)}…`;
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
    const { slug } = await params;
    const post = await getPostBySlug(slug);
    if (!post) return { title: "Không tìm thấy bài viết" };

    const path = `/blog/${post.slug}`;
    const description = summarize(post);
    const images = post.cover_image_url ? [{ url: post.cover_image_url }] : [DEFAULT_OG_IMAGE];
    return {
        title: post.title,
        description,
        alternates: { canonical: path },
        openGraph: {
            type: "article",
            url: path,
            title: post.title,
            description,
            siteName: SITE_NAME,
            locale: "vi_VN",
            publishedTime: post.published_at ?? undefined,
            modifiedTime: post.updated_at,
            section: post.categories[0]?.name,
            tags: post.tags.map((t) => t.name),
            images,
        },
        twitter: {
            card: "summary_large_image",
            title: post.title,
            description,
            images: images.map((i) => i.url),
        },
    };
}

function articleJsonLd(post: BlogPostWithDetails) {
    const url = `${SITE_URL}/blog/${post.slug}`;
    const image = post.cover_image_url ?? `${SITE_URL}${DEFAULT_OG_IMAGE.url}`;
    return {
        "@context": "https://schema.org",
        "@graph": [
            {
                "@type": "BlogPosting",
                "@id": `${url}#article`,
                mainEntityOfPage: url,
                url,
                headline: post.title,
                description: summarize(post),
                image,
                inLanguage: "vi",
                datePublished: post.published_at ?? undefined,
                dateModified: post.updated_at,
                articleSection: post.categories.map((c) => c.name),
                keywords: post.tags.map((t) => t.name).join(", ") || undefined,
                author: { "@id": `${SITE_URL}/#organization` },
                publisher: { "@id": `${SITE_URL}/#organization` },
                isPartOf: { "@id": `${SITE_URL}/#website` },
            },
            {
                "@type": "BreadcrumbList",
                itemListElement: [
                    { "@type": "ListItem", position: 1, name: "Trang chủ", item: `${SITE_URL}/` },
                    { "@type": "ListItem", position: 2, name: "Bài viết", item: `${SITE_URL}/blog` },
                    { "@type": "ListItem", position: 3, name: post.title, item: url },
                ],
            },
        ],
    };
}

export default async function ArticlePage({ params }: { params: Params }) {
    const { slug } = await params;
    const post = await getPostBySlug(slug);

    if (!post) {
        notFound();
    }

    // Increment views (fire-and-forget)
    incrementViews(post.id).catch(() => { });

    const categoryIds = post.categories.map((c) => c.id);
    const relatedPosts = await getRelatedPosts(post.id, categoryIds, 3);

    return (
        <>
            <JsonLd data={articleJsonLd(post)} />
            <ArticleContent post={post} relatedPosts={relatedPosts} />
        </>
    );
}
