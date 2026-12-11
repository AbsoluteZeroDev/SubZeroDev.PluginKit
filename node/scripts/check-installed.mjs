// Packs the package, installs the tarball into an empty project and runs test/installed/smoke.mjs there: the
// install-start-invoke test against the package as npm ships it (slice S14.3). On Windows the tarball must hold
// the job helper, so build it first (npm run build:helper). Run it as `npm run check:installed`.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const npm = process.env.npm_execpath;
if (!npm) {
  console.error('Run this as npm run check:installed.');
  process.exit(1);
}

const node = fileURLToPath(new URL('..', import.meta.url));
const repo = join(node, '..');
const scratch = mkdtempSync(join(tmpdir(), 'pluginkit-check-installed-'));
const run = (cwd, ...command) => execFileSync(process.execPath, command, { cwd, stdio: 'inherit' });
try {
  const packs = join(scratch, 'packs');
  mkdirSync(packs);
  run(node, npm, 'pack', '--pack-destination', packs);
  const [tarball] = readdirSync(packs).filter((name) => name.endsWith('.tgz'));
  if (tarball === undefined) throw new Error('npm pack wrote no tarball');

  const project = join(scratch, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), `${JSON.stringify({ name: 'installed-check', private: true, type: 'module' }, null, 2)}\n`);
  run(project, npm, 'install', '--no-audit', '--no-fund', join(packs, tarball));
  copyFileSync(join(node, 'test', 'installed', 'smoke.mjs'), join(project, 'smoke.mjs'));
  run(project, 'smoke.mjs', repo);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
