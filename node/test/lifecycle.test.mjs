// host/lifecycle: the .NET HostLifecycleTests, case for case, against the Node fixture plugin and the .NET one
// (slice S13), plus disposal, the host-active refusal and passive discovery. The .NET fixture needs npm run
// build:fixture and the .NET SDK; on Windows every invocation needs the job helper (npm run build:helper).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { PackageBuilder } from '../dist/index.js';
import {
  DenyAllPolicy, GrantPolicy, HostDisposedError, InvocationOutcome, PackageDiscovery, PluginHost, PluginState, PluginStore,
  PluginUnavailableError,
} from '../dist/host/index.js';
import {
  assembleNodeFixture, dotnet, dotnetFixtureBuild, dotnetFixtureSkip, nodeFixtureSkip,
} from './fixture-plugins.mjs';

const pluginId = 'fixture.tools';

const host = Object.freeze({
  hostId: 'fixture',
  hostApi: '1.2.0',
  points: [
    { id: 'fixture.commands', api: '1.0.0', kinds: ['command'] },
    {
      id: 'fixture.labels',
      api: '1.0.0',
      kinds: ['data'],
      dataSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        required: ['labels'],
        properties: { labels: { type: 'array', items: { type: 'string' } } },
      },
    },
  ],
});

let shared;

before(() => {
  shared = mkdtempSync(join(tmpdir(), 'pluginkit-lifecycle-fixtures-'));
});

after(() => rmSync(shared, { recursive: true, force: true }));

const fixtures = [
  {
    name: 'the Node fixture',
    runtime: 'node',
    skip: nodeFixtureSkip,
    build: () => assembleNodeFixture(join(shared, 'node-fixture')),
    executables: () => ({ node: process.execPath }),
  },
  {
    name: 'the .NET fixture',
    runtime: 'dotnet',
    skip: dotnetFixtureSkip,
    build: () => dotnetFixtureBuild,
    executables: () => ({ dotnet }),
  },
];

function grant(...secrets) {
  return new GrantPolicy({ [pluginId]: { allowDevelopment: true, secrets } });
}

// A scratch directory holding a copy of the fixture as a package, a store, a work root and a cache root.
async function createPackage(fixture, mode = 'development') {
  const root = mkdtempSync(join(tmpdir(), 'pluginkit-lifecycle-'));
  const source = join(root, 'source');
  cpSync(fixture.build(), source, { recursive: true });
  rmSync(join(source, PackageBuilder.fileName), { force: true });
  rmSync(join(source, PackageBuilder.signatureFileName), { force: true });
  await PackageBuilder.writeDescriptor(source, { mode });
  // A placeholder: the signature must exist, and skipSignature leaves its content unchecked.
  if (mode === 'release') writeFileSync(join(source, PackageBuilder.signatureFileName), '{}\n');
  const storeRoot = join(root, 'store');
  return {
    root,
    source,
    storeRoot,
    options: (policy = grant(), secrets = undefined) => ({
      host,
      store: new PluginStore(storeRoot),
      workRoot: join(root, 'work'),
      // Release fixtures are unsigned, so the signature check is skipped; every byte is still checked.
      packagePolicy: { allowDevelopment: true, skipSignature: true },
      policy,
      runtimeExecutables: fixture.executables(),
      ...(secrets === undefined ? {} : { secrets }),
      cacheRoot: join(root, 'cache'),
    }),
    dispose: () => removeTree(root),
  };
}

