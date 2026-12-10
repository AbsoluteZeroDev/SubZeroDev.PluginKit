import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  SchemaSet, canonicalize, contractSchema, contractSchemaId, contractSchemaNames, createContractSchemaSet,
  isDateTime, parseStrictJson, validateContract,
} from '../dist/index.js';
import { contractPath, readContract, readVectors } from './corpus.mjs';

test('all five contract schemas compile', () => {
  const set = createContractSchemaSet();
  for (const name of contractSchemaNames) {
    assert.ok(set.has(contractSchemaId(name)), name);
    assert.doesNotThrow(() => set.validate(contractSchemaId(name), {}));
  }
});

for (const name of contractSchemaNames) {
  test(`embedded schema matches the pinned contract: ${name}`, () => {
    const file = parseStrictJson(readFileSync(contractPath('schemas', `${name}.schema.json`)));
    assert.equal(canonicalize(contractSchema(name)), canonicalize(file));
    assert.equal(contractSchema(name).$id, contractSchemaId(name));
  });
}

const fixtureRoot = contractPath('fixtures', 'schemas');
for (const name of readdirSync(fixtureRoot).sort()) {
  for (const expectation of ['valid', 'invalid']) {
    const directory = join(fixtureRoot, name, expectation);
    if (!existsSync(directory)) continue;
    for (const file of readdirSync(directory).filter((f) => f.endsWith('.json')).sort()) {
      test(`schema fixture: ${name}/${expectation}/${file}`, () => {
        const result = validateContract(name, readContract('fixtures', 'schemas', name, expectation, file));
        assert.equal(result.valid, expectation === 'valid', result.errors.join('; '));
        assert.equal(result.errors.length === 0, result.valid);
      });
    }
  }
}

for (const c of readVectors('date-time.json').cases) {
  test(`date-time: ${JSON.stringify(c.text)} is ${c.valid}`, () => {
    assert.equal(isDateTime(c.text), c.valid);
  });
}

test('date-time is enforced through the schemas', () => {
  const set = new SchemaSet().add({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'urn:test:stamp',
    type: 'string',
    format: 'date-time',
  });
  assert.equal(set.validate('urn:test:stamp', '2016-12-31T23:59:60Z').valid, true);
  assert.equal(set.validate('urn:test:stamp', '2026-12-10T12:00:60Z').valid, false);
});

test('a plugin schema can reference the contract schemas', () => {
  const set = createContractSchemaSet().add({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'urn:test:wrapper',
    type: 'object',
    properties: { descriptor: { $ref: contractSchemaId('extension-descriptor') } },
    required: ['descriptor'],
  });
  const result = set.validate('urn:test:wrapper', { descriptor: { pluginId: 'a' } });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.startsWith('/descriptor')), result.errors.join('; '));
});

test('strict mode refuses unknown keywords, unknown formats and missing ids', () => {
  assert.throws(() => new SchemaSet().add({ $id: 'urn:test:a', type: 'string', colour: 'red' }).validate('urn:test:a', 'x'), /unknown keyword/);
  assert.throws(() => new SchemaSet().add({ $id: 'urn:test:b', type: 'string', format: 'email' }).validate('urn:test:b', 'x'));
  assert.throws(() => new SchemaSet().add({ type: 'string' }), TypeError);
  assert.throws(() => new SchemaSet().validate('urn:test:missing', 1), RangeError);
  assert.throws(() => contractSchemaId('nope'), RangeError);
});

test('contract schema copies are independent', () => {
  const copy = contractSchema('plugin-manifest');
  copy.$id = 'changed';
  assert.equal(contractSchema('plugin-manifest').$id, contractSchemaId('plugin-manifest'));
});
