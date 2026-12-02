// ops:apply-phone-mapping — port of frontend/scripts/apply-phone-mapping.mjs.
// Default (or --dry-run): READ-ONLY on the DB; writes a mapping template JSON for active profiles
// missing phone_number to --file (default backend/.reports/phone-mapping.json, gitignored).
// --execute --confirm=YES_I_UNDERSTAND: validates the filled file and sets profiles.phone_number.
// Password hashes are never touched.
import * as fs from 'fs';
import * as path from 'path';
import { BACKEND_DIR } from '../db/lib/db';
import { normalizeVietnamPhone } from '../../src/auth/phone';
import { arg, authPhoneOf, flag, openDb, type AuthUserRow, type ProfileRow } from './_lib';

const CONFIRM_TOKEN = 'YES_I_UNDERSTAND';
const DEFAULT_FILE = path.join(BACKEND_DIR, '.reports', 'phone-mapping.json');

async function main(): Promise<number> {
  const execute = flag('execute') && !flag('dry-run');
  const filePath = path.resolve(arg('file') || DEFAULT_FILE);
  const confirmValue = arg('confirm') ?? '';
  const { db, prisma } = openDb();
  console.log(`Database: ${db}${execute ? '' : ' (dry-run: no database writes)'}`);

  try {
    const allProfiles = (await prisma.profiles.findMany({
      select: { id: true, role: true, is_active: true, phone_number: true },
    })) as ProfileRow[];
    const activeProfiles = allProfiles.filter((p) => p.is_active);
    const missingActive = activeProfiles.filter((p) => !p.phone_number);

    if (missingActive.length === 0) {
      console.log('No active profiles are missing phone_number. Nothing to map.');
      return 0;
    }

    const users = (await prisma.users.findMany({
      where: { id: { in: missingActive.map((p) => p.id) } },
      select: { id: true, email: true, phone: true, user_metadata: true },
    })) as AuthUserRow[];
    const userById = new Map(users.map((u) => [u.id, u]));
    const details = missingActive.map((p) => ({
      id: p.id,
      role: p.role,
      email: userById.get(p.id)?.email ?? '',
      auth_phone: authPhoneOf(userById.get(p.id)),
    }));

    if (!execute) {
      const template = details.map((d) => ({ id: d.id, role: d.role, email: d.email, phone_number: d.auth_phone }));
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(template, null, 2) + '\n');
      console.log(`Wrote mapping template for ${template.length} profiles to: ${filePath}`);
      console.log('Fill missing phone_number values, then run:');
      console.log(`npm run ops:apply-phone-mapping -- --execute --file=${filePath} --confirm=${CONFIRM_TOKEN}`);
      return 0;
    }

    if (confirmValue !== CONFIRM_TOKEN) {
      console.error(`Missing required --confirm=${CONFIRM_TOKEN} safety confirmation.`);
      return 1;
    }
    if (!fs.existsSync(filePath)) {
      console.error(`Mapping file not found: ${filePath}`);
      return 1;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      console.error('Failed to parse mapping JSON file:', e instanceof Error ? e.message : String(e));
      return 1;
    }
    const obj = raw as { mappings?: unknown };
    const list = Array.isArray(raw) ? raw : Array.isArray(obj?.mappings) ? obj.mappings : null;
    if (!list) {
      console.error('Mapping file must be an array or an object with `mappings`.');
      return 1;
    }

    const missingById = new Map(missingActive.map((p) => [p.id, p]));
    const existingPhoneById = new Map(
      activeProfiles.filter((p) => p.phone_number).map((p) => [p.id, p.phone_number as string]),
    );
    const normalizedById = new Map<string, string>();
    const parseErrors: { id: string; reason: string }[] = [];
    for (const item of list as Array<{ id?: unknown; phone_number?: unknown }>) {
      const id = String(item?.id ?? '').trim();
      if (!id || !missingById.has(id) || !item?.phone_number) continue;
      try {
        normalizedById.set(id, normalizeVietnamPhone(String(item.phone_number)));
      } catch (e) {
        parseErrors.push({ id, reason: e instanceof Error ? e.message : String(e) });
      }
    }
    if (parseErrors.length > 0) {
      console.error('Invalid phone numbers detected in mapping file:');
      for (const issue of parseErrors) console.error(`- ${issue.id}: ${issue.reason}`);
      return 1;
    }

    const missingMappings = [...missingById.keys()].filter((id) => !normalizedById.has(id));
    if (missingMappings.length > 0) {
      console.error(`Mapping file is incomplete. Missing ${missingMappings.length} active profile(s):`);
      for (const id of missingMappings) {
        const d = details.find((x) => x.id === id);
        console.error(`- ${id} role=${d?.role || 'unknown'} email=${d?.email || 'unknown'}`);
      }
      return 1;
    }

    const seen = new Map<string, string>();
    for (const [id, phone] of normalizedById) {
      const prev = seen.get(phone);
      if (prev && prev !== id) {
        console.error(`Duplicate phone_number in mapping file: used by ${prev} and ${id}`);
        return 1;
      }
      seen.set(phone, id);
    }
    for (const [id, phone] of normalizedById) {
      for (const [otherId, otherPhone] of existingPhoneById) {
        if (id !== otherId && otherPhone === phone) {
          console.error(`Conflict with existing profile phone_number already assigned to ${otherId}`);
          return 1;
        }
      }
    }

    let success = 0;
    let failed = 0;
    for (const [id, phone] of normalizedById) {
      try {
        await prisma.profiles.update({ where: { id }, data: { phone_number: phone } });
        success += 1;
      } catch (e) {
        failed += 1;
        console.error(`Failed to update ${id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    console.log(`Phone mapping complete. Updated: ${success}, Failed: ${failed}`);
    return failed > 0 ? 2 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error('apply-phone-mapping failed:', e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
