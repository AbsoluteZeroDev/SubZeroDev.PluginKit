// host/store: the package store and lock (slice S10). The first suite mirrors the .NET PluginStoreTests;
// the lock vector is the one the .NET suite reads. The cross-host cases need the .NET store driver:
// npm run build:store-driver. They skip without it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PackageFileError } from '../dist/host/files.js';
import { thisHost } from '../dist/host/store-lock.js';
import { LockConflictError, PluginLocks, PluginStore } from '../dist/host/store.js';
import { PackageOutcomes } from '../dist/host/verifier.js';
import { contractPath, readVectors } from './corpus.mjs';

const digest = '61bc70fa6509c077fc1b3fdc82b5de633ab4ad4185387c46561e7ae5c4f7ed3d';
const pluginId = 'sample.report-tools';
const skip = { skipSignature: true };
const driver = fileURLToPath(new URL('./bin/store-driver/SubZeroDev.PluginKit.StoreDriver.dll', import.meta.url));
const noDriver = !existsSync(driver) && 'the .NET store driver is not built (npm run build:store-driver)';
const vectors = readVectors('plugin-locks.json');
const hourMs = 3_600_000;

let root;
let storeRoot;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pluginkit-store-'));
  storeRoot = join(root, 'store');
});

// Stored packages are read-only; make them writable so the scratch directory can go.
function writable(path) {
  for (const name of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, name.name);
    chmodSync(full, name.isDirectory() ? 0o755 : 0o644);
    if (name.isDirectory()) writable(full);
  }
}

afterEach(() => {
  writable(root);
  rmSync(root, { recursive: true, force: true });
});

function source(name) {
  const target = join(root, 'sources', name);
  cpSync(contractPath('fixtures', 'packages', name), target, { recursive: true });
  return target;
}

const entry = (mode, path) => ({
  id: pluginId, version: '1.2.0', contentDigest: digest, mode, path, grantedCapabilities: [], grantedSecrets: [],
});
const lock = (generation, hostId, plugins = []) => ({ lockVersion: 1, generation, hostId, plugins });
const age = (path, ms) => {
  const when = new Date(Date.now() - ms);
  utimesSync(path, when, when);
};
const staging = (name, ms) => {
  const path = join(storeRoot, 'staging', name);
  mkdirSync(path, { recursive: true });
  age(path, ms);
  return path;
};

function dotnet(...args) {
  const result = spawnSync('dotnet', [driver, ...args], { encoding: 'utf8' });
  assert.equal(result.error, undefined);
  return { code: result.status, out: result.stdout.trim() };
}

// The pid of a process that has exited and been reaped.
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

