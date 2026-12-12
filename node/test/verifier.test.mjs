// host/files and host/verifier: package verification (slice S10). The corpus cases and the shared vector
// are the ones the .NET suite runs.
import assert from 'node:assert/strict';
import { cpSync, linkSync, mkdirSync, mkdtempSync, renameSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { isReparsePoint, isReparsePointSync, PackageFileError, PackageFiles } from '../dist/host/files.js';
import { PackageOutcomes, PackageVerifier } from '../dist/host/verifier.js';
import { contractPath, readContract, readVectors } from './corpus.mjs';
import { makeReparsePoint, removeReparsePoints } from './fixtures/reparse-point.mjs';

const cases = readContract('fixtures', 'packages', 'cases.json').cases;
const caseOf = (id) => cases.find((c) => c.id === id);
const packagePath = (name) => contractPath('fixtures', 'packages', name);
const skip = { skipSignature: true };

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pluginkit-verifier-'));
});

afterEach(() => {
  removeReparsePoints();
  rmSync(root, { recursive: true, force: true });
});

function copyOf(name) {
  const target = join(root, name);
  cpSync(packagePath(name), target, { recursive: true });
  return target;
}

describe('the package corpus', () => {
  for (const c of cases) {
    test(c.id, async () => {
      const result = await PackageVerifier.verify(packagePath(c.package), { allowDevelopment: c.policy.allowDevelopment, skipSignature: true });
      assert.equal(result.outcome, c.expected, result.detail);
      if (c.contentDigest !== undefined) assert.equal(result.contentDigest, c.contentDigest);
    });
  }
});

describe('the shared verification vector', () => {
  for (const expected of readVectors('package-verification.json').cases) {
    test(expected.id, async () => {
      const c = caseOf(expected.id);
      const result = await PackageVerifier.verify(packagePath(c.package), { allowDevelopment: c.policy.allowDevelopment, skipSignature: true });
      assert.equal(result.outcome, expected.outcome);
      if (expected.detailPrefix !== undefined) assert.ok(result.detail?.startsWith(expected.detailPrefix), result.detail);
      else assert.equal(result.detail, expected.detail);
    });
  }
});

describe('a release package', () => {
  test('is accepted with its descriptor and the checks it skipped', async () => {
    const result = await PackageVerifier.verify(packagePath('P01-release-valid'), skip);
    assert.equal(result.outcome, PackageOutcomes.Verified);
    assert.equal(result.isAccepted, true);
    assert.deepEqual(result.skippedChecks, ['signature']);
    assert.equal(result.descriptor.pluginId, 'sample.report-tools');
  });

  test('fails closed without a signature verifier', async () => {
    const result = await PackageVerifier.verify(packagePath('P01-release-valid'), {});
    assert.equal(result.outcome, PackageOutcomes.SignatureInvalid);
    assert.equal(result.detail, 'no signature verifier is configured');
    assert.equal(result.isAccepted, false);
  });

  test('passes the verifier the descriptor bytes and the bundle path', async () => {
    const calls = [];
    const trusting = { verify: async (bytes, bundlePath) => (calls.push([bytes, bundlePath]), true) };
    const result = await PackageVerifier.verify(packagePath('P01-release-valid'), { signatureVerifier: trusting });
    assert.equal(result.outcome, PackageOutcomes.Verified);
    assert.deepEqual(result.skippedChecks, []);
    assert.equal(calls.length, 1);
    assert.deepEqual(Buffer.from(calls[0][0]), readFileSync(packagePath('P01-release-valid/plugin-package.json')));
    assert.equal(calls[0][1], packagePath('P01-release-valid/plugin-package.sigstore.json'));

    const refusing = { verify: async () => false };
    const refused = await PackageVerifier.verify(packagePath('P01-release-valid'), { signatureVerifier: refusing });
    assert.equal(refused.outcome, PackageOutcomes.SignatureInvalid);
    assert.equal(refused.detail, undefined);
  });

  test('with a hard-linked listed file is link-refused', async () => {
    const source = copyOf('P01-release-valid');
    const listed = join(source, 'bin', 'report-tools');
    const outside = join(root, 'outside');
    writeFileSync(outside, readFileSync(listed));
    unlinkSync(listed);
    linkSync(outside, listed);
    assert.equal(PackageVerifier.linkCount(listed), 2);

    const result = await PackageVerifier.verify(source, skip);
    assert.equal(result.outcome, PackageOutcomes.LinkRefused);
    assert.equal(result.detail, 'bin/report-tools is a hard link');
  });

  test('with a symbolic link is link-refused', async (t) => {
    const source = copyOf('P01-release-valid');
    const listed = join(source, 'bin', 'report-tools');
    const outside = join(root, 'outside');
    writeFileSync(outside, readFileSync(listed));
    unlinkSync(listed);
    try {
      symlinkSync(outside, listed, 'file');
    } catch (error) {
      if (error.code === 'EPERM') return t.skip('symbolic links need privilege here');
      throw error;
    }
    const result = await PackageVerifier.verify(source, skip);
    assert.equal(result.outcome, PackageOutcomes.LinkRefused);
  });

  // A junction on Windows (no privilege needed), a directory symbolic link elsewhere.
  test('with a linked directory is link-refused', async () => {
    const source = copyOf('P01-release-valid');
    const outside = join(root, 'outside-bin');
    renameSync(join(source, 'bin'), outside);
    symlinkSync(outside, join(source, 'bin'), 'junction');
    const result = await PackageVerifier.verify(source, skip);
    assert.equal(result.outcome, PackageOutcomes.LinkRefused);
    assert.equal(result.detail, 'bin is a link');
  });

  // Slice S19: every Windows reparse point is refused, as .NET refuses it, and not only links and junctions.
  for (const kind of ['file', 'directory']) {
    test(`with a ${kind} that is a reparse point is link-refused`, async (t) => {
      const source = copyOf('P01-release-valid');
      const skipped = makeReparsePoint(join(source, 'bin', 'placeholder'), kind);
      if (skipped !== undefined) return t.skip(skipped);
      const result = await PackageVerifier.verify(source, skip);
      assert.equal(result.outcome, PackageOutcomes.LinkRefused);
      assert.equal(result.detail, 'bin/placeholder is a link');
    });
  }
});

