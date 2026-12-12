import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from '@jest/globals';

/**
 * tools/check-next-pin.js is the CI gate that keeps the frontend on one exact Next.js version that matches its lockfile
 * (the 2026-11-30 incident: a `^16` range let a build and a live server sit on 16.4.0 with critical advisories).
 * It is run as a child process, the way CI runs it, against fixture folders and against the real frontend.
 */
const SCRIPT = path.resolve(__dirname, '..', '..', '..', 'tools', 'check-next-pin.js');
const REAL_FRONTEND = path.resolve(__dirname, '..', '..', '..', 'frontend');
const made: string[] = [];

function fixture(declared: string, lockRoot: string, lockResolved: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-pin-'));
  made.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { next: declared } }));
  fs.writeFileSync(
    path.join(dir, 'package-lock.json'),
    JSON.stringify({ packages: { '': { dependencies: { next: lockRoot } }, 'node_modules/next': { version: lockResolved } } }),
  );
  return dir;
}
const run = (dir: string) => spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });

afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

describe('check-next-pin', () => {
  it('accepts an exact pin that matches the lockfile', () => {
    const r = run(fixture('16.4.6', '16.4.6', '16.4.6'));
    expect(r.status).toBe(0);
  });

  it('refuses a caret range', () => {
    const r = run(fixture('^16.4.6', '^16.4.6', '16.4.6'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('exact');
  });

  it('refuses a lockfile that resolved a different Next than the pin (the stale-lockfile case)', () => {
    const r = run(fixture('16.4.6', '16.4.6', '16.4.0'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('resolves next to "16.4.0"');
  });

  it('refuses a lockfile root that disagrees with package.json', () => {
    const r = run(fixture('16.4.6', '^16.4.0', '16.4.6'));
    expect(r.status).toBe(1);
  });

  it('passes on the real frontend of this repository', () => {
    const r = run(REAL_FRONTEND);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});
