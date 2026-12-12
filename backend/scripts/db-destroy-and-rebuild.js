'use strict';

/**
 * DROPS EVERY TABLE, then migrates and seeds again. This is what `db:fresh` / `db:fresh:prod` used to do under names that read like setup commands.
 *
 * Usage: node scripts/db-destroy-and-rebuild.js <development|production> [--execute] [--dump-first]
 *
 *   npm run db:destroy-and-rebuild[:prod]                        drop all, migrate, seed the core roles and admin accounts
 *
 * It is a plain sequence of the guarded scripts: scripts/wipe-db.js runs the whole guard (dry run by default, confirmation,
 * verified dump, live-data phrase, row counts), so without --execute only that step runs, as a dry run, and nothing else
 * starts. Every later step is passed --execute by this script only after the wipe has succeeded.
 */

const path = require('path');
const { spawnSync } = require('child_process');

const [mode, ...rest] = process.argv.slice(2);
if (mode !== 'development' && mode !== 'production') {
  console.error('Usage: node scripts/db-destroy-and-rebuild.js <development|production> [--execute] [--dump-first]');
  process.exit(1);
}
const guardLib = require('../src/core/db/config/destructive-guard');
process.env.NODE_ENV = mode;
guardLib.loadEnv(mode);
// A scratch or development database needs no flag (as before); anything that could be real data is a dry run until --execute.
const execute = rest.includes('--execute') || rest.includes('--apply') || !guardLib.resolveTarget(process.env).protected;
const dumpFirst = rest.includes('--dump-first');
const backendRoot = path.resolve(__dirname, '..');

function run(label, args) {
  console.log(`\n[rebuild] ${label}`);
  const r = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: backendRoot, env: { ...process.env, NODE_ENV: mode } });
  if (r.status !== 0) {
    console.error(`[rebuild] "${label}" ended with exit code ${r.status}. Stopping here; nothing after it ran.`);
    process.exit(r.status || 1);
  }
}

run('1/4 destroy all tables (guarded)', ['scripts/wipe-db.js', ...(execute ? ['--execute'] : []), ...(dumpFirst ? ['--dump-first'] : [])]);
if (!execute) {
  console.log('[rebuild] Dry run finished after step 1. Migrations and seeds were not started.');
  process.exit(0);
}
run('2/4 migrate', ['scripts/run-sequelize-cli.js', mode, 'db:migrate']);
run('3/4 seed core roles and admin accounts', ['scripts/run-sequelize-cli.js', mode, 'db:seed', '--seed', '000-core-seeder.js', '--execute']);
console.log('\n[rebuild] Done.');
