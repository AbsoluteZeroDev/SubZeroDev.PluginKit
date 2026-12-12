# Contract — PluginKit

PluginKit implements SubZeroDev PluginContract. The contract itself is not restated here: `contract/` is a
submodule pinned to a PluginContract commit, and its schemas, specification and conformance corpora are
the contract of record. Never copy them into this repository.

This file adds what PluginKit itself promises: the invariants its modules keep, the surface of the Node
host (`@subzerodevelopment/plugin-kit/host`), the files a store holds, and how each module fails. The .NET
surface is its own documentation (XML docs in `src/`); where a Node signature below mirrors a .NET member,
the .NET member's behaviour is the specification and the Node one must match it.

## Invariants

1. `host/store`: a lock file on disk is only ever replaced whole, by renaming a fully written and flushed
   temporary file over it. A reader never sees a partial lock.
2. `host/store`: a committed lock's `generation` is exactly one more than the generation on disk when it was
   committed, where no file is generation 0, so the first commit writes 1. Otherwise nothing is written and
   the commit fails with a conflict.
3. `host/store`: a directory under `packages/<id>/<version>/<digest>/` holds exactly the files of a package
   that verified with that content digest, and nothing writes to it after the rename that placed it. Prune
   removes it only when no committed entry names it and it is older than the grace period; prune removes a
   staging directory only when its owner process is gone.
4. `host/store-lock`: at most one process, of either language, holds the store lock of a store at a time,
   on every platform the kit supports.
5. `host/store-lock`: a process breaks another's owner file only when that file names the same host
   and a process id that is not running, and only while it holds the break lock. The owner and break files
   are complete whenever they exist.
6. `host/store`, `host/lifecycle`: a lock entry is committed only for a package that verified, resolved
   with every other locked plugin, and was allowed by policy.
7. `host/verifier`: the checks run in the .NET `PackageVerifier` order and the first failure is the outcome;
   the outcome and its detail are the strings the .NET verifier returns for the same package.
8. `host/verifier`: a listed file that is a symbolic link, a junction or has more than one hard link is
   refused (`link-refused`), on every platform, at the point in the check order where .NET reports it.
9. `host/resolver`: given the same candidates, host and pins, the Node resolver returns the same outcomes,
   reasons, disabled contributions and activation order as the .NET resolver.
10. `host/policy`: `DenyAllPolicy` allows nothing. A grant never yields `elevated-privileges`. Granted
    capabilities and secrets are sorted ordinally.
11. `host/lifecycle`: a plugin is Active only after every required dependency is Active, and it is stopped
    before any of them.
12. `host/lifecycle`: an invocation runs only for an Active plugin and an enabled command contribution; only
    secrets the policy granted reach its environment.
13. `host/job`: on Windows a plugin process is created inside a Job Object that kills its members when its
    last handle closes. A plugin is never run, or left suspended, outside it.
14. `host/job`: when the job helper ends, for any reason, or the host process ends, every process in the
    plugin's job has ended or is being ended by the system. On POSIX, when a plugin ends, its process group
    is killed.
15. `host/invoker`: a plugin's stdout is never read past 4 MiB, nor its stderr kept past the last 64 KiB.
16. `host/invoker`: an invocation's `work`, `tmp` and `input.json` are removed when it ends, whatever its
    outcome, a refusal after the run directory is made included. (The .NET invoker is fixed to match in S12.)

## Public surface

The `host` subpath exports the following. Every value is immutable once returned. `AbortSignal` replaces a
.NET `CancellationToken`, milliseconds a `TimeSpan`, a parsed `JsonValue` a `JsonElement`. Types already
exported from the package root (`PluginManifest`, `PluginCommand`, `ResultEnvelope`, `Diagnostic`,
`JsonValue`, `PackageMode`) are reused, not redeclared.

### Model