describe('PluginStore', () => {
  test('stores a release package under its digest', async () => {
    const store = new PluginStore(storeRoot);
    const stored = await store.store(source('P01-release-valid'), skip);

    assert.equal(stored.verification.outcome, PackageOutcomes.Verified);
    assert.equal(stored.lockPath, `packages/${pluginId}/1.2.0/${digest}`);
    assert.equal(stored.directory, join(storeRoot, 'packages', pluginId, '1.2.0', digest));
    assert.ok(existsSync(join(stored.directory, 'plugin.json')));
    assert.deepEqual(readdirSync(join(storeRoot, 'staging')), []);
    assert.equal(store.readLock(), undefined);
  });

  test('storing the same digest again reuses the stored copy', async () => {
    const store = new PluginStore(storeRoot);
    const from = source('P01-release-valid');
    const first = await store.store(from, skip);
    age(first.directory, 24 * hourMs);
    const second = await store.store(from, skip);

    assert.equal(second.verification.outcome, PackageOutcomes.Verified);
    assert.equal(second.directory, first.directory);
    assert.equal(readdirSync(join(storeRoot, 'packages', pluginId, '1.2.0')).length, 1);
    assert.ok(Date.now() - statSync(second.directory).mtimeMs < 5 * 60_000, 'the re-store refreshes the package for prune');
  });

  test('a development package is recorded in place', async () => {
    const store = new PluginStore(storeRoot);
    const from = source('P02-development-valid');
    const stored = await store.store(from, { allowDevelopment: true, skipSignature: true });

    assert.equal(stored.verification.outcome, PackageOutcomes.Development);
    assert.equal(stored.directory, from);
    assert.equal(stored.lockPath, from);
    assert.equal(existsSync(join(storeRoot, 'packages')), false);
  });

  test('a source that changes after it is verified is not stored', async () => {
    const store = new PluginStore(storeRoot);
    const from = source('P01-release-valid');
    let calls = 0;
    // Signs off on the source, then changes one of its listed files before the copy is made.
    const signatureVerifier = {
      verify: async () => {
        if (++calls === 1) appendFileSync(join(from, 'bin', 'report-tools'), 'changed');
        return true;
      },
    };
    const stored = await store.store(from, { signatureVerifier });

    // The source passed (the signature is the last check); the copy did not.
    assert.equal(calls, 1);
    assert.equal(stored.verification.outcome, PackageOutcomes.DigestMismatch);
    assert.equal(stored.verification.detail, 'bin/report-tools: size differs');
    assert.equal(stored.directory, undefined);
    assert.equal(existsSync(join(storeRoot, 'packages')), false);
    assert.deepEqual(readdirSync(join(storeRoot, 'staging')), []);
  });

  test('a cancelled store rejects and leaves nothing behind', async () => {
    const store = new PluginStore(storeRoot);
    await assert.rejects(store.store(source('P01-release-valid'), skip, AbortSignal.abort()), { name: 'AbortError' });
    assert.equal(existsSync(join(storeRoot, 'packages')), false);
  });

  test('the first commit writes generation one', async () => {
    const store = new PluginStore(storeRoot);
    await assert.rejects(store.commitLock(lock(2, 'h')), LockConflictError);
    assert.equal(existsSync(store.lockPath), false);

    await store.commitLock(lock(1, 'h'));
    assert.equal(store.readLock().generation, 1);
  });

  test('a commit at the wrong generation leaves the lock unchanged', async () => {
    const store = new PluginStore(storeRoot);
    await store.commitLock(lock(1, 'first'));
    const before = readFileSync(store.lockPath);

    await assert.rejects(store.commitLock(lock(1, 'second')), (error) => error instanceof LockConflictError
      && error.code === 'lock-conflict'
      && error.message === 'lock generation 1 does not follow the committed generation 1');
    await assert.rejects(store.commitLock(lock(3, 'second')), LockConflictError);
    assert.deepEqual(readFileSync(store.lockPath), before);
    assert.deepEqual(readdirSync(storeRoot).filter((name) => name.endsWith('.tmp')), []);
  });

  test('directoryOf resolves both modes and refuses an escaping path', () => {
    const store = new PluginStore(storeRoot);

    assert.equal(store.directoryOf(entry('release', `packages/${pluginId}/1.2.0/${digest}`)),
      join(storeRoot, 'packages', pluginId, '1.2.0', digest));
    assert.equal(store.directoryOf(entry('development', join(root, 'dev', '.', 'plugin'))), join(root, 'dev', 'plugin'));
    assert.throws(() => store.directoryOf(entry('release', 'staging/x')), (error) => error instanceof PackageFileError
      && error.message === `${pluginId}: locked path is outside the package store`);
    assert.throws(() => store.directoryOf(entry('release', 'packages/../../x')), PackageFileError);
  });

  test('prune removes an old package that no lock names', async () => {
    const store = new PluginStore(storeRoot);
    const stored = await store.store(source('P01-release-valid'), skip);

    assert.equal(await store.prune(), 0);
    assert.ok(existsSync(stored.directory));
    age(stored.directory, 2 * hourMs);
    assert.equal(await store.prune(), 1);
    assert.equal(existsSync(join(storeRoot, 'packages', pluginId)), false);
  });

  test('prune keeps a locked package and a staging directory whose owner is alive', async () => {
    const store = new PluginStore(storeRoot);
    const stored = await store.store(source('P01-release-valid'), skip);
    await store.commitLock(lock(1, 'h', [entry('release', stored.lockPath)]));
    age(stored.directory, 48 * hourMs);
    const token = 'd'.repeat(32);
    const mine = staging(`${thisHost()}-${process.pid}-${token}`, 24 * hourMs);
    const dead = staging(`${thisHost()}-${deadPid()}-${token}`, 0);
    const remote = staging(`elsewhere.example-${deadPid()}-${token}`, 24 * hourMs);

    assert.equal(await store.prune(), 0);
    assert.ok(existsSync(stored.directory));
    assert.ok(existsSync(mine));
    assert.equal(existsSync(dead), false);
    assert.ok(existsSync(remote));
  });
});

