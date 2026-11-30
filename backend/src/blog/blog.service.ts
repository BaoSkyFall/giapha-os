import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Prisma, type blog_post_status } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { mapPostsWithDetails, POST_DETAILS, type PostWithDetails } from './blog.mapper';
import type { PostInput } from './blog.schemas';

const fail = (status: HttpStatus, error: string) => new HttpException({ error }, status);

/** Port of frontend/utils/supabase/blog.ts (+ app/api/blog/**). */
@Injectable()
export class BlogService {
  private readonly logger = new Logger('blog');

  constructor(private readonly prisma: PrismaService) {}

  // ---------------------------------------------------------------- public
  /** Published posts that have at least one category (the old `!inner` join), newest first. */
  async publishedPosts(page: number, limit: number, categorySlug?: string, search?: string) {
    const where: Prisma.blog_postsWhereInput = {
      status: 'published',
      blog_post_categories: categorySlug
        ? { some: { blog_categories: { slug: categorySlug } } }
        : { some: {} },
      ...(search ? { title: { contains: search, mode: 'insensitive' } } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.blog_posts.findMany({
        where,
        include: POST_DETAILS,
        orderBy: { published_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.blog_posts.count({ where }),
    ]);
    return { posts: mapPostsWithDetails(rows), total };
  }

  /** Published only, unless the caller can manage the blog (old RLS: admins read all). */
  async postBySlug(slug: string, canSeeDrafts: boolean): Promise<PostWithDetails> {
    const row = await this.prisma.blog_posts.findFirst({
      where: { slug, ...(canSeeDrafts ? {} : { status: 'published' }) },
      include: POST_DETAILS,
    });
    if (!row) throw fail(HttpStatus.NOT_FOUND, 'Post not found');
    return mapPostsWithDetails([row])[0];
  }

  async relatedPosts(postId: string, categoryIds: string[], limit: number) {
    if (categoryIds.length === 0) return [];
    const rows = await this.prisma.blog_posts.findMany({
      where: {
        status: 'published',
        id: { not: postId },
        blog_post_categories: { some: { category_id: { in: categoryIds } } },
      },
      include: POST_DETAILS,
      orderBy: { published_at: 'desc' },
      take: limit,
    });
    return mapPostsWithDetails(rows);
  }

  /** Replaces RPC increment_blog_views: +1 on published posts only. */
  async incrementViews(postId: string): Promise<{ ok: true }> {
    await this.prisma.$executeRaw`
      UPDATE public.blog_posts SET views = views + 1 WHERE id = ${postId}::uuid AND status = 'published'`;
    return { ok: true };
  }

  categories() {
    return this.prisma.blog_categories.findMany({ orderBy: { name: 'asc' } });
  }

  tags() {
    return this.prisma.blog_tags.findMany({ orderBy: { name: 'asc' } });
  }

  // ---------------------------------------------------------------- admin (editor/admin)
  async allPosts(page: number, limit: number, status?: blog_post_status, search?: string) {
    const where: Prisma.blog_postsWhereInput = {
      ...(status ? { status } : {}),
      ...(search ? { title: { contains: search, mode: 'insensitive' } } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.blog_posts.findMany({
        where,
        include: POST_DETAILS,
        orderBy: { updated_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.blog_posts.count({ where }),
    ]);
    return { posts: mapPostsWithDetails(rows), total };
  }

  async postById(id: string): Promise<PostWithDetails> {
    const row = await this.prisma.blog_posts.findUnique({ where: { id }, include: POST_DETAILS });
    if (!row) throw fail(HttpStatus.NOT_FOUND, 'Post not found');
    return mapPostsWithDetails([row])[0];
  }

  async createPost(post: PostInput, categoryIds: string[], tagIds: string[]) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const created = await tx.blog_posts.create({ data: post as Prisma.blog_postsUncheckedCreateInput });
        await this.link(tx, created.id, categoryIds, tagIds);
        return created;
      });
    } catch (error) {
      throw this.writeError(error, 'Failed to create post');
    }
  }

  async updatePost(id: string, post: Partial<PostInput>, categoryIds: string[], tagIds: string[]) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const updated = await tx.blog_posts.update({ where: { id }, data: post });
        await tx.blog_post_categories.deleteMany({ where: { post_id: id } });
        await tx.blog_post_tags.deleteMany({ where: { post_id: id } });
        await this.link(tx, id, categoryIds, tagIds);
        return updated;
      });
    } catch (error) {
      throw this.writeError(error, 'Failed to update post');
    }
  }

  async deletePost(id: string): Promise<{ ok: true }> {
    const r = await this.prisma.blog_posts.deleteMany({ where: { id } });
    if (r.count === 0) throw fail(HttpStatus.NOT_FOUND, 'Failed to delete post');
    return { ok: true };
  }

  async createTag(name: string) {
    try {
      return await this.prisma.blog_tags.create({ data: { name } });
    } catch (error) {
      throw this.writeError(error, 'Failed to create tag');
    }
  }

  // ---------------------------------------------------------------- helpers
  private async link(tx: Prisma.TransactionClient, postId: string, categoryIds: string[], tagIds: string[]) {
    if (categoryIds.length > 0) {
      await tx.blog_post_categories.createMany({
        data: categoryIds.map((category_id) => ({ post_id: postId, category_id })),
        skipDuplicates: true,
      });
    }
    if (tagIds.length > 0) {
      await tx.blog_post_tags.createMany({
        data: tagIds.map((tag_id) => ({ post_id: postId, tag_id })),
        skipDuplicates: true,
      });
    }
  }

  private writeError(error: unknown, message: string): HttpException {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2025') return fail(HttpStatus.NOT_FOUND, message);
      if (error.code === 'P2002') return fail(HttpStatus.CONFLICT, message);
      if (error.code === 'P2003') return fail(HttpStatus.BAD_REQUEST, message);
    }
    this.logger.error(`${message}: ${String(error)}`);
    return fail(HttpStatus.INTERNAL_SERVER_ERROR, message);
  }
}
