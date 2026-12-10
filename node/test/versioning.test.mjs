import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PluginVersion, VersionRange, compareVersions, validateContract } from '../dist/index.js';
import { readContract, readVectors } from './corpus.mjs';

const corpus = readContract('fixtures', 'semver-range', 'cases.json');
const vectors = readVectors('versions.json');

for (const c of corpus.matches) {
  test(`range: ${c.range} ∋ ${c.version} (prerelease ${c.allowPrerelease})`, () => {
    const range = VersionRange.parse(c.range);
    assert.equal(range.isSatisfiedBy(PluginVersion.parse(c.version), c.allowPrerelease), c.expected);
  });
}

for (const text of corpus.invalidRanges) {
  test(`range refused by parser and schema: ${JSON.stringify(text)}`, () => {
    assert.equal(VersionRange.tryParse(text), undefined);
    assert.throws(() => VersionRange.parse(text), SyntaxError);
    const descriptor = {
      schemaVersion: '1.0.0', pluginId: 'a', pluginVersion: '1.0.0',
      requires: { hostId: 'h', hostApi: text, pluginContractProfile: '1.0.0' },
      dependencies: [],
      contributions: [{ id: 'c', point: 'h.p', pointApi: '1.0.0', kind: 'command', command: 'c' }],
    };
    assert.equal(validateContract('extension-descriptor', descriptor).valid, false);
  });
}

test('corpus precedence is strictly ascending', () => {
  const order = corpus.precedence.map((v) => PluginVersion.parse(v));
  assert.ok(order.length > 1);
  for (let i = 1; i < order.length; i++) {
    assert.equal(compareVersions(order[i - 1], order[i]), -1, `${order[i - 1]} < ${order[i]}`);
    assert.equal(order[i].compareTo(order[i - 1]), 1, `${order[i]} > ${order[i - 1]}`);
  }
});

test('vector precedence is strictly ascending', () => {
  const order = vectors.ascending.map((v) => PluginVersion.parse(v));
  for (let i = 1; i < order.length; i++) {
    assert.equal(compareVersions(order[i - 1], order[i]), -1, `${order[i - 1]} < ${order[i]}`);
  }
});

for (const text of vectors.valid) {
  test(`version accepted: ${JSON.stringify(text)}`, () => {
    const version = PluginVersion.parse(text);
    assert.equal(version.text, text);
    assert.equal(version.toString(), text);
  });
}

for (const text of vectors.invalid) {
  test(`version refused: ${JSON.stringify(text)}`, () => {
    assert.equal(PluginVersion.tryParse(text), undefined);
    assert.throws(() => PluginVersion.parse(text), SyntaxError);
  });
}

for (const [left, right] of vectors.equalPrecedence) {
  test(`build metadata ignored: ${left} = ${right}`, () => {
    assert.ok(PluginVersion.parse(left).equals(PluginVersion.parse(right)));
    assert.equal(compareVersions(PluginVersion.parse(left), PluginVersion.parse(right)), 0);
  });
}

for (const { text, expected } of vectors.release) {
  test(`release version: ${JSON.stringify(text)} is ${expected}`, () => {
    assert.equal(PluginVersion.isReleaseVersion(text), expected);
  });
}

test('parts are exposed as bigints and frozen', () => {
  const version = PluginVersion.parse('18446744073709551616.2.3-rc.1+build.7');
  assert.equal(version.major, 18446744073709551616n);
  assert.equal(version.minor, 2n);
  assert.equal(version.patch, 3n);
  assert.deepEqual(version.prerelease, ['rc', '1']);
  assert.equal(version.build, 'build.7');
  assert.ok(version.isPrerelease);
  assert.ok(Object.isFrozen(version) && Object.isFrozen(version.prerelease));
});

test('a range keeps its comparators and refuses non-strings', () => {
  const range = VersionRange.parse('>=1.2.0 <2.0.0');
  assert.deepEqual(range.comparators.map((c) => [c.operator, c.version.text]), [['>=', '1.2.0'], ['<', '2.0.0']]);
  assert.equal(VersionRange.tryParse(undefined), undefined);
  assert.equal(VersionRange.tryParse(1), undefined);
  assert.equal(range.isSatisfiedBy(PluginVersion.parse('1.5.0-rc.1')), false, 'prerelease refused by default');
});
