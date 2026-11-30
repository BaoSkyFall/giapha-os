import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

const uuid = z.string().uuid();
const optText = z.string().nullable().optional();

/** Columns of blog_posts the editor may set (DB-managed id/views/created_at/updated_at excluded). */
export const postSchema = z
  .object({
    title: z.string().trim().min(1),
    slug: z.string().trim().min(1),
    content: optText,
    excerpt: optText,
    cover_image_url: optText,
    status: z.enum(['draft', 'review', 'published']).optional(),
    is_featured: z.boolean().optional(),
    author_id: uuid.nullable().optional(),
    published_at: z.coerce.date().nullable().optional(),
  })
  .strip();

export type PostInput = z.infer<typeof postSchema>;

export const createPostSchema = z.object({
  post: postSchema,
  categoryIds: z.array(uuid).nullish().transform((v) => v ?? []),
  tagIds: z.array(uuid).nullish().transform((v) => v ?? []),
});

export const updatePostSchema = z.object({
  post: postSchema.partial(),
  categoryIds: z.array(uuid).nullish().transform((v) => v ?? []),
  tagIds: z.array(uuid).nullish().transform((v) => v ?? []),
});

export const createTagSchema = z.object({ name: z.string().trim().min(1) });

export function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestException({
      error: parsed.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; '),
    });
  }
  return parsed.data;
}

export const intParam = (v: string | undefined, def: number, max = 100): number => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : def;
};

export const isUuid = (v: string): boolean => uuid.safeParse(v).success;
