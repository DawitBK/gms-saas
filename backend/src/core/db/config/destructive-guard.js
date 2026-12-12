'use strict';

/**
 * ONE guard for every GMS command that can destroy, overwrite or reset data in a database.
 *
 * Why it exists (premortem 2026-12-09): GMS is the only system with real production data (`gmsprod`). Three npm scripts,
 * `db:wipe:prod`, `db:fresh:prod` and `db:passwords-only:prod`, dropped every table, two of them read like setup commands
 * and the third like a password utility, and the only barrier was one environment variable. The mirror makes it worse:
 * while it runs, `.env.development` is a copy of the mirror env, so even a plain DEVELOPMENT script such as `db:wipe`
 * points at a database called `gmsprod`. A guard keyed on NODE_ENV alone does not see that.
 *
 * What it enforces, for every guarded script, when the target is PROTECTED (see isProtectedTarget):
 *   1. A dry run is the default. Nothing is changed unless `--execute` is on the command line (`--apply` is kept as an
 *      alias for the one-off clean-up scripts that already used it).
 *   2. `I_UNDERSTAND_THIS_DESTROYS` must equal the REAL resolved database name (not a name the script was told).
 *   3. A verified `pg_dump` of that database, newer than 24 hours, must exist under BACKUP_DIR (default
 *      B:\EXAMPLECORP-BACKUP, searched recursively, `.partial` sets ignored), or `--dump-first` makes one and verifies it
 *      (non-empty, `pg_restore --list` reads it; a plain-SQL dump must carry pg_dump's header and its completion line).
 *   4. The row count of every table is written to a log next to the dump before the change and again after it, and the
 *      difference is printed at the end.
 *   5. Both the refusal and the dry run name the database, the host and the row counts that would be lost.
 *   6. The "drop everything / reseed / reset credentials" class (levels drop-all, credentials, deletes) is refused
 *      outright when `users` plus `visits` hold more than LIVE_ROWS_THRESHOLD rows, unless
 *      `I_UNDERSTAND_THIS_IS_LIVE_DATA` ALSO equals the database name. An empty or nearly empty database (a first-time
 *      bring-up) needs neither the dump nor this second phrase: nothing in it can be lost.
 *
 * A target that is NOT protected (a scratch or development database on this machine) passes straight through with a
 * one-line banner, so day-to-day development is unchanged.
 *
 * The same module is required by `src/core/db/config/config.js`, which sequelize-cli loads for EVERY command, so a
 * destructive `npx sequelize-cli ...` typed directly (bypassing scripts/run-sequelize-cli.js) is refused as well.
 *
 * Test seam: `GMS_ENV_FILE` makes every guarded script read that one file instead of `.env.production` / `.env`. The
 * tests use it to aim the real scripts, in child processes, at a scratch database.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const BACKEND_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const DEFAULT_BACKUP_DIR = 'B:\\EXAMPLECORP-BACKUP';
const DUMP_MAX_AGE_HOURS = 24;
const LIVE_ROWS_THRESHOLD = 25;
const DUMP_EXTENSIONS = new Set(['.dump', '.backup', '.sql', '.pgdump']);

/** Levels: how much a script can take away. */
const LEVELS = Object.freeze({
  DROP_ALL: 'drop-all', // drops tables or the schema
  DELETES: 'deletes', // deletes rows, or undoes migrations / seeds
  CREDENTIALS: 'credentials', // creates accounts or overwrites password hashes
  MODIFIES: 'modifies', // updates rows in place (clean-ups, repairs)
});
const LIVE_GATED_LEVELS = new Set([LEVELS.DROP_ALL, LEVELS.DELETES, LEVELS.CREDENTIALS]);

class GuardRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'GuardRefusal';
    this.exitCode = 2;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Environment and target
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Load the env file(s) a script would normally read, with the same contract as src/config/index.ts and config.js:
 * production reads `.env.production` ONLY; anything else reads `.env`, then `.env.<mode>` on top (override: true, so a
 * stray machine-wide DB_* variable never wins). GMS_ENV_FILE replaces the lot (test seam).
 */
