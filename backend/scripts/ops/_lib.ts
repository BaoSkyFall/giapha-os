// Shared helpers for the ops scripts (ports of frontend/scripts/*.mjs, plan 5.4/5.5).
// DB-direct via Prisma against DATABASE_URL (backend/.env), or `--db=<name>` on the same server.
import { connect } from '../db/lib/db';
import { maskPhoneNumber } from '../../src/auth/phone';

export const arg = (name: string): string | undefined => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : '';
};
export const flag = (name: string): boolean => arg(name) !== undefined;

export function openDb() {
  const fromUrl = new URL(process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5434/giapha');
  const db = arg('db') || fromUrl.pathname.replace(/^\//, '') || 'giapha';
  return { db, prisma: connect(db) };
}

/** Phone numbers are personal data: ops output only shows a masked form. */
export const mask = (phone: string | null | undefined): string => {
  if (!phone) return '';
  try {
    return maskPhoneNumber(phone);
  } catch {
    return '***';
  }
};

export interface ProfileRow {
  id: string;
  role: string;
  is_active: boolean;
  phone_number: string | null;
}

export interface AuthUserRow {
  id: string;
  email: string | null;
  phone: string | null;
  user_metadata: unknown;
}

/** GoTrue parity: users.phone, then user_metadata.phone_number / phone. */
export function authPhoneOf(u: AuthUserRow | undefined): string {
  const meta = (u?.user_metadata ?? {}) as Record<string, unknown>;
  const fromMeta = typeof meta.phone_number === 'string' ? meta.phone_number : typeof meta.phone === 'string' ? meta.phone : '';
  return u?.phone || fromMeta || '';
}
