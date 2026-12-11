// Policy: whether a verified plugin may be enabled and what it is granted (design/20-contract.md, Policy and
// resolution). Counterpart of the .NET IPluginPolicy, DenyAllPolicy, GrantPolicy and CapabilityNames: the same
// checks in the same order, and the same reason strings. Capabilities are a consent gate, not a sandbox.
import type { JsonValue } from '../json.js';
import type { PluginManifest } from '../model.js';
import { PackageModes, type PackageMode } from '../package.js';
import type { ExtensionDescriptor } from './model.js';

/** What a policy is asked to decide: one verified plugin, before it is enabled. */
export interface PluginPolicyRequest {
  /** The verified manifest. */
  readonly manifest: PluginManifest;
  /** The verified extension descriptor. */
  readonly extension: ExtensionDescriptor;
  /** SHA-256 of the package descriptor's canonical JSON. */
  readonly contentDigest: string;
  readonly mode: PackageMode;
  /** Checks the verifier skipped, as the development trust level requires them to be recorded. */
  readonly skippedChecks: readonly string[];
}

/** A policy's answer. A denial always carries a reason. */
export interface PolicyDecision {
  readonly allowed: boolean;
  /** Why it was denied, as a short code with detail after a colon. */
  readonly reason?: string;
  /** The capabilities granted, which a host records in its lock. */
  readonly grantedCapabilities: readonly string[];
  /** The secret IDs the host may hand to the plugin, never their values. */
  readonly grantedSecrets: readonly string[];
}

/** Decides whether a verified plugin may be enabled. A host asks once per plugin per activation. */
export interface PluginPolicy {
  evaluate(request: PluginPolicyRequest): PolicyDecision;
}

const none: readonly string[] = Object.freeze([]);

function deny(reason: string): PolicyDecision {
  return Object.freeze({ allowed: false, reason, grantedCapabilities: none, grantedSecrets: none });
}

/** The default: nothing is enabled until a host states a policy. */
export class DenyAllPolicy implements PluginPolicy {
  evaluate(_request: PluginPolicyRequest): PolicyDecision {
    return deny('policy-denied: no policy grants any plugin');
  }
}

/** What an operator grants one plugin. Everything not granted is denied. */
export interface PluginGrant {
  /** Allows `capabilities.network`. */
  readonly network?: boolean;
  /** Allows `capabilities.processExecution`. */
  readonly processExecution?: boolean;
  /** Allows `capabilities.dockerAccess`. */
  readonly dockerAccess?: boolean;
  /** Devices the plugin may name. */
  readonly devices?: readonly string[];
  /** File system scopes the plugin may read. Default `['config']`. */
  readonly filesystemRead?: readonly string[];
  /** File system scopes the plugin may write. Default `['output', 'cache']`. */
  readonly filesystemWrite?: readonly string[];
  /** Secret IDs the host may pass. */
  readonly secrets?: readonly string[];
  /** Allows a development package. Off by default. */
  readonly allowDevelopment?: boolean;
  /** When set, only the package with this content digest is allowed. */
  readonly contentDigest?: string;
}

/** The manifest's `capabilities`, as its schema shapes it. */
export type PluginCapabilities = { readonly [member: string]: JsonValue };

const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function strings(value: JsonValue | undefined): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function member(value: JsonValue | undefined, name: string): JsonValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}