```ts
interface HostDescription {
  readonly hostId: string; readonly hostApi: string; readonly profile?: string; // default '1.0.0'
  readonly allowPrerelease?: boolean; readonly points: readonly ExtensionPoint[];
}
interface ExtensionPoint {
  readonly id: string; readonly api: string; readonly kinds: readonly string[]; readonly dataSchema?: JsonValue;
}
interface ExtensionDescriptor {
  readonly schemaVersion: string; readonly pluginId: string; readonly pluginVersion: string;
  readonly requires: HostRequirement; readonly dependencies: readonly DependencyDeclaration[];
  readonly contributions: readonly Contribution[]; readonly metadata?: JsonValue;
}
interface HostRequirement { readonly hostId: string; readonly hostApi: string; readonly pluginContractProfile: string; }
interface DependencyDeclaration { readonly id: string; readonly range: string; readonly optional?: boolean; }
interface Contribution {
  readonly id: string; readonly point: string; readonly pointApi: string; readonly kind: string;
  readonly command?: string; readonly data?: string; readonly dependsOn?: readonly string[];
}
interface PluginRuntime {
  readonly id: string; readonly type: string; readonly image?: string; readonly digest?: string;
  readonly entrypoint: readonly string[]; readonly packagePath?: string; readonly development?: boolean;
}
```

### Lifecycle

```ts
const PluginState: { readonly Discovered: 'discovered'; readonly Validated: 'validated';
  readonly Rejected: 'rejected'; readonly NotSelected: 'not-selected'; readonly Resolved: 'resolved';
  readonly Enabled: 'enabled'; readonly Active: 'active'; readonly Stopping: 'stopping';
  readonly Stopped: 'stopped'; readonly Faulted: 'faulted' };
type PluginState = (typeof PluginState)[keyof typeof PluginState];

interface SecretSource { getSecret(pluginId: string, secretId: string): string | undefined; }

interface PluginHostOptions {
  readonly host: HostDescription; readonly store: PluginStore; readonly workRoot: string;
  readonly packagePolicy?: PackagePolicy; readonly policy?: PluginPolicy;          // default DenyAllPolicy
  readonly invoker?: PluginInvoker;                                               // default ProcessPluginInvoker
  readonly runtimeExecutables?: Readonly<Record<string, string>>; readonly secrets?: SecretSource;
  readonly cacheRoot?: string;
}
interface PluginStatus {
  readonly id: string; readonly version: string; readonly state: PluginState; readonly mode: PackageMode;
  readonly contentDigest: string; readonly reason?: string; readonly runtime?: string;
  readonly grantedCapabilities: readonly string[]; readonly grantedSecrets: readonly string[];
  readonly disabledContributions: readonly string[]; readonly skippedChecks: readonly string[];
}
interface HostInspection {
  readonly host: HostDescription; readonly lockGeneration: number;
  readonly plugins: readonly PluginStatus[]; readonly activationOrder: readonly string[];
}
interface InstallResult {
  readonly succeeded: boolean; readonly reason?: string; readonly entry?: LockEntry; readonly generation: number; // 0 when refused
}
interface InvokeOptions {
  readonly configPath?: string; readonly dryRun?: boolean; readonly timeoutMs?: number;
  readonly outputDirectory?: string; readonly signal?: AbortSignal;
}

class PluginUnavailableError extends Error { readonly code: 'plugin-unavailable'; }
class HostDisposedError extends Error { readonly code: 'host-disposed'; }   // .NET: ObjectDisposedException

class PluginHost implements AsyncDisposable {
  constructor(options: PluginHostOptions);
  start(signal?: AbortSignal): Promise<HostInspection>;       // discover, validate, resolve, activate
  discover(signal?: AbortSignal): Promise<void>;                // refuses while any plugin is Active
  validate(signal?: AbortSignal): Promise<void>;
  resolve(signal?: AbortSignal): Promise<void>;
  activate(signal?: AbortSignal): Promise<void>;
  invoke(pluginId: string, contributionId: string, input: JsonValue, options?: InvokeOptions): Promise<InvocationResult>;
  getData(pluginId: string, contributionId: string): JsonValue; // synchronous; .NET waits on the gate
  deactivate(pluginId?: string, signal?: AbortSignal): Promise<void>;
  inspect(): HostInspection;
  install(sourceDirectory: string, signal?: AbortSignal): Promise<InstallResult>;
  uninstall(pluginId: string, signal?: AbortSignal): Promise<InstallResult>;
  [Symbol.asyncDispose](): Promise<void>;
}
```