function loadEnv(mode, env = process.env) {
  const dotenv = require('dotenv');
  const files = env.GMS_ENV_FILE
    ? [path.resolve(env.GMS_ENV_FILE)]
    : mode === 'production'
      ? [path.join(BACKEND_ROOT, '.env.production')]
      : [path.join(BACKEND_ROOT, '.env'), path.join(BACKEND_ROOT, `.env.${mode}`)];
  for (const file of files) {
    if (fs.existsSync(file)) dotenv.config({ path: file, override: true, quiet: true });
  }
  return files;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '']);

function resolveTarget(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const database = env.DB_NAME || '';
  const host = env.DB_HOST || 'localhost';
  const port = Number(env.DB_PORT || 5432);
  return {
    database,
    host,
    port,
    user: env.DB_USER || 'postgres',
    password: env.DB_PASSWORD || '',
    nodeEnv,
    protected: isProtectedTarget({ nodeEnv, database, host }),
  };
}

/**
 * A target is protected when it could be real data: NODE_ENV=production, or the database name contains "prod" (the
 * mirror's `gmsprod`, whatever NODE_ENV the mirror runs under), or the server is not this machine.
 */
function isProtectedTarget({ nodeEnv, database, host }) {
  if (nodeEnv === 'production') return true;
  if (/prod/i.test(database || '')) return true;
  if (!LOOPBACK_HOSTS.has(String(host || '').toLowerCase())) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------
// sequelize-cli classification (used by run-sequelize-cli*.js and config.js)
// ---------------------------------------------------------------------------------------------------------------------

const CLI_LEVELS = {
  'db:migrate:undo': LEVELS.DELETES,
  'db:migrate:undo:all': LEVELS.DROP_ALL,
  'db:seed': LEVELS.CREDENTIALS,
  'db:seed:all': LEVELS.CREDENTIALS,
  'db:seed:undo': LEVELS.DELETES,
  'db:seed:undo:all': LEVELS.DELETES,
  'db:drop': LEVELS.DROP_ALL,
};
// Everything else sequelize-cli offers that only reads or only adds is let through.
const CLI_PASSTHROUGH = new Set(['db:migrate', 'db:migrate:status', 'db:create', 'migration:generate', 'seed:generate', 'init']);

/** Level of a sequelize-cli argument list, or null when the command only reads or adds schema. */
function classifyCliArgs(args) {
  const command = (args || []).find((a) => /^(db|migration|seed|model|init)(:|$)/.test(a));
  if (!command) return null;
  if (CLI_LEVELS[command]) return { command, level: CLI_LEVELS[command] };
  if (CLI_PASSTHROUGH.has(command)) return null;
  // Unknown command: treat as the most cautious class rather than let it through.
  return { command, level: LEVELS.MODIFIES };
}

/**
 * Called from config.js (loaded inside every sequelize-cli process). Refuses a destructive command against a protected
 * target unless the guarded wrapper already cleared it (it exports GMS_GUARD_CLEARED=<database> to its child).
 */
function assertCliClearance({ argv, env = process.env, target }) {
  const cls = classifyCliArgs(argv.slice(2));
  // Only the commands that are known to take data away: this file is also loaded by jest and the app, whose argv must never match.
  if (!cls || !CLI_LEVELS[cls.command]) return;
  const t = target || resolveTarget(env);
  if (!t.protected) return;
  if (env.GMS_GUARD_CLEARED === t.database) return;
  process.stderr.write(
    `\n[guard] REFUSING \`${cls.command}\` against "${t.database}" on ${t.host}:${t.port} (protected: ` +
      `${t.nodeEnv === 'production' ? 'NODE_ENV=production' : 'a production-named or remote database'}).\n\n` +
      '  Run it through the guarded wrapper, which checks the confirmation, the backup and the row counts:\n\n' +
      `      node scripts/run-sequelize-cli.js ${t.nodeEnv === 'production' ? 'production' : 'development'} ${argv.slice(2).join(' ')} --execute\n\n` +
      '  (see GMS/PRODUCTION_GUIDE.md, "Destructive commands").\n',
  );
  process.exit(2);
}

// ---------------------------------------------------------------------------------------------------------------------
// Row counts
// ---------------------------------------------------------------------------------------------------------------------

function newClient(target, extra = {}) {
  const { Client } = require('pg');
  return new Client({
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database: target.database,
    connectionTimeoutMillis: 10000,
    statement_timeout: 120000,
    ...extra,
  });
}

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** { tableName: rowCount } for every base table in `public`. Read only. */
async function countRows(target) {
  const client = newClient(target);
  await client.connect();
  try {
    const t = await client.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
    );
    const counts = {};
    for (const row of t.rows) {
      const r = await client.query(`SELECT count(*)::bigint AS n FROM public.${quoteIdent(row.table_name)}`);
      counts[row.table_name] = Number(r.rows[0].n);
    }
    return counts;
  } finally {
    await client.end().catch(() => undefined);
  }
}