describe('the shared lock vector', () => {
  for (const c of vectors.cases) {
    test(`writes: ${c.name}`, async () => {
      assert.equal(PluginLocks.serialize(c.lock), c.text);
      const store = new PluginStore(storeRoot);
      await store.commitLock(c.lock);
      assert.equal(readFileSync(store.lockPath, 'utf8'), c.text);
      assert.equal(PluginLocks.serialize(store.readLock()), c.text);
    });
  }

  for (const c of vectors.parsed) {
    test(`reads: ${c.name}`, () => {
      assert.deepEqual(PluginLocks.parse(c.text), c.lock);
    });
  }

  for (const c of vectors.refused) {
    test(`refuses: ${c.name}`, () => {
      assert.throws(() => PluginLocks.parse(c.text));
    });
  }

  test('with sorts by ID and replaces; without removes', () => {
    const b = { ...entry('release', 'packages/b'), id: 'b' };
    const a = { ...entry('release', 'packages/a'), id: 'a' };
    const both = PluginLocks.with(PluginLocks.with(lock(1, 'h'), b), a);
    assert.deepEqual(both.plugins.map((p) => p.id), ['a', 'b']);
    assert.equal(PluginLocks.with(both, { ...a, version: '2.0.0' }).plugins.length, 2);
    assert.equal(PluginLocks.find(both, 'b'), b);
    assert.deepEqual(PluginLocks.without(both, 'a').plugins, [b]);
  });
});

describe('across hosts', { skip: noDriver }, () => {
  test('a lock committed by Node is read by .NET, and the other way round', async () => {
    const store = new PluginStore(storeRoot);
    const written = lock(1, 'node <host>', [entry('release', `packages/${pluginId}/1.2.0/${digest}`)]);
    await store.commitLock(written);
    assert.equal(dotnet('read', storeRoot).out, PluginLocks.serialize(written).trimEnd());

    const next = { ...lock(2, 'dotnet', [entry('development', join(root, 'dev'))]) };
    const file = join(root, 'next.json');
    writeFileSync(file, JSON.stringify(next));
    assert.deepEqual(dotnet('commit-file', storeRoot, file), { code: 0, out: 'committed' });
    assert.deepEqual(store.readLock(), next);
    assert.equal(readFileSync(store.lockPath, 'utf8'), PluginLocks.serialize(next));

    writeFileSync(file, JSON.stringify(lock(2, 'late')));
    assert.deepEqual(dotnet('commit-file', storeRoot, file), { code: 4, out: 'conflict' });
    await assert.rejects(store.commitLock(lock(2, 'late')), LockConflictError);
  });

  test('a package .NET stored is found by Node at the same path, and the other way round', async () => {
    const from = source('P01-release-valid');
    assert.deepEqual(dotnet('store', storeRoot, from), { code: 0, out: `stored packages/${pluginId}/1.2.0/${digest}` });
    const store = new PluginStore(storeRoot);
    const stored = await store.store(from, skip);
    assert.equal(stored.lockPath, `packages/${pluginId}/1.2.0/${digest}`);
    assert.equal(store.directoryOf(entry('release', stored.lockPath)), stored.directory);
    assert.deepEqual(dotnet('store', storeRoot, from), { code: 0, out: `stored ${stored.lockPath}` });
  });

  test('a prune by one host keeps what the other placed and has not committed', async () => {
    const from = source('P01-release-valid');
    assert.equal(dotnet('store', storeRoot, from).code, 0);
    const store = new PluginStore(storeRoot);
    assert.equal(await store.prune(), 0);
    const placed = join(storeRoot, 'packages', pluginId, '1.2.0', digest);
    assert.ok(existsSync(placed));

    // Now the other way round: Node places the package.
    writable(storeRoot);
    rmSync(join(storeRoot, 'packages'), { recursive: true, force: true });
    const stored = await store.store(from, skip);
    assert.deepEqual(dotnet('prune', storeRoot), { code: 0, out: 'pruned 0' });
    assert.ok(existsSync(stored.directory));

    age(stored.directory, 2 * hourMs);
    assert.deepEqual(dotnet('prune', storeRoot), { code: 0, out: 'pruned 1' });
    assert.equal(existsSync(stored.directory), false);
  });

  test('a prune by .NET keeps a staging directory whose Node owner is alive', () => {
    const token = 'e'.repeat(32);
    const mine = staging(`${thisHost()}-${process.pid}-${token}`, 24 * hourMs);
    const dead = staging(`${thisHost()}-${deadPid()}-${token}`, 0);
    assert.deepEqual(dotnet('prune', storeRoot), { code: 0, out: 'pruned 0' });
    assert.ok(existsSync(mine));
    assert.equal(existsSync(dead), false);
  });
});
