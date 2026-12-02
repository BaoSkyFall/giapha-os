import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import type { Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import type { DocumentRow, VectorSearchInput } from './ai.schemas';

export interface VectorSearchHit {
  id: string;
  content: string | null;
  metadata: Record<string, unknown> | null;
  similarity: number;
}

const INSERT_BATCH = 500;
const WRITE_TX_TIMEOUT_MS = 300_000;

/** pgvector text literal, e.g. `[0.1,0.2]`. */
export const toVectorLiteral = (embedding: number[]): string => `[${embedding.join(',')}]`;

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * Read/write access for the AI service (plan 7.1–7.3). The vector operator lives in `public`
 * (.db-state.json vector_distance_operator), so raw SQL schema-qualifies it.
 */
@Injectable()
export class AiService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * persons (all columns except name_search), relationships, and the allow-listed private
   * columns used by ingest format_person_doc. Rows keep physical order (no ORDER BY), like the
   * former PostgREST reads. `includeBlog` adds published posts with category/tag names.
   */
  async graphSnapshot(includeBlog: boolean) {
    const [persons, relationships, person_details_private] = await Promise.all([
      this.prisma.persons.findMany({ omit: { name_search: true } }),
      this.prisma.relationships.findMany(),
      this.prisma.person_details_private.findMany({
        select: { person_id: true, phone_number: true, occupation: true, current_residence: true },
      }),
    ]);
    if (!includeBlog) return { persons, relationships, person_details_private };
    return { persons, relationships, person_details_private, blog_posts: await this.blogPosts() };
  }

  private async blogPosts() {
    const [posts, categories, tags, postCategories, postTags] = await Promise.all([
      this.prisma.blog_posts.findMany({
        where: { status: 'published' },
        select: {
          id: true,
          title: true,
          slug: true,
          excerpt: true,
          content: true,
          published_at: true,
          updated_at: true,
        },
      }),
      this.prisma.blog_categories.findMany({ select: { id: true, name: true } }),
      this.prisma.blog_tags.findMany({ select: { id: true, name: true } }),
      this.prisma.blog_post_categories.findMany(),
      this.prisma.blog_post_tags.findMany(),
    ]);
    // Same join as the former ingest: join-table physical order, names via lookup maps.
    const catName = new Map(categories.map((c) => [c.id, c.name]));
    const tagName = new Map(tags.map((t) => [t.id, t.name]));
    const postCats = new Map<string, string[]>();
    for (const pc of postCategories) {
      const list = postCats.get(pc.post_id) ?? [];
      list.push(catName.get(pc.category_id) ?? '');
      postCats.set(pc.post_id, list);
    }
    const postTagNames = new Map<string, string[]>();
    for (const pt of postTags) {
      const list = postTagNames.get(pt.post_id) ?? [];
      list.push(tagName.get(pt.tag_id) ?? '');
      postTagNames.set(pt.post_id, list);
    }
    return posts.map((p) => ({
      ...p,
      categories: postCats.get(p.id) ?? [],
      tags: postTagNames.get(p.id) ?? [],
    }));
  }

  /**
   * Same SQL shape as match_documents. `exact` (default) disables index scans for the
   * transaction so the planner does a sequential scan with an exact sort; `hnsw` keeps the
   * index with ef_search = GREATEST(40, k).
   */
  vectorSearch({ embedding, k, filter }: VectorSearchInput): Promise<VectorSearchHit[]> {
    const q = toVectorLiteral(embedding);
    const f = JSON.stringify(filter ?? {});
    const exact = this.config.get('AI_VECTOR_SEARCH_MODE', { infer: true }) !== 'hnsw';
    return this.prisma.$transaction(async (tx) => {
      if (exact) {
        await tx.$executeRaw`SET LOCAL enable_indexscan = off`;
        await tx.$executeRaw`SET LOCAL enable_bitmapscan = off`;
      } else {
        await tx.$executeRaw`SELECT set_config('hnsw.ef_search', GREATEST(40, ${k}::int)::text, true)`;
      }
      return tx.$queryRaw<VectorSearchHit[]>`
        SELECT id, content, metadata,
               1 - (embedding OPERATOR(public.<=>) ${q}::public.vector) AS similarity
        FROM documents
        WHERE metadata @> ${f}::jsonb
        ORDER BY embedding OPERATOR(public.<=>) ${q}::public.vector
        LIMIT ${k}`;
    });
  }

  documentsIndex(): Promise<{ source_key: string; content_hash: string | null }[]> {
    return this.prisma.$queryRaw`
      SELECT source_key, content_hash FROM documents
      WHERE source_key IS NOT NULL ORDER BY source_key`;
  }

  /** Full replace in one transaction. */
  async replaceDocuments(rows: DocumentRow[]): Promise<{ deleted: number; inserted: number }> {
    return this.prisma.$transaction(
      async (tx) => {
        const deleted = await tx.$executeRaw`DELETE FROM documents`;
        await this.writeRows(tx, rows, false);
        return { deleted, inserted: rows.length };
      },
      { timeout: WRITE_TX_TIMEOUT_MS, maxWait: 30_000 },
    );
  }

  /** Upserts (by source_key) + deletes in one transaction; keys outside the payload are untouched. */
  async patchDocuments(
    upserts: DocumentRow[],
    deletes: string[],
  ): Promise<{ upserted: number; deleted: number }> {
    return this.prisma.$transaction(
      async (tx) => {
        const deleted = deletes.length
          ? await tx.$executeRaw`DELETE FROM documents WHERE source_key = ANY(${deletes}::text[])`
          : 0;
        await this.writeRows(tx, upserts, true);
        return { upserted: upserts.length, deleted };
      },
      { timeout: WRITE_TX_TIMEOUT_MS, maxWait: 30_000 },
    );
  }

  private async writeRows(
    tx: Prisma.TransactionClient,
    rows: DocumentRow[],
    upsert: boolean,
  ): Promise<void> {
    for (let i = 0; i < rows.length; i += INSERT_BATCH) {
      const batch = rows.slice(i, i + INSERT_BATCH);
      const contents = batch.map((r) => r.content);
      const metadata = batch.map((r) => JSON.stringify(r.metadata));
      const embeddings = batch.map((r) => toVectorLiteral(r.embedding));
      const keys = batch.map((r) => r.source_key);
      const hashes = batch.map((r) => r.content_hash ?? sha256(r.content));
      const conflict = upsert
        ? Prisma.sql`ON CONFLICT (source_key) DO UPDATE SET
            content = EXCLUDED.content, metadata = EXCLUDED.metadata,
            embedding = EXCLUDED.embedding, content_hash = EXCLUDED.content_hash`
        : Prisma.empty;
      await tx.$executeRaw`
        INSERT INTO documents (content, metadata, embedding, source_key, content_hash)
        SELECT c, m::jsonb, e::public.vector, k, h
        FROM unnest(${contents}::text[], ${metadata}::text[], ${embeddings}::text[],
                    ${keys}::text[], ${hashes}::text[]) AS t(c, m, e, k, h)
        ${conflict}`;
    }
  }
}
