/**
 * Refuse a frontend whose Next.js is not pinned to one exact version, or whose lockfile disagrees with that pin.
 *
 * Why this exists: until 2026-11-30 the live GMS and SSO frontends ran Next 16.4.0 while the registry listed critical
 * advisories (remote code execution) for it, and `next build` itself began to refuse to finish on that version. The
 * package.json range was `^16.x`, so nothing in the repository said which Next was supposed to be running, and a stale
 * lockfile or a stale node_modules produced a vulnerable build without any failing check. Pinning exactly makes every
 * version change a visible diff; `npm audit --audit-level=high` (run beside this check in CI) catches the next advisory.
 *
 * Usage: node tools/check-next-pin.js [frontend-dir]   (default: ../frontend). Exit 1 on any problem.
 */
const fs = require('fs');
const path = require('path');

const EXACT = /^\d+\.\d+\.\d+$/;

function check(dir) {
  const problems = [];
  const pkgPath = path.join(dir, 'package.json');
  const lockPath = path.join(dir, 'package-lock.json');
  if (!fs.existsSync(pkgPath)) return [`${pkgPath} does not exist`];
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const declared = pkg.dependencies && pkg.dependencies.next;
  if (!declared) return ['package.json has no "next" dependency'];
  if (!EXACT.test(declared)) {
    problems.push(`"next" is "${declared}" in package.json; it must be one exact version such as "16.4.6" (no ^, ~, range or tag).`);
  }
  if (!fs.existsSync(lockPath)) {
    problems.push('package-lock.json does not exist');
    return problems;
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const root = lock.packages && lock.packages[''];
  const lockDeclared = root && root.dependencies && root.dependencies.next;
  const resolved = lock.packages && lock.packages['node_modules/next'] && lock.packages['node_modules/next'].version;
  if (lockDeclared !== declared) {
    problems.push(`package-lock.json root says next "${lockDeclared}" but package.json says "${declared}"; run npm install.`);
  }
  if (resolved !== declared) {
    problems.push(`package-lock.json resolves next to "${resolved}" but package.json pins "${declared}"; run npm install.`);
  }
  return problems;
}

module.exports = { check };

if (require.main === module) {
  const dir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'frontend'));
  const problems = check(dir);
  if (problems.length) {
    console.error('[next-pin] REFUSING:\n  - ' + problems.join('\n  - '));
    process.exit(1);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  console.log(`[next-pin] next ${pkg.dependencies.next} is pinned exactly and matches the lockfile.`);
}