// Stored files are read-only; a recursive remove needs them writable on Windows.
function removeTree(root) {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    chmodTree(root);
    rmSync(root, { recursive: true, force: true });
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

for (const fixture of fixtures) {
  describe(`the lifecycle with ${fixture.name}`, { skip: fixture.skip }, () => {
    let pkg;
    let pluginHost;

    beforeEach(async () => {
      pkg = await createPackage(fixture);
      pluginHost = new PluginHost(pkg.options());
      const install = await pluginHost.install(pkg.source);
      assert.ok(install.succeeded, install.reason);
      await pluginHost.start();
    });

    afterEach(async () => {
      try {
        await pluginHost[Symbol.asyncDispose]();
      } catch (error) {
        if (!(error instanceof HostDisposedError)) throw error;
      }
      pkg.dispose();
    });

    test('start activates the installed plugin', () => {
      const inspection = pluginHost.inspect();
      assert.equal(inspection.plugins.length, 1);
      const [status] = inspection.plugins;
      assert.equal(status.state, PluginState.Active);
      assert.equal(inspection.lockGeneration, 1);
      assert.equal(status.runtime, fixture.runtime);
      assert.deepEqual(inspection.activationOrder, ['fixture.tools@1.0.0']);
      assert.deepEqual(status.disabledContributions, []);
    });

    test('echo returns a valid succeeded envelope', async () => {
      const result = await pluginHost.invoke(pluginId, 'echo', { a: 1 });
      assert.equal(result.outcome, InvocationOutcome.Completed, result.detail);
      assert.equal(result.envelope.status, 'succeeded');
      assert.equal(result.envelope.data.a, 1);
      assert.equal(result.exitCode, 0);
    });

    test('report writes a hashed artifact into the output directory', async () => {
      const output = join(pkg.root, 'out-report');
      const result = await pluginHost.invoke(pluginId, 'report', { title: 'Q1' }, { outputDirectory: output });
      assert.equal(result.outcome, InvocationOutcome.Completed, `${result.detail} ${result.problems}`);
      assert.equal(result.envelope.artifacts.length, 1);
      assert.equal(result.envelope.artifacts[0].path, 'report.txt');
      assert.equal(readFileSync(join(output, 'report.txt'), 'utf8'), '# Q1\nok\n');
      assert.equal(result.envelope.data.lines, 2);
    });

    test('input that breaks the input schema is refused before the plugin runs', async () => {
      const result = await pluginHost.invoke(pluginId, 'report', { title: '' });
      assert.equal(result.outcome, InvocationOutcome.Refused);
      assert.ok(result.problems.length > 0);
    });

    test('failure keeps the plugin exit code', async () => {
      const result = await pluginHost.invoke(pluginId, 'fail', {});
      assert.equal(result.outcome, InvocationOutcome.Completed);
      assert.equal(result.envelope.status, 'failed');
      assert.equal(result.exitCode, 3);
      assert.equal(result.envelope.errors.length, 1);
      assert.equal(result.envelope.errors[0].code, 'fixture_failed');
    });

    test('partial maps to exit four', async () => {
      const result = await pluginHost.invoke(pluginId, 'partial', {});
      assert.equal(result.outcome, InvocationOutcome.Completed);
      assert.equal(result.envelope.status, 'partial');
      assert.equal(result.exitCode, 4);
    });

    test('a crash is reported without an envelope', async () => {
      const result = await pluginHost.invoke(pluginId, 'crash', {});
      assert.equal(result.outcome, InvocationOutcome.Crashed);
      assert.equal(result.envelope, undefined);
      assert.equal(result.exitCode, 1);
      assert.match(result.standardErrorTail, /crashed on purpose/);
    });

    test('stdout noise invalidates the envelope', async () => {
      const result = await pluginHost.invoke(pluginId, 'noisy', {});
      assert.equal(result.outcome, InvocationOutcome.EnvelopeInvalid);
      assert.equal(result.envelope, undefined);
    });

    test('a command past its timeout is killed', async () => {
      const result = await pluginHost.invoke(pluginId, 'slow', {}, { timeoutMs: 2000 });
      assert.equal(result.outcome, InvocationOutcome.TimedOut);
      assert.equal(result.exitCode, 124);
    });

    test('cancellation stops the command', async () => {
      const result = await pluginHost.invoke(pluginId, 'slow', {}, { signal: AbortSignal.timeout(2000) });
      assert.equal(result.outcome, InvocationOutcome.Cancelled);
      assert.equal(result.exitCode, 130);
    });

    test('deactivating a plugin cancels its in-flight invocation', async () => {
      const running = pluginHost.invoke(pluginId, 'slow', {});
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await pluginHost.deactivate(pluginId);
      const result = await running;
      assert.equal(result.outcome, InvocationOutcome.Cancelled);
      assert.equal(pluginHost.inspect().plugins[0].state, PluginState.Stopped);
    });

    test('granted secrets reach the plugin only through the environment', async () => {
      await pluginHost.deactivate();
      const granted = new PluginHost(pkg.options(grant('token'), {
        getSecret: (id, secret) => (id === pluginId && secret === 'token' ? 's3cret' : undefined),
      }));
      try {
        await granted.start();
        const result = await granted.invoke(pluginId, 'secret', {});
        assert.equal(result.envelope.data.present, true);
      } finally {
        await granted[Symbol.asyncDispose]();
      }

      const withheld = new PluginHost(pkg.options());
      try {
        await withheld.start();
        const result = await withheld.invoke(pluginId, 'secret', {});
        assert.equal(result.envelope.data.present, false);
      } finally {
        await withheld[Symbol.asyncDispose]();
      }
    });

    test('data contributions are validated against the point schema', () => {
      const data = pluginHost.getData(pluginId, 'labels');
      assert.deepEqual(data.labels, ['alpha', 'beta']);
      data.labels.push('mutated');
      assert.deepEqual(pluginHost.getData(pluginId, 'labels').labels, ['alpha', 'beta']);
    });

    test('a data contribution whose point registers no schema is disabled', async () => {
      await pluginHost.deactivate();
      const options = pkg.options();
      const bare = new PluginHost({
        ...options,
        host: { ...host, points: host.points.map((p) => (p.id === 'fixture.labels' ? { id: p.id, api: p.api, kinds: p.kinds } : p)) },
      });
      try {
        const [status] = (await bare.start()).plugins;
        assert.equal(status.state, PluginState.Active);
        assert.deepEqual(status.disabledContributions, ['labels: data-schema-missing: the point registers no data schema']);
        assert.throws(() => bare.getData(pluginId, 'labels'), PluginUnavailableError);
      } finally {
        await bare[Symbol.asyncDispose]();
      }
    });

    test('a deactivated plugin cannot be invoked', async () => {
      await pluginHost.deactivate();
      assert.equal(pluginHost.inspect().plugins[0].state, PluginState.Stopped);
      await assert.rejects(pluginHost.invoke(pluginId, 'echo', {}), PluginUnavailableError);
    });

    test('an unknown plugin or contribution is unavailable', async () => {
      await assert.rejects(pluginHost.invoke('nobody', 'echo', {}), { code: 'plugin-unavailable', message: 'nobody is not active' });
      await assert.rejects(pluginHost.invoke(pluginId, 'nothing', {}), { message: 'fixture.tools has no contribution nothing' });
      await assert.rejects(pluginHost.invoke(pluginId, 'labels', {}), { message: 'fixture.tools/labels is not an enabled command contribution' });
      assert.throws(() => pluginHost.getData(pluginId, 'echo'), { message: 'fixture.tools/echo is not an enabled data contribution' });
    });

    test('tampered release content is not activated', async () => {
      const release = await createPackage(fixture, 'release');
      try {
        const installer = new PluginHost(release.options());
        const install = await installer.install(release.source);
        assert.ok(install.succeeded, install.reason);
        await installer[Symbol.asyncDispose]();

        const store = new PluginStore(release.storeRoot);
        const directory = store.directoryOf(store.readLock().plugins.find((p) => p.id === pluginId));
        const target = join(directory, 'schemas', 'any.schema.json');
        chmodSync(target, 0o644);
        appendFileSync(target, ' ');

        const restarted = new PluginHost(release.options());
        try {
          const { plugins } = await restarted.start();
          assert.equal(plugins.length, 1);
          assert.notEqual(plugins[0].state, PluginState.Active);
          assert.ok(plugins[0].reason !== undefined);
        } finally {
          await restarted[Symbol.asyncDispose]();
        }
      } finally {
        release.dispose();
      }
    });

    test('development packages say which checks they skipped', () => {
      const [status] = pluginHost.inspect().plugins;
      assert.equal(status.mode, 'development');
      assert.ok(status.skippedChecks.includes('files'));
    });

    test('the default policy denies installation', async () => {
      const other = await createPackage(fixture);
      try {
        const denying = new PluginHost(other.options(new DenyAllPolicy()));
        const install = await denying.install(other.source);
        assert.equal(install.succeeded, false);
        assert.equal(install.generation, 0);
        assert.match(install.reason, /policy-denied/);
        await denying[Symbol.asyncDispose]();
      } finally {
        other.dispose();
      }
    });

    test('uninstall commits a lock without the plugin', async () => {
      await pluginHost.deactivate();
      const result = await pluginHost.uninstall(pluginId);
      assert.ok(result.succeeded, result.reason);
      assert.equal(result.generation, 2);
      const restarted = new PluginHost(pkg.options());
      try {
        assert.deepEqual((await restarted.start()).plugins, []);
      } finally {
        await restarted[Symbol.asyncDispose]();
      }
      assert.equal((await pluginHost.uninstall(pluginId)).reason, `${pluginId} is not installed`);
    });

    test('deactivating after an earlier invocation finished still waits for the running one', async () => {
      assert.equal((await pluginHost.invoke(pluginId, 'echo', {})).outcome, InvocationOutcome.Completed);
      let settled = false;
      const running = pluginHost.invoke(pluginId, 'slow', {}).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await pluginHost.deactivate(pluginId);
      assert.ok(settled, 'deactivate returned before the running invocation ended');
      assert.equal((await running).outcome, InvocationOutcome.Cancelled);
    });

    test('a command schema that cannot be compiled faults the plugin at activation', async () => {
      const broken = await createPackage(fixture);
      try {
        const schema = join(broken.source, 'schemas', 'any.schema.json');
        writeFileSync(schema, '{"type":"object","notAKeyword":1}\n');
        rmSync(join(broken.source, PackageBuilder.fileName));
        await PackageBuilder.writeDescriptor(broken.source, { mode: 'development' });
        const faulting = new PluginHost(broken.options());
        try {
          assert.ok((await faulting.install(broken.source)).succeeded);
          const [status] = (await faulting.start()).plugins;
          assert.equal(status.state, PluginState.Faulted);
          assert.match(status.reason, /^activation-failed: /);
        } finally {
          await faulting[Symbol.asyncDispose]();
        }
      } finally {
        broken.dispose();
      }
    });

    test('a call queued while dispose drains is refused, and so is a concurrent dispose', async () => {
      const running = pluginHost.invoke(pluginId, 'slow', {});
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const disposing = pluginHost[Symbol.asyncDispose]();
      await assert.rejects(pluginHost[Symbol.asyncDispose](), HostDisposedError);
      await assert.rejects(pluginHost.activate(), HostDisposedError);
      await disposing;
      assert.equal((await running).outcome, InvocationOutcome.Cancelled);
    });

    test('discover is refused while a plugin is active', async () => {
      await assert.rejects(pluginHost.discover(), { code: 'host-active', message: 'deactivate active plugins before discovering again' });
      await assert.rejects(pluginHost.start(), { code: 'host-active' });
      await pluginHost.deactivate();
      await pluginHost.discover();
      assert.equal(pluginHost.inspect().plugins[0].state, PluginState.Discovered);
    });

    test('after dispose every method throws HostDisposedError', async () => {
      await pluginHost[Symbol.asyncDispose]();
      const calls = [
        () => pluginHost.start(),
        () => pluginHost.discover(),
        () => pluginHost.validate(),
        () => pluginHost.resolve(),
        () => pluginHost.activate(),
        () => pluginHost.invoke(pluginId, 'echo', {}),
        () => pluginHost.deactivate(),
        () => pluginHost.install(pkg.source),
        () => pluginHost.uninstall(pluginId),
        () => pluginHost[Symbol.asyncDispose](),
      ];
      for (const call of calls) await assert.rejects(call(), HostDisposedError);
      assert.throws(() => pluginHost.inspect(), { code: 'host-disposed' });
      assert.throws(() => pluginHost.getData(pluginId, 'labels'), HostDisposedError);
    });

    test('dispose deactivates the plugins', async () => {
      const running = pluginHost.invoke(pluginId, 'slow', {});
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await pluginHost[Symbol.asyncDispose]();
      assert.equal((await running).outcome, InvocationOutcome.Cancelled);
    });
  });
}

// S13.2: a store one host installed is started and invoked by the other, through the .NET store driver.
const driver = fileURLToPath(new URL('./bin/store-driver/SubZeroDev.PluginKit.StoreDriver.dll', import.meta.url));
const noDriver = !existsSync(driver) && 'the .NET store driver is not built (npm run build:store-driver)';

function runDriver(...args) {
  const result = spawnSync(dotnet ?? 'dotnet', [driver, ...args], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(result.status, 0, `store driver ${args[0]} exited ${result.status}: ${result.stdout}${result.stderr}`);
  return JSON.parse(result.stdout.trim().split('\n').pop());
}

for (const fixture of fixtures) {
  describe(`one store shared by both hosts with ${fixture.name}`, { skip: fixture.skip || noDriver }, () => {
    let pkg;

    beforeEach(async () => {
      pkg = await createPackage(fixture);
    });

    afterEach(() => pkg.dispose());

    test('a store the Node host installed is started and invoked by the .NET host', async () => {
      const installer = new PluginHost(pkg.options());
      const install = await installer.install(pkg.source);
      await installer[Symbol.asyncDispose]();
      assert.ok(install.succeeded, install.reason);

      const [name, path] = Object.entries(fixture.executables())[0];
      const invoked = runDriver('host-invoke', pkg.storeRoot, join(pkg.root, 'work-dotnet'), name, path);
      assert.equal(invoked.state, 'Active');
      assert.equal(invoked.runtime, fixture.runtime);
      assert.equal(invoked.outcome, 'Completed');
      assert.equal(invoked.exitCode, 0);
      const envelope = JSON.parse(invoked.envelope);
      assert.equal(envelope.status, 'succeeded');
      assert.equal(envelope.data.a, 1);
    });

    test('a store the .NET host installed is started and invoked by the Node host', async () => {
      const [name, path] = Object.entries(fixture.executables())[0];
      const installed = runDriver('host-install', pkg.storeRoot, join(pkg.root, 'work-dotnet'), pkg.source, name, path);
      assert.deepEqual(installed, { succeeded: true, reason: null, generation: 1 });

      const pluginHost = new PluginHost(pkg.options());
      try {
        const inspection = await pluginHost.start();
        assert.equal(inspection.lockGeneration, 1);
        assert.equal(inspection.plugins[0].state, PluginState.Active);
        const result = await pluginHost.invoke(pluginId, 'echo', { a: 1 });
        assert.equal(result.outcome, InvocationOutcome.Completed, result.detail);
        assert.equal(result.envelope.data.a, 1);
      } finally {
        await pluginHost[Symbol.asyncDispose]();
      }
    });
  });
}

// Lifecycle rules that need no plugin process.
describe('the lifecycle without a running plugin', () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pluginkit-lifecycle-bare-'));
  });

  afterEach(() => removeTree(root));

  test('an empty store starts with no plugins', async () => {
    const pluginHost = new PluginHost({ host, store: new PluginStore(join(root, 'store')), workRoot: join(root, 'work') });
    const inspection = await pluginHost.start();
    assert.deepEqual(inspection.plugins, []);
    assert.equal(inspection.lockGeneration, 0);
    assert.deepEqual(inspection.activationOrder, []);
    await pluginHost[Symbol.asyncDispose]();
  });

  test('a lock resolved for another host rejects every entry', async () => {
    const store = new PluginStore(join(root, 'store'));
    await store.commitLock({
      lockVersion: 1,
      generation: 1,
      hostId: 'elsewhere',
      plugins: [{
        id: pluginId, version: '1.0.0', contentDigest: `sha256:${'0'.repeat(64)}`, mode: 'development',
        path: 'packages/fixture.tools/1.0.0', grantedCapabilities: [], grantedSecrets: [],
      }],
    });
    const pluginHost = new PluginHost({ host, store, workRoot: join(root, 'work') });
    const [status] = (await pluginHost.start()).plugins;
    assert.equal(status.state, PluginState.Rejected);
    assert.equal(status.reason, 'lock-host-mismatch: the lock was resolved for another host');
    await pluginHost[Symbol.asyncDispose]();
  });

  test('an aborted signal rejects with its reason', async () => {
    const pluginHost = new PluginHost({ host, store: new PluginStore(join(root, 'store')), workRoot: join(root, 'work') });
    const reason = new Error('stop');
    await assert.rejects(pluginHost.start(AbortSignal.abort(reason)), (error) => error === reason);
    await pluginHost[Symbol.asyncDispose]();
  });

  test('uninstalling from an empty store is refused', async () => {
    const pluginHost = new PluginHost({ host, store: new PluginStore(join(root, 'store')), workRoot: join(root, 'work') });
    assert.deepEqual(await pluginHost.uninstall(pluginId), { succeeded: false, reason: `${pluginId} is not installed`, generation: 0 });
    await pluginHost[Symbol.asyncDispose]();
  });
});