const sumCounts = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);

function diffCounts(before, after) {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const rows = [];
  for (const name of names) {
    const b = before[name];
    const a = after[name];
    const bn = b === undefined ? null : b;
    const an = a === undefined ? null : a;
    if (bn !== an) rows.push({ table: name, before: bn, after: an, delta: (an ?? 0) - (bn ?? 0) });
  }
  return rows;
}

function formatTop(counts, limit = 20) {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const shown = entries.slice(0, limit).map(([t, n]) => `      ${t.padEnd(36)} ${String(n).padStart(10)}`);
  if (entries.length > limit) shown.push(`      ... and ${entries.length - limit} more tables`);
  return shown.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------
// Dumps: find, verify, make
// ---------------------------------------------------------------------------------------------------------------------

function findPgTool(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const candidates = [];
  if (process.env.PG_BIN) candidates.push(path.join(process.env.PG_BIN, exe));
  if (process.platform === 'win32') {
    for (const v of [19, 18, 17, 16, 15, 14]) candidates.push(`C:\\Program Files\\PostgreSQL\\${v}\\bin\\${exe}`);
  } else {
    for (const v of [19, 18, 17, 16, 15, 14]) candidates.push(`/usr/lib/postgresql/${v}/bin/${exe}`);
  }
  for (const c of candidates) if (fs.existsSync(c)) return c;
  const probe = spawnSync(exe, ['--version'], { encoding: 'utf8' });
  return probe.status === 0 ? exe : null;
}

/** Does this file read as a complete dump of `database`? Returns { ok, reason, format }. */
function verifyDumpFile(file, database) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    return { ok: false, reason: `cannot read ${file}` };
  }
  if (!stat.isFile() || stat.size < 200) return { ok: false, reason: 'empty or implausibly small' };
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(Math.min(stat.size, 4096));
    fs.readSync(fd, head, 0, head.length, 0);
    if (head.subarray(0, 5).toString('latin1') === 'PGDMP') {
      const restore = findPgTool('pg_restore');
      if (!restore) return { ok: false, reason: 'pg_restore was not found (set PG_BIN), so the dump cannot be verified' };
      const r = spawnSync(restore, ['--list', file], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
      if (r.status !== 0 || !/;\s*Archive created at/i.test(r.stdout || '')) {
        return { ok: false, reason: `pg_restore --list could not read it (exit ${r.status})` };
      }
      const named = /;\s*dbname:\s*(.+)$/im.exec(r.stdout || '');
      if (named && database && named[1].trim().toLowerCase() !== database.toLowerCase()) {
        return { ok: false, reason: `it is a dump of "${named[1].trim()}", not of "${database}"` };
      }
      return { ok: true, format: 'custom' };
    }
    // Plain SQL: pg_dump writes a banner first and a completion line last.
    if (!/PostgreSQL database dump/.test(head.toString('utf8'))) {
      return { ok: false, reason: 'not a pg_dump file (no "PostgreSQL database dump" header)' };
    }
    const tailLen = Math.min(stat.size, 8192);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, stat.size - tailLen);
    if (!/PostgreSQL database dump complete/.test(tail.toString('utf8'))) {
      return { ok: false, reason: 'plain-SQL dump has no completion line (it was cut short)' };
    }
    return { ok: true, format: 'plain' };
  } finally {
    fs.closeSync(fd);
  }
}

