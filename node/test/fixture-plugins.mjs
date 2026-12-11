// The fixture plugin's two builds, shared by the invoker and lifecycle suites: the .NET one (npm run
// build:fixture) and the Node one, assembled here from its own files, the .NET fixture's schemas and data, and
// the built kit with its runtime dependencies where npm installs them.
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultJobHelperPath } from '../dist/host/job.js';
import { repoRoot } from './corpus.mjs';

export const windows = process.platform === 'win32';
const nodePackage = join(repoRoot, 'node');
const nodeFixtureSource = join(repoRoot, 'tests', 'SubZeroDev.PluginKit.NodeFixturePlugin');
const dotnetFixtureSource = join(repoRoot, 'tests', 'SubZeroDev.PluginKit.FixturePlugin');
export const dotnetFixtureBuild = fileURLToPath(new URL('./bin/fixture-plugin/', import.meta.url));
export const helperMissing = windows && defaultJobHelperPath() === undefined;
export const dotnet = findOnPath(windows ? 'dotnet.exe' : 'dotnet');

export function findOnPath(name) {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (directory !== '' && existsSync(join(directory, name))) return join(directory, name);
  }
  return undefined;
}

/** Lays the Node fixture out at `target` as a plugin author would ship it, unless it is already there. */
export function assembleNodeFixture(target) {
  if (existsSync(target)) return target;
  cpSync(nodeFixtureSource, target, { recursive: true });
  cpSync(join(dotnetFixtureSource, 'extension.json'), join(target, 'extension.json'));
  for (const folder of ['schemas', 'data']) cpSync(join(dotnetFixtureSource, folder), join(target, folder), { recursive: true });
  const modules = join(target, 'node_modules');
  const kit = join(modules, '@subzerodevelopment', 'plugin-kit');
  mkdirSync(kit, { recursive: true });
  cpSync(join(nodePackage, 'package.json'), join(kit, 'package.json'));
  cpSync(join(nodePackage, 'dist'), join(kit, 'dist'), { recursive: true });
  const pending = dependencies(join(nodePackage, 'package.json'));
  const copied = new Set();
  while (pending.length > 0) {
    const name = pending.shift();
    if (copied.has(name)) continue;
    copied.add(name);
    const from = join(nodePackage, 'node_modules', name);
    cpSync(from, join(modules, name), { recursive: true });
    pending.push(...dependencies(join(from, 'package.json')));
  }
  return target;
}

function dependencies(packageJson) {
  return Object.keys(JSON.parse(readFileSync(packageJson, 'utf8')).dependencies ?? {});
}

/** Why the .NET fixture cannot run here, or false. */
export const dotnetFixtureSkip = helperMissing ? 'the job helper is not built'
  : !existsSync(join(dotnetFixtureBuild, 'plugin.json')) ? 'run npm run build:fixture first'
    : dotnet === undefined ? 'dotnet is not on PATH' : false;

/** Why the Node fixture cannot run here, or false. */
export const nodeFixtureSkip = helperMissing && 'the job helper is not built';
