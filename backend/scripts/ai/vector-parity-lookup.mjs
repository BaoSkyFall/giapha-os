// Read-only helper for vector-parity.py check (a): stdin = JSON [{key, embedding, ids}],
// stdout = JSON {key: {id: similarity}} computed straight from `documents` (no index, no LIMIT).
// DB url comes from PARITY_DATABASE_URL (the DB the backend under test points at).
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { PrismaClient } = createRequire(path.join(here, '..', '..', 'package.json'))('@prisma/client');
const url = process.env.PARITY_DATABASE_URL;
if (!url) {
  console.error('PARITY_DATABASE_URL not set');
  process.exit(2);
}
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const items = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const prisma = new PrismaClient({ datasourceUrl: url });
const out = {};
try {
  for (const { key, embedding, ids } of items) {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT id::text AS id, 1 - (embedding OPERATOR(public.<=>) $1::public.vector) AS similarity
         FROM documents WHERE id = ANY($2::uuid[])`,
      `[${embedding.join(',')}]`,
      ids,
    );
    out[key] = Object.fromEntries(rows.map((r) => [r.id, Number(r.similarity)]));
  }
} finally {
  await prisma.$disconnect();
}
process.stdout.write(JSON.stringify(out));
