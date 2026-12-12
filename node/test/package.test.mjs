import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { PackageBuilder, PackageModes, parseStrictJson, validateContract } from '../dist/index.js';
import { readVectors, repoRoot } from './corpus.mjs';
import { makeReparsePoint, removeReparsePoints } from './fixtures/reparse-point.mjs';

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pluginkit-package-'));
});

afterEach(() => {
  removeReparsePoints();
  rmSync(root, { recursive: true, force: true });
});

const sha256 = (content) => createHash('sha256').update(content).digest('hex');

function writeFiles(directory, files) {
  for (const [path, text] of Object.entries(files)) {
    const full = join(directory, ...path.split('/'));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
}

const vectors = readVectors('package-descriptors.json');

for (const vector of vectors.cases) {
  test(`shared vector: ${vector.name}`, async () => {
    writeFiles(root, vector.files);
    const options = {
      ...('mode' in vector ? { mode: vector.mode } : {}),
      ...('manifestPath' in vector ? { manifestPath: vector.manifestPath } : {}),
      ...('extensionPath' in vector ? { extensionPath: vector.extensionPath } : {}),
    };
    const descriptor = await PackageBuilder.writeDescriptor(root, options);
    assert.equal(readFileSync(join(root, PackageBuilder.fileName), 'utf8'), vector.descriptor);
    assert.deepEqual(descriptor, JSON.parse(vector.descriptor));
    assert.ok(Object.isFrozen(descriptor) && Object.isFrozen(descriptor.files) && Object.isFrozen(descriptor.files[0]));
    assert.ok(!readdirSync(root).some((name) => name.endsWith('.tmp')), 'no temporary file is left behind');
  });
}

for (const vector of vectors.refused) {
  test(`shared vector refused: ${vector.name}`, async () => {
    writeFiles(root, vector.files);
    writeFileSync(join(root, PackageBuilder.fileName), 'stale\n');
    await assert.rejects(PackageBuilder.writeDescriptor(root));
    assert.equal(readFileSync(join(root, PackageBuilder.fileName), 'utf8'), 'stale\n', 'a refusal leaves the old descriptor alone');
    assert.ok(!readdirSync(root).some((name) => name.endsWith('.tmp')));
  });
}

// Mirrors AuthoringTests.Package_builder_lists_every_file_sorted_with_hashes, over the fixture plugin's files.
test('the package builder lists every file sorted with hashes', async () => {
  const fixture = join(repoRoot, 'tests', 'SubZeroDev.PluginKit.FixturePlugin');
  for (const name of ['plugin.json', 'extension.json', 'schemas', 'data']) {
    cpSync(join(fixture, name), join(root, name), { recursive: true });
  }

  const descriptor = await PackageBuilder.writeDescriptor(root);
  const paths = descriptor.files.map((f) => f.path);
  assert.deepEqual(paths, [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.ok(paths.includes('schemas/any.schema.json'));
  assert.ok(!paths.includes(PackageBuilder.fileName));
  for (const file of descriptor.files) {
    const bytes = readFileSync(join(root, ...file.path.split('/')));
    assert.equal(file.size, bytes.length, file.path);
    assert.equal(file.sha256, sha256(bytes), file.path);
  }

  const text = readFileSync(join(root, PackageBuilder.fileName), 'utf8');
  assert.ok(!text.includes('\r'));
  assert.ok(text.endsWith('}\n'));
  assert.ok(validateContract('package-descriptor', parseStrictJson(text)).valid);
  assert.equal(descriptor.pluginId, 'fixture.tools');
  assert.equal(descriptor.mode, PackageModes.release);
  assert.equal(descriptor.extension, 'extension.json');
});

test('a rerun replaces the descriptor and still leaves out the signature', async () => {
  writeFiles(root, { 'plugin.json': manifest('rerun.plugin', '1.0.0'), 'a.txt': 'a' });
  await PackageBuilder.writeDescriptor(root);
  writeFileSync(join(root, PackageBuilder.signatureFileName), '{}\n');
  writeFileSync(join(root, 'b.txt'), 'b');
  const descriptor = await PackageBuilder.writeDescriptor(root, { mode: PackageModes.development });
  assert.deepEqual(descriptor.files.map((f) => f.path), ['a.txt', 'b.txt', 'plugin.json']);
  assert.equal(JSON.parse(readFileSync(join(root, PackageBuilder.fileName), 'utf8')).mode, 'development');
});

test('a manifest path with backslashes is written with slashes', { skip: process.platform !== 'win32' && 'a backslash is a file name character here' }, async () => {
  writeFiles(root, { 'meta/plugin.json': manifest('slash.plugin', '1.0.0') });
  const descriptor = await PackageBuilder.writeDescriptor(root, { manifestPath: 'meta\\plugin.json', extensionPath: 'meta\\extension.json' });
  assert.equal(descriptor.manifest, 'meta/plugin.json');
  assert.equal(descriptor.extension, 'meta/extension.json');
});

test('a missing manifest is refused', async () => {
  await assert.rejects(PackageBuilder.writeDescriptor(root), { code: 'ENOENT' });
});

for (const [name, text] of [['not JSON', '{'], ['an array', '[]'], ['without a version', JSON.stringify({ id: 'x.y' })], ['with a numeric licence', manifest('x.y', '1.0.0').replace('"MIT"', '1')]]) {
  test(`a manifest that is ${name} is refused`, async () => {
    writeFiles(root, { 'plugin.json': text });
    await assert.rejects(PackageBuilder.writeDescriptor(root));
    assert.ok(!existsSync(join(root, PackageBuilder.fileName)));
  });
}

test('a linked file is refused', async (t) => {
  writeFiles(root, { 'plugin.json': manifest('link.plugin', '1.0.0'), 'target.txt': 'x' });
  try {
    symlinkSync(join(root, 'target.txt'), join(root, 'link.txt'));
  } catch {
    t.skip('this account cannot create symbolic links');
    return;
  }
  await assert.rejects(PackageBuilder.writeDescriptor(root), /link\.txt is a link/);
});

// A reparse point that is not a link (a cloud placeholder, say) is refused as the .NET builder refuses it
// (slice S19).
test('a Windows reparse point is refused as a link', async (t) => {
  writeFiles(root, { 'plugin.json': manifest('reparse.plugin', '1.0.0') });
  const skipped = makeReparsePoint(join(root, 'placeholder.txt'), 'file');
  if (skipped !== undefined) return t.skip(skipped);
  await assert.rejects(PackageBuilder.writeDescriptor(root), /placeholder\.txt is a link/);
  assert.ok(!existsSync(join(root, PackageBuilder.fileName)));
});

test('a linked directory is refused', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'pluginkit-outside-'));
  try {
    writeFileSync(join(outside, 'secret.txt'), 'x');
    writeFiles(root, { 'plugin.json': manifest('junction.plugin', '1.0.0') });
    mkdirSync(join(root, 'lib'));
    // A junction needs no privilege on Windows; elsewhere the type is ignored and this is a symbolic link.
    symlinkSync(outside, join(root, 'lib', 'linked'), 'junction');
    await assert.rejects(PackageBuilder.writeDescriptor(root), /lib\/linked is a link/);
    assert.ok(!existsSync(join(root, PackageBuilder.fileName)));
  } finally {
    removeLink(join(root, 'lib', 'linked'));
    rmSync(outside, { recursive: true, force: true });
  }
});

test('a linked directory is refused even when it is empty', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'pluginkit-empty-'));
  try {
    writeFiles(root, { 'plugin.json': manifest('empty.link', '1.0.0') });
    symlinkSync(outside, join(root, 'empty'), 'junction');
    await assert.rejects(PackageBuilder.writeDescriptor(root), /empty is a link/);
  } finally {
    removeLink(join(root, 'empty'));
    rmSync(outside, { recursive: true, force: true });
  }
});

test('an aborted signal stops the build', async () => {
  writeFiles(root, { 'plugin.json': manifest('abort.plugin', '1.0.0') });
  await assert.rejects(PackageBuilder.writeDescriptor(root, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

// Deletes a link to a directory, never what it points at. Newer Node rejects rmSync on one (EISDIR) even
// without recursion; Windows removes a junction as a directory.
function removeLink(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    if (error.code !== 'EISDIR' && error.code !== 'EPERM') throw error;
    rmdirSync(path);
  }
}

function manifest(id, version) {
  return JSON.stringify({ schemaVersion: '1.0.0', id, name: 'Test', version, description: 'A test plugin.', license: 'MIT', commands: [] });
}
