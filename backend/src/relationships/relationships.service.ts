import { Injectable } from '@nestjs/common';
import type { relationship_type_enum, relationships } from '@prisma/client';
import { badRequest, httpError, isPrismaError, notFound } from '../persons/validation';
import { PrismaService } from '../prisma/prisma.service';

const TARGET_SELECT = { id: true, full_name: true, gender: true, avatar_url: true } as const;

export interface EnrichedRelationship {
  id: string;
  type: relationship_type_enum;
  direction: 'parent' | 'child' | 'spouse' | 'child_in_law';
  targetPerson: { id: string; full_name: string; gender: string; avatar_url: string | null };
  note: string | null;
}

@Injectable()
export class RelationshipsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Every relationship in one query (replaces the 1000-row paging loops). */
  all(): Promise<relationships[]> {
    return this.prisma.relationships.findMany({ orderBy: { id: 'asc' } });
  }

  /**
   * RelationshipManager fetchRelationships: this person's relationships with the other side
   * attached, plus the spouses of its children as `child_in_law` entries.
   */
  async forPerson(personId: string): Promise<EnrichedRelationship[]> {
    const exists = await this.prisma.persons.findUnique({ where: { id: personId }, select: { id: true } });
    if (!exists) notFound('Không tìm thấy thành viên.');
    const [relsA, relsB] = await Promise.all([
      this.prisma.relationships.findMany({
        where: { person_a: personId },
        include: { persons_relationships_person_bTopersons: { select: TARGET_SELECT } },
      }),
      this.prisma.relationships.findMany({
        where: { person_b: personId },
        include: { persons_relationships_person_aTopersons: { select: TARGET_SELECT } },
      }),
    ]);

    const out: EnrichedRelationship[] = [];
    for (const r of relsA) {
      out.push({
        id: r.id,
        type: r.type,
        direction: r.type === 'marriage' ? 'spouse' : 'child', // I am A (parent), B is the child
        targetPerson: r.persons_relationships_person_bTopersons,
        note: r.note,
      });
    }
    for (const r of relsB) {
      out.push({
        id: r.id,
        type: r.type,
        direction: r.type === 'marriage' ? 'spouse' : 'parent', // I am B (child), A is the parent
        targetPerson: r.persons_relationships_person_aTopersons,
        note: r.note,
      });
    }

    const childrenIds = out.filter((r) => r.direction === 'child').map((r) => r.targetPerson.id);
    if (childrenIds.length > 0) {
      const marriages = await this.prisma.relationships.findMany({
        where: { type: 'marriage', OR: [{ person_a: { in: childrenIds } }, { person_b: { in: childrenIds } }] },
        include: {
          persons_relationships_person_aTopersons: { select: TARGET_SELECT },
          persons_relationships_person_bTopersons: { select: TARGET_SELECT },
        },
      });
      for (const m of marriages) {
        const isAChild = childrenIds.includes(m.person_a);
        const child = isAChild ? m.persons_relationships_person_aTopersons : m.persons_relationships_person_bTopersons;
        const spouse = isAChild ? m.persons_relationships_person_bTopersons : m.persons_relationships_person_aTopersons;
        let label = `Vợ/chồng của ${child.full_name}`;
        if (spouse.gender === 'female') label = `Con dâu (vợ của ${child.full_name})`;
        if (spouse.gender === 'male') label = `Con rể (chồng của ${child.full_name})`;
        if (m.note) label += ` - ${m.note}`;
        out.push({ id: `${m.id}_inlaw`, type: 'marriage', direction: 'child_in_law', targetPerson: spouse, note: label });
      }
    }
    return out;
  }

  async create(input: { person_a: string; person_b: string; type: relationship_type_enum; note?: string | null }) {
    if (input.person_a === input.person_b) badRequest('Không thể tạo mối quan hệ với chính mình.');
    try {
      return await this.prisma.relationships.create({
        data: { person_a: input.person_a, person_b: input.person_b, type: input.type, note: input.note || null },
      });
    } catch (e) {
      if (isPrismaError(e, 'P2002')) httpError(409, 'Mối quan hệ này đã tồn tại.');
      if (isPrismaError(e, 'P2003')) notFound('Không tìm thấy thành viên.');
      throw e;
    }
  }

  async remove(id: string): Promise<void> {
    const r = await this.prisma.relationships.deleteMany({ where: { id } });
    if (r.count === 0) notFound('Không tìm thấy mối quan hệ.');
  }
}
