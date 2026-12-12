/**
 * One-off cleanup: put an empty phone back on user accounts where an older administrator screen saved the sentence "No phone on file".
 *
 * Background: the admin user list turned a missing phone into that sentence, and the edit form saved what it held, so opening a user
 * without a phone and pressing Save wrote the sentence into `users.phone` (it passes the length rule). The screen and the schema are fixed
 * (user-schema-placeholders.test.ts); this removes what the old build already stored.
 *
 * What it touches: `users.phone` rows that are EXACTLY "No phone on file", set to NULL. Nothing else in the row changes, no account is
 * disabled or deleted, and a real number is never matched. Safe to re-run. DRY RUN BY DEFAULT: it prints how many accounts match (never a
 * phone number) and changes nothing unless --apply is given.
 *
 * Usage (from GMS/backend):
 *   dev:   node scripts/run-with-env.js development scripts/clean-placeholder-user-fields.ts           (dry run)
 *          node scripts/run-with-env.js development scripts/clean-placeholder-user-fields.ts --apply
 *   live:  node scripts/run-with-env.js production  scripts/clean-placeholder-user-fields.ts           (dry run first)
 *          node scripts/run-with-env.js production  scripts/clean-placeholder-user-fields.ts --apply
 * or `npm run users:clean-placeholders[:prod] -- [--apply]`. Take a database backup before the first --apply on gmsprod.
 */

import { QueryTypes } from 'sequelize';
import { sequelize } from '../src/infrastructure/database/sequelize';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const guardLib = require('../src/core/db/config/destructive-guard');

const PLACEHOLDER = 'No phone on file';

async function main(): Promise<void> {
  // Shared guard (src/core/db/config/destructive-guard.js): a dry run unless --execute (--apply still works); against production or a
  // database named like "prod" it also needs I_UNDERSTAND_THIS_DESTROYS=<database>, a verified dump under 24 hours old (or --dump-first)
  // and writes row counts before and after next to the dump.
  const g = await guardLib.guard({
    script: 'users-clean-placeholders',
    level: guardLib.LEVELS.MODIFIES,
    dryRunByDefault: true,
    summary: 'sets users.phone back to empty where it holds exactly the sentence "No phone on file"',
  });
  const apply: boolean = g.execute;
  await sequelize.authenticate();
  const dbName = (sequelize.config as { database?: string }).database;
  console.log(`Database: ${dbName}  (NODE_ENV=${process.env.NODE_ENV})`);
  console.log(apply ? 'Mode: APPLY (rows will be changed)' : 'Mode: DRY RUN (nothing is changed; pass --apply to clean)');

  const [{ n }] = await sequelize.query<{ n: string }>(`SELECT count(*)::text AS n FROM users WHERE phone = :placeholder`, {
    replacements: { placeholder: PLACEHOLDER },
    type: QueryTypes.SELECT,
  });
  console.log(`Accounts whose phone is the placeholder sentence: ${n}`);

  if (apply && Number(n) > 0) {
    const [, meta] = (await sequelize.query(`UPDATE users SET phone = NULL, updated_at = now() WHERE phone = :placeholder`, {
      replacements: { placeholder: PLACEHOLDER },
    })) as [unknown, { rowCount?: number }];
    console.log(`Cleaned: ${meta?.rowCount ?? 'unknown number of'} account(s).`);
  }
  await g.finish();
  await sequelize.close();
}

main().catch(async (err) => {
  await sequelize.close().catch(() => undefined);
  if (err && err.name === 'GuardRefusal') {
    console.error(err.message);
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
});
