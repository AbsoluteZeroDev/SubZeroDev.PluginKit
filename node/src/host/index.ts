// The host subpath, `@subzerodevelopment/plugin-kit/host` (design/20-contract.md, Public surface): the plugin
// lifecycle, store, packages, policy and invocation for an application that loads plugins. The root entry point
// imports none of this, so plugin authors never load host code.
export type {
  HostDescription, ExtensionPoint, ExtensionDescriptor, HostRequirement, DependencyDeclaration, Contribution,
} from './model.js';
export type { PluginRuntime, InvocationRequest } from './invocation.js';
export { ArgvBinder, RuntimeTypes, EntrypointResolver } from './invocation.js';

export {
  PluginState, PluginUnavailableError, HostDisposedError, PluginHost,
} from './lifecycle.js';
export type {
  SecretSource, PluginHostOptions, PluginStatus, HostInspection, InstallResult, InvokeOptions,
} from './lifecycle.js';

export type { PluginLock, LockEntry, StoredPackage } from './store.js';
export { PluginLocks, LockConflictError, PluginStore } from './store.js';
export type { StoreOwner } from './store-lock.js';
export { StoreBusyError } from './store-lock.js';

export type { PackageSignatureVerifier, PackagePolicy, PackageVerification } from './verifier.js';
export { PackageOutcomes, PackageVerifier } from './verifier.js';
export { PackageFileError, PackageFiles } from './files.js';
export { PackageDiscovery } from './discovery.js';

export type {
  PluginPolicyRequest, PolicyDecision, PluginPolicy, PluginGrant, PluginCapabilities,
} from './policy.js';
export { DenyAllPolicy, GrantPolicy, CapabilityNames } from './policy.js';
export type { ResolutionCandidate, ResolutionOutcome, ResolutionResult } from './resolver.js';
export { ResolutionStates, ResolutionReasons, PluginResolver } from './resolver.js';

export type { InvocationContext, InvocationResult, PluginInvoker, ProcessInvokerOptions } from './invoker.js';
export { InvocationOutcome, ProcessPluginInvoker } from './invoker.js';
export { CommandSchema, EnvelopeValidator } from './envelope.js';
export type { EnvelopeExpectation, EnvelopeCheck } from './envelope.js';