Where the Node lifecycle differs from .NET:

- A command schema that is a boolean (`true` or `false`) is compiled as `{ "$id": <retrieval URI>, "allOf":
  [<schema>] }`, because a boolean schema cannot carry the `$id` Ajv registers it under; it accepts and
  refuses exactly what the boolean does.
- `getData` and `inspect` are synchronous and do not wait for an operation in progress, so they can show a
  plugin part-way through `activate` (Enabled, say); .NET waits on the gate. `getData` returns a deep copy.
- An activation failure is a fault only for the errors .NET faults on (a package file, schema, JSON or
  file system error); any other error is thrown to the caller, as .NET throws it.
- The state constants are kebab-case strings (`not-selected`) where .NET has enum members.

### Store

```ts
interface PluginLock {
  readonly lockVersion: 1; readonly generation: number; readonly hostId: string; readonly plugins: readonly LockEntry[];
}
interface LockEntry {
  readonly id: string; readonly version: string; readonly contentDigest: string; readonly mode: PackageMode;
  readonly path: string; readonly runtime?: string;
  readonly grantedCapabilities: readonly string[]; readonly grantedSecrets: readonly string[];
}
const PluginLocks: {
  readonly fileName: 'plugins.lock.json';
  find(lock: PluginLock, pluginId: string): LockEntry | undefined;
  with(lock: PluginLock, entry: LockEntry): PluginLock;      // replaces or adds, sorted by id
  without(lock: PluginLock, pluginId: string): PluginLock;
  serialize(lock: PluginLock): string;                         // the .NET bytes, see Persisted schemas
  parse(text: string): PluginLock;
};
interface StoredPackage { readonly verification: PackageVerification; readonly directory?: string; readonly lockPath?: string; }

class LockConflictError extends Error { readonly code: 'lock-conflict'; }
class StoreBusyError extends Error { readonly code: 'store-busy'; readonly owner?: StoreOwner; }

class PluginStore {
  constructor(root: string);
  readonly root: string; readonly packagesDirectory: string; readonly lockPath: string;
  readLock(): PluginLock | undefined;
  directoryOf(entry: LockEntry): string;
  store(sourceDirectory: string, policy: PackagePolicy, signal?: AbortSignal): Promise<StoredPackage>;
  commitLock(next: PluginLock): Promise<void>;
  prune(): Promise<number>;
}

interface StoreOwner { readonly pid: number; readonly host: string; readonly token: string; readonly acquiredAt: string; }
```

`PluginStore` takes and releases the store lock itself; the lock has no public surface beyond `StoreOwner`
and `StoreBusyError`.

Where the Node store differs from .NET:

- `PluginLocks.parse` and `readLock` match member names exactly (camelCase); .NET matches them ignoring
  case. Both ignore members they do not know, `isDevelopment` included, and default a missing
  `lockVersion` to 1, `generation` to 0 and the lists to empty.
- On Windows, Node retries the rename that places a staged package on a sharing error (`EPERM`, `EACCES`,
  `EBUSY`) within the 10 s budget; .NET's `Directory.Move` does not retry. On POSIX, Node retries neither
  rename, because those codes are real permission errors there; .NET retries the lock rename on any
  `IOException`.
- `serialize` escapes a lone surrogate as its own `\uXXXX`, one UTF-16 unit at a time. The shared lock
  vector does not cover lone surrogates, so .NET may differ there.

### Packages

