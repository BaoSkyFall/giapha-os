// US-007 4.2: move Supabase-hosted images (persons.avatar_url, blog cover/content) to Cloudinary.
// LOCAL `giapha` DB only. Dry-run by default (no downloads, no uploads, no writes); pass
// `--execute` to download -> upload -> update the row (row updated only after a successful upload).
// Resumable: rows already `ok` in the report CSV (backend/.reports/migrate-avatars.report.csv,
// gitignored) are skipped. Credentials come from CLOUDINARY_URL and are never printed.
//   npx ts-node --transpile-only scripts/media/migrate-avatars.ts [--execute]
import * as fs from 'fs';
import * as path from 'path';
import { CloudinaryMediaDriver } from '../../src/media/media.driver';
import { connect, dbUrl, log, q, REPORTS_DIR } from '../db/lib/db';

const EXECUTE = process.argv.includes('--execute');
const REPORT = path.join(REPORTS_DIR, 'migrate-avatars.report.csv');
const HEADER = 'table,id,field,old_url,new_url,status,error,at';
const SUPABASE_URL_RE = /https?:\/\/[^\s"'()<>\]\\]*supabase[^\s"'()<>\]\\]*/gi;

interface Job {
  table: 'persons' | 'blog_posts';
  id: string;
  field: 'avatar_url' | 'cover_image_url' | 'content';
  oldUrl: string;
}

const key = (j: Job) => `${j.table}|${j.id}|${j.field}|${j.oldUrl}`;
const csv = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

function loadDone(): Set<string> {
  const done = new Set<string>();
  if (!fs.existsSync(REPORT)) return done;
  for (const line of fs.readFileSync(REPORT, 'utf8').split('\n').slice(1)) {
    const m = /^(\w+),([^,]+),(\w+),("(?:[^"]|"")*"|[^,]*),/.exec(line);
    if (m && line.includes(',ok,')) {
      const old = m[4].startsWith('"') ? m[4].slice(1, -1).replace(/""/g, '"') : m[4];
      done.add(`${m[1]}|${m[2]}|${m[3]}|${old}`);
    }
  }
  return done;
}

function append(j: Job, newUrl: string, status: 'ok' | 'failed', error = ''): void {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  if (!fs.existsSync(REPORT)) fs.writeFileSync(REPORT, HEADER + '\n');
  const row = [j.table, j.id, j.field, j.oldUrl, newUrl, status, error, new Date().toISOString()];
  fs.appendFileSync(REPORT, row.map(csv).join(',') + '\n');
}

async function collect(c: ReturnType<typeof connect>): Promise<Job[]> {
  const jobs: Job[] = [];
  const avatars = await q<{ id: string; avatar_url: string }>(
    c,
    `SELECT id::text AS id, avatar_url FROM public.persons WHERE avatar_url ILIKE '%supabase%' ORDER BY id`,
  );
  for (const r of avatars) {
    jobs.push({ table: 'persons', id: r.id, field: 'avatar_url', oldUrl: r.avatar_url });
  }
  const covers = await q<{ id: string; u: string }>(
    c,
    `SELECT id::text AS id, cover_image_url AS u FROM public.blog_posts
      WHERE cover_image_url ILIKE '%supabase%' ORDER BY id`,
  );
  for (const r of covers) {
    jobs.push({ table: 'blog_posts', id: r.id, field: 'cover_image_url', oldUrl: r.u });
  }
  const posts = await q<{ id: string; content: string }>(
    c,
    `SELECT id::text AS id, content FROM public.blog_posts WHERE content ILIKE '%supabase%' ORDER BY id`,
  );
  for (const r of posts) {
    for (const u of new Set(r.content.match(SUPABASE_URL_RE) ?? [])) {
      jobs.push({ table: 'blog_posts', id: r.id, field: 'content', oldUrl: u });
    }
  }
  return jobs;
}

async function run(c: ReturnType<typeof connect>, j: Job, driver: CloudinaryMediaDriver) {
  const res = await fetch(j.oldUrl, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`download status ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  const up =
    j.table === 'persons'
      ? await driver.upload(buffer, {
          folder: 'avatars',
          publicId: j.id,
          overwrite: true,
          invalidate: true,
        })
      : await driver.upload(buffer, {
          folder: j.field === 'cover_image_url' ? 'blog/covers' : 'blog/content',
        });
  // The row is touched only after the upload succeeded.
  if (j.field === 'avatar_url') {
    await c.$executeRawUnsafe(`UPDATE public.persons SET avatar_url = $1 WHERE id = $2::uuid`, up.url, j.id);
  } else if (j.field === 'cover_image_url') {
    await c.$executeRawUnsafe(
      `UPDATE public.blog_posts SET cover_image_url = $1 WHERE id = $2::uuid`,
      up.url,
      j.id,
    );
  } else {
    await c.$executeRawUnsafe(
      `UPDATE public.blog_posts SET content = replace(content, $1, $2) WHERE id = $3::uuid`,
      j.oldUrl,
      up.url,
      j.id,
    );
  }
  return up.url;
}

async function main(): Promise<void> {
  const url = new URL(dbUrl('giapha'));
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || url.pathname !== '/giapha') {
    throw new Error('refusing to run: only the local `giapha` database is allowed');
  }
  const c = connect('giapha');
  try {
    const done = loadDone();
    const all = await collect(c);
    const todo = all.filter((j) => !done.has(key(j)));
    const by = (f: Job['field']) => todo.filter((j) => j.field === f).length;
    log(
      `${EXECUTE ? 'EXECUTE' : 'DRY-RUN'}: ${all.length} supabase URLs found, ${all.length - todo.length} already ok, ` +
        `${todo.length} to migrate (persons.avatar_url=${by('avatar_url')}, ` +
        `blog.cover_image_url=${by('cover_image_url')}, blog.content urls=${by('content')} in ` +
        `${new Set(todo.filter((j) => j.field === 'content').map((j) => j.id)).size} posts)`,
    );
    if (!EXECUTE) {
      log('dry-run: nothing downloaded, uploaded or written. Re-run with --execute to migrate.');
      return;
    }
    const driver = new CloudinaryMediaDriver({
      get: (k: string) => (k === 'CLOUDINARY_URL' ? process.env.CLOUDINARY_URL : undefined),
    } as never);
    let ok = 0;
    let failed = 0;
    for (const j of todo) {
      try {
        append(j, await run(c, j, driver), 'ok');
        ok++;
      } catch (e) {
        append(j, '', 'failed', (e as Error).message.slice(0, 200));
        failed++;
      }
    }
    log(`done: ok=${ok} failed=${failed} report=${REPORT}`);
    if (failed) process.exitCode = 1;
  } finally {
    await c.$disconnect();
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
