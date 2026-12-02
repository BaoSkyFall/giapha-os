// ops:migrate-default-password — port of frontend/scripts/migrate-default-password-non-admin.mjs.
//
// DANGER (plan G-PW, AC 36): resets EVERY non-admin user's PIN to "000000". It is excluded from
// every runbook / migration step. It DEFAULTS TO DRY-RUN and performs ZERO writes unless ALL of:
//   --execute  --confirm=YES_I_UNDERSTAND  and env ALLOW_PASSWORD_RESET=1
// (plus --allow-prod when NODE_ENV=production). Without them it only reports what it would do.
import { PasswordWriteService } from '../../src/users/password-write.service';
import { arg, flag, openDb } from './_lib';

const DEFAULT_PASSWORD = '000000';
const CONFIRM_TOKEN = 'YES_I_UNDERSTAND';

async function main(): Promise<number> {
  const execute = flag('execute');
  const allowProd = flag('allow-prod');
  const confirmValue = arg('confirm') ?? '';
  const { db, prisma } = openDb();
  let writes = 0;

  try {
    const users = await prisma.profiles.findMany({
      where: { role: { not: 'admin' } },
      select: { id: true, phone_number: true },
    });
    console.log(`Database: ${db}`);
    console.log(`Found ${users.length} non-admin users.`);

    if (!execute) {
      console.log(
        `Dry-run only. Writes: ${writes}. Re-run with --execute --confirm=${CONFIRM_TOKEN} and ` +
          `ALLOW_PASSWORD_RESET=1 to set password ${DEFAULT_PASSWORD} for all non-admin users.`,
      );
      return 0;
    }

    const missingPhone = users.filter((u) => !u.phone_number);
    if (missingPhone.length > 0) {
      console.error(`Aborting. ${missingPhone.length} non-admin users do not have phone_number mapped. Writes: 0.`);
      return 1;
    }
    if (new Set(users.map((u) => u.phone_number)).size !== users.length) {
      console.error('Aborting. Duplicate phone_number detected among non-admin users. Writes: 0.');
      return 1;
    }
    if (confirmValue !== CONFIRM_TOKEN) {
      console.error(`Missing required --confirm=${CONFIRM_TOKEN} safety confirmation. Writes: 0.`);
      return 1;
    }
    if (process.env.ALLOW_PASSWORD_RESET !== '1') {
      console.error('Refusing: ALLOW_PASSWORD_RESET=1 is not set in the environment. Writes: 0.');
      return 1;
    }
    if ((process.env.NODE_ENV || 'unknown') === 'production' && !allowProd) {
      console.error('Refusing to run in production without --allow-prod. Writes: 0.');
      return 1;
    }

    let failed = 0;
    for (const u of users) {
      try {
        await prisma.users.update({
          where: { id: u.id },
          data: { password_hash: PasswordWriteService.hash(DEFAULT_PASSWORD), updated_at: new Date() },
        });
        writes += 1;
      } catch (e) {
        failed += 1;
        console.error(`Failed for user ${u.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    console.log(`Migration complete. Updated: ${writes}, Failed: ${failed}`);
    return failed > 0 ? 2 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error('migrate-default-password failed:', e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
