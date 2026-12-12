const path = require('path');
const { spawnSync } = require('child_process');
const guardLib = require('../src/core/db/config/destructive-guard');

const mode = process.argv[2];
const cliArgsRaw = process.argv.slice(3);

if (!mode || cliArgsRaw.length === 0) {
  console.error('Usage: node scripts/run-sequelize-cli.js <development|production|test> <sequelize-cli args...> [--execute] [--dump-first]');
  process.exit(1);
}

// The guard's own flags are for this wrapper, not for sequelize-cli.
const cliArgs = guardLib.stripGuardFlags(cliArgsRaw);

async function main() {
  process.env.NODE_ENV = mode;
  const cls = guardLib.classifyCliArgs(cliArgs);
  let g = null;
  if (cls) {
    // Same files config.js reads, so the guard looks at the database sequelize-cli will really use.
    guardLib.loadEnv(mode);
    g = await guardLib.guard({
      script: `sequelize-${cls.command.replace(/:/g, '-')}`,
      level: cls.level,
      argv: cliArgsRaw,
      summary:
        `sequelize-cli ${cls.command}: ` +
        (cls.level === guardLib.LEVELS.CREDENTIALS
          ? 'seeders create accounts and OVERWRITE password hashes of existing users'
          : cls.level === guardLib.LEVELS.DROP_ALL
            ? 'DROPS tables'
            : 'DELETES data / undoes schema changes'),
    });
    if (!g.execute) return;
  }

  const sequelizeCliEntry = require.resolve('sequelize-cli/lib/sequelize');
  const result = spawnSync(process.execPath, [sequelizeCliEntry, ...cliArgs], {
    stdio: 'inherit',
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      NODE_ENV: mode,
      ...(g && g.clearanceEnv ? g.clearanceEnv : {}),
    },
  });
  if (g) await g.finish();
  process.exitCode = typeof result.status === 'number' ? result.status : 1;
}

guardLib.runCli(main);
