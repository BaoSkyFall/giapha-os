import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

interface FamilyRow {
  total: number;
  male: number;
  female: number;
  daughters_in_law: number;
  sons_in_law: number;
  deceased: number;
  first_born: number;
  married: number;
}

/**
 * Dashboard aggregates computed in SQL. Replaces the 1000-row `.range()` paging loops in
 * app/dashboard/stats/page.tsx + the client-side math in components/FamilyStats.tsx, and the
 * three count queries of getBlogStats().
 */
@Injectable()
export class StatsService {
  constructor(private readonly prisma: PrismaService) {}

  async family() {
    const [[row], generations] = await Promise.all([
      this.prisma.$queryRaw<FamilyRow[]>`
        SELECT count(*)::int                                                AS total,
               count(*) FILTER (WHERE p.gender = 'male')::int               AS male,
               count(*) FILTER (WHERE p.gender = 'female')::int             AS female,
               count(*) FILTER (WHERE p.is_in_law AND p.gender = 'female')::int AS daughters_in_law,
               count(*) FILTER (WHERE p.is_in_law AND p.gender = 'male')::int   AS sons_in_law,
               count(*) FILTER (WHERE p.is_deceased)::int                   AS deceased,
               count(*) FILTER (WHERE p.birth_order = 1)::int               AS first_born,
               count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM public.relationships r
                  WHERE r.type = 'marriage' AND (r.person_a = p.id OR r.person_b = p.id)))::int AS married
          FROM public.persons p`,
      this.prisma.$queryRaw<{ gen: number; count: number }[]>`
        SELECT generation AS gen, count(*)::int AS count
          FROM public.persons WHERE generation IS NOT NULL
         GROUP BY generation ORDER BY generation`,
    ]);
    return {
      total: row.total,
      male: row.male,
      female: row.female,
      daughtersInLaw: row.daughters_in_law,
      sonsInLaw: row.sons_in_law,
      deceased: row.deceased,
      firstBorn: row.first_born,
      married: row.married,
      unmarried: row.total - row.married,
      generationBreakdown: generations,
    };
  }

  async blog() {
    const [row] = await this.prisma.$queryRaw<{ total: number; published: number; draft: number }[]>`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE status = 'published')::int AS published,
             count(*) FILTER (WHERE status = 'draft')::int AS draft
        FROM public.blog_posts`;
    return row;
  }
}
