import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { ArtifactWriter } from '../dist/index.js';
import { makeReparsePoint, removeReparsePoints } from './fixtures/reparse-point.mjs';

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pluginkit-artifacts-'));
});

afterEach(() => {
  removeReparsePoints();
  rmSync(root, { recursive: true, force: true });
});

const sha256 = (content) => createHash('sha256').update(content).digest('hex');

test('write records the relative path, size and SHA-256 and leaves no temporary file', async () => {
  const writer = new ArtifactWriter(join(root, 'out'));
  const content = new TextEncoder().encode('hello');
  const reference = await writer.write('greeting', 'nested/dir/hello.bin', content, { mediaType: 'application/octet-stream' });
  assert.deepEqual(reference, { name: 'greeting', path: 'nested/dir/hello.bin', bytes: 5, sha256: sha256('hello'), mediaType: 'application/octet-stream' });
  assert.equal(readFileSync(join(root, 'out', 'nested', 'dir', 'hello.bin'), 'utf8'), 'hello');
  assert.deepEqual(readdirSync(join(root, 'out', 'nested', 'dir')), ['hello.bin']);
});

test('write replaces an existing file', async () => {
  const writer = new ArtifactWriter(root);
  await writer.write('a', 'a.txt', new TextEncoder().encode('one'));
  const reference = await writer.write('a', 'a.txt', new TextEncoder().encode('two!'));
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'two!');
  assert.equal(reference.bytes, 4);
  assert.equal(writer.written.length, 1);
});

test('writeText normalizes to LF with one trailing newline', async () => {
  const writer = new ArtifactWriter(root);
  const reference = await writer.writeText('notes', 'notes.txt', 'a\r\nb\n\n\n');
  assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), 'a\nb\n');
  assert.equal(reference.mediaType, 'text/plain');
  assert.equal(reference.sha256, sha256('a\nb\n'));
});

test('writeJson writes canonical JSON with a trailing newline', async () => {
  const writer = new ArtifactWriter(root);
  const reference = await writer.writeJson('data', 'data.json', { b: 1, a: [true, null] });
  assert.equal(readFileSync(join(root, 'data.json'), 'utf8'), '{"a":[true,null],"b":1}\n');
  assert.equal(reference.mediaType, 'application/json');
});

test('the media type defaults to the declared artifact', async () => {
  const writer = new ArtifactWriter(root, {
    id: 'report', description: 'Report.', idempotency: 'idempotent',
    artifacts: [{ name: 'report', path: 'report.md', mediaType: 'text/markdown' }],
  });
  const declared = await writer.write('report', 'report.md', new Uint8Array([35]));
  const undeclared = await writer.write('other', 'other.bin', new Uint8Array([1]));
  assert.equal(declared.mediaType, 'text/markdown');
  assert.equal('mediaType' in undeclared, false);
});

test('written lists the artifacts in name order', async () => {
  const writer = new ArtifactWriter(root);
  for (const name of ['b', 'a', 'c']) {
    await writer.write(name, `${name}.txt`, new Uint8Array());
  }
  assert.deepEqual(writer.written.map((r) => r.name), ['a', 'b', 'c']);
});

test('register hashes a file already in the output directory', async () => {
  writeFileSync(join(root, 'made.txt'), 'made by hand');
  const writer = new ArtifactWriter(root);
  const reference = await writer.register('made', 'made.txt', { mediaType: 'text/plain' });
  assert.deepEqual(reference, { name: 'made', path: 'made.txt', bytes: 12, sha256: sha256('made by hand'), mediaType: 'text/plain' });
});

test('register refuses a missing file and a directory', async () => {
  mkdirSync(join(root, 'dir'));
  const writer = new ArtifactWriter(root);
  await assert.rejects(writer.register('x', 'missing.txt'), /artifact missing.txt is not a regular file in the output directory/);
  await assert.rejects(writer.register('x', 'dir'), /is not a regular file/);
});

test('register refuses a link', async (t) => {
  writeFileSync(join(root, 'target.txt'), 'x');
  try {
    symlinkSync(join(root, 'target.txt'), join(root, 'link.txt'));
  } catch {
    t.skip('this account cannot create symbolic links');
    return;
  }
  await assert.rejects(new ArtifactWriter(root).register('x', 'link.txt'), /is not a regular file/);
});

test('register refuses a Windows reparse point', async (t) => {
  const skip = makeReparsePoint(join(root, 'placeholder.txt'), 'file');
  if (skip) {
    t.skip(skip);
    return;
  }
  const writer = new ArtifactWriter(root);
  await assert.rejects(writer.register('x', 'placeholder.txt'), /artifact placeholder.txt is not a regular file/);
  assert.deepEqual(writer.written, []);
});

for (const path of ['../escape.txt', '/abs.txt', '\\abs.txt', 'a/../../b.txt', 'a\\..\\b.txt', 'C:/x.txt', 'C:x.txt', './x.txt', 'a/./b.txt', '', ' ']) {
  test(`the path "${path}" is refused`, async () => {
    const writer = new ArtifactWriter(join(root, 'out'));
    await assert.rejects(writer.writeText('x', path, 'nope'), RangeError);
    assert.deepEqual(readdirSync(root), []);
  });
}

test('a blank name is refused', async () => {
  await assert.rejects(new ArtifactWriter(root).writeText(' ', 'a.txt', 'x'), /an artifact name is required/);
});
