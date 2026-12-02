import { badRequest } from '../../persons/validation';

/** Non-negative integer query param in [min, max]; absent → `fallback`, anything else → 400. */
export const intQuery = (raw: string | undefined, fallback: number, min: number, max: number, name: string): number => {
  if (raw === undefined || raw === '') return fallback;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) badRequest(`Tham số ${name} không hợp lệ.`);
  return n;
};
