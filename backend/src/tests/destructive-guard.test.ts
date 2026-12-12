import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

/* eslint-disable @typescript-eslint/no-require-imports */
const guardLib = require('../core/db/config/destructive-guard');
// pg ships no type declarations in this package (the app reaches the database through Sequelize), so it is loaded untyped.
const { Client } = require('pg');

/**
 * The shared guard for every GMS command that can destroy, overwrite or reset data (src/core/db/config/destructive-guard.js).
 *
 * Background: `db:wipe:prod`, `db:fresh:prod` and `db:passwords-only:prod` dropped every table of `gmsprod` (the only database
 * with real data) under names that read like setup commands, behind one environment variable. These tests run the REAL scripts as
 * child processes against SCRATCH databases only (created here, dropped here); no real database is ever named. A target counts as
 * "production" in these tests either through NODE_ENV=production plus the GMS_ENV_FILE seam, or through a scratch database whose
 * NAME contains "prod" (which is how the mirror's `gmsprod` is protected while NODE_ENV is development).
 *
 * Each refusal test also asserts that the data is still there: a guard that says no and acts anyway is not a guard.
 */

jest.setTimeout(180_000);

const BACKEND = path.resolve(__dirname, '..', '..');
const PG_TOOLS = Boolean(guardLib.findPgTool('pg_dump') && guardLib.findPgTool('pg_restore'));
const itPg = PG_TOOLS ? it : it.skip;

const ADMIN = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'change-me-dev-password',
};
const RUN = `${process.pid}_${Date.now().toString(36)}`;
let counter = 0;
const scratchDbs: string[] = [];
const tmpDirs: string[] = [];

const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gms-guard-'));
  tmpDirs.push(d);
  return d;
};

