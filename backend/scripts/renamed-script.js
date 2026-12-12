'use strict';

/**
 * A refusing stub for an npm script that was renamed because its old name hid what it does.
 * Usage (package.json): node scripts/renamed-script.js <old-name> <new-name> "<what it really does>"
 * It never runs anything; it exits 1 and says where the command went.
 */
const [oldName, newName, what] = process.argv.slice(2);
console.error(
  `\n[renamed] \`npm run ${oldName}\` no longer exists under that name.\n\n` +
    `  It ${what || 'destroys data'}, and its old name did not say so.\n` +
    `  The same command is now:   npm run ${newName}\n\n` +
    '  It starts as a dry run, and against anything that could be real data (production, a database named like "prod", a remote\n' +
    '  server) it also needs --execute, a verified backup newer than 24 hours and written confirmations. See GMS/PRODUCTION_GUIDE.md,\n' +
    '  "Destructive commands". Nothing was run.\n',
);
process.exit(1);