/** The one spelling of capabilities that policies and locks share. */
export const CapabilityNames = Object.freeze({
  /** `capabilities.network`. */
  Network: 'network',
  /** `capabilities.processExecution`. */
  ProcessExecution: 'process-execution',
  /** `capabilities.dockerAccess`. */
  DockerAccess: 'docker-access',
  /** `capabilities.elevatedPrivileges`. A policy never grants it. */
  ElevatedPrivileges: 'elevated-privileges',

  /** The capabilities `capabilities` asks for, without duplicates, sorted ordinally. */
  of(capabilities: PluginCapabilities | undefined): readonly string[] {
    const c: JsonValue = capabilities ?? {};
    const names = new Set<string>();
    const network = member(c, 'network');
    if (network !== undefined && network !== null) names.add(CapabilityNames.Network);
    if (member(c, 'processExecution') === true) names.add(CapabilityNames.ProcessExecution);
    if (member(c, 'dockerAccess') === true) names.add(CapabilityNames.DockerAccess);
    if (member(c, 'elevatedPrivileges') === true) names.add(CapabilityNames.ElevatedPrivileges);
    for (const device of strings(member(c, 'devices'))) names.add('device:' + device);
    const filesystem = member(c, 'filesystem');
    for (const scope of strings(member(filesystem, 'read'))) names.add('filesystem.read:' + scope);
    for (const scope of strings(member(filesystem, 'write'))) names.add('filesystem.write:' + scope);
    return Object.freeze([...names].sort(ordinal));
  },
});

// A frozen copy, so that changing the grants given after construction does not change the policy.
function copyOf(grant: PluginGrant): PluginGrant {
  const copy: Record<string, unknown> = { ...grant };
  for (const name of ['devices', 'filesystemRead', 'filesystemWrite', 'secrets'] as const) {
    const value = grant[name];
    if (value !== undefined) copy[name] = Object.freeze([...value]);
  }
  return Object.freeze(copy) as PluginGrant;
}

function grantedNames(grant: PluginGrant): Set<string> {
  const names = new Set<string>();
  if (grant.network === true) names.add(CapabilityNames.Network);
  if (grant.processExecution === true) names.add(CapabilityNames.ProcessExecution);
  if (grant.dockerAccess === true) names.add(CapabilityNames.DockerAccess);
  for (const device of grant.devices ?? []) names.add('device:' + device);
  for (const scope of grant.filesystemRead ?? ['config']) names.add('filesystem.read:' + scope);
  for (const scope of grant.filesystemWrite ?? ['output', 'cache']) names.add('filesystem.write:' + scope);
  return names;
}

/**
 * Allows exactly the plugins it has a grant for, and only when every capability and required secret the
 * manifest declares is granted. `elevated-privileges` is never granted.
 */
export class GrantPolicy implements PluginPolicy {
  readonly #grants: ReadonlyMap<string, PluginGrant>;

  /** A policy over `grants`, keyed by plugin ID. */
  constructor(grants: Readonly<Record<string, PluginGrant>>) {
    this.#grants = new Map(Object.entries(grants).map(([id, grant]) => [id, copyOf(grant)]));
  }

  evaluate(request: PluginPolicyRequest): PolicyDecision {
    const id = request.manifest.id;
    const grant = this.#grants.get(id);
    if (grant === undefined) return deny(`policy-denied: ${id} has no grant`);
    if (request.mode === PackageModes.development && grant.allowDevelopment !== true) {
      return deny('policy-denied: development packages are not allowed for this plugin');
    }

    if (grant.contentDigest != null && grant.contentDigest !== request.contentDigest) {
      return deny('policy-denied: content digest is not the one granted');
    }

    const requested = CapabilityNames.of(request.manifest['capabilities'] as PluginCapabilities | undefined);
    const allowed = grantedNames(grant);
    for (const capability of requested) {
      if (!allowed.has(capability)) return deny(`capability-not-granted: ${capability}`);
    }

    const secrets = request.manifest.secrets ?? [];
    const grantedSecrets = new Set(grant.secrets ?? []);
    for (const secret of secrets) {
      if (secret.required && !grantedSecrets.has(secret.id)) return deny(`secret-not-granted: ${secret.id}`);
    }

    return Object.freeze({
      allowed: true,
      grantedCapabilities: requested,
      grantedSecrets: Object.freeze(secrets.map((s) => s.id).filter((s) => grantedSecrets.has(s)).sort(ordinal)),
    });
  }
}
