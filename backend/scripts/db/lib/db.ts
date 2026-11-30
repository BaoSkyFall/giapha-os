// Shared helpers for the TypeScript db scripts (row-counts, password-gate, seed-*, search-parity,
// smoke). Connections go through Prisma ($queryRawUnsafe) to the docker-compose Postgres; no
// separate pg driver. backend/.env is loaded without overriding variables already set.
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import * as dotenv from 'dotenv';

export const BACKEND_DIR = path.resolve(__dirname, '..', '..', '..');
export const STATE_FILE = path.join(BACKEND_DIR, '.db-state.json');
export const REPORTS_DIR = path.join(BACKEND_DIR, '.reports');

dotenv.config({ path: path.join(BACKEND_DIR, '.env') });

/** URL of database `db` on the same server as DATABASE_URL (default localhost:5434). */
export function dbUrl(db: string): string {
  const base = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5434/giapha';
  const u = new URL(base);
  u.pathname = `/${db}`;
  return u.toString();
}

export function connect(db: string): PrismaClient {
  return new PrismaClient({ datasourceUrl: dbUrl(db) });
}

export async function q<T = Record<string, unknown>>(
  c: PrismaClient,
  sql: string,
  ...params: unknown[]
): Promise<T[]> {
  return c.$queryRawUnsafe<T[]>(sql, ...params);
}

export async function one<T = unknown>(c: PrismaClient, sql: string, ...params: unknown[]): Promise<T> {
  const rows = await q<Record<string, T>>(c, sql, ...params);
  const row = rows[0];
  if (!row) throw new Error(`no row: ${sql}`);
  return Object.values(row)[0];
}

export type DbState = Record<string, unknown> & {
  has_name_search?: boolean;
  password_checksum?: string;
  dump_counts?: Record<string, number>;
  vector_distance_operator?: string;
};

export function readState(): DbState {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as DbState;
  } catch {
    return {};
  }
}

export function mergeState(patch: Record<string, unknown>): void {
  fs.writeFileSync(STATE_FILE, JSON.stringify({ ...readState(), ...patch }, null, 2) + '\n');
}

/** Recreates database `db` (FORCE) with the iteration-7 search_path. */
export async function recreateDatabase(db: string, template?: string): Promise<void> {
  const admin = connect('postgres');
  try {
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
    if (template) {
      await admin.$executeRawUnsafe(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        template,
      );
      await admin.$executeRawUnsafe(`CREATE DATABASE "${db}" TEMPLATE "${template}"`);
    } else {
      await admin.$executeRawUnsafe(`CREATE DATABASE "${db}"`);
    }
    await admin.$executeRawUnsafe(`ALTER DATABASE "${db}" SET search_path = public, extensions`);
  } finally {
    await admin.$disconnect();
  }
}

/** `prisma migrate deploy` against database `db` (0_baseline incl. extension header). */
export function migrateDeploy(db: string): void {
  execSync('npx prisma migrate deploy', {
    cwd: BACKEND_DIR,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, DATABASE_URL: dbUrl(db) },
  });
}

export function log(msg: string): void {
  console.log(`[${path.basename(process.argv[1] ?? 'db')}] ${msg}`);
}

export function fail(msg: string): never {
  console.error(`[${path.basename(process.argv[1] ?? 'db')}] FAIL: ${msg}`);
  process.exit(1);
}

/**
 * bcrypt hash with the `$2a$` prefix (prod/GoTrue format). bcryptjs 3 always emits `$2b$`; for
 * PINs (< 72 bytes) $2a$ and $2b$ compute identically, so only the version tag is changed.
 */
export function bcrypt2a(pin: string, rounds = 10): string {
  return bcrypt.hashSync(pin, rounds).replace(/^\$2[aby]\$/, '$2a$');
}
