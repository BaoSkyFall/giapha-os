import { blogEndpoints, statsEndpoints } from "@/lib/api/endpoints/content";
import { serverFetch } from "@/lib/api/server";
import {
    BlogCategory,
    BlogPostStatus,
    BlogPostWithDetails,
    BlogTag,
} from "@/types";
import { cache } from "react";
import { unstable_rethrow } from "next/navigation";

type PostPage = { posts: BlogPostWithDetails[]; total: number };

// ==========================================
// PUBLIC QUERIES
// ==========================================

/** Published posts with categories and tags (real pagination, category filter, search). */
export const getPublishedPosts = cache(
    async (
        page = 1,
        limit = 9,
        categorySlug?: string,
        search?: string
    ): Promise<PostPage> => {
        try {
            return await serverFetch<PostPage>(blogEndpoints.list, {
                query: { page, limit, category: categorySlug, search },
            });
        } catch (error) {
            unstable_rethrow(error);
            console.error({ error }, "Failed to fetch published posts");
            return { posts: [], total: 0 };
        }
    }
);

/** A single post by slug (drafts only visible to editor/admin). */
export const getPostBySlug = cache(
    async (slug: string): Promise<BlogPostWithDetails | null> => {
        try {
            return await serverFetch<BlogPostWithDetails>(blogEndpoints.bySlug(slug));
        } catch (error) {
            unstable_rethrow(error);
            console.error({ error }, "Failed to fetch post by slug");
            return null;
        }
    }
);

/** Related posts by matching categories (excluding current post). */
export const getRelatedPosts = cache(
    async (
        postId: string,
        categoryIds: string[],
        limit = 3
    ): Promise<BlogPostWithDetails[]> => {
        if (categoryIds.length === 0) return [];
        try {
            return await serverFetch<BlogPostWithDetails[]>(blogEndpoints.related, {
                query: { postId, categoryIds: categoryIds.join(","), limit },
            });
        } catch (error) {
            unstable_rethrow(error);
            console.error({ error }, "Failed to fetch related posts");
            return [];
        }
    }
);

/** Increment view counter for a post. */
export async function incrementViews(postId: string): Promise<void> {
    try {
        await serverFetch(blogEndpoints.views(postId), { method: "POST" });
    } catch (error) {
        unstable_rethrow(error);
        console.error({ error }, "Failed to increment views");
    }
}

// ==========================================
// ADMIN QUERIES
// ==========================================

/** All posts for admin (all statuses). */
export const getAllPosts = cache(
    async (
        page = 1,
        limit = 10,
        status?: BlogPostStatus,
        search?: string
    ): Promise<PostPage> => {
        try {
            return await serverFetch<PostPage>(blogEndpoints.adminList, {
                query: { page, limit, status, search },
            });
        } catch (error) {
            unstable_rethrow(error);
            console.error({ error }, "Failed to fetch all posts");
            return { posts: [], total: 0 };
        }
    }
);

/** Blog stats for admin dashboard. */
export const getBlogStats = cache(async () => {
    try {
        return await serverFetch<{ total: number; published: number; draft: number }>(
            statsEndpoints.blog
        );
    } catch (error) {
        unstable_rethrow(error);
        console.error({ error }, "Failed to fetch blog stats");
        return { total: 0, published: 0, draft: 0 };
    }
});

/** A single post by ID for editing (admin). */
export const getPostById = cache(
    async (id: string): Promise<BlogPostWithDetails | null> => {
        try {
            return await serverFetch<BlogPostWithDetails>(blogEndpoints.adminOne(id));
        } catch (error) {
            unstable_rethrow(error);
            console.error({ error }, "Failed to fetch post by id");
            return null;
        }
    }
);

// ==========================================
// SHARED QUERIES
// ==========================================

export const getCategories = cache(async (): Promise<BlogCategory[]> => {
    try {
        return await serverFetch<BlogCategory[]>(blogEndpoints.categories);
    } catch (error) {
        unstable_rethrow(error);
        console.error({ error }, "Failed to fetch categories");
        return [];
    }
});

export const getTags = cache(async (): Promise<BlogTag[]> => {
    try {
        return await serverFetch<BlogTag[]>(blogEndpoints.tags);
    } catch (error) {
        unstable_rethrow(error);
        console.error({ error }, "Failed to fetch tags");
        return [];
    }
});
