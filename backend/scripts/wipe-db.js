'use strict';

/**
 * DROPS EVERY TABLE of the database named in the environment file. There is no undo.
 *
 * npm names: `db:destroy-all-tables` (development file) and `db:destroy-all-tables:prod` (production file).
 * The old names `db:wipe`, `db:wipe:prod` are refusing stubs that point here (scripts/renamed-script.js).
 *
 * Every protection lives in src/core/db/config/destructive-guard.js and applies to ANY target that could be real data
 * (NODE_ENV=production, a database whose name contains "prod" such as the mirror's `gmsprod`, or a remote server):
 * dry run by default, `--execute` to apply, I_UNDERSTAND_THIS_DESTROYS=<database>, a verified dump newer than 24 hours
 * (or `--dump-first`), and, when the database holds live data, I_UNDERSTAND_THIS_IS_LIVE_DATA=<database> as well.
 * A scratch or development database passes straight through.
 */

const path = require('path');
const { Client } = require('pg');
const guardLib = require('../src/core/db/config/destructive-guard');

const mode = process.env.NODE_ENV === 'production' ? 'production' : 'development';
// override:true inside loadEnv, so this file's own DB_* values always win over a stray machine-wide DATABASE_URL (a
// leftover Railway/Render URL): GMS never reads DATABASE_URL, and neither may a script that DROPs tables.
guardLib.loadEnv(mode);

async function main() {
  const config = {
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT,
  };
  if (!config.host) {
    console.error(`Database connection parameters are not defined (${mode === 'production' ? '.env.production' : '.env / .env.development'}).`);
    process.exitCode = 1;
    return;
  }

  const g = await guardLib.guard({
    script: 'destroy-all-tables',
    level: guardLib.LEVELS.DROP_ALL,
    summary: 'DROPS EVERY TABLE (visits, users, approvals, credentials, audit history). There is no undo.',
  });
  if (!g.execute) return;

  console.log('--- GMS DATABASE: DESTROY ALL TABLES ---');
  console.log('Target:', config.host || 'Local');

  async function runSingleQuery(query, retries = 5) {
    for (let i = 0; i < retries; i++) {
      const client = new Client({ ...config, statement_timeout: 60000, connectionTimeoutMillis: 10000 });
      try {
        await client.connect();
        const res = await client.query(query);
        await client.end();
        return res;
      } catch (err) {
        try {
          await client.end();
        } catch {
          /* already closed */
        }
        if (i === retries - 1) throw err;
        console.log(`[wipe] Connection failed (${err.message}), retrying ${i + 1}/${retries}...`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  const res = await runSingleQuery(`
    SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name NOT LIKE 'pg_%';
  `);
  const tables = res.rows.map((row) => `"${row.table_name}"`);

  if (tables.length > 0) {
    console.log(`[wipe] Found ${tables.length} tables. Dropping sequentially...`);
    for (const table of tables) {
      process.stdout.write(`[wipe] Dropping ${table}... `);
      try {
        await runSingleQuery(`DROP TABLE ${table} CASCADE;`);
        console.log('OK');
      } catch (err) {
        console.log('FAILED (Ignored)');
      }
    }
    console.log('[wipe] Resetting sequences...');
    await runSingleQuery(`
      DO $$
      DECLARE r RECORD;
      BEGIN
        FOR r IN (SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema = 'public')
        LOOP
          EXECUTE 'ALTER SEQUENCE ' || r.sequence_name || ' RESTART WITH 1';
        END LOOP;
      END $$;
    `);
    console.log('[wipe] Database reset complete.');
  } else {
    console.log('[wipe] Database is already empty.');
  }
  await g.finish();
}

guardLib.runCli(main);