function listDumpCandidates(root, database, maxDepth = 5) {
  const out = [];
  const needle = String(database).toLowerCase();
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.toLowerCase().endsWith('.partial') || depth >= maxDepth) continue;
        walk(full, depth + 1);
      } else if (e.isFile() && DUMP_EXTENSIONS.has(path.extname(e.name).toLowerCase()) && e.name.toLowerCase().includes(needle)) {
        try {
          out.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs });
        } catch {
          /* vanished */
        }
      }
    }
  };
  walk(root, 0);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Newest verified dump of `database` under `backupDir` that is at most DUMP_MAX_AGE_HOURS old, or null. */
function findFreshVerifiedDump(backupDir, database, now = Date.now()) {
  if (!backupDir || !fs.existsSync(backupDir)) return { dump: null, note: `backup folder ${backupDir} does not exist` };
  const limit = now - DUMP_MAX_AGE_HOURS * 3600 * 1000;
  const candidates = listDumpCandidates(backupDir, database);
  const fresh = candidates.filter((c) => c.mtimeMs >= limit);
  if (fresh.length === 0) {
    return {
      dump: null,
      note: candidates.length
        ? `the newest dump of "${database}" under ${backupDir} is older than ${DUMP_MAX_AGE_HOURS} hours`
        : `no dump of "${database}" found under ${backupDir}`,
    };
  }
  const rejected = [];
  for (const c of fresh) {
    const v = verifyDumpFile(c.file, database);
    if (v.ok) return { dump: { file: c.file, mtimeMs: c.mtimeMs, format: v.format }, note: '' };
    rejected.push(`${path.basename(c.file)}: ${v.reason}`);
  }
  return { dump: null, note: `dump(s) found but none verified (${rejected.join('; ')})` };
}

/** Make a custom-format dump with pg_dump, verify it, and return { file, mtimeMs, format }. Throws GuardRefusal. */
function makeVerifiedDump(target, backupDir, label) {
  const pgDump = findPgTool('pg_dump');
  if (!pgDump) throw new GuardRefusal('--dump-first needs pg_dump, which was not found (set PG_BIN to the PostgreSQL bin folder).');
  const dir = path.join(backupDir, 'guard-dumps');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new GuardRefusal(`--dump-first cannot create ${dir}: ${err.message}`);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `${target.database}_${label}_${stamp}.dump`);
  console.log(`[guard] --dump-first: dumping "${target.database}" to ${file} ...`);
  const r = spawnSync(pgDump, ['-Fc', '-h', target.host, '-p', String(target.port), '-U', target.user, '-f', file, target.database], {
    encoding: 'utf8',
    env: { ...process.env, PGPASSWORD: target.password },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) {
    fs.rmSync(file, { force: true });
    throw new GuardRefusal(`pg_dump failed (exit ${r.status}): ${String(r.stderr || '').trim().slice(0, 400)}`);
  }
  const v = verifyDumpFile(file, target.database);
  if (!v.ok) {
    fs.rmSync(file, { force: true });
    throw new GuardRefusal(`the new dump did not verify (${v.reason}); nothing was changed.`);
  }
  console.log('[guard] dump written and verified (pg_restore --list reads it).');
  return { file, mtimeMs: fs.statSync(file).mtimeMs, format: v.format };
}

// ---------------------------------------------------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------------------------------------------------

const hasFlag = (argv, ...names) => argv.some((a) => names.includes(a));

/** Remove the guard's own flags from an argument list before it is passed on to another program. */
function stripGuardFlags(args) {
  return args.filter((a) => !['--execute', '--apply', '--dump-first'].includes(a));
}

