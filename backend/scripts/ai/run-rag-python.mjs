// Runs a backend/scripts/ai/*.py script with the rag repo's venv python (RAG_DIR overrides the
// default sibling checkout ../rag-langchain-main/rag-langchain-main).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ragDir = process.env.RAG_DIR
  ?? path.resolve(here, '..', '..', '..', '..', 'rag-langchain-main', 'rag-langchain-main');
const candidates = [
  path.join(ragDir, 'venv', 'Scripts', 'python.exe'),
  path.join(ragDir, 'venv', 'bin', 'python'),
];
const python = candidates.find((p) => existsSync(p));
if (!python) {
  console.error(`rag venv python not found under ${ragDir} (set RAG_DIR)`);
  process.exit(2);
}
const [script, ...rest] = process.argv.slice(2);
const res = spawnSync(python, [path.join(here, script), '--rag-dir', ragDir, ...rest], {
  stdio: 'inherit',
  env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
});
process.exit(res.status ?? 1);