```ts
interface PackageSignatureVerifier {
  // descriptorBytes: the exact bytes of plugin-package.json; bundlePath: absolute path of plugin-package.sigstore.json
  verify(descriptorBytes: Uint8Array, bundlePath: string, signal?: AbortSignal): Promise<boolean>;
}
interface PackagePolicy {
  readonly allowDevelopment?: boolean; readonly skipSignature?: boolean;
  readonly signatureVerifier?: PackageSignatureVerifier;
}
interface PackageVerification {
  readonly outcome: string; readonly detail?: string; readonly contentDigest?: string;
  readonly descriptor?: PackageDescriptor; readonly manifest?: PluginManifest; readonly extension?: ExtensionDescriptor;
  readonly skippedChecks: readonly string[];
  readonly isAccepted: boolean;   // outcome is verified or development
}
const PackageOutcomes: { readonly Verified: 'verified'; readonly Development: 'development';
  readonly SchemaInvalid: 'schema-invalid';
  readonly DevelopmentRefused: 'development-refused'; readonly DescriptorInvalid: 'descriptor-invalid';
  readonly PathCollision: 'path-collision'; readonly SignatureMissing: 'signature-missing';
  readonly LinkRefused: 'link-refused'; readonly FileMissing: 'file-missing'; readonly UnlistedFile: 'unlisted-file';
  readonly DigestMismatch: 'digest-mismatch'; readonly IdentityMismatch: 'identity-mismatch';
  readonly SignatureInvalid: 'signature-invalid' };
const PackageVerifier: {
  readonly maxDocumentBytes: 1048576;
  verify(packageDirectory: string, policy: PackagePolicy, signal?: AbortSignal): Promise<PackageVerification>;
  linkCount(path: string): number;
};
class PackageFileError extends Error { readonly code: 'package-file'; }
const PackageFiles: {
  resolveInside(root: string, relativePath: string): string;
  read(packageDirectory: string, descriptor: PackageDescriptor, relativePath: string, maxBytes: number,
       signal?: AbortSignal): Promise<Uint8Array>;   // re-hashes against the descriptor for a release package
};
const PackageDiscovery: { scan(directory: string): readonly { readonly directory: string }[] };
```

`PackageVerifier.linkCount` stays public in Node on every platform; .NET exposes its counterpart only on
Windows. Both walk the package as a stack of directories, each listed in the order the file system returns,
so when several files are unlisted the one named can differ between file systems. In both hosts
`PackageFiles.read` and the manifest and extension reads also refuse a path whose parent directories, once
links and junctions are followed, leave the package (`{path} resolves outside the package`), and the envelope
check holds an artifact's path to the output directory the same way. A parent that does not exist is not
judged there (the read then fails as missing); one that cannot be resolved, such as a link loop, is judged
outside. Links are followed as the operating system follows them: Linux and macOS resolve a `..` in a link
target from the real directory the link leads to, while Windows takes it as text against the link's own
directory. `PackageDiscovery` lives in
`host/discovery`.

### Policy and resolution

```ts
interface PluginPolicyRequest {
  readonly manifest: PluginManifest; readonly extension: ExtensionDescriptor;
  readonly contentDigest: string; readonly mode: PackageMode; readonly skippedChecks: readonly string[];
}
interface PolicyDecision {
  readonly allowed: boolean; readonly reason?: string;
  readonly grantedCapabilities: readonly string[]; readonly grantedSecrets: readonly string[];
}
interface PluginPolicy { evaluate(request: PluginPolicyRequest): PolicyDecision; }
class DenyAllPolicy implements PluginPolicy { evaluate(request: PluginPolicyRequest): PolicyDecision; }
interface PluginGrant {
  readonly network?: boolean; readonly processExecution?: boolean; readonly dockerAccess?: boolean;
  readonly devices?: readonly string[]; readonly filesystemRead?: readonly string[];   // default ['config']
  readonly filesystemWrite?: readonly string[];                                       // default ['output','cache']
  readonly secrets?: readonly string[]; readonly allowDevelopment?: boolean; readonly contentDigest?: string;
}
class GrantPolicy implements PluginPolicy {
  constructor(grants: Readonly<Record<string, PluginGrant>>);
  evaluate(request: PluginPolicyRequest): PolicyDecision;
}
type PluginCapabilities = { readonly [member: string]: JsonValue };   // the manifest's `capabilities`, as its schema shapes it
const CapabilityNames: {
  readonly Network: 'network'; readonly ProcessExecution: 'process-execution'; readonly DockerAccess: 'docker-access';
  readonly ElevatedPrivileges: 'elevated-privileges'; of(capabilities: PluginCapabilities | undefined): readonly string[];
};

interface ResolutionCandidate { readonly descriptor: ExtensionDescriptor; readonly commands: readonly string[]; readonly identity: string; } // identity: id@version
const ResolutionStates: { readonly Resolved: 'resolved'; readonly Rejected: 'rejected'; readonly NotSelected: 'not-selected' };
const ResolutionReasons: { readonly DuplicateIdentity: 'duplicate-identity'; readonly DescriptorInvalid: 'descriptor-invalid';
  readonly HostMismatch: 'host-mismatch'; readonly ProfileUnsupported: 'profile-unsupported';
  readonly HostApiUnsupported: 'host-api-unsupported'; readonly PrereleaseRefused: 'prerelease-refused';
  readonly PointUnknown: 'point-unknown'; readonly PointApiUnsupported: 'point-api-unsupported';
  readonly KindNotAllowed: 'kind-not-allowed'; readonly DependencyMissing: 'dependency-missing';
  readonly DependencyVersionMismatch: 'dependency-version-mismatch'; readonly DependencyCycle: 'dependency-cycle';
  readonly DependencyRejected: 'dependency-rejected' };
interface ResolutionOutcome { readonly state: string; readonly reason?: string; readonly disabledContributions: readonly string[]; }
interface ResolutionResult {
  readonly candidates: readonly ResolutionCandidate[]; readonly outcomes: readonly ResolutionOutcome[];
  readonly byIdentity: ReadonlyMap<string, ResolutionOutcome>;
  readonly activationOrder: readonly ResolutionCandidate[];
}
const PluginResolver: {
  resolve(host: HostDescription, candidates: readonly ResolutionCandidate[],
          locked?: Readonly<Record<string, string>>): ResolutionResult;
  isDescriptorConsistent(descriptor: ExtensionDescriptor, commands: readonly string[]): boolean;
};
```

