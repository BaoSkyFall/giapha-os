import { Injectable } from '@nestjs/common';
import { Prisma, type persons } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { PersonFields, PrivateFields } from './persons.schemas';
import { normalizeForSearch, tokenizeForSearch } from './text-search';
import { badRequest, httpError, isPrismaError, notFound } from './validation';

// ---- app/dashboard/members/page.tsx list semantics
export const MEMBER_LIST_PAGE_SIZE = 24;
const LIST_FILTERS = ['all', 'male', 'female', 'in_law_female', 'in_law_male', 'deceased', 'first_child'] as const;
const LIST_SORTS = [
  'birth_asc',
  'birth_desc',
  'name_asc',
  'name_desc',
  'updated_desc',
  'updated_asc',
  'generation_asc',
  'generation_desc',
] as const;
type ListFilter = (typeof LIST_FILTERS)[number];
type ListSort = (typeof LIST_SORTS)[number];

// ---- app/api/members/search/route.ts
const SEARCH_DEFAULT_LIMIT = 60;
const SEARCH_MAX_LIMIT = 120;
export const FEATURED_ROOT_IDS = [
  '0911c310-31cd-43c2-a705-67770bd074df',
  'c8ff761c-4a1d-47ac-9df8-43e27c3c7d0d',
  'ca91c50e-cb44-47a5-adda-9be76dc7ff9f',
  '935408e0-42e6-4a1b-a0f6-7025529e93b5',
  '1442c6b5-ca05-409f-b532-3585fbb2110f',
] as const;

/** PostgREST `.order('birth_year', { ascending: true, nullsFirst: false }).order('id')`. */
const BIRTH_ORDER: Prisma.personsOrderByWithRelationInput[] = [
  { birth_year: { sort: 'asc', nulls: 'last' } },
  { id: 'asc' },
];

const PERSON_NOT_FOUND = 'Không tìm thấy thành viên.';
const CANDIDATE_SELECT = {
  id: true,
  full_name: true,
  gender: true,
  birth_year: true,
  birth_month: true,
  birth_day: true,
} as const;

export interface ListQuery {
  page?: string;
  pageSize?: string;
  q?: string;
  filter?: string;
  sort?: string;
  generation?: string;
  branch?: string;
}

const parsePositiveInt = (value: string | undefined): number | null => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : null;
};

const nameSearchWhere = (tokens: string[]): Prisma.personsWhereInput[] =>
  tokens.map((token) => ({ name_search: { contains: token, mode: 'insensitive' } }));

/** MemberForm isValidDate. */
const isValidDate = (day: number | null | undefined, month: number | null | undefined, year: number | null | undefined) => {
  if (day != null && (day < 1 || day > 31)) return false;
  if (month != null && (month < 1 || month > 12)) return false;
  if (year != null && year < 1) return false;
  if (day != null && month != null) {
    const daysInMonth = new Date(year ?? 2000, month, 0).getDate();
    if (day > daysInMonth) return false;
  }
  return true;
};

/** MemberForm handleSubmit validation, applied to the row as it will be stored. */
function validatePerson(p: Partial<PersonFields>): void {
  if (!isValidDate(p.birth_day, p.birth_month, p.birth_year)) {
    badRequest('Ngày sinh không hợp lệ. Vui lòng kiểm tra lại.');
  }
  if (p.is_deceased && !isValidDate(p.death_day, p.death_month, p.death_year)) {
    badRequest('Ngày mất không hợp lệ. Vui lòng kiểm tra lại.');
  }
  if (p.is_deceased && p.birth_year != null && p.death_year != null && p.death_year < p.birth_year) {
    badRequest('Năm mất phải lớn hơn hoặc bằng năm sinh.');
  }
}

const parseYear = (v: string | number | null | undefined): number | undefined => {
  if (v === null || v === undefined || String(v).trim() === '') return undefined;
  const year = Number.parseInt(String(v), 10);
  return Number.isNaN(year) ? undefined : year;
};

@Injectable()
export class PersonsService {
  constructor(private readonly prisma: PrismaService) {}

  /** `GET /v1/persons?all=1`: every person in one query (replaces members/page.tsx parallel paging). */
  all(): Promise<persons[]> {
    return this.prisma.persons.findMany({ orderBy: BIRTH_ORDER });
  }

