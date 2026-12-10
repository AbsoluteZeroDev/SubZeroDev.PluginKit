// The contract's shapes an author touches: the parts of the manifest a plugin reads, and the result
// envelope it writes. Counterparts of the .NET Model namespace.

/** The envelope statuses. */
export const EnvelopeStatus = Object.freeze({
  succeeded: 'succeeded',
  partial: 'partial',
  failed: 'failed',
  cancelled: 'cancelled',
  timedOut: 'timedOut',
} as const);

/** An envelope status. */
export type EnvelopeStatus = (typeof EnvelopeStatus)[keyof typeof EnvelopeStatus];

/** The contract's exit codes. 1 is reserved for an unhandled crash; plugin codes are 7 to 113. */
export const ExitCodes = Object.freeze({
  succeeded: 0,
  crash: 1,
  usage: 2,
  operational: 3,
  partial: 4,
  authentication: 5,
  rateLimited: 6,
  firstPluginCode: 7,
  lastPluginCode: 113,
  timedOut: 124,
  cancelled: 130,
} as const);

/** The environment variables a host sets for a plugin. */
export const PluginEnvironment = Object.freeze({
  /** The plugin's cache directory, an absolute path. */
  cacheVariable: 'SUBZERODEV_PLUGIN_CACHE',
  /** The directory artifacts are written to, an absolute path. */
  outputVariable: 'SUBZERODEV_PLUGIN_OUTPUT',
} as const);

/** An artifact a command declares it may write. */
export interface ArtifactDeclaration {
  readonly name: string;
  readonly path?: string;
  readonly mediaType?: string;
  readonly required?: boolean;
  readonly [member: string]: unknown;
}

/** A command the manifest declares. */
export interface PluginCommand {
  readonly id: string;
  readonly description: string;
  readonly idempotency: 'idempotent' | 'conditional' | 'non-idempotent';
  readonly artifacts?: readonly ArtifactDeclaration[];
  readonly [member: string]: unknown;
}

/** A secret the manifest declares, injected through one environment variable. */
export interface PluginSecret {
  readonly id: string;
  readonly required: boolean;
  readonly environmentVariable: string;
  readonly description?: string;
  readonly sensitive?: boolean;
}

/** The parts of a plugin manifest an author reads. The schema allows more. */
export interface PluginManifest {
  readonly schemaVersion: string;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly commands: readonly PluginCommand[];
  readonly secrets?: readonly PluginSecret[];
  readonly [member: string]: unknown;
}

/** A warning or an error. `code` is snake_case and stable; `message` must hold no secret. */
export interface Diagnostic {
  readonly code: string;
  readonly message: string;
  /** What the diagnostic is about, by convention `type:id`. */
  readonly subject?: string;
  /** Whether a retry may succeed. Written as `false` when omitted. */
  readonly retryable?: boolean;
}

/** A file written this run, as the envelope records it. */
export interface ArtifactReference {
  readonly name: string;
  /** Relative to the output directory, with `/` separators. */
  readonly path: string;
  readonly bytes: number;
  /** Lowercase hex SHA-256 of the content. */
  readonly sha256: string;
  readonly mediaType?: string;
}

/** The read-only half of a plan-apply pair. */
export interface PlanReference {
  readonly planId: string;
  /** A `Date`, or a timestamp already in the contract's UTC `Z` form. */
  readonly expiresAt: Date | string;
  readonly fingerprint: string;
  readonly rendering: string;
}

/** The one JSON document a plugin writes to stdout for each invocation. */
export interface ResultEnvelope {
  readonly schemaVersion: '1.0.0';
  readonly plugin: { readonly id: string; readonly version: string };
  readonly command: string;
  readonly status: EnvelopeStatus;
  readonly summary: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly data: { readonly [member: string]: unknown };
  readonly warnings: readonly Diagnostic[];
  readonly errors: readonly Diagnostic[];
  readonly artifacts: readonly ArtifactReference[];
  readonly metrics: { readonly [name: string]: number };
  readonly exitCode: number;
  readonly plan?: { readonly planId: string; readonly expiresAt: string; readonly fingerprint: string; readonly rendering: string };
}
