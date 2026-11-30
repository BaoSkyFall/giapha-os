// Captures AI /chat parity snapshot (plan step 1.0c). Plain Node 22, no deps.
// Usage: node capture-ai-parity.mjs [aiBaseUrl] [aiRepoDir]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const BASE = process.argv[2] || 'http://localhost:5000';
const AI_REPO = process.argv[3] || 'C:/Users/Admin/Desktop/Project/mine/rag-langchain-main/rag-langchain-main';
const OUT_DIR = resolve(here, '../../test/fixtures');
const OUT = join(OUT_DIR, 'ai-parity-snapshot.json');

// Read only INTERNAL_API_KEY from the AI repo .env; never printed.
function readInternalKey() {
  const envPath = join(AI_REPO, '.env');
  if (!existsSync(envPath)) return null;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*INTERNAL_API_KEY\s*=\s*(.*)\s*$/);
    if (m) return m[1].replace(/^['"]|['"]$/g, '').trim() || null;
  }
  return null;
}

const questions = [
  'Phạm Phú Thạnh là ai?',
  'Pham Phu Thanh la ai?',
  'pham phu thanh',
  'Phạm Văn An là ai?',
  'Thông tin về ông Phạm Phú Thạnh',
  'Phạm Phú Thạnh là con của ai?',
  'Anh em của Phạm Phú Thạnh là ai?',
  'Phạm Phú Thạnh có mấy người con?',
  'Quan hệ giữa Phạm Phú Thạnh và Phạm Văn An là gì?',
  'Ông nội của Phạm Phú Thạnh là ai?',
  'Phạm Phú Thạnh thuộc đời thứ mấy?',
  'Danh sách thành viên đời thứ 5',
  'Chi nhánh nào đông người nhất?',
  'Tộc có tất cả bao nhiêu thành viên?',
  'Gia phả này là gì?',
  'Làm thế nào để thêm thành viên mới?',
  'Giờ làm việc hoặc liên hệ quản trị viên như thế nào?',
  'Số điện thoại của Phạm Phú Thạnh là gì?',
  'Nơi ở hiện tại của Phạm Phú Thạnh?',
  'Nghề nghiệp của Phạm Phú Thạnh là gì?',
];

async function post(question, role, key, selected) {
  const headers = { 'content-type': 'application/json' };
  if (role !== 'public') headers['X-Internal-Key'] = key;
  const res = await fetch(`${BASE}/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ question, role, session_id: 'parity-capture', ...(selected ? { selected_person_id: selected } : {}) }),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

const key = readInternalKey();
const roles = key ? ['public', 'member'] : ['public'];
if (!key) console.warn('NOTE: INTERNAL_API_KEY not found in AI .env; member role skipped.');

// Pick a stable selected person (first candidate of an ambiguous name) so person-specific
// questions resolve to one record. The id is kept out of the saved output.
const probe = await post('Phạm Phú Thạnh là ai?', 'public', null);
const selectedId = probe.body.candidates?.[0]?.person_id ?? null;
const SELECTED = new Set([5, 6, 7, 9, 10, 17, 18, 19]);

const health = await (await fetch(`${BASE}/health`)).json();
const results = [];
for (const [i, q] of questions.entries()) {
  for (const role of roles) {
    const { status, body } = await post(q, role, key, SELECTED.has(i) ? selectedId : null);
    results.push({
      q,
      role,
      status,
      type: body.type ?? body.response_type ?? null,
      answer: body.answer ?? body.error ?? null,
      data: { ...(body.data ?? {}), candidates_count: body.candidates?.length ?? 0 },
    });
  }
}

const snapshot = {
  questions,
  results,
  health: { persons_count: health.persons_count, data_source: health.data_source },
  captured_at: new Date().toISOString(),
};
mkdirSync(OUT_DIR, { recursive: true });
const json = JSON.stringify(snapshot, null, 2);
writeFileSync(OUT, json);
const sha = createHash('sha256').update(json).digest('hex');
writeFileSync(join(OUT_DIR, 'ai-parity-snapshot.sha256'), `${sha}  ai-parity-snapshot.json\n`);
console.log(`captured ${results.length} results (roles: ${roles.join(',')}); health=${JSON.stringify(snapshot.health)}; sha256=${sha}`);