// Install and uninstall against a lock with an entry that no longer verifies (slice S16): fixture.tools,
// fixture.user, which requires it, and fixture.broken, whose package is gone and which sorts first.
describe('a lock with an entry that no longer verifies', () => {
  const userId = 'fixture.user';
  const brokenId = 'fixture.broken';
  let pkg;
  let pluginHost;

  beforeEach(async () => {
    pkg = await createPackage(fixtures[0]);
    const user = join(pkg.root, 'user');
    cpSync(pkg.source, user, { recursive: true });
    rewrite(join(user, 'plugin.json'), (m) => {
      m.id = userId;
    });
    rewrite(join(user, 'extension.json'), (m) => {
      m.pluginId = userId;
      m.dependencies = [{ id: pluginId, range: '>=1.0.0' }];
    });
    rmSync(join(user, PackageBuilder.fileName));
    await PackageBuilder.writeDescriptor(user, { mode: 'development' });

    const grant = { allowDevelopment: true };
    pluginHost = new PluginHost(pkg.options(new GrantPolicy({ [pluginId]: grant, [userId]: grant })));
    for (const source of [pkg.source, user]) {
      const install = await pluginHost.install(source);
      assert.ok(install.succeeded, install.reason);
    }

    const store = new PluginStore(pkg.storeRoot);
    const committed = store.readLock();
    await store.commitLock({
      ...committed,
      generation: committed.generation + 1,
      plugins: [{
        id: brokenId, version: '1.0.0', contentDigest: `sha256:${'0'.repeat(64)}`, mode: 'development',
        path: join(pkg.root, 'gone'), grantedCapabilities: [], grantedSecrets: [],
      }, ...committed.plugins],
    });
  });

  afterEach(async () => {
    await pluginHost[Symbol.asyncDispose]();
    pkg.dispose();
  });

  test('uninstall sees a dependent listed after a broken entry', async () => {
    const result = await pluginHost.uninstall(pluginId);
    assert.equal(result.succeeded, false);
    assert.equal(result.reason, `${userId}@1.0.0 requires ${pluginId}`);
  });

  test('the broken entry can be uninstalled', async () => {
    const result = await pluginHost.uninstall(brokenId);
    assert.ok(result.succeeded, result.reason);
    assert.equal(new PluginStore(pkg.storeRoot).readLock().plugins.some((p) => p.id === brokenId), false);
  });

  test('install still fails on the broken entry', async () => {
    const result = await pluginHost.install(pkg.source);
    assert.equal(result.succeeded, false);
    assert.ok(result.reason.startsWith(`locked plugin ${brokenId} no longer verifies: `), result.reason);
  });
});

