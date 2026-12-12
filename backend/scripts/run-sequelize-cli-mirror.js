const path = require('path');
const { spawnSync } = require('child_process');
const { applyMirrorEnv } = require('./mirror-env');
const guardLib = require('../src/core/db/config/destructive-guard');

const cliArgsRaw = process.argv.slice(2);

if (cliArgsRaw.length === 0) {
  console.error('Usage: node scripts/run-sequelize-cli-mirror.js <sequelize-cli args...> [--execute] [--dump-first]');
  process.exit(1);
}

const cliArgs = guardLib.stripGuardFlags(cliArgsRaw);

async function main() {
  const restore = applyMirrorEnv();
  try {
    process.env.NODE_ENV = 'development';
    const cls = guardLib.classifyCliArgs(cliArgs);
    let g = null;
    if (cls) {
      // The mirror's database is `gmsprod`: protected by its name even though NODE_ENV is development here.
      guardLib.loadEnv('development');
      g = await guardLib.guard({
        script: `mirror-sequelize-${cls.command.replace(/:/g, '-')}`,
        level: cls.level,
        argv: cliArgsRaw,
        summary: `sequelize-cli ${cls.command} against the mirror database`,
      });
      if (!g.execute) return;
    }

    const sequelizeCliEntry = require.resolve('sequelize-cli/lib/sequelize');
    const result = spawnSync(process.execPath, [sequelizeCliEntry, ...cliArgs], {
      stdio: 'inherit',
      cwd: path.resolve(__dirname, '..'),
      env: {
        ...process.env,
        NODE_ENV: 'development',
        ...(g && g.clearanceEnv ? g.clearanceEnv : {}),
      },
    });
    if (g) await g.finish();
    process.exitCode = typeof result.status === 'number' ? result.status : 1;
  } finally {
    restore();
  }
}

guardLib.runCli(main);
