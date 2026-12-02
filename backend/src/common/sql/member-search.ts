/**
 * Digit variants for a phone search term: a domestic `0xxx` term also matches the stored
 * `+84xxx` form (`84xxx` substring); any other digit string is used as is.
 */
export const phoneDigitVariants = (digits: string): string[] =>
  digits.startsWith('0') ? [digits, `84${digits.slice(1)}`] : [digits];