### Invocation

```ts
interface InvocationContext {
  readonly packageDirectory: string; readonly manifest: PluginManifest; readonly runtime: PluginRuntime;
  readonly command: PluginCommand; readonly input: JsonValue; readonly workRoot: string;
  readonly configPath?: string; readonly dryRun?: boolean; readonly timeoutMs?: number;
  readonly outputDirectory?: string; readonly cacheDirectory?: string;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly inputSchema?: CommandSchema; readonly outputSchema?: CommandSchema; readonly signal?: AbortSignal;
}
const InvocationOutcome: { readonly Completed: 'completed'; readonly Refused: 'refused';
  readonly StartFailed: 'start-failed'; readonly Crashed: 'crashed'; readonly EnvelopeMissing: 'envelope-missing';
  readonly EnvelopeInvalid: 'envelope-invalid'; readonly TimedOut: 'timed-out'; readonly Cancelled: 'cancelled';
  readonly TerminationUnresolved: 'termination-unresolved' };
interface InvocationResult {
  readonly outcome: (typeof InvocationOutcome)[keyof typeof InvocationOutcome]; readonly succeeded: boolean;
  readonly exitCode?: number;   // signed 32-bit; 128 + n for a POSIX signal; 124 timed out and 130 cancelled are set by the invoker
  readonly envelope?: ResultEnvelope; readonly envelopeJson?: string; readonly detail?: string;
  readonly problems: readonly string[]; readonly notes: readonly string[]; readonly standardErrorTail: string;
  readonly standardOutputTruncated: boolean; readonly killed: boolean;
  readonly durationMs: number; readonly outputDirectory?: string;
}
interface PluginInvoker { invoke(context: InvocationContext): Promise<InvocationResult>; }
interface ProcessInvokerOptions {
  readonly runtimeExecutables?: Readonly<Record<string, string>>;
  readonly inheritedEnvironment?: readonly string[];   // default the .NET list: SystemRoot, windir, SystemDrive,
                                                       // PATHEXT, NUMBER_OF_PROCESSORS, PROCESSOR_ARCHITECTURE, LANG, LC_ALL, TZ
  readonly defaultTimeoutMs?: number;                  // default 10 minutes
  readonly maxTimeoutMs?: number;                      // default 6 hours; every timeout is clamped to it
  readonly maxStandardOutputBytes?: number;            // default 4 MiB
  readonly standardErrorTailBytes?: number;            // default 64 KiB
  readonly terminationGraceMs?: number;                // default 5000
  readonly jobHelperPath?: string;                     // Windows; default the bundled helper for process.arch, else x64
}
class ProcessPluginInvoker implements PluginInvoker {
  constructor(options?: ProcessInvokerOptions);
  invoke(context: InvocationContext): Promise<InvocationResult>;
}
interface InvocationRequest {
  readonly entrypoint: readonly string[]; readonly command: string; readonly inputPath?: string;
  readonly configPath?: string; readonly dryRun?: boolean;
}
const ArgvBinder: { bind(request: InvocationRequest): readonly string[] | undefined; isAbsolute(path: string): boolean };
const RuntimeTypes: { readonly Process: 'process'; readonly Dotnet: 'dotnet'; readonly Node: 'node';
  readonly Python: 'python'; readonly PowerShell: 'powershell' };
const EntrypointResolver: {
  isProcessBased(type: string): boolean;
  resolve(packageDirectory: string, runtime: PluginRuntime,
          runtimeExecutables: Readonly<Record<string, string>>): { readonly argv?: readonly string[]; readonly refusal?: string };
  select(packageDirectory: string, manifest: PluginManifest,
         runtimeExecutables: Readonly<Record<string, string>>): PluginRuntime | undefined;
};
interface CommandSchema { readonly set: SchemaSet; readonly id: string; }
const CommandSchema: { validate(schema: CommandSchema, instance: unknown): { readonly valid: boolean; readonly errors: readonly string[] } };
interface EnvelopeExpectation {
  readonly plugin: { readonly id: string; readonly version: string }; readonly command: PluginCommand;
  readonly exitCode: number; readonly outputDirectory: string; readonly outputSchema?: CommandSchema;
}
interface EnvelopeCheck {
  readonly valid: boolean; readonly envelope?: ResultEnvelope;
  readonly problems: readonly string[]; readonly notes: readonly string[];
}
const EnvelopeValidator: {
  readonly maxDataBytes: 262144;
  check(envelope: string | JsonValue, expectation: EnvelopeExpectation): EnvelopeCheck;   // text is parsed strictly
  tryParseDuration(text: string | undefined): number | undefined;   // milliseconds
};
```