  /** `GET /v1/persons?page=`: members/page.tsx list view (filters, sort, name_search fast path, count). */
  async list(query: ListQuery) {
    const page = parsePositiveInt(query.page) ?? 1;
    const pageSize = Math.min(parsePositiveInt(query.pageSize) ?? MEMBER_LIST_PAGE_SIZE, 200);
    const filter: ListFilter = LIST_FILTERS.includes(query.filter as ListFilter) ? (query.filter as ListFilter) : 'all';
    const sort: ListSort = LIST_SORTS.includes(query.sort as ListSort) ? (query.sort as ListSort) : 'updated_desc';
    const generation = parsePositiveInt(query.generation);
    const branch = query.branch?.trim() ?? '';
    const tokens = normalizeForSearch(query.q ?? '') ? tokenizeForSearch(query.q) : [];

    const and: Prisma.personsWhereInput[] = nameSearchWhere(tokens);
    if (generation !== null) and.push({ generation });
    if (branch) and.push({ branch: { contains: branch, mode: 'insensitive' } });
    switch (filter) {
      case 'male':
        and.push({ gender: 'male' });
        break;
      case 'female':
        and.push({ gender: 'female' });
        break;
      case 'in_law_female':
        and.push({ gender: 'female', is_in_law: true });
        break;
      case 'in_law_male':
        and.push({ gender: 'male', is_in_law: true });
        break;
      case 'deceased':
        and.push({ is_deceased: true });
        break;
      case 'first_child':
        and.push({ birth_order: 1 });
        break;
      default:
        break;
    }

    const orderBy: Prisma.personsOrderByWithRelationInput[] = {
      birth_asc: [{ birth_year: { sort: 'asc', nulls: 'last' } }],
      birth_desc: [{ birth_year: { sort: 'desc', nulls: 'last' } }],
      name_asc: [{ full_name: 'asc' }],
      name_desc: [{ full_name: 'desc' }],
      updated_asc: [{ updated_at: 'asc' }],
      updated_desc: [{ updated_at: 'desc' }],
      generation_asc: [
        { generation: { sort: 'asc', nulls: 'last' } },
        { birth_order: { sort: 'asc', nulls: 'last' } },
      ],
      generation_desc: [
        { generation: { sort: 'desc', nulls: 'last' } },
        { birth_order: { sort: 'desc', nulls: 'last' } },
      ],
    }[sort] as Prisma.personsOrderByWithRelationInput[];
    orderBy.push({ id: 'asc' });

    const where: Prisma.personsWhereInput = and.length ? { AND: and } : {};
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.persons.findMany({ where, orderBy, skip: (page - 1) * pageSize, take: pageSize }),
      this.prisma.persons.count({ where }),
    ]);
    return { persons: rows, total, page, pageSize };
  }

  /** app/api/members/search/route.ts (fast path only): featured roots first when the query is empty. */
  async search(q: string | undefined, limitRaw: string | undefined): Promise<persons[]> {
    const limit = Math.min(parsePositiveInt(limitRaw) ?? SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT);
    const query = q?.trim() ?? '';
    if (!normalizeForSearch(query)) {
      const featured = await this.prisma.persons.findMany({ where: { id: { in: [...FEATURED_ROOT_IDS] } } });
      const byId = new Map(featured.map((p) => [p.id, p]));
      const ordered = FEATURED_ROOT_IDS.map((id) => byId.get(id)).filter((p): p is persons => !!p);
      if (ordered.length >= limit) return ordered.slice(0, limit);
      const rest = await this.prisma.persons.findMany({
        where: { id: { notIn: [...FEATURED_ROOT_IDS] } },
        orderBy: BIRTH_ORDER,
        take: limit - ordered.length,
      });
      return [...ordered, ...rest];
    }
    return this.prisma.persons.findMany({
      where: { AND: nameSearchWhere(tokenizeForSearch(query)) },
      orderBy: BIRTH_ORDER,
      take: limit,
    });
  }

  /** RelationshipManager pickers: `q` (≥2 chars) → full_name ILIKE, limit 5; else the 10 most recent. */
  lookup(q: string | undefined, exclude: string | undefined) {
    const term = q ?? '';
    const notSelf: Prisma.personsWhereInput = exclude ? { id: { not: exclude } } : {};
    if (term.length >= 2) {
      return this.prisma.persons.findMany({
        where: { ...notSelf, full_name: { contains: term, mode: 'insensitive' } },
        select: CANDIDATE_SELECT,
        take: 5,
      });
    }
    return this.prisma.persons.findMany({
      where: notSelf,
      select: CANDIDATE_SELECT,
      orderBy: { created_at: 'desc' },
      take: 10,
    });
  }

  async get(id: string): Promise<persons> {
    return (await this.prisma.persons.findUnique({ where: { id } })) ?? notFound(PERSON_NOT_FOUND);
  }

  async getPrivate(id: string) {
    await this.get(id);
    return (await this.prisma.person_details_private.findUnique({ where: { person_id: id } })) ?? {};
  }

  async create(input: Partial<PersonFields> & { private?: PrivateFields }): Promise<persons> {
    const { private: priv, ...fields } = input;
    validatePerson(fields);
    return this.prisma.$transaction(async (tx) => {
      const person = await tx.persons.create({ data: fields as Prisma.personsUncheckedCreateInput });
      if (priv) await tx.person_details_private.create({ data: { ...priv, person_id: person.id } });
      return person;
    });
  }

  async update(id: string, input: Partial<PersonFields> & { private?: PrivateFields }): Promise<persons> {
    const { private: priv, ...fields } = input;
    const current = await this.get(id);
    validatePerson({ ...current, ...fields } as Partial<PersonFields>);
    return this.prisma.$transaction(async (tx) => {
      const person = await tx.persons.update({ where: { id }, data: fields });
      if (priv) await this.upsertPrivateIn(tx, id, priv);
      return person;
    });
  }

  async upsertPrivate(id: string, priv: PrivateFields) {
    await this.get(id);
    return this.upsertPrivateIn(this.prisma, id, priv);
  }

  private upsertPrivateIn(db: Prisma.TransactionClient, id: string, priv: PrivateFields) {
    return db.person_details_private.upsert({
      where: { person_id: id },
      create: { ...priv, person_id: id },
      update: priv,
    });
  }

  /** app/actions/member.ts deleteMemberProfile: refuse while relationships exist. */
  async remove(id: string): Promise<void> {
    await this.get(id);
    const rel = await this.prisma.relationships.findFirst({
      where: { OR: [{ person_a: id }, { person_b: id }] },
      select: { id: true },
    });
    if (rel) httpError(409, 'Không thể xoá. Vui lòng xoá hết các mối quan hệ gia đình của người này trước.');
    await this.prisma.persons.delete({ where: { id } });
  }

  /** LineageManager handleApply: apply generation/birth_order updates in one transaction. */
  async bulkUpdate(updates: { id: string; generation: number | null; birth_order: number | null }[]) {
    if (updates.length === 0) return { updated: 0 };
    try {
      await this.prisma.$transaction(
        updates.map((u) =>
          this.prisma.persons.update({
            where: { id: u.id },
            data: { generation: u.generation, birth_order: u.birth_order },
          }),
        ),
      );
    } catch (e) {
      if (isPrismaError(e, 'P2025')) notFound(PERSON_NOT_FOUND);
      throw e;
    }
    return { updated: updates.length };
  }

  /**
   * SyncFamilyButton handleSync: spouses get the person's branch + generation; children get the
   * branch, generation + 1 and a per-gender birth_order by created_at.
   */
  async syncFamily(id: string) {
    const person = await this.get(id);
    return this.prisma.$transaction(async (tx) => {
      const marriages = await tx.relationships.findMany({
        where: { type: 'marriage', OR: [{ person_a: id }, { person_b: id }] },
        select: { person_a: true, person_b: true },
      });
      const spouseIds = marriages.map((m) => (m.person_a === id ? m.person_b : m.person_a));
      let updated = 0;
      if (spouseIds.length > 0) {
        const r = await tx.persons.updateMany({
          where: { id: { in: spouseIds } },
          data: {
            branch: person.branch,
            ...(person.generation != null ? { generation: person.generation } : {}),
          },
        });
        updated += r.count;
      }

      const childRels = await tx.relationships.findMany({
        where: { person_a: id, type: { in: ['biological_child', 'adopted_child'] } },
        select: { person_b: true },
      });
      const childIds = childRels.map((r) => r.person_b);
      if (childIds.length > 0) {
        const children = await tx.persons.findMany({
          where: { id: { in: childIds } },
          select: { id: true, gender: true },
          orderBy: { created_at: 'asc' },
        });
        let maleOrder = 0;
        let femaleOrder = 0;
        for (const child of children) {
          const data: Prisma.personsUpdateInput = { branch: person.branch };
          if (person.generation != null) data.generation = person.generation + 1;
          if (child.gender === 'male') data.birth_order = ++maleOrder;
          else if (child.gender === 'female') data.birth_order = ++femaleOrder;
          await tx.persons.update({ where: { id: child.id }, data });
          updated++;
        }
      }
      return { updated, spouses: spouseIds.length, children: childIds.length };
    });
  }

  /** RelationshipManager handleBulkAdd: create children (+ links to this parent and an optional spouse). */
  async addChildren(
    id: string,
    input: { children: { name: string; gender: 'male' | 'female' | 'other'; birthYear?: string | number }[]; spouseId?: string | null },
  ) {
    const parent = await this.get(id);
    const valid = input.children.filter((c) => c.name.trim() !== '');
    if (valid.length === 0) badRequest('Vui lòng nhập ít nhất tên của 1 người con.');
    const spouseId = input.spouseId && input.spouseId !== 'unknown' ? input.spouseId : null;
    if (spouseId && !(await this.prisma.persons.findUnique({ where: { id: spouseId }, select: { id: true } }))) {
      notFound(PERSON_NOT_FOUND);
    }

    return this.prisma.$transaction(async (tx) => {
      const existingRels = await tx.relationships.findMany({
        where: { person_a: id, type: { in: ['biological_child', 'adopted_child'] } },
        select: { person_b: true },
      });
      let maleCounter = 0;
      let femaleCounter = 0;
      if (existingRels.length > 0) {
        const existing = await tx.persons.findMany({
          where: { id: { in: existingRels.map((r) => r.person_b) } },
          select: { gender: true, birth_order: true },
        });
        for (const c of existing) {
          if (c.gender === 'male' && c.birth_order != null && c.birth_order > maleCounter) maleCounter = c.birth_order;
          if (c.gender === 'female' && c.birth_order != null && c.birth_order > femaleCounter) {
            femaleCounter = c.birth_order;
          }
        }
      }

      const created: persons[] = [];
      for (const child of valid) {
        let birthOrder: number | undefined;
        if (child.gender === 'male') birthOrder = ++maleCounter;
        else if (child.gender === 'female') birthOrder = ++femaleCounter;
        const person = await tx.persons.create({
          data: {
            full_name: child.name.trim(),
            gender: child.gender,
            birth_year: parseYear(child.birthYear),
            generation: parent.generation != null ? parent.generation + 1 : undefined,
            birth_order: birthOrder,
            branch: parent.branch || undefined,
          },
        });
        await tx.relationships.create({ data: { person_a: id, person_b: person.id, type: 'biological_child' } });
        if (spouseId) {
          await tx.relationships.create({ data: { person_a: spouseId, person_b: person.id, type: 'biological_child' } });
        }
        created.push(person);
      }
      return { created: created.length, persons: created };
    });
  }

  /** RelationshipManager handleQuickAddSpouse: new person (opposite gender by default) + marriage. */
  async addSpouse(
    id: string,
    input: { full_name: string; birth_year?: string | number | null; gender?: 'male' | 'female' | 'other'; note?: string | null },
  ) {
    const person = await this.get(id);
    const gender = input.gender ?? (person.gender === 'male' ? 'female' : person.gender === 'female' ? 'male' : 'female');
    return this.prisma.$transaction(async (tx) => {
      const spouse = await tx.persons.create({
        data: { full_name: input.full_name.trim(), gender, birth_year: parseYear(input.birth_year ?? undefined) },
      });
      const relationship = await tx.relationships.create({
        data: { person_a: id, person_b: spouse.id, type: 'marriage', note: input.note?.trim() || null },
      });
      return { person: spouse, relationship };
    });
  }
}
