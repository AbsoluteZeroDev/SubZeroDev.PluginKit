import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  canonicalSha256Hex, canonicalize, canonicalizeToUtf8, formatCanonicalNumber, formatTimestamp,
  parseStrictJson, tryParseStrictJson,
} from '../dist/index.js';
import { readVectors } from './corpus.mjs';

for (const c of readVectors('strict-json.json').cases) {
  test(`strict parse: ${c.name}`, () => {
    if (c.valid) {
      assert.doesNotThrow(() => parseStrictJson(c.text));
      assert.notEqual(tryParseStrictJson(c.text), undefined);
      assert.deepEqual(parseStrictJson(c.text), JSON.parse(c.text));
    } else {
      assert.throws(() => parseStrictJson(c.text), SyntaxError);
      assert.equal(tryParseStrictJson(c.text), undefined);
    }
  });
}

for (const c of readVectors('canonical-json.json').cases) {
  test(`canonical: ${c.name}`, () => {
    const value = parseStrictJson(c.input);
    if (c.error) {
      assert.throws(() => canonicalize(value), RangeError);
    } else {
      assert.equal(canonicalize(value), c.output);
      assert.deepEqual(Buffer.from(canonicalizeToUtf8(value)), Buffer.from(c.output, 'utf8'));
      assert.equal(canonicalSha256Hex(value), createHash('sha256').update(c.output, 'utf8').digest('hex'));
    }
  });
}

for (const c of readVectors('timestamps.json').cases) {
  test(`timestamp: ${c.input}`, () => {
    assert.equal(formatTimestamp(new Date(c.input)), c.output);
  });
}

test('strict parse reads UTF-8 bytes and refuses malformed UTF-8 and a byte order mark', () => {
  assert.deepEqual(parseStrictJson(Buffer.from('{"é":"😀"}', 'utf8')), { 'é': '😀' });
  assert.throws(() => parseStrictJson(Uint8Array.of(0x22, 0xc3, 0x28, 0x22)), SyntaxError);
  assert.throws(() => parseStrictJson(Uint8Array.of(0xef, 0xbb, 0xbf, 0x7b, 0x7d)), SyntaxError);
});

test('a member named __proto__ stays data', () => {
  const value = parseStrictJson('{"__proto__":{"polluted":true}}');
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.deepEqual(Object.keys(value), ['__proto__']);
  assert.equal({}.polluted, undefined);
  assert.equal(canonicalize(value), '{"__proto__":{"polluted":true}}');
});

test('a duplicate is reported at its offset', () => {
  assert.throws(() => parseStrictJson('{"a":1,"a":2}'), /Duplicate member 'a' at offset 7/);
});

test('canonical form of values built in code', () => {
  assert.equal(canonicalize({ b: undefined, a: [1, 'x'], c: Object.assign(Object.create(null), { z: 1 }) }), '{"a":[1,"x"],"c":{"z":1}}');
  assert.equal(canonicalize('\ud800'), '"\\ud800"', 'a lone surrogate is escaped');
  assert.throws(() => canonicalize([undefined]), TypeError);
  assert.throws(() => canonicalize(new Date(0)), TypeError);
  assert.throws(() => canonicalize(1n), TypeError);
  assert.throws(() => canonicalize(Number.NaN), RangeError);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalize(cyclic), TypeError);
  const shared = { x: 1 };
  assert.equal(canonicalize([shared, shared]), '[{"x":1},{"x":1}]', 'a repeated value is not a cycle');
});

test('canonical numbers follow ECMAScript', () => {
  for (const [value, expected] of [[0, '0'], [-0, '0'], [1e21, '1e+21'], [1e20, '100000000000000000000'], [0.000001, '0.000001'], [1e-7, '1e-7'], [123.456, '123.456'], [5e-324, '5e-324']]) {
    assert.equal(formatCanonicalNumber(value), expected);
  }
  assert.throws(() => formatCanonicalNumber(Infinity), RangeError);
});

test('timestamps outside 0001 to 9999 and invalid dates are refused', () => {
  assert.throws(() => formatTimestamp(new Date(Number.NaN)), RangeError);
  assert.throws(() => formatTimestamp(new Date('+010000-01-01T00:00:00Z')), RangeError);
  assert.throws(() => formatTimestamp(new Date('0000-12-31T23:59:59Z')), RangeError);
});