The invocation surface lives in three modules: `host/invocation` (binding and entrypoint resolution),
`host/envelope` (schemas and the envelope check) and `host/invoker` (the process invoker).

Both hosts compare `finishedAt` with `startedAt` on the text the plugin wrote, at .NET's tick precision: the
fraction is cut or padded to seven digits. A leap second (`23:59:60`) therefore sorts after all of `23:59:59`
and before the next minute. .NET's reader, which has no leap second, reads `23:59:60` UTC as the last tick of
`23:59:59`. The shared vector `tests/vectors/envelope-timestamps.json` pins the comparison.

Where the Node invoker differs from .NET:

- `InvocationRequest` has no output directory, as the .NET argument vector has none: the output directory
  reaches the plugin through `SUBZERODEV_PLUGIN_OUTPUT`. `inputPath` is optional, as .NET's is.
- `EnvelopeExpectation` has no `startedAfter` or `finishedBefore`: .NET checks neither.
- The runtime type constants are spelled `Dotnet` and `PowerShell` with the contract's lower-case values;
  `InvocationOutcome` values are kebab-case strings where .NET has enum members.
- On Windows the resolver trims trailing dots and spaces from an entrypoint's extension before the shell
  check, as Windows does when it opens the file, so `run.cmd.` is refused as `run.cmd` is.
- On Windows the plugin starts through the job helper, whose environment the C runtime extends with
  variables of its own (`PATH`, `USERPROFILE` and others); the helper gives the plugin only the names the
  host set, so the environment matches .NET's.

### The job helper (Windows)

Not a JavaScript surface: a process protocol between `host/job` and `subzerodev-plugin-job.exe`.

