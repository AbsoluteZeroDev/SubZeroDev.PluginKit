// The S13 install-start-invoke test, run from a project that installed the packed tarball (S14.3): every
// import resolves through node_modules, so it checks the package as npm ships it, the job helper included.
// npm run check:installed copies this file into that project and runs it with the repository's root.
//
//   node smoke.mjs <repository root>
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PackageBuilder } from '@subzerodevelopment/plugin-kit';
import { GrantPolicy, InvocationOutcome, PluginHost, PluginState, PluginStore } from '@subzerodevelopment/plugin-kit/host';

const repo = process.argv[2];
if (repo === undefined) {
  console.error('usage: node smoke.mjs <repository root>');
  process.exit(1);
}

const pluginId = 'fixture.tools';
const host = {
  hostId: 'fixture',
  hostApi: '1.2.0',
  points: [
    { id: 'fixture.commands', api: '1.0.0', kinds: ['command'] },
    { id: 'fixture.labels', api: '1.0.0', kinds: ['data'], dataSchema: { type: 'object' } },
  ],
};

const scratch = mkdtempSync(join(tmpdir(), 'pluginkit-installed-'));
try {
  // The Node fixture, laid out as its author would ship it, with this project's installed kit as its own.
  const nodeFixture = join(scratch, 'node-fixture');
  cpSync(join(repo, 'tests', 'SubZeroDev.PluginKit.NodeFixturePlugin'), nodeFixture, { recursive: true });
  const dotnetFixtureSource = join(repo, 'tests', 'SubZeroDev.PluginKit.FixturePlugin');
  cpSync(join(dotnetFixtureSource, 'extension.json'), join(nodeFixture, 'extension.json'));
  for (const folder of ['schemas', 'data']) cpSync(join(dotnetFixtureSource, folder), join(nodeFixture, folder), { recursive: true });
  cpSync(join(process.cwd(), 'node_modules'), join(nodeFixture, 'node_modules'), { recursive: true });

  const fixtures = [{ name: 'node', directory: nodeFixture, executables: { node: process.execPath } }];
  const dotnetBuild = join(repo, 'node', 'test', 'bin', 'fixture-plugin');
  const dotnet = findOnPath(process.platform === 'win32' ? 'dotnet.exe' : 'dotnet');
  if (existsSync(join(dotnetBuild, 'plugin.json')) && dotnet !== undefined) {
    fixtures.push({ name: 'dotnet', directory: dotnetBuild, executables: { dotnet } });
  } else {
    console.log('installed: the .NET fixture is not built (npm run build:fixture) or dotnet is not on PATH; skipped');
  }

  for (const fixture of fixtures) {
    const root = join(scratch, fixture.name);
    const source = join(root, 'source');
    mkdirSync(root);
    cpSync(fixture.directory, source, { recursive: true });
    rmSync(join(source, PackageBuilder.fileName), { force: true });
    await PackageBuilder.writeDescriptor(source, { mode: 'development' });

    const pluginHost = new PluginHost({
      host,
      store: new PluginStore(join(root, 'store')),
      workRoot: join(root, 'work'),
      packagePolicy: { allowDevelopment: true },
      policy: new GrantPolicy({ [pluginId]: { allowDevelopment: true } }),
      runtimeExecutables: fixture.executables,
    });
    try {
      const install = await pluginHost.install(source);
      assert.ok(install.succeeded, install.reason);
      const [status] = (await pluginHost.start()).plugins;
      assert.equal(status.state, PluginState.Active, status.reason);
      const result = await pluginHost.invoke(pluginId, 'echo', { a: 1 });
      assert.equal(result.outcome, InvocationOutcome.Completed, result.message);
      assert.equal(result.exitCode, 0);
      assert.deepEqual(result.envelope.data, { a: 1 });
    } finally {
      await pluginHost[Symbol.asyncDispose]();
    }
    console.log(`installed: the ${fixture.name} fixture installed, started and answered echo`);
  }
} finally {
  removeTree(scratch);
}

function findOnPath(name) {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (directory !== '' && existsSync(join(directory, name))) return join(directory, name);
  }
  return undefined;
}

// Stored files are read-only; a recursive remove needs them writable on Windows.
function removeTree(path) {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    chmodTree(path);
    rmSync(path, { recursive: true, force: true });
  }
}

function chmodTree(path) {
  chmodSync(path, 0o755);
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) chmodTree(full);
    else if (entry.isFile()) chmodSync(full, 0o644);
  }
}