async function adminQuery(sql: string): Promise<void> {
  const c = new Client({ ...ADMIN, database: 'postgres' });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

interface Scratch {
  name: string;
  envFile: string;
  count(table: string): Promise<number | null>;
  tables(): Promise<string[]>;
}

/** A scratch database with users / visits / notes tables holding `users` and `visits` rows (the two the live-data rule counts). */
async function makeScratch(opts: { users?: number; visits?: number; prodName?: boolean } = {}): Promise<Scratch> {
  const name = `gms_guardtest_${opts.prodName ? 'prod_' : ''}${RUN}_${counter++}`.toLowerCase();
  await adminQuery(`CREATE DATABASE "${name}"`);
  scratchDbs.push(name);
  const c = new Client({ ...ADMIN, database: name });
  await c.connect();
  try {
    await c.query(`CREATE TABLE users (id serial primary key, email text, phone text, updated_at timestamptz default now())`);
    await c.query(`CREATE TABLE visits (id serial primary key)`);
    await c.query(`CREATE TABLE notes (id serial primary key, body text)`);
    await c.query(`CREATE TABLE "SequelizeMeta" (name text primary key)`);
    const u = opts.users ?? 40;
    const v = opts.visits ?? 10;
    if (u) await c.query(`INSERT INTO users (email, phone) SELECT 'u' || g || '@example.test', CASE WHEN g % 2 = 0 THEN 'No phone on file' ELSE '+1' || g END FROM generate_series(1, ${u}) g`);
    if (v) await c.query(`INSERT INTO visits DEFAULT VALUES; INSERT INTO visits SELECT FROM generate_series(1, ${Math.max(v - 1, 0)})`);
    await c.query(`INSERT INTO notes (body) VALUES ('keep me')`);
    await c.query(`INSERT INTO "SequelizeMeta" (name) VALUES ('001-x.js')`);
  } finally {
    await c.end();
  }
  const dir = tmp();
  const envFile = path.join(dir, 'scratch.env');
  fs.writeFileSync(
    envFile,
    [`DB_HOST=${ADMIN.host}`, `DB_PORT=${ADMIN.port}`, `DB_USER=${ADMIN.user}`, `DB_PASSWORD=${ADMIN.password}`, `DB_NAME=${name}`].join('\n'),
  );
  const open = async <T>(fn: (cl: InstanceType<typeof Client>) => Promise<T>): Promise<T> => {
    const cl = new Client({ ...ADMIN, database: name });
    await cl.connect();
    try {
      return await fn(cl);
    } finally {
      await cl.end();
    }
  };
  return {
    name,
    envFile,
    count: (table) =>
      open(async (cl) => {
        const exists = await cl.query(`SELECT to_regclass('public."${table}"') AS r`);
        if (!exists.rows[0].r) return null;
        return Number((await cl.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n);
      }),
    tables: () => open(async (cl) => (await cl.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1`)).rows.map((r: { table_name: string }) => r.table_name)),
  };
}

const GUARD_ENV_KEYS = ['I_UNDERSTAND_THIS_DESTROYS', 'I_UNDERSTAND_THIS_IS_LIVE_DATA', 'GMS_GUARD_CLEARED', 'BACKUP_DIR', 'GMS_ENV_FILE', 'NODE_ENV', 'ALLOW_HARD_DB_RESET', 'DATABASE_URL'];

function run(args: string[], env: Record<string, string | undefined>, cwd: string = BACKEND) {
  const base: Record<string, string | undefined> = { ...process.env };
  for (const k of GUARD_ENV_KEYS) delete base[k];
  const r = spawnSync(process.execPath, args, { cwd, env: { ...base, ...env }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

/** Production-mode child of a script that reads its env through destructive-guard.js (GMS_ENV_FILE seam). */
const prodEnv = (s: Scratch, extra: Record<string, string | undefined> = {}) => ({ NODE_ENV: 'production', GMS_ENV_FILE: s.envFile, ...extra });

function plainDump(dir: string, db: string, opts: { complete?: boolean; ageHours?: number; fileName?: string } = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, opts.fileName || `${db}_production_2026.sql`);
  const body =
    '--\n-- PostgreSQL database dump\n--\n\nSET statement_timeout = 0;\nCREATE TABLE public.users (id integer);\n' +
    '-- padding '.repeat(40) +
    (opts.complete === false ? '\n' : '\n--\n-- PostgreSQL database dump complete\n--\n');
  fs.writeFileSync(file, body);
  if (opts.ageHours) {
    const t = new Date(Date.now() - opts.ageHours * 3600 * 1000);
    fs.utimesSync(file, t, t);
  }
  return file;
}

function customDump(dir: string, s: Scratch, ageHours = 0): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${s.name}_production_real.dump`);
  const r = spawnSync(guardLib.findPgTool('pg_dump'), ['-Fc', '-h', ADMIN.host, '-p', String(ADMIN.port), '-U', ADMIN.user, '-f', file, s.name], {
    env: { ...process.env, PGPASSWORD: ADMIN.password },
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`test setup: pg_dump failed: ${r.stderr}`);
  if (ageHours) {
    const t = new Date(Date.now() - ageHours * 3600 * 1000);
    fs.utimesSync(file, t, t);
  }
  return file;
}

afterAll(async () => {
  for (const db of scratchDbs) await adminQuery(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`).catch(() => undefined);
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('prerequisites', () => {
  it('has pg_dump and pg_restore (required in CI, optional on a machine without PostgreSQL client tools)', () => {
    if (process.env.CI) expect(PG_TOOLS).toBe(true);
  });
  beforeAll(() => undefined);
});

describe('protected-target rules (unit)', () => {
  it('production, a "prod"-named database (the mirror) and a remote server are protected; local dev and test are not', () => {
    const p = guardLib.isProtectedTarget;
    expect(p({ nodeEnv: 'production', database: 'x', host: 'localhost' })).toBe(true);
    expect(p({ nodeEnv: 'development', database: 'gmsprod', host: '127.0.0.1' })).toBe(true);
    expect(p({ nodeEnv: 'development', database: 'GMSPROD', host: 'localhost' })).toBe(true);
    expect(p({ nodeEnv: 'development', database: 'gmsdev', host: 'db.internal.example' })).toBe(true);
    expect(p({ nodeEnv: 'development', database: 'gmsdev', host: 'localhost' })).toBe(false);
    expect(p({ nodeEnv: 'test', database: 'gms_test', host: '127.0.0.1' })).toBe(false);
  });

  it('classifies sequelize-cli commands: undo, seed and drop are guarded, migrate and create pass', () => {
    const c = guardLib.classifyCliArgs;
    expect(c(['db:migrate'])).toBeNull();
    expect(c(['db:migrate:status'])).toBeNull();
    expect(c(['db:create'])).toBeNull();
    expect(c(['db:migrate:undo:all']).level).toBe('drop-all');
    expect(c(['db:drop']).level).toBe('drop-all');
    expect(c(['db:migrate:undo']).level).toBe('deletes');
    expect(c(['db:seed:undo:all']).level).toBe('deletes');
    expect(c(['db:seed', '--seed', '002-password-seeder.js']).level).toBe('credentials');
    expect(c(['db:seed:all']).level).toBe('credentials');
    expect(c(['db:something-new']).level).toBe('modifies');
  });

  it('diffCounts lists only the tables that changed, including dropped ones', () => {
    const d = guardLib.diffCounts({ a: 5, b: 3, c: 0 }, { a: 5, b: 1, d: 2 });
    expect(d).toEqual([
      { table: 'b', before: 3, after: 1, delta: -2 },
      { table: 'c', before: 0, after: null, delta: 0 },
      { table: 'd', before: null, after: 2, delta: 2 },
    ]);
  });
});

describe('dump verification (unit)', () => {
  it('accepts a complete plain-SQL dump and rejects a cut-short one, an empty file and a non-dump', () => {
    const dir = tmp();
    expect(guardLib.verifyDumpFile(plainDump(dir, 'x'), 'x').ok).toBe(true);
    const cut = plainDump(dir, 'x', { complete: false, fileName: 'cut.sql' });
    expect(guardLib.verifyDumpFile(cut, 'x')).toMatchObject({ ok: false });
    const empty = path.join(dir, 'empty.sql');
    fs.writeFileSync(empty, '');
    expect(guardLib.verifyDumpFile(empty, 'x').ok).toBe(false);
    const junk = path.join(dir, 'junk.sql');
    fs.writeFileSync(junk, 'hello world '.repeat(100));
    expect(guardLib.verifyDumpFile(junk, 'x').ok).toBe(false);
  });

  itPg('accepts a real custom-format dump and rejects a truncated copy and one of another database', async () => {
    const s = await makeScratch();
    const dir = tmp();
    const good = customDump(dir, s);
    expect(guardLib.verifyDumpFile(good, s.name)).toMatchObject({ ok: true, format: 'custom' });
    expect(guardLib.verifyDumpFile(good, 'some_other_database').ok).toBe(false);
    const bytes = fs.readFileSync(good);
    const cut = path.join(dir, 'cut.dump');
    fs.writeFileSync(cut, bytes.subarray(0, Math.floor(bytes.length / 2)));
    expect(guardLib.verifyDumpFile(cut, s.name).ok).toBe(false);
  });

  it('finds only a dump that is recent, named for the database, outside a .partial set, and complete', () => {
    const root = tmp();
    const db = 'gmsprod_example';
    plainDump(path.join(root, 'daily', '2026-12-01'), db, { ageHours: 50, fileName: `${db}_production_old.sql` });
    expect(guardLib.findFreshVerifiedDump(root, db).dump).toBeNull();
    plainDump(path.join(root, 'daily', '2026-12-09.partial'), db, { fileName: `${db}_production_partial.sql` });
    expect(guardLib.findFreshVerifiedDump(root, db).dump).toBeNull();
    plainDump(path.join(root, 'daily', '2026-12-09'), 'idpprod', { fileName: 'idpprod_production_new.sql' });
    expect(guardLib.findFreshVerifiedDump(root, db).dump).toBeNull();
    plainDump(path.join(root, 'daily', '2026-12-09'), db, { complete: false, fileName: `${db}_production_cut.sql` });
    expect(guardLib.findFreshVerifiedDump(root, db).dump).toBeNull();
    const good = plainDump(path.join(root, 'daily', '2026-12-09'), db, { fileName: `${db}_production_good.sql` });
    expect(guardLib.findFreshVerifiedDump(root, db).dump?.file).toBe(good);
    expect(guardLib.findFreshVerifiedDump(path.join(root, 'nope'), db).dump).toBeNull();
  });
});

describe('db:destroy-all-tables (scripts/wipe-db.js) against a protected scratch database', () => {
  const wipe = (s: Scratch, args: string[], extra: Record<string, string | undefined> = {}) => run(['scripts/wipe-db.js', ...args], prodEnv(s, extra));

  it('is a dry run by default: nothing changes, and it names the database, the host and the row counts', async () => {
    const s = await makeScratch({ users: 40, visits: 10 });
    const r = wipe(s, []);
    expect(r.status).toBe(0);
    expect(r.out).toContain('DRY RUN');
    expect(r.out).toContain(s.name);
    expect(r.out).toContain(ADMIN.host);
    expect(r.out).toMatch(/users\s+40/);
    expect(r.out).toMatch(/visits\s+10/);
    expect(await s.count('users')).toBe(40);
  });

  it('refuses --execute without the confirmation, and says everything that is missing at once', async () => {
    const s = await makeScratch();
    const r = wipe(s, ['--execute'], { BACKUP_DIR: tmp() });
    expect(r.status).toBe(2);
    expect(r.out).toContain('REFUSING');
    expect(r.out).toContain(`I_UNDERSTAND_THIS_DESTROYS must be set to the database name: ${s.name}`);
    expect(r.out).toContain('I_UNDERSTAND_THIS_IS_LIVE_DATA');
    expect(r.out).toContain('no verified dump');
    expect(await s.count('users')).toBe(40);
  });

  it('refuses a confirmation that names a different database', async () => {
    const s = await makeScratch();
    const dir = tmp();
    plainDump(dir, s.name);
    const r = wipe(s, ['--execute'], {
      BACKUP_DIR: dir,
      I_UNDERSTAND_THIS_DESTROYS: 'gmsprod',
      I_UNDERSTAND_THIS_IS_LIVE_DATA: s.name,
    });
    expect(r.status).toBe(2);
    expect(r.out).toContain('I_UNDERSTAND_THIS_DESTROYS must be set');
    expect(await s.count('users')).toBe(40);
  });

  it('refuses a database with live data unless the second phrase is also set', async () => {
    const s = await makeScratch({ users: 40, visits: 10 });
    const dir = tmp();
    plainDump(dir, s.name);
    const r = wipe(s, ['--execute'], { BACKUP_DIR: dir, I_UNDERSTAND_THIS_DESTROYS: s.name });
    expect(r.status).toBe(2);
    expect(r.out).toContain(`I_UNDERSTAND_THIS_IS_LIVE_DATA=${s.name}`);
    expect(r.out).toContain('holds live data');
    expect(await s.count('users')).toBe(40);
  });

  const live = (s: Scratch, dir: string) => ({ BACKUP_DIR: dir, I_UNDERSTAND_THIS_DESTROYS: s.name, I_UNDERSTAND_THIS_IS_LIVE_DATA: s.name });

  it('refuses when there is no dump, a stale dump, a cut-short dump, or a dump of another database', async () => {
    const s = await makeScratch();
    const empty = tmp();
    let r = wipe(s, ['--execute'], live(s, empty));
    expect(r.status).toBe(2);
    expect(r.out).toContain('no verified dump');

    const stale = tmp();
    plainDump(stale, s.name, { ageHours: 30 });
    r = wipe(s, ['--execute'], live(s, stale));
    expect(r.status).toBe(2);
    expect(r.out).toContain('older than 24 hours');

    const cut = tmp();
    plainDump(cut, s.name, { complete: false });
    r = wipe(s, ['--execute'], live(s, cut));
    expect(r.status).toBe(2);
    expect(r.out).toContain('none verified');

    const other = tmp();
    plainDump(other, 'some_other_database');
    r = wipe(s, ['--execute'], live(s, other));
    expect(r.status).toBe(2);

    expect(await s.count('users')).toBe(40);
    expect(await s.count('visits')).toBe(10);
  });

  it('with every requirement met it drops the tables and writes the before/after row counts next to the dump', async () => {
    const s = await makeScratch({ users: 40, visits: 10 });
    const dir = tmp();
    const dump = plainDump(path.join(dir, 'daily', '2026-12-09'), s.name);
    const r = wipe(s, ['--execute'], live(s, dir));
    expect(r.status).toBe(0);
    expect(await s.tables()).toEqual([]);
    expect(r.out).toContain('Row counts after the change');
    expect(r.out).toMatch(/users\s+40\s+->\s+\(absent\)/);
    const logs = fs.readdirSync(path.dirname(dump)).filter((f) => f.endsWith('.rowcounts.json'));
    expect(logs).toHaveLength(1);
    const log = JSON.parse(fs.readFileSync(path.join(path.dirname(dump), logs[0]), 'utf8'));
    expect(log.database).toBe(s.name);
    expect(log.before.users).toBe(40);
    expect(log.before.visits).toBe(10);
    expect(log.after).toEqual({});
    expect(log.diff.find((d: { table: string }) => d.table === 'users')).toMatchObject({ before: 40, after: null });
  });

  itPg('--dump-first makes a custom dump, verifies it with pg_restore --list, and only then drops', async () => {
    const s = await makeScratch({ users: 40, visits: 10 });
    const dir = tmp();
    const r = wipe(s, ['--execute', '--dump-first'], live(s, dir));
    expect(r.status).toBe(0);
    expect(r.out).toContain('dump written and verified');
    const dumps = fs.readdirSync(path.join(dir, 'guard-dumps')).filter((f) => f.endsWith('.dump'));
    expect(dumps).toHaveLength(1);
    expect(guardLib.verifyDumpFile(path.join(dir, 'guard-dumps', dumps[0]), s.name).ok).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'guard-dumps')).some((f) => f.endsWith('.rowcounts.json'))).toBe(true);
    expect(await s.tables()).toEqual([]);
  });

  itPg('a real pg_dump taken earlier counts, and its age is enforced', async () => {
    const s = await makeScratch();
    const fresh = tmp();
    customDump(path.join(fresh, 'daily', 'today'), s);
    const old = tmp();
    customDump(path.join(old, 'daily', 'old'), s, 36);
    expect(wipe(s, ['--execute'], live(s, old)).status).toBe(2);
    expect(await s.count('users')).toBe(40);
    expect(wipe(s, ['--execute'], live(s, fresh)).status).toBe(0);
    expect(await s.tables()).toEqual([]);
  });

  it('a database with no user data (a first-time bring-up) needs the confirmation and --execute, but no dump and no live-data phrase', async () => {
    const s = await makeScratch({ users: 2, visits: 0 });
    const r = wipe(s, ['--execute'], { BACKUP_DIR: tmp(), I_UNDERSTAND_THIS_DESTROYS: s.name });
    expect(r.status).toBe(0);
    expect(await s.tables()).toEqual([]);
  });

  it('a database that is only NAMED like production (the mirror runs as NODE_ENV=development on gmsprod) is protected too', async () => {
    const s = await makeScratch({ prodName: true });
    const r = run(['scripts/wipe-db.js', '--execute'], { NODE_ENV: 'development', GMS_ENV_FILE: s.envFile, BACKUP_DIR: tmp() });
    expect(r.status).toBe(2);
    expect(r.out).toContain('REFUSING');
    expect(await s.count('users')).toBe(40);
  });

  it('a plain development scratch database passes straight through, as before', async () => {
    const s = await makeScratch();
    const r = run(['scripts/wipe-db.js'], { NODE_ENV: 'development', GMS_ENV_FILE: s.envFile });
    expect(r.status).toBe(0);
    expect(r.out).toContain('not a protected target');
    expect(await s.tables()).toEqual([]);
  });
});

describe('every other destructive entry point', () => {
  it('db:destroy-and-rebuild (the old db:fresh): dry run touches nothing and starts no migration; --execute without confirmations is refused', async () => {
    const s = await makeScratch();
    let r = run(['scripts/db-destroy-and-rebuild.js', 'production'], prodEnv(s));
    expect(r.status).toBe(0);
    expect(r.out).toContain('Migrations and seeds were not started');
    r = run(['scripts/db-destroy-and-rebuild.js', 'production', '--execute'], prodEnv(s, { BACKUP_DIR: tmp() }));
    expect(r.status).toBe(2);
    expect(r.out).not.toContain('2/4 migrate');
    r = run(['scripts/db-destroy-and-rebuild.js', 'production', '--legacy-accounts', '--execute'], prodEnv(s, { BACKUP_DIR: tmp() }));
    expect(r.status).toBe(2);
    expect(await s.count('users')).toBe(40);
  });

  it('sequelize-cli undo, seed and drop through the wrapper: dry run by default, refused with --execute and no confirmation', async () => {
    const s = await makeScratch();
    for (const cmd of [['db:migrate:undo:all'], ['db:migrate:undo'], ['db:seed:undo:all'], ['db:seed', '--seed', '002-password-seeder.js'], ['db:seed:all'], ['db:drop']]) {
      let r = run(['scripts/run-sequelize-cli.js', 'production', ...cmd], prodEnv(s));
      expect({ cmd, status: r.status }).toEqual({ cmd, status: 0 });
      expect(r.out).toContain('DRY RUN');
      r = run(['scripts/run-sequelize-cli.js', 'production', ...cmd, '--execute'], prodEnv(s, { BACKUP_DIR: tmp() }));
      expect({ cmd, status: r.status }).toEqual({ cmd, status: 2 });
    }
    expect(await s.count('users')).toBe(40);
    expect(await s.count('notes')).toBe(1);
  });

  it('sequelize-cli typed directly, bypassing the wrapper, is refused by config.js for the same commands', async () => {
    const s = await makeScratch();
    const cli = path.join(BACKEND, 'node_modules', 'sequelize-cli', 'lib', 'sequelize');
    for (const cmd of ['db:seed:undo:all', 'db:migrate:undo:all', 'db:seed:all']) {
      const r = run([cli, cmd], prodEnv(s));
      expect({ cmd, status: r.status }).toEqual({ cmd, status: 2 });
      expect(r.out).toContain('REFUSING');
    }
    expect(await s.count('users')).toBe(40);
  });

  it('the mirror wrapper has the same guard (scratch database named like gmsprod)', async () => {
    const s = await makeScratch({ prodName: true });
    // applyMirrorEnv() needs backend/.env.mirror, which this checkout may not have; the classification and refusal are what is checked.
    const r = run(['scripts/run-sequelize-cli.js', 'development', 'db:seed:undo:all', '--execute'], { NODE_ENV: 'development', GMS_ENV_FILE: s.envFile, BACKUP_DIR: tmp() });
    expect(r.status).toBe(2);
    expect(await s.count('users')).toBe(40);
  });

  it('db:destroy-schema-and-migrate (prepare-fresh) and db:hard-reset refuse a prod-named database', async () => {
    const s = await makeScratch({ prodName: true });
    for (const script of ['scripts/prepare-fresh.js', 'scripts/hard-reset-dev-db.js']) {
      let r = run([script, '--skip-migrate'], { NODE_ENV: 'development', GMS_ENV_FILE: s.envFile, ALLOW_HARD_DB_RESET: 'true' });
      expect({ script, status: r.status }).toEqual({ script, status: 0 });
      expect(r.out).toContain('DRY RUN');
      r = run([script, '--skip-migrate', '--execute'], { NODE_ENV: 'development', GMS_ENV_FILE: s.envFile, ALLOW_HARD_DB_RESET: 'true', BACKUP_DIR: tmp() });
      expect({ script, status: r.status }).toEqual({ script, status: 2 });
    }
    expect(await s.count('users')).toBe(40);
  });

  /**
   * The one-off clean-ups and generators read the app's own config through ts-node / dist, so they are pointed at a scratch database
   * the ordinary way: a development `.env` in the child's working directory. The scratch database NAME contains "prod", which is
   * what makes the guard treat it as protected, exactly as it treats the mirror's gmsprod.
   */
  const devChild = (s: Scratch) => {
    const cwd = tmp();
    const base = fs.readFileSync(path.join(BACKEND, '.env.test'), 'utf8').split(/\r?\n/).filter((l) => !/^(NODE_ENV|DB_NAME|DB_HOST|DB_PORT|DB_USER|DB_PASSWORD)=/.test(l));
    fs.writeFileSync(
      path.join(cwd, '.env'),
      [...base, 'NODE_ENV=development', `DB_HOST=${ADMIN.host}`, `DB_PORT=${ADMIN.port}`, `DB_USER=${ADMIN.user}`, `DB_PASSWORD=${ADMIN.password}`, `DB_NAME=${s.name}`].join('\n'),
    );
    return {
      cwd,
      env: { NODE_ENV: 'development', TS_NODE_PROJECT: path.join(BACKEND, 'tsconfig.json'), BACKUP_DIR: tmp() } as Record<string, string | undefined>,
    };
  };
  const tsScript = (script: string, args: string[], s: Scratch, extra: Record<string, string | undefined> = {}) => {
    const c = devChild(s);
    return run([path.join(BACKEND, 'scripts', 'run-with-env.js'), 'development', path.join(BACKEND, 'scripts', script), ...args], { ...c.env, ...extra }, c.cwd);
  };

  it('users:clean-placeholders: dry run by default; --apply/--execute against a protected database needs the whole guard; then it works', async () => {
    const s = await makeScratch({ prodName: true, users: 40, visits: 10 });
    const placeholders = async () => {
      const cl = new Client({ ...ADMIN, database: s.name });
      await cl.connect();
      try {
        return Number((await cl.query(`SELECT count(*)::int AS n FROM users WHERE phone = 'No phone on file'`)).rows[0].n);
      } finally {
        await cl.end();
      }
    };
    expect(await placeholders()).toBe(20);
    let r = tsScript('clean-placeholder-user-fields.ts', [], s);
    expect(r.status).toBe(0);
    expect(r.out).toContain('DRY RUN');
    expect(await placeholders()).toBe(20);
    for (const flag of ['--apply', '--execute']) {
      r = tsScript('clean-placeholder-user-fields.ts', [flag], s);
      expect({ flag, status: r.status }).toEqual({ flag, status: 2 });
      expect(r.out).toContain('REFUSING');
      expect(await placeholders()).toBe(20);
    }
    if (PG_TOOLS) {
      const dir = tmp();
      r = tsScript('clean-placeholder-user-fields.ts', ['--execute', '--dump-first'], s, {
        BACKUP_DIR: dir,
        I_UNDERSTAND_THIS_DESTROYS: s.name,
      });
      expect(r.status).toBe(0);
      expect(await placeholders()).toBe(0);
      expect(fs.readdirSync(path.join(dir, 'guard-dumps')).some((f) => f.endsWith('.rowcounts.json'))).toBe(true);
    }
  });

  it('the other three one-off scripts and the generators refuse --execute against a protected database', async () => {
    const s = await makeScratch({ prodName: true });
    const cases: Array<[string, string[]]> = [
      ['deactivate-nonhost-host-records.ts', ['--apply']],
      ['redact-outbox-otps.ts', ['--apply']],
      ['fix-office-timezones.ts', ['--apply']],
      ['seed-time-slots.js', []],
    ];
    for (const [script, args] of cases) {
      const r = script.endsWith('.js')
        ? (() => {
            const c = devChild(s);
            return run([path.join(BACKEND, 'scripts', script), 'development', ...args], c.env, c.cwd);
          })()
        : tsScript(script, args, s);
      expect({ script, status: r.status }).toEqual({ script, status: script === 'seed-time-slots.js' ? 0 : 2 });
      expect(r.out).toContain(s.name);
    }
    expect(await s.count('users')).toBe(40);
  });

  it('the simulation refuses to generate into a protected database', async () => {
    const s = await makeScratch({ prodName: true });
    const c = devChild(s);
    const r = run([path.join(BACKEND, 'scripts', 'simulation-engine.js')], c.env, c.cwd);
    expect(r.status).toBe(2);
    expect(r.out).toContain('REFUSING');
    expect(await s.count('visits')).toBe(10);
  });
});

describe('script names say what they do', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(BACKEND, 'package.json'), 'utf8')) as { scripts: Record<string, string> };

  it('the three misleading production names, and their development twins, are refusing stubs that name their replacement', () => {
    const renames: Record<string, string> = {
      'db:wipe:prod': 'db:destroy-all-tables:prod',
      'db:fresh:prod': 'db:destroy-and-rebuild:prod',
      'db:wipe': 'db:destroy-all-tables',
      'db:fresh': 'db:destroy-and-rebuild',
      'db:prepare-fresh': 'db:destroy-schema-and-migrate',
    };
    for (const [oldName, newName] of Object.entries(renames)) {
      expect(pkg.scripts[oldName]).toMatch(/^node scripts\/renamed-script\.js /);
      expect(pkg.scripts[newName]).toBeDefined();
      expect(pkg.scripts[oldName]).toContain(newName);
      const parts = pkg.scripts[oldName].replace(/^node /, '');
      const r = run([...(parts.match(/"[^"]*"|\S+/g) || []).map((p) => p.replace(/^"|"$/g, ''))], {});
      expect({ oldName, status: r.status }).toEqual({ oldName, status: 1 });
      expect(r.out).toContain(newName);
    }
  });

  it('no npm script reaches a destructive step except through the guarded launchers', () => {
    for (const [name, cmd] of Object.entries(pkg.scripts)) {
      if (/^node scripts\/renamed-script\.js /.test(cmd)) continue;
      // Direct sequelize-cli use would skip scripts/run-sequelize-cli*.js (config.js would still refuse the destructive ones).
      expect({ name, direct: /(^|\s)(npx\s+)?sequelize-cli\b/.test(cmd) }).toEqual({ name, direct: false });
      // Dropping scripts may only be started by their own new names.
      if (/wipe-db\.js/.test(cmd)) expect(['db:destroy-all-tables', 'db:destroy-all-tables:prod']).toContain(name);
      if (/prepare-fresh\.js/.test(cmd)) expect(name).toBe('db:destroy-schema-and-migrate');
      if (/hard-reset-dev-db\.js/.test(cmd)) expect(name).toBe('db:hard-reset');
      // Chained npm scripts are how the old db:fresh:prod reached a wipe without anyone typing it.
      if (/npm run db:(destroy|wipe|fresh|passwords)/.test(cmd)) throw new Error(`${name} chains a destructive script: ${cmd}`);
    }
  });
});