function rewrite(path, change) {
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  change(manifest);
  writeFileSync(path, JSON.stringify(manifest));
}

describe('PackageDiscovery', () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pluginkit-discovery-'));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('lists immediate package directories in ordinal order', () => {
    for (const name of ['c', 'a', 'B', 'empty', join('a', 'nested')]) mkdirSync(join(root, name), { recursive: true });
    for (const name of ['c', 'a', 'B', join('a', 'nested')]) writeFileSync(join(root, name, PackageBuilder.fileName), '{}');
    writeFileSync(join(root, PackageBuilder.fileName), '{}');
    const found = PackageDiscovery.scan(root).map((c) => c.directory);
    assert.deepEqual(found, [join(root, 'B'), join(root, 'a'), join(root, 'c')]);
  });

  test('a missing directory gives an empty list', () => {
    assert.deepEqual(PackageDiscovery.scan(join(root, 'missing')), []);
  });

  test('a descriptor that is a directory is not a package', () => {
    mkdirSync(join(root, 'odd', PackageBuilder.fileName), { recursive: true });
    assert.deepEqual(PackageDiscovery.scan(root), []);
  });

  test('links are skipped', (t) => {
    const outside = mkdtempSync(join(tmpdir(), 'pluginkit-discovery-outside-'));
    try {
      writeFileSync(join(outside, PackageBuilder.fileName), '{}');
      mkdirSync(join(root, 'real'));
      try {
        symlinkSync(outside, join(root, 'linked'), 'junction');
        symlinkSync(join(outside, PackageBuilder.fileName), join(root, 'real', PackageBuilder.fileName), 'file');
      } catch (error) {
        if (error.code === 'EPERM') {
          t.skip('this account cannot create links');
          return;
        }
        throw error;
      }
      assert.deepEqual(PackageDiscovery.scan(root), []);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