- **Argument vector**: exactly one argument, the absolute path of a job spec file.
- **Job spec** (UTF-8 JSON, written by the host, read once):
  `{"specVersion":1,"hostPid":N,"argv":["…"],"cwd":"…","env":["…"],"status":"…"}`. `hostPid` is the host process,
  which the helper opens for `SYNCHRONIZE` before it starts anything. `cwd` is the run directory's `work`, as
  .NET sets `WorkingDirectory`. `argv[0]` is an absolute path to an executable; the helper builds the command
  line from `argv` so that both `CommandLineToArgvW` and the Microsoft C runtime parse it back to `argv`
  exactly. An argument holding NUL is refused (stage `spec`); a lone surrogate passes through as the UTF-16
  unit it is. `status` is the absolute path the helper writes its report to. The host starts the
  helper with the plugin's environment; `env` names its variables, and the plugin gets those of the
  helper's variables and no others, because the C runtime that starts the helper adds some of its own. Names
  only, so no secret value is written to the spec. A name that is empty, holds `=` or NUL, or repeats another
  without regard to case is refused (stage `spec`).
- **Job status** (written once, to a temporary file renamed over `status`):
  `{"statusVersion":1,"stage":"started","pid":N}` when the plugin is running inside the job, or
  `{"statusVersion":1,"stage":"spec"|"host"|"job"|"spawn","error":N}` naming the step that failed and its
  Windows error code (0 for `spec`). The plugin is created inside the job, so there is no assign or resume
  step. A helper that cannot write the status ends the job before it exits.
- **Exit code**: the plugin's own exit code when the status is `started`. Otherwise the exit code means
  nothing and the host ignores it: the status file alone tells a helper failure from a plugin's exit. The
  host reads the status after the helper exits; a plugin that rewrites it can only misreport its own start.
- **Ending it**: the host terminates the helper process. The helper holds the only job handle, not
  inheritable, so the job closes and Windows ends every process in it. If the host process ends first, the
  helper closes the job and exits.

## Persisted schemas

### `plugins.lock.json` (unchanged)

Version 1, as the .NET store writes it: UTF-8, no BOM, compact JSON with camelCase members and absent
optional members omitted, one `\n` after it, entries sorted by `id` ordinal, members in the order
`lockVersion`, `generation`, `hostId`, `plugins`, and in each entry `id`, `version`, `contentDigest`,
`mode`, `path`, `runtime`, `grantedCapabilities`, `grantedSecrets`. Strings are escaped as
System.Text.Json's default encoder escapes them; the Node serializer reproduces those bytes and the store
tests compare them. A reader accepts `lockVersion` 1 only. Both hosts write it, both read it; there is no
migration.

### `.store.owner` (new)

UTF-8 JSON, one object, one `\n`: `{"ownerVersion":1,"pid":N,"host":"…","token":"…","acquiredAt":"…"}`.

- `pid`: the owning process; `host`: `gethostname()` lower-cased (`os.hostname()` in Node, `Dns.GetHostName()`
  in .NET), and on Linux `+` and the inode number of the process's pid namespace (from `/proc/self/ns/pid`),
  compared case-insensitively. Hosts that share a name but not a process table (WSL beside Windows,
  containers) therefore never judge each other's owners gone; `token`: 32 lowercase hex characters, random per acquisition;
  `acquiredAt`: a contract timestamp (UTC, `Z`).
- Placed by writing and flushing `.store.owner.<token>.tmp`, then linking it to `.store.owner` without
  replacing (Node `fs.link`; .NET `link(2)` on Unix, where `File.Move` checks and then renames, and
  `File.Move` with `overwrite: false` on Windows), then deleting the temporary file. It is
  complete whenever it exists, exists exactly while a process holds the store lock, and is deleted by its
  owner or by a breaker under `.store.owner.break`.
- Readers open it with read, write and delete sharing.
- A file that is unreadable, not JSON, or of another `ownerVersion` is never judged stale: the store is busy.
- `.store.owner.break` holds the same object for the breaking process, is placed the same way, and lives
  only while it breaks. It is stale by the same rule as the owner file, never by age, and a stale one is
  broken the same way under `.store.owner.break.break`, to a depth of four.

### `staging/<host>-<pid>-<token>/`

A copy in progress. Prune removes it only when `host` is this host and `pid` is not running.

### `.store.lock` (unchanged on disk)

An empty file. On Windows both hosts hold it open without sharing while they take and hold the store lock,
and close it between attempts. On POSIX the .NET host still opens it and Node does not; the owner file is
the lock there.

