// Ported verbatim from frontend/utils/textSearch.ts (main); must stay in sync with
// scripts/db/search-parity.ts and the persons.name_search generated column.
export const normalizeForSearch = (value: string | null | undefined): string => {
  if (!value) return '';
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u0111\u0110]/g, 'd')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .trim();
};

export const tokenizeForSearch = (value: string | null | undefined): string[] =>
  normalizeForSearch(value).split(' ').filter(Boolean);