describe('a cancelled verification', () => {
  test('rejects with the signal\'s reason', async () => {
    for (const name of ['P01-release-valid', 'P02-development-valid']) {
      await assert.rejects(PackageVerifier.verify(packagePath(name), { allowDevelopment: true, skipSignature: true }, AbortSignal.abort()),
        { name: 'AbortError' }, name);
    }
  });
});

describe('isReparsePoint', () => {
  test('finds a reparse point by its parent\'s listing, however the name is spelled', async (t) => {
    writeFileSync(join(root, 'plain.txt'), 'x');
    const skipped = makeReparsePoint(join(root, 'Placeholder.txt'), 'file');
    if (skipped !== undefined) return t.skip(skipped);
    for (const name of ['Placeholder.txt', 'PLACEHOLDER.TXT', 'placeholder.txt. ']) {
      assert.equal(await isReparsePoint(join(root, name)), true, name);
      assert.equal(isReparsePointSync(join(root, name)), true, name);
    }
    for (const name of ['plain.txt', 'absent.txt', 'Placeholder']) {
      assert.equal(await isReparsePoint(join(root, name)), false, name);
      assert.equal(isReparsePointSync(join(root, name)), false, name);
    }
  });

  test('is false when the parent cannot be listed', async () => {
    assert.equal(await isReparsePoint(join(root, 'missing', 'x')), false);
    assert.equal(isReparsePointSync(join(root, 'missing', 'x')), false);
  });

  test('PackageFiles.read refuses a file that is a reparse point', async (t) => {
    const source = copyOf('P02-development-valid');
    const d = JSON.parse(readFileSync(join(source, 'plugin-package.json'), 'utf8'));
    const skipped = makeReparsePoint(join(source, 'placeholder.txt'), 'file');
    if (skipped !== undefined) return t.skip(skipped);
    await assert.rejects(PackageFiles.read(source, d, 'placeholder.txt', 1 << 20),
      (e) => e instanceof PackageFileError && e.message === 'placeholder.txt is missing or is a link');
  });
});

describe('PackageFiles', () => {
  const descriptor = () => JSON.parse(readFileSync(packagePath('P01-release-valid/plugin-package.json'), 'utf8'));

  test('resolveInside refuses rooted, drive and traversal paths', () => {
    for (const path of ['/etc/passwd', '\\x', 'C:x', 'a/../b', '..\\b']) {
      assert.throws(() => PackageFiles.resolveInside(root, path), PackageFileError, path);
    }
    assert.throws(() => PackageFiles.resolveInside(root, ''), TypeError);
    assert.equal(PackageFiles.resolveInside(root, 'a/b'), join(root, 'a', 'b'));
  });

  test('read returns a listed file and checks it against its entry', async () => {
    const bytes = await PackageFiles.read(packagePath('P01-release-valid'), descriptor(), 'plugin.json', 1 << 20);
    assert.deepEqual(Buffer.from(bytes), readFileSync(packagePath('P01-release-valid/plugin.json')));
  });

  test('read refuses an unlisted, oversized, changed or missing file', async () => {
    const source = copyOf('P01-release-valid');
    const d = descriptor();
    const refuse = (path, max, message) =>
      assert.rejects(PackageFiles.read(source, d, path, max), (e) => e instanceof PackageFileError && e.code === 'package-file' && e.message === message);

    await refuse('extra.txt', 1 << 20, 'extra.txt is not listed in the package descriptor');
    await refuse('plugin.json', 1, 'plugin.json is larger than 1 bytes');
    writeFileSync(join(source, 'plugin.json'), readFileSync(join(source, 'plugin.json')).fill(0x20));
    await refuse('plugin.json', 1 << 20, 'plugin.json no longer matches its descriptor entry');
    unlinkSync(join(source, 'plugin.json'));
    await refuse('plugin.json', 1 << 20, 'plugin.json is missing or is a link');
  });

  test('read refuses a file reached through a linked directory', async () => {
    const source = copyOf('P02-development-valid');
    const d = JSON.parse(readFileSync(join(source, 'plugin-package.json'), 'utf8'));
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    symlinkSync(outside, join(source, 'sub'), 'junction');
    await assert.rejects(PackageFiles.read(source, d, 'sub/secret.txt', 1 << 20),
      (e) => e instanceof PackageFileError && e.message === 'sub/secret.txt resolves outside the package');
    assert.equal(Buffer.from(await PackageFiles.read(source, d, 'bin/report-tools', 1 << 20)).length > 0, true);
  });
});
