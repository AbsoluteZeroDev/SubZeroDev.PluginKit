// The host's view of the app-extension profile (design/20-contract.md, Model). Counterpart of the .NET
// HostDescription, ExtensionPoint and ExtensionDescriptor records. Members carry the wire names, so a parsed
// document is used as it is; arrays the schema lets a document leave out are optional here and read as empty.
import type { JsonValue } from '../json.js';

/** A host and the extension points it offers. */
export interface HostDescription {
  readonly hostId: string;
  readonly hostApi: string;
  /** The app-extension profile version the host implements. Default `1.0.0`. */
  readonly profile?: string;
  /** Whether prerelease plugins, and prerelease dependency versions, are accepted. Default false. */
  readonly allowPrerelease?: boolean;
  readonly points: readonly ExtensionPoint[];
}

/** One extension point: the contribution kinds it takes and, for data, the schema the data must meet. */
export interface ExtensionPoint {
  readonly id: string;
  readonly api: string;
  readonly kinds: readonly string[];
  readonly dataSchema?: JsonValue;
}

/** What the plugin needs of its host. */
export interface HostRequirement {
  readonly hostId: string;
  readonly hostApi: string;
  readonly pluginContractProfile: string;
}

/** A dependency on another plugin, by ID and version range. */
export interface DependencyDeclaration {
  readonly id: string;
  readonly range: string;
  readonly optional?: boolean;
}

/** One contribution to an extension point. */
export interface Contribution {
  readonly id: string;
  readonly point: string;
  readonly pointApi: string;
  readonly kind: string;
  readonly command?: string;
  readonly data?: string;
  /** Optional dependencies without which this contribution is disabled. */
  readonly dependsOn?: readonly string[];
}

/** The extension descriptor's members a host reads. The schema allows more. */
export interface ExtensionDescriptor {
  readonly schemaVersion: string;
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly requires: HostRequirement;
  readonly dependencies: readonly DependencyDeclaration[];
  readonly contributions: readonly Contribution[];
  readonly metadata?: JsonValue;
}

/** The contribution kinds the profile defines. */
export const ContributionKinds = Object.freeze({
  Command: 'command',
  Data: 'data',
} as const);

/** The identity a host keys a plugin by: `pluginId@pluginVersion`. */
export function identityOf(descriptor: ExtensionDescriptor): string {
  return `${descriptor.pluginId}@${descriptor.pluginVersion}`;
}
