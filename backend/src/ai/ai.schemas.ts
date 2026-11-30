import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

export const EMBEDDING_DIM = 384;
export const MAX_K = 40; // HNSW ef_search default

const embedding = z.array(z.number().finite()).length(EMBEDDING_DIM);
const jsonObject = z.record(z.unknown());

export const vectorSearchSchema = z.object({
  embedding,
  k: z.number().int().min(1).max(MAX_K).default(6),
  filter: jsonObject.optional(),
});

export const documentRowSchema = z.object({
  source_key: z.string().min(1),
  content: z.string(),
  metadata: jsonObject,
  embedding,
  content_hash: z.string().min(1).optional(),
});

const uniqueKeys = (rows: { source_key: string }[]) =>
  new Set(rows.map((r) => r.source_key)).size === rows.length;

export const putDocumentsSchema = z.object({
  documents: z.array(documentRowSchema).refine(uniqueKeys, 'duplicate source_key'),
});

export const patchDocumentsSchema = z.object({
  upserts: z.array(documentRowSchema).refine(uniqueKeys, 'duplicate source_key').default([]),
  deletes: z.array(z.string().min(1)).default([]),
});

export type VectorSearchInput = z.infer<typeof vectorSearchSchema>;
export type DocumentRow = z.infer<typeof documentRowSchema>;

export function parseBody<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestException(
      parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`),
    );
  }
  return parsed.data;
}