`plugins.lock.json` and `.store.owner` are read, by both hosts from S9 on, with read, write and delete
sharing, and the lock file's rename and the owner file's delete are retried within the lock's budget.

## Error semantics

Errors are typed and carry a `code`; callers branch on the type or code, never on the message. Reason and
outcome strings on results (`PluginStatus.reason`, `InstallResult.reason`, `PackageVerification.detail`,
`InvocationResult.detail`) are data, matched by their leading code before the colon, exactly as in .NET.

| Module | Failure | Surfaces as | Retryable |
| --- | --- | --- | --- |
| `host/store-lock` | Lock held by another process past the retry budget, or held by a live or remote owner | `StoreBusyError` (`owner` when readable) | Yes, later |
| `host/store` | Commit not at committed generation + 1 | `LockConflictError` | Yes, after reading the lock again |
| `host/store` | Malformed lock file | `SyntaxError` from `readLock` | No |
| `host/store` | Locked path outside `packages/` | `PackageFileError`, message `{id}: locked path is outside the package store` | No |
| `host/store` | Package fails verification on store | `StoredPackage.verification.outcome` ≠ `verified`; no error | No |
| `host/verifier` | Any refused package | `PackageVerification` outcome and detail; no error | No |
| `host/verifier` | A file escapes the package root or is too large | `PackageFileError` caught into the outcome | No |
| `host/resolver`, `host/policy` | Not resolvable or not allowed | Outcome / decision reason; no error | No |
| `host/invoker` | Anything about the plugin process | `InvocationResult.outcome`; the invoker never throws for a plugin's behaviour | Only `TimedOut` and `StartFailed`, at the caller's discretion |
| `host/job` | Helper missing, refused, or failed to contain | `InvocationResult` with `StartFailed` and a detail naming the stage | No |
| `host/lifecycle` | Operation on an inactive plugin or disabled contribution | `PluginUnavailableError`, the .NET messages | No |
| `host/lifecycle` | `start` while any plugin is Active | `Error` with code `host-active` (.NET throws `InvalidOperationException`) | After `deactivate` |
| `host/lifecycle` | Install or uninstall refused | `InstallResult.succeeded` false with the .NET reason | No |
| `host/lifecycle` | Any call after dispose, a second dispose included | `HostDisposedError` (.NET throws `ObjectDisposedException`) | No |
| `host/lifecycle` | Cancelled by the caller's signal | `AbortError` (the signal's reason) | Yes |

The .NET store keeps its surface: on Windows and POSIX it now throws `IOException` from the store lock in
the same cases Node throws `StoreBusyError`. It treats `UnauthorizedAccessException` on the owner file
(Windows, a file being deleted) as busy, not as a failure.

## Unresolved

- `EnvelopeExpectation` and `EnvelopeCheck` beyond the members listed: copied from the .NET records in S12,
  and this file is updated in that PR.

## Gates

Every change passes, on Windows and Linux (`.github/workflows/ci.yml`):

| Gate | Command |
| --- | --- |
| .NET build | `dotnet build SubZeroDev.PluginKit.slnx` (warnings are errors) |
| .NET tests | `dotnet test SubZeroDev.PluginKit.slnx` |
| Job helper (Windows) | `dotnet publish` of the helper with NativeAOT for win-x64, and win-arm64 if S8 shows the runner can |
| Node restore | `npm --prefix node ci` |
| Node build | `npm --prefix node run build` |
| Node tests | `npm --prefix node test` (on Windows, against the helper built in the same job; the .NET SDK present for the cross-host tests) |
| Node pack | `npm --prefix node run check:pack` (the helper binaries and the `./host` export included) |

## Release surface

| Package | Language | Released by |
| --- | --- | --- |
| `SubZeroDev.PluginKit.Abstractions`, `.Hosting`, `.Authoring` | .NET | `.github/workflows/release.yml` on a `v*.*.*` tag, NuGet trusted publishing |
| `@subzerodevelopment/plugin-kit` (root and `./host`, with the job helper for win-x64, and win-arm64 when it can be built) | Node | the same workflow and tag, npm trusted publishing (0.1.0 was published by hand to create the package) |
