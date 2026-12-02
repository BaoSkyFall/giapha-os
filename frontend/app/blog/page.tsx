import {
    getCategories,
    getPublishedPosts,
} from "@/lib/api/blog";
import { NOINDEX, pageMetadata } from "@/lib/seo";
import type { Metadata } from "next";
import BlogListContent from "./BlogListContent";

type BlogSearchParams = Promise<{
    page?: string;
    category?: string;
    search?: string;
}>;

/**
 * Category/page/search variants all canonicalize to /blog (they share its content); search
 * result pages are additionally kept out of the index.
 */
export async function generateMetadata({
    searchParams,
}: {
    searchParams: BlogSearchParams;
}): Promise<Metadata> {
    const params = await searchParams;
    const base = pageMetadata({
        title: "Tin tức & bài viết",
        description:
            "Tiểu sử danh nhân Phạm Phú Thứ, Phạm Phú Tiết, Phạm Phú Quốc, Phạm Phú Bằng cùng Di Cảo Trúc Đường và Lời tựa tộc phổ.",
        path: "/blog",
    });
    return params.search ? { ...base, robots: NOINDEX } : base;
}

export default async function BlogPage({
    searchParams,
}: {
    searchParams: BlogSearchParams;
}) {
    const params = await searchParams;
    const page = parseInt(params.page || "1", 10);
    const categorySlug = params.category;
    const search = params.search;

    const [{ posts, total }, categories] = await Promise.all([
        getPublishedPosts(page, 9, categorySlug, search),
        getCategories(),
    ]);

    const featuredPost = posts.find((p) => p.is_featured) || posts[0] || null;
    const remainingPosts = posts.filter((p) => p.id !== featuredPost?.id);

    return (
        <BlogListContent
            featuredPost={featuredPost}
            posts={remainingPosts}
            categories={categories}
            total={total}
            currentPage={page}
            currentCategory={categorySlug}
            currentSearch={search}
        />
    );
}
