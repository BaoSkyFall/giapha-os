// Copied from frontend/utils/gedcom.ts (exportToGedcom; parseGedcom stays client-side because
// import takes the parsed JSON payload). Keep the output byte-identical to the frontend version.

export interface GedcomPerson {
  id?: string;
  full_name?: string | null;
  gender?: 'male' | 'female' | 'other' | string;
  birth_year?: number | null;
  birth_month?: number | null;
  birth_day?: number | null;
  death_year?: number | null;
  death_month?: number | null;
  death_day?: number | null;
  is_deceased?: boolean;
  is_in_law?: boolean;
  birth_order?: number | null;
  generation?: number | null;
  branch?: string | null;
  avatar_url?: string | null;
  note?: string | null;
}

export interface GedcomRelationship {
  type?: string;
  person_a?: string;
  person_b?: string;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

function getMonthName(month: number | null): string {
  if (!month) return '';
  return MONTHS[month - 1] || '';
}

export function exportToGedcom(data: { persons: GedcomPerson[]; relationships: GedcomRelationship[] }): string {
  let gedcom = '';

  // Header (GEDCOM 7.0)
  gedcom += '0 HEAD\n';
  gedcom += '1 GEDC\n';
  gedcom += '2 VERS 7.0\n';
  gedcom += '1 SOUR Giapha_OS\n';
  gedcom += '2 NAME Giapha OS\n';
  gedcom += '2 VERS 0.1.0\n';

  const personMap = new Map(data.persons.filter((p) => !!p.id).map((p) => [p.id!, p]));

  const formatNum = (n: number | null) => (n && n > 0 ? String(n).padStart(2, '0') : '');

  for (const person of data.persons) {
    if (!person.id) continue;
    gedcom += `0 @I${person.id.replace(/-/g, '')}@ INDI\n`;

    if (person.full_name) {
      const parts = person.full_name.trim().split(' ');
      const lastName = parts.length > 1 ? parts.pop() : '';
      const firstName = parts.join(' ');
      gedcom += `1 NAME ${firstName} /${lastName}/\n`;
    } else {
      gedcom += `1 NAME Unknown /Unknown/\n`;
    }

    if (person.gender === 'male') gedcom += '1 SEX M\n';
    else if (person.gender === 'female') gedcom += '1 SEX F\n';
    else gedcom += '1 SEX U\n';

    if (person.birth_year || person.birth_month || person.birth_day) {
      gedcom += '1 BIRT\n';
      const day = formatNum(person.birth_day ?? null);
      const mont = getMonthName(person.birth_month ?? null);
      const yea = person.birth_year ? String(person.birth_year) : '';
      const dateParts = [day, mont, yea].filter(Boolean);
      if (dateParts.length > 0) gedcom += `2 DATE ${dateParts.join(' ')}\n`;
    }

    if (person.is_deceased) {
      gedcom += '1 DEAT Y\n';
      if (person.death_year || person.death_month || person.death_day) {
        const day = formatNum(person.death_day ?? null);
        const mont = getMonthName(person.death_month ?? null);
        const yea = person.death_year ? String(person.death_year) : '';
        const dateParts = [day, mont, yea].filter(Boolean);
        if (dateParts.length > 0) gedcom += `2 DATE ${dateParts.join(' ')}\n`;
      }
    }

    if (person.note) {
      const lines = person.note.split('\n');
      gedcom += `1 NOTE ${lines[0]}\n`;
      for (let i = 1; i < lines.length; i++) gedcom += `2 CONT ${lines[i]}\n`;
    }
  }

  let familyCounter = 1;
  const marriages = data.relationships.filter((r) => r.type === 'marriage');
  const childrenRels = data.relationships.filter((r) => r.type === 'biological_child' || r.type === 'adopted_child');

  const families: { id: string; husb?: string; wife?: string; children: string[] }[] = [];

  for (const marriage of marriages) {
    if (!marriage.person_a || !marriage.person_b) continue;
    const pA = personMap.get(marriage.person_a);
    const pB = personMap.get(marriage.person_b);
    if (!pA || !pB || !pA.id || !pB.id) continue;
    families.push({
      id: `F${familyCounter++}`,
      husb: pA.gender === 'male' ? pA.id : pB.gender === 'male' ? pB.id : pA.id,
      wife: pA.gender === 'female' ? pA.id : pB.gender === 'female' ? pB.id : pB.id,
      children: [],
    });
  }

  for (const childRel of childrenRels) {
    const parentId = childRel.person_a;
    const childId = childRel.person_b;
    if (!parentId || !childId) continue;

    let fam = families.find((f) => f.husb === parentId || f.wife === parentId);
    if (!fam) {
      const pP = personMap.get(parentId);
      if (!pP) continue;
      fam = {
        id: `F${familyCounter++}`,
        husb: pP.gender === 'male' ? parentId : undefined,
        wife: pP.gender === 'female' ? parentId : undefined,
        children: [],
      };
      families.push(fam);
    }
    if (!fam.children.includes(childId)) fam.children.push(childId);
  }

  for (const fam of families) {
    gedcom += `0 @${fam.id}@ FAM\n`;
    if (fam.husb) gedcom += `1 HUSB @I${fam.husb.replace(/-/g, '')}@\n`;
    if (fam.wife) gedcom += `1 WIFE @I${fam.wife.replace(/-/g, '')}@\n`;
    for (const childId of fam.children) gedcom += `1 CHIL @I${childId.replace(/-/g, '')}@\n`;
  }

  gedcom += '0 TRLR\n';
  return gedcom;
}