/**
 * @param {object} opts
 * @param {string} opts.script        short name used in logs and file names
 * @param {string} opts.level         one of LEVELS
 * @param {string} opts.summary       one sentence: what the script does to the data
 * @param {string[]} [opts.argv]      command-line flags (default process.argv.slice(2))
 * @param {object} [opts.env]         default process.env
 * @param {boolean} [opts.dryRunByDefault]  true for scripts that were always dry-run-first (clean-ups), so they stay so on
 *                                    a scratch database too. A protected target is ALWAYS dry-run by default.
 * @param {boolean} [opts.liveGate]   default: true for drop-all / deletes / credentials
 * @returns {Promise<{execute:boolean, target:object, protected:boolean, finish:()=>Promise<void>}>}
 * @throws GuardRefusal
 */
async function guard(opts) {
  const env = opts.env || process.env;
  const argv = opts.argv || process.argv.slice(2);
  const target = resolveTarget(env);
  const wantsExecute = hasFlag(argv, '--execute', '--apply');
  const dumpFirst = hasFlag(argv, '--dump-first');

  if (!target.database) throw new GuardRefusal('DB_NAME is not set: no database to guard. Refusing.');

  if (!target.protected) {
    console.log(`[guard] ${opts.script}: "${target.database}" on ${target.host}:${target.port} is not a protected target (development or scratch).`);
    const execute = wantsExecute ? true : !opts.dryRunByDefault;
    return { execute, target, protected: false, finish: async () => undefined };
  }

  // ---- protected target ----
  const backupDir = env.BACKUP_DIR || DEFAULT_BACKUP_DIR;
  let before;
  try {
    before = await countRows(target);
  } catch (err) {
    throw new GuardRefusal(
      `cannot read the row counts of "${target.database}" on ${target.host}:${target.port} (${err.message}). A guarded script ` +
        'will not run blind.',
    );
  }
  const totalRows = sumCounts(before);
  const liveRows = (before.users || 0) + (before.visits || 0);
  const liveGate = opts.liveGate !== undefined ? opts.liveGate : LIVE_GATED_LEVELS.has(opts.level);
  const isLive = liveGate && liveRows > LIVE_ROWS_THRESHOLD;
  const nothingToLose = !hasUserData(before);

  const header =
    `\n[guard] ${opts.script}: ${opts.summary}\n` +
    `        Database: ${target.database}   Host: ${target.host}:${target.port}   NODE_ENV=${target.nodeEnv}\n` +
    `        Tables: ${Object.keys(before).length}   Rows in all tables: ${totalRows}   users: ${before.users ?? 0}   visits: ${before.visits ?? 0}\n` +
    (totalRows > 0 ? `        Row counts that would be affected:\n${formatTop(before)}\n` : '');

  // What is still missing, collected so one refusal says everything.
  const problems = [];
  let dump = null;
  if (wantsExecute) {
    if (env.I_UNDERSTAND_THIS_DESTROYS !== target.database) {
      problems.push(`I_UNDERSTAND_THIS_DESTROYS must be set to the database name: ${target.database}`);
    }
    if (isLive && env.I_UNDERSTAND_THIS_IS_LIVE_DATA !== target.database) {
      problems.push(
        `"${target.database}" holds live data (users + visits = ${liveRows}, more than ${LIVE_ROWS_THRESHOLD}); this script also needs ` +
          `I_UNDERSTAND_THIS_IS_LIVE_DATA=${target.database}`,
      );
    }
    if (!nothingToLose) {
      const found = findFreshVerifiedDump(backupDir, target.database);
      if (found.dump) {
        dump = found.dump;
      } else if (!dumpFirst) {
        problems.push(
          `no verified dump of "${target.database}" newer than ${DUMP_MAX_AGE_HOURS} hours: ${found.note}. Take one (the 18:00 backup, or ` +
            'pass --dump-first to make and verify one now)',
        );
      }
    }
  }

  if (!wantsExecute) {
    console.log(header);
    console.log(
      `[guard] DRY RUN: nothing was changed. To run it for real: set I_UNDERSTAND_THIS_DESTROYS=${target.database}` +
        (isLive ? `, set I_UNDERSTAND_THIS_IS_LIVE_DATA=${target.database}` : '') +
        `, have a verified dump under ${backupDir} newer than ${DUMP_MAX_AGE_HOURS} hours (or add --dump-first), and add --execute.\n`,
    );
    return { execute: false, target, protected: true, finish: async () => undefined };
  }

  if (problems.length) {
    throw new GuardRefusal(
      `${header}\n[guard] REFUSING ${opts.script} on "${target.database}" (${target.host}:${target.port}). Still missing:\n` +
        problems.map((p, i) => `  ${i + 1}. ${p}`).join('\n') +
        '\n\n  Nothing was changed.',
    );
  }

  // All requirements met (a dump is made last, so a refused run never leaves one behind needlessly).
  if (!dump && !nothingToLose) dump = makeVerifiedDump(target, backupDir, opts.script);
  const logDir = dump ? path.dirname(dump.file) : fs.existsSync(backupDir) ? backupDir : os.tmpdir();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logFile = path.join(logDir, `${target.database}_${opts.script}_${stamp}.rowcounts.json`);
  const record = {
    script: opts.script,
    database: target.database,
    host: target.host,
    startedAt: new Date().toISOString(),
    dump: dump ? { file: dump.file, format: dump.format } : null,
    before,
    after: null,
    diff: null,
  };
  const writeLog = () => {
    try {
      fs.writeFileSync(logFile, JSON.stringify(record, null, 2));
    } catch (err) {
      console.warn(`[guard] could not write ${logFile}: ${err.message}`);
    }
  };
  writeLog();
  console.log(header);
  console.log(
    `[guard] Confirmed for "${target.database}". ${dump ? `Verified dump: ${dump.file}.` : 'The database is empty, so there is nothing to dump.'}\n` +
      `[guard] Row counts before: ${logFile}`,
  );

  return {
    execute: true,
    target,
    protected: true,
    // Exported to a child process (sequelize-cli) so config.js knows this run passed the guard.
    clearanceEnv: { GMS_GUARD_CLEARED: target.database },
    async finish() {
      let after;
      try {
        after = await countRows(target);
      } catch (err) {
        console.error(`[guard] could not read the row counts after the change: ${err.message}`);
        record.after = null;
        record.finishedAt = new Date().toISOString();
        writeLog();
        return;
      }
      record.after = after;
      record.diff = diffCounts(before, after);
      record.finishedAt = new Date().toISOString();
      writeLog();
      console.log(`\n[guard] Row counts after the change (${logFile}):`);
      console.log(`        total rows: ${totalRows} -> ${sumCounts(after)}`);
      if (record.diff.length === 0) {
        console.log('        no table changed its row count.');
      } else {
        for (const d of record.diff) {
          const b = d.before === null ? '(absent)' : d.before;
          const a = d.after === null ? '(absent)' : d.after;
          console.log(`        ${d.table.padEnd(36)} ${String(b).padStart(10)} -> ${String(a).padStart(10)}  (${d.delta >= 0 ? '+' : ''}${d.delta})`);
        }
      }
    },
  };
}

/** Rows that are people's data rather than seed scaffolding: any visit, guest profile or a user beyond a handful. */
function hasUserData(counts) {
  return (counts.visits || 0) > 0 || (counts.guest_profiles || 0) > 0 || (counts.users || 0) > 5;
}

/** Run an async main() that uses guard(); a refusal prints and exits 2, any other failure exits 1. */
function runCli(main) {
  main().then(
    () => process.exit(process.exitCode || 0),
    (err) => {
      if (err instanceof GuardRefusal || (err && err.name === 'GuardRefusal')) {
        console.error(err.message);
        process.exit(2);
      }
      console.error(err && err.stack ? err.stack : err);
      process.exit(1);
    },
  );
}

module.exports = {
  LEVELS,
  GuardRefusal,
  DEFAULT_BACKUP_DIR,
  DUMP_MAX_AGE_HOURS,
  LIVE_ROWS_THRESHOLD,
  loadEnv,
  resolveTarget,
  isProtectedTarget,
  classifyCliArgs,
  assertCliClearance,
  countRows,
  diffCounts,
  verifyDumpFile,
  findFreshVerifiedDump,
  findPgTool,
  stripGuardFlags,
  guard,
  runCli,
};
