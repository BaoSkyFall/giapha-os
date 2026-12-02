#!/usr/bin/env node
/**
 * Step 0.7 (E1) + Phase 5 exit check (AC 13): Supabase call-site inventory.
 *
 * The inventory lists every file that mentions "supabase" at tag pre-nestjs-baseline (paths mapped
 * to their new frontend/ location) with its Supabase operation counts (table .from("..."), .rpc(...),
 * .storage, .auth.*), the replacement endpoints and a status.
 *
 * Default (verify) mode — exit 1 on any failure:
 *   - docs/migration/callsite-inventory.csv has exactly the rows the grep at REF produces;
 *   - every row is status=ported with non-empty target_endpoints;
 *   - every listed file is either gone or no longer mentions "supabase" (case-insensitive), except
 *     the documented ALLOWED_MENTIONS.
 * --generate: (re)writes the CSV from the grep, keeping existing target_endpoints/status (new rows: todo).
 *
 * Usage (any cwd inside the repo):
 *   node backend/scripts/verify/callsite-inventory.mjs [--generate] [--ref pre-nestjs-baseline]
 *   npm --prefix backend run verify:callsites
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const i = process.argv.indexOf("--ref");
const REF = i > -1 && process.argv[i + 1] ? process.argv[i + 1] : "pre-nestjs-baseline";
const GENERATE = process.argv.includes("--generate");
const PATHSPECS = ["app", "components", "utils", "proxy.ts", "types", "scripts"];

/** Files allowed to keep a "supabase" mention after the cutover, with the reason (plan 5.3.5). */
const ALLOWED_MENTIONS = {
  "frontend/types/ai-advisor.ts":
    'LEGACY_SERVER_SESSION_SOURCE = "supabase": legacy session_source still stored in browser localStorage',
};

const git = (args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const REPO_ROOT = git(["rev-parse", "--show-toplevel"]).trim();
const OUT = join(REPO_ROOT, "docs/migration/callsite-inventory.csv");
const HEADER = "file,supabase_ops,target_endpoints,status";

const files = git(["-C", REPO_ROOT, "grep", "-il", "supabase", REF, "--", ...PATHSPECS])
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => line.replace(`${REF}:`, ""))
  .sort();

const OPS = [
  ["from", /\.from\(\s*["'`]/g],
  ["rpc", /\.rpc\(/g],
  ["storage", /\.storage\b/g],
  ["auth", /\.auth\.\w+/g],
];

const csvCell = (v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** Minimal RFC 4180 parser (quoted cells, doubled quotes). */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let k = 0; k < text.length; k++) {
    const ch = text[k];
    if (quoted) {
      if (ch === '"' && text[k + 1] === '"') {
        cell += '"';
        k++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[k + 1] === "\n") k++;
      row.push(cell);
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const existing = new Map();
if (existsSync(OUT)) {
  const [, ...body] = parseCsv(readFileSync(OUT, "utf8"));
  for (const [file, ops, target, status] of body) existing.set(file, { ops, target: target ?? "", status: status ?? "" });
}

const expected = files.map((file) => {
  const src = git(["-C", REPO_ROOT, "show", `${REF}:${file}`]);
  const ops = OPS.map(([name, re]) => [name, (src.match(re) ?? []).length])
    .filter(([, n]) => n > 0)
    .map(([name, n]) => `${name}:${n}`)
    .join(" ");
  return { file: `frontend/${file}`, ops };
});

if (GENERATE) {
  const rows = expected.map(({ file, ops }) => {
    const prev = existing.get(file);
    return [file, ops, prev?.target ?? "", prev?.status || "todo"].map(csvCell).join(",");
  });
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${HEADER}\n${rows.join("\n")}\n`);
  console.log(`Wrote ${rows.length} rows to ${OUT}`);
  process.exit(0);
}

// ---- verify
const problems = [];
const expectedFiles = new Set(expected.map((r) => r.file));
for (const f of existing.keys()) if (!expectedFiles.has(f)) problems.push(`${f}: row not produced by the grep at ${REF}`);

let ported = 0;
for (const { file } of expected) {
  const row = existing.get(file);
  if (!row) {
    problems.push(`${file}: missing from the CSV`);
    continue;
  }
  if (row.status !== "ported") problems.push(`${file}: status=${row.status || "(empty)"}`);
  else if (!row.target.trim()) problems.push(`${file}: ported without target_endpoints`);
  else ported++;

  const abs = join(REPO_ROOT, file);
  if (existsSync(abs) && /supabase/i.test(readFileSync(abs, "utf8")) && !ALLOWED_MENTIONS[file]) {
    problems.push(`${file}: still mentions supabase`);
  }
}

console.log(`callsite inventory (${REF}): ${expected.length} rows, ${ported}/${expected.length} ported`);
for (const [file, why] of Object.entries(ALLOWED_MENTIONS)) console.log(`  allowed mention: ${file} — ${why}`);
if (problems.length) {
  for (const p of problems) console.error(`  FAIL ${p}`);
  process.exit(1);
}
console.log("OK: every call site is ported");
