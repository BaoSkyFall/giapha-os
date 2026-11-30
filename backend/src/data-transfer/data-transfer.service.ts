import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

// Port of frontend/app/actions/data.ts. Import now runs in ONE transaction: any bad row rolls the
// whole restore back (the Supabase version could leave a half-deleted tree).
// Superset of the old shape: persons also carry branch/birth_date_text/death_date_text and
// relationships carry note, so a JSON round-trip is lossless (older backups import as before).

const PERSON_SELECT = {
  id: true,
  full_name: true,
  gender: true,
  birth_year: true,
  birth_month: true,
  birth_day: true,
  death_year: true,
  death_month: true,
  death_day: true,
  is_deceased: true,
  is_in_law: true,
  birth_order: true,
  generation: true,
  other_names: true,
  avatar_url: true,
  note: true,
  branch: true,
  birth_date_text: true,
  death_date_text: true,
  created_at: true,
  updated_at: true,
} as const;

const RELATIONSHIP_SELECT = {
  id: true,
  type: true,
  person_a: true,
  person_b: true,
  note: true,
  created_at: true,
  updated_at: true,
} as const;

type JsonRecord = Record<string, unknown>;
const CHUNK = 200;

const fail = (status: HttpStatus, error: string) => new HttpException({ error }, status);
const orNull = <T>(v: T | undefined | '') => (v === undefined || v === '' ? null : v);
const lastLine = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).split('\n').map((s) => s.trim()).filter(Boolean).pop() ?? 'unknown error';

function sanitizePerson(p: JsonRecord): Prisma.personsCreateManyInput {
  return {
    id: p.id as string,
    full_name: p.full_name as string,
    gender: p.gender as Prisma.personsCreateManyInput['gender'],
    birth_year: orNull(p.birth_year as number),
    birth_month: orNull(p.birth_month as number),
    birth_day: orNull(p.birth_day as number),
    death_year: orNull(p.death_year as number),
    death_month: orNull(p.death_month as number),
    death_day: orNull(p.death_day as number),
    is_deceased: (p.is_deceased as boolean | undefined) ?? false,
    is_in_law: (p.is_in_law as boolean | undefined) ?? false,
    birth_order: orNull(p.birth_order as number),
    generation: orNull(p.generation as number),
    other_names: orNull(p.other_names as string),
    avatar_url: orNull(p.avatar_url as string),
    note: orNull(p.note as string),
    branch: orNull(p.branch as string),
    birth_date_text: orNull(p.birth_date_text as string),
    death_date_text: orNull(p.death_date_text as string),
  };
}

function sanitizeRelationship(r: JsonRecord): Prisma.relationshipsCreateManyInput {
  return {
    type: r.type as Prisma.relationshipsCreateManyInput['type'],
    person_a: r.person_a as string,
    person_b: r.person_b as string,
    note: orNull(r.note as string),
  };
}

@Injectable()
export class DataTransferService {
  private readonly logger = new Logger('data-transfer');

  constructor(private readonly prisma: PrismaService) {}

  async exportData(exportRootId?: string) {
    const [allPersons, allRels] = await Promise.all([
      this.prisma.persons.findMany({ select: PERSON_SELECT, orderBy: [{ created_at: 'asc' }, { id: 'asc' }] }),
      this.prisma.relationships.findMany({ select: RELATIONSHIP_SELECT, orderBy: [{ created_at: 'asc' }, { id: 'asc' }] }),
    ]);
    let persons = allPersons;
    let relationships = allRels;

    // Root selected: only their descendants (biological + adopted) plus everyone's spouses.
    if (exportRootId && persons.some((p) => p.id === exportRootId)) {
      const included = new Set<string>([exportRootId]);
      const childrenOf = new Map<string, string[]>();
      for (const r of relationships) {
        if (r.type === 'biological_child' || r.type === 'adopted_child') {
          childrenOf.set(r.person_a, [...(childrenOf.get(r.person_a) ?? []), r.person_b]);
        }
      }
      const stack = [exportRootId];
      while (stack.length) {
        for (const child of childrenOf.get(stack.pop()!) ?? []) {
          if (!included.has(child)) {
            included.add(child);
            stack.push(child);
          }
        }
      }
      const descendants = new Set(included);
      for (const r of relationships) {
        if (r.type !== 'marriage') continue;
        if (descendants.has(r.person_a)) included.add(r.person_b);
        if (descendants.has(r.person_b)) included.add(r.person_a);
      }
      persons = persons.filter((p) => included.has(p.id));
      relationships = relationships.filter((r) => included.has(r.person_a) && included.has(r.person_b));
    }

    return {
      version: 2,
      timestamp: new Date().toISOString(),
      persons,
      relationships,
    };
  }

  async importData(payload: unknown) {
    const body = (payload ?? {}) as { persons?: unknown; relationships?: unknown };
    if (!Array.isArray(body.persons) || !Array.isArray(body.relationships)) {
      throw fail(HttpStatus.BAD_REQUEST, 'Dữ liệu không hợp lệ. Vui lòng kiểm tra lại file JSON.');
    }
    if (body.persons.length === 0) {
      throw fail(HttpStatus.BAD_REQUEST, 'File backup trống — không có thành viên nào để phục hồi.');
    }
    const persons = (body.persons as JsonRecord[]).map((p) => sanitizePerson(p ?? {}));
    const relationships = (body.relationships as JsonRecord[]).map((r) => sanitizeRelationship(r ?? {}));

    await this.prisma.$transaction(
      async (tx) => {
        await this.run('Lỗi khi xoá relationships cũ', () => tx.relationships.deleteMany({}));
        await this.run('Lỗi khi xoá persons cũ', () => tx.persons.deleteMany({}));
        for (let i = 0; i < persons.length; i += CHUNK) {
          await this.run(`Lỗi khi import persons (chunk ${i / CHUNK + 1})`, () =>
            tx.persons.createMany({ data: persons.slice(i, i + CHUNK) }),
          );
        }
        for (let i = 0; i < relationships.length; i += CHUNK) {
          await this.run(`Lỗi khi import relationships (chunk ${i / CHUNK + 1})`, () =>
            tx.relationships.createMany({ data: relationships.slice(i, i + CHUNK) }),
          );
        }
      },
      { maxWait: 10000, timeout: 300000 },
    );

    return { success: true, imported: { persons: persons.length, relationships: relationships.length } };
  }

  private async run<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      this.logger.warn(`${prefix}: ${lastLine(error)}`);
      throw fail(HttpStatus.BAD_REQUEST, `${prefix}: ${lastLine(error)}`);
    }
  }
}
