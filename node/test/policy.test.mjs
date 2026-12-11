// host/policy (slice S11). The shared vector is the one the .NET suite runs, so a refusal order or reason
// that drifts between the hosts fails on one side.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CapabilityNames, DenyAllPolicy, GrantPolicy } from '../dist/host/policy.js';
import { readVectors } from './corpus.mjs';

const vectors = readVectors('plugin-policy.json');
const extension = {
  schemaVersion: '1.0.0', pluginId: 'sample.plugin', pluginVersion: '1.0.0',
  requires: { hostId: 'sample', hostApi: '>=1.0.0', pluginContractProfile: '1.0.0' }, dependencies: [], contributions: [],
};

function request(c) {
  const manifest = { ...vectors.manifest, ...(c.capabilities ? { capabilities: c.capabilities } : {}), ...(c.secrets ? { secrets: c.secrets } : {}) };
  return { manifest, extension, contentDigest: vectors.contentDigest, mode: c.mode ?? 'release', skippedChecks: [] };
}

describe('GrantPolicy', () => {
  for (const c of vectors.cases) {
    test(`${c.id}: ${c.description}`, () => {
      const decision = new GrantPolicy(c.grants).evaluate(request(c));
      assert.equal(decision.allowed, c.expected.allowed);
      assert.equal(decision.reason, c.expected.reason);
      assert.deepEqual(decision.grantedCapabilities, c.expected.grantedCapabilities ?? []);
      assert.deepEqual(decision.grantedSecrets, c.expected.grantedSecrets ?? []);
      assert.ok(Object.isFrozen(decision));
    });
  }

  test('a grant keyed by an inherited member name is not a grant', () => {
    const c = { grants: {} };
    const decision = new GrantPolicy(c.grants).evaluate({ ...request(c), manifest: { ...vectors.manifest, id: 'constructor' } });
    assert.equal(decision.reason, 'policy-denied: constructor has no grant');
  });

  test('later changes to the grants given do not change the policy', () => {
    const grants = { 'sample.plugin': { devices: ['camera'] } };
    const policy = new GrantPolicy(grants);
    grants['sample.plugin'].devices.push('gpu');
    grants['sample.plugin'].network = true;
    const c = { capabilities: { devices: ['gpu'] } };
    assert.equal(policy.evaluate(request(c)).reason, 'capability-not-granted: device:gpu');
    assert.equal(policy.evaluate(request({ capabilities: { network: { required: true } } })).reason, 'capability-not-granted: network');
    delete grants['sample.plugin'];
    assert.equal(policy.evaluate(request({})).allowed, true);
  });
});

describe('DenyAllPolicy', () => {
  test('denies every plugin with a reason', () => {
    const decision = new DenyAllPolicy().evaluate(request({}));
    assert.deepEqual({ ...decision }, {
      allowed: false, reason: 'policy-denied: no policy grants any plugin', grantedCapabilities: [], grantedSecrets: [],
    });
  });
});

describe('CapabilityNames', () => {
  vectors.capabilityNames.forEach((c, i) => {
    test(`case ${i} spells the capabilities as the .NET host does`, () => {
      assert.deepEqual(CapabilityNames.of(c.capabilities), c.names);
    });
  });

  test('a manifest without capabilities asks for none', () => {
    assert.deepEqual(CapabilityNames.of(undefined), []);
  });

  test('the constant spellings', () => {
    assert.deepEqual(
      [CapabilityNames.Network, CapabilityNames.ProcessExecution, CapabilityNames.DockerAccess, CapabilityNames.ElevatedPrivileges],
      ['network', 'process-execution', 'docker-access', 'elevated-privileges'],
    );
  });
});
