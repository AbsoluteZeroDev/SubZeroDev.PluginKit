// host/resolver (slice S11): the contract's resolution corpus, as the .NET ResolutionConformanceTests run it,
// and the shared vector, which pins activation order and cases the corpus leaves out.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { PluginResolver, ResolutionStates, resolutionCandidate } from '../dist/host/resolver.js';
import { readContract, readVectors } from './corpus.mjs';

const corpus = readContract('fixtures', 'resolution', 'cases.json').cases;
const vectors = readVectors('resolution.json');

function candidate(element) {
  const { commands, ...descriptor } = element;
  return resolutionCandidate({ schemaVersion: '1.0.0', ...descriptor }, commands);
}

function check(c) {
  const result = PluginResolver.resolve(c.host, c.candidates.map(candidate), c.lock ?? {});
  const actual = result.byIdentity;
  assert.deepEqual([...actual.keys()].sort(), Object.keys(c.expected).sort());
  for (const [identity, e] of Object.entries(c.expected)) {
    const outcome = actual.get(identity);
    assert.equal(outcome.state, e.state, identity);
    assert.equal(outcome.reason, e.reason, identity);
    assert.deepEqual(outcome.disabledContributions, e.disabledContributions ?? [], identity);
  }

  const order = result.activationOrder.map((x) => x.identity);
  assert.equal(order.length, [...actual.values()].filter((o) => o.state === ResolutionStates.Resolved).length);
  for (const resolved of result.activationOrder) {
    for (const dependency of (resolved.descriptor.dependencies ?? []).filter((d) => d.optional !== true)) {
      const position = result.activationOrder.findIndex((x) => x.descriptor.pluginId === dependency.id);
      assert.ok(position < 0 || position < order.indexOf(resolved.identity), `${resolved.identity} activates after ${dependency.id}`);
    }
  }
  return order;
}

describe('resolution corpus', () => {
  for (const c of corpus) {
    test(`${c.id}: ${c.description}`, () => {
      assert.deepEqual(check(c), vectors.activationOrder[c.id]);
    });
  }

  test('the vector names every corpus case', () => {
    assert.deepEqual(Object.keys(vectors.activationOrder).sort(), corpus.map((c) => c.id).sort());
  });
});

describe('shared resolution cases', () => {
  for (const c of vectors.cases) {
    test(`${c.id}: ${c.description}`, () => {
      assert.deepEqual(check(c), c.activationOrder);
    });
  }
});

describe('PluginResolver', () => {
  const r01 = corpus.find((c) => c.id.startsWith('R01'));

  test('a chain of 20,000 plugins resolves, dependencies first', () => {
    // Listed last-first, so the order starts at the far end of the chain and walks all of it.
    const count = 20_000;
    const id = (i) => `p${String(i).padStart(5, '0')}`;
    const host = { hostId: 'chain', hostApi: '1.0.0', profile: '1.0.0', allowPrerelease: false, points: [] };
    const candidates = [];
    for (let i = count - 1; i >= 0; i--) {
      candidates.push(resolutionCandidate({
        schemaVersion: '1.0.0',
        pluginId: id(i),
        pluginVersion: '1.0.0',
        requires: { hostId: 'chain', hostApi: '>=1.0.0', pluginContractProfile: '1.0.0' },
        dependencies: i === 0 ? [] : [{ id: id(i - 1), range: '>=1.0.0' }],
        contributions: [],
      }, []));
    }

    const result = PluginResolver.resolve(host, candidates);
    assert.equal(result.outcomes.filter((o) => o.state === ResolutionStates.Resolved).length, count);
    const order = result.activationOrder.map((c) => c.descriptor.pluginId);
    assert.deepEqual(order, Array.from({ length: count }, (_, i) => id(i)));
  });

  test('a result is frozen, and an outcome without disabled contributions has an empty list', () => {
    const result = PluginResolver.resolve(r01.host, r01.candidates.map(candidate));
    assert.ok(Object.isFrozen(result.outcomes) && Object.isFrozen(result.activationOrder));
    const [outcome] = result.outcomes;
    assert.ok(Object.isFrozen(outcome));
    assert.deepEqual(outcome.disabledContributions, []);
  });

  test('byIdentity reads like a map and cannot be changed', () => {
    const result = PluginResolver.resolve(r01.host, r01.candidates.map(candidate));
    const map = result.byIdentity;
    assert.equal(map.size, 1);
    assert.equal(map.get('a@1.0.0'), result.outcomes[0]);
    assert.ok(map.has('a@1.0.0'));
    assert.deepEqual([...map.keys()], ['a@1.0.0']);
    assert.deepEqual([...map].map(([k]) => k), ['a@1.0.0']);
    assert.equal(map.set, undefined);
    assert.equal(map.delete, undefined);
    assert.equal(map.clear, undefined);
    assert.ok(Object.isFrozen(map));
  });

  test('a lock entry inherited from the prototype is not a lock', () => {
    const r08 = corpus.find((c) => c.id.startsWith('R08'));
    const locked = Object.create({ a: '1.0.0' });
    const result = PluginResolver.resolve(r08.host, r08.candidates.map(candidate), locked);
    assert.deepEqual(result.activationOrder.map((x) => x.identity), ['a@1.2.0']);
  });

  test('an identity is the plugin ID and version', () => {
    assert.equal(candidate(r01.candidates[0]).identity, 'a@1.0.0');
  });

  test('isDescriptorConsistent refuses a command contribution naming an undeclared command', () => {
    const element = r01.candidates[0];
    const { commands, ...descriptor } = element;
    assert.equal(PluginResolver.isDescriptorConsistent({ schemaVersion: '1.0.0', ...descriptor }, commands), true);
    assert.equal(PluginResolver.isDescriptorConsistent({ schemaVersion: '1.0.0', ...descriptor }, []), false);
  });
});
