// ops:check-phone-readiness — port of frontend/scripts/check-phone-login-readiness.mjs.
// READ-ONLY: reports active profiles without phone_number and duplicate phone numbers.
// Report-only: exit 0 (plan 5.5); with --strict, exit 2 when issues are found. 1 = error.
// Phone numbers are masked in the output.
import { authPhoneOf, flag, mask, openDb, type AuthUserRow, type ProfileRow } from './_lib';

async function main(): Promise<number> {
  const { db, prisma } = openDb();
  try {
    const list = await prisma.profiles.findMany({
      select: { id: true, role: true, is_active: true, phone_number: true },
    }) as ProfileRow[];
    const active = list.filter((p) => p.is_active);
    const missingPhone = active.filter((p) => !p.phone_number);
    const counts = new Map<string, number>();
    for (const p of active) if (p.phone_number) counts.set(p.phone_number, (counts.get(p.phone_number) ?? 0) + 1);
    const duplicatePhones = [...counts.entries()].filter(([, n]) => n > 1);

    console.log(`Database: ${db}`);
    console.log(`Total profiles: ${list.length}`);
    console.log(`Active profiles: ${active.length}`);
    console.log(`Active profiles missing phone_number: ${missingPhone.length}`);
    console.log(`Duplicate phone_number values among active profiles: ${duplicatePhones.length}`);

    if (missingPhone.length > 0) {
      const users = (await prisma.users.findMany({
        where: { id: { in: missingPhone.map((p) => p.id) } },
        select: { id: true, email: true, phone: true, user_metadata: true },
      })) as AuthUserRow[];
      const byId = new Map(users.map((u) => [u.id, u]));
      console.log('Missing active profile phone_number details:');
      for (const p of missingPhone) {
        const u = byId.get(p.id);
        console.log(
          JSON.stringify({
            id: p.id,
            role: p.role,
            email: u?.email ?? '',
            auth_phone: mask(authPhoneOf(u)),
            auth_error: u ? '' : 'User not found',
          }),
        );
      }
    }
    if (duplicatePhones.length > 0) {
      console.log('Duplicate phone_number values among active profiles:');
      for (const [phone, count] of duplicatePhones) console.log(JSON.stringify({ phone_number: mask(phone), count }));
    }
    const hasIssues = missingPhone.length > 0 || duplicatePhones.length > 0;
    return hasIssues && flag('strict') ? 2 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error('check-phone-readiness failed:', e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
