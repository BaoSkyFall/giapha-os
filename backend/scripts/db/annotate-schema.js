// Post-`prisma db pull` annotations (baseline.sh). db pull drops doc comments, so the read-only
// / unsupported columns are re-annotated here. Idempotent.
const fs = require('fs');
const file = process.argv[2];
let s = fs.readFileSync(file, 'utf8');
const notes = [
  [/^(\s+)(name_search\s+String\?.*)$/m, 'read-only: GENERATED ALWAYS AS (f_name_search_norm(...)) STORED; never write'],
  [/^(\s+)(embedding\s+Unsupported\("vector[^"]*"\).*)$/m, 'pgvector(384); read/write only via $queryRaw (OPERATOR from .db-state.json vector_distance_operator)'],
  [/^(\s+)(password_hash\s+String\?.*)$/m, 'G-PW: bcrypt hash copied byte-identically from auth.users; only PasswordWriteService may write'],
];
for (const [re, note] of notes) {
  if (!re.test(s)) throw new Error(`annotate-schema: field not found for ${re}`);
  s = s.replace(re, (m, indent, field) => {
    const prev = s.slice(0, s.indexOf(m)).split('\n').slice(-2, -1)[0] || '';
    return prev.includes(note) ? m : `${indent}/// ${note}\n${indent}${field}`;
  });
}
fs.writeFileSync(file, s);
