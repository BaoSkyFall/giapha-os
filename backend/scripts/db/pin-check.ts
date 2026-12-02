// db:pin-check (plan 2.8, AC 8/9/36): proves real accounts still log in with their CURRENT,
// unchanged PIN against the running backend (pointed at `giapha`).
// Reads the untracked C:/Users/Admin/giapha-secrets/pin-check.local.json (override: PIN_CHECK_FILE)
//   { "members": [{ "phone": "...", "pin": "......" }] }
// and POSTs /v1/auth/phone/login for each row (there is no email/password login; admins are phone
// accounts with role=admin), then GETs /v1/auth/me with the session cookie to report the role.
// Values are NEVER printed: output is row index + status + role only.
// Exit 1 if there are no rows or any row is not 200.
import * as fs from 'fs';

const FILE = process.env.PIN_CHECK_FILE ?? 'C:/Users/Admin/giapha-secrets/pin-check.local.json';
const BASE = (process.env.PIN_CHECK_BASE_URL ?? 'http://localhost:4000').replace(/\/$/, '');

type Row = { phone?: string; pin?: string };
type Outcome = '200' | '401' | 'format-mismatch' | `other:${number}` | 'error';

async function check(row: Row): Promise<{ outcome: Outcome; role: string }> {
  if (typeof row.phone !== 'string' || typeof row.pin !== 'string' || !/^\d{6}$/.test(row.pin)) {
    return { outcome: 'format-mismatch', role: '-' };
  }
  try {
    const res = await fetch(`${BASE}/v1/auth/phone/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: row.phone, password: row.pin }),
    });
    await res.arrayBuffer();
    if (res.status !== 200) return { outcome: res.status === 401 ? '401' : `other:${res.status}`, role: '-' };
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .filter((kv) => !kv.endsWith('='))
      .join('; ');
    const me = await fetch(`${BASE}/v1/auth/me`, { headers: { Cookie: cookie } });
    const body = (await me.json().catch(() => ({}))) as { profile?: { role?: string } };
    return { outcome: '200', role: me.status === 200 ? (body.profile?.role ?? 'unknown') : `me:${me.status}` };
  } catch {
    return { outcome: 'error', role: '-' };
  }
}

async function main(): Promise<void> {
  if (!fs.existsSync(FILE)) {
    console.error('[pin-check] FAIL: pin-check file not found');
    process.exit(1);
  }
  const data = JSON.parse(fs.readFileSync(FILE, 'utf8')) as { members?: Row[] };
  const health = await fetch(`${BASE}/v1/health`).then((r) => r.status).catch(() => 0);
  if (health !== 200) {
    console.error(`[pin-check] FAIL: backend not reachable at ${BASE} (health=${health})`);
    process.exit(1);
  }

  let failed = false;
  const rows = data.members ?? [];
  if (rows.length === 0) {
    console.log('[pin-check] member: no rows provided');
    failed = true;
  }
  for (let i = 0; i < rows.length; i++) {
    const { outcome, role } = await check(rows[i]);
    console.log(`[pin-check] member[${i}]: ${outcome} role=${role}`);
    if (outcome !== '200') failed = true;
  }
  console.log(`[pin-check] ${failed ? 'FAIL' : 'PASS'}`);
  process.exit(failed ? 1 : 0);
}

void main();
