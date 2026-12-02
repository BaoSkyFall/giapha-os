import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** app/dashboard/kinship/page.tsx personSelect. */
const KINSHIP_PERSON_SELECT = {
  id: true,
  full_name: true,
  gender: true,
  birth_year: true,
  birth_order: true,
  generation: true,
  is_in_law: true,
  avatar_url: true,
} as const;

export type GraphView = 'full' | 'kinship';
export type GraphOrder = 'birth' | 'id';

/**
 * Whole family graph for the tree/mindmap (members), lineage, kinship and stats pages, each of
 * which used to page persons/relationships 1000 rows at a time. Two queries, no paging.
 */
@Injectable()
export class GenealogyService {
  constructor(private readonly prisma: PrismaService) {}

  async graph(view: GraphView, order: GraphOrder) {
    const orderBy: Prisma.personsOrderByWithRelationInput[] =
      order === 'id' ? [{ id: 'asc' }] : [{ birth_year: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }];
    if (view === 'kinship') {
      const [persons, relationships] = await Promise.all([
        this.prisma.persons.findMany({ select: KINSHIP_PERSON_SELECT, orderBy }),
        this.prisma.relationships.findMany({
          select: { type: true, person_a: true, person_b: true },
          orderBy: { id: 'asc' },
        }),
      ]);
      return { persons, relationships };
    }
    const [persons, relationships] = await Promise.all([
      this.prisma.persons.findMany({ orderBy }),
      this.prisma.relationships.findMany({ orderBy: { id: 'asc' } }),
    ]);
    return { persons, relationships };
  }
}
