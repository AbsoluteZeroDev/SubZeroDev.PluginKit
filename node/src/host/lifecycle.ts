// The plugin lifecycle (design/20-contract.md, Lifecycle). Counterpart of the .NET PluginHost: Discover (from
// the lock), Validate, Resolve, Activate, Invoke, Deactivate and Inspect, plus Install and Uninstall that change
// the active set only by atomically replacing the lock. The same steps in the same order with the same reasons,
// so a store one host installed starts the same way in the other. Nothing is loaded from a directory the lock
// does not name, and no plugin activates unless the policy allows it.
import { join } from 'node:path';
import { parseStrictJson, tryParseStrictJson, type JsonValue } from '../json.js';
import type { PluginCommand, PluginManifest } from '../model.js';
import { CommandSchema } from './envelope.js';
import { PackageFileError, PackageFiles } from './files.js';
import { EntrypointResolver, type PluginRuntime } from './invocation.js';
import { ProcessPluginInvoker, type InvocationResult, type PluginInvoker } from './invoker.js';
import { ContributionKinds, identityOf, type Contribution, type HostDescription } from './model.js';
import { DenyAllPolicy, type PluginPolicy, type PluginPolicyRequest, type PolicyDecision } from './policy.js';
import {
  PluginResolver, ResolutionReasons, ResolutionStates, resolutionCandidate, type ResolutionCandidate,
} from './resolver.js';
import { PluginLocks, type LockEntry, type PackageMode, type PluginLock, type PluginStore } from './store.js';
import { PackageVerifier, type PackagePolicy, type PackageVerification } from './verifier.js';
import { SchemaSet } from '../schemas/index.js';

/** Where a plugin is in its lifecycle. */
export const PluginState = Object.freeze({
  /** Named by the lock. */
  Discovered: 'discovered',
  /** Its package verified and matches the lock. */
  Validated: 'validated',
  /** Refused; `PluginStatus.reason` says why. */
  Rejected: 'rejected',
  /** Valid, but another version of the plugin was selected. */
  NotSelected: 'not-selected',
  /** Resolution selected it. */
  Resolved: 'resolved',
  /** Policy allowed it. */
  Enabled: 'enabled',
  /** Its contributions are available. */
  Active: 'active',
  /** Being deactivated; in-flight invocations are being cancelled. */
  Stopping: 'stopping',
  /** Deactivated. */
  Stopped: 'stopped',
  /** Activation failed after policy allowed it. */
  Faulted: 'faulted',
} as const);
export type PluginState = (typeof PluginState)[keyof typeof PluginState];

/** Supplies secret values at invocation time. Values are never stored in the lock. */
export interface SecretSource {
  getSecret(pluginId: string, secretId: string): string | undefined;
}

/** Configuration for {@link PluginHost}. */
export interface PluginHostOptions {
  /** What the host offers. */
  readonly host: HostDescription;
  /** The package store and lock. */
  readonly store: PluginStore;
  /** Parent directory for per-invocation working directories. */
  readonly workRoot: string;
  /** Package verification rules. */
  readonly packagePolicy?: PackagePolicy;
  /** Which plugins may activate and with what. Denies everything by default. */
  readonly policy?: PluginPolicy;
  /** Starts plugin commands. A {@link ProcessPluginInvoker} by default. */
  readonly invoker?: PluginInvoker;
  /** Absolute interpreter paths by runtime type, used to select a runtime. */
  readonly runtimeExecutables?: Readonly<Record<string, string>>;
  /** Secret values; none are passed when omitted. */
  readonly secrets?: SecretSource;
  /** Per-plugin cache directories live here; a fresh cache per invocation when omitted. */
  readonly cacheRoot?: string;
}

/** One plugin as the host sees it. */
export interface PluginStatus {
  readonly id: string;
  readonly version: string;
  readonly state: PluginState;
  readonly mode: PackageMode;
  readonly contentDigest: string;
  /** Why it was rejected or faulted. */
  readonly reason?: string;
  /** The selected runtime ID. */
  readonly runtime?: string;
  readonly grantedCapabilities: readonly string[];
  readonly grantedSecrets: readonly string[];
  /** Contributions disabled at activation, each with its reason. */
  readonly disabledContributions: readonly string[];
  /** Verification checks that were skipped, such as the signature. */
  readonly skippedChecks: readonly string[];
}

/** A snapshot of the host. */
export interface HostInspection {
  readonly host: HostDescription;
  /** The generation of the lock that was read, or 0. */
  readonly lockGeneration: number;
  /** Every locked plugin, in ID order. */
  readonly plugins: readonly PluginStatus[];
  /** Plugin identities in activation order. */
  readonly activationOrder: readonly string[];
}

/** The result of an install or uninstall. */
export interface InstallResult {
  /** Whether the lock was replaced. */
  readonly succeeded: boolean;
  /** Why not, when it failed. */
  readonly reason?: string;
  /** The committed entry, for an install. */
  readonly entry?: LockEntry;
  /** The committed lock generation; 0 when refused. */
  readonly generation: number;
}

/** Options for one invocation. */
export interface InvokeOptions {
  /** An absolute configuration file path. */
  readonly configPath?: string;
  readonly dryRun?: boolean;
  /** Overrides the command's timeout. */
  readonly timeoutMs?: number;
  /** Where artifacts go; a fresh directory when omitted. */
  readonly outputDirectory?: string;
  /** Cancels the invocation; the result is then `Cancelled`. */
  readonly signal?: AbortSignal;
}

/** Thrown when an operation names a plugin or contribution that is not usable. */
export class PluginUnavailableError extends Error {
  readonly code = 'plugin-unavailable' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PluginUnavailableError';
  }
}

/** Thrown by every method of a disposed host, a second dispose included. */
export class HostDisposedError extends Error {
  readonly code = 'host-disposed' as const;

  constructor() {
    super('The plugin host has been disposed.');
    this.name = 'HostDisposedError';
  }
}

const maxSchemaBytes = 1024 * 1024;

interface Slot {
  readonly entry: LockEntry;
  state: PluginState;
  reason?: string;
  directory?: string;
  verification?: PackageVerification;
  decision?: PolicyDecision;
  runtime?: PluginRuntime;
  readonly disabledContributions: string[];
  readonly commandSchemas: Map<string, { readonly input: CommandSchema; readonly output: CommandSchema }>;
  readonly data: Map<string, JsonValue>;
  readonly stopping: AbortController;
  readonly drained: Promise<void>;
  readonly markDrained: () => void;
  inFlight: number;
}

function newSlot(entry: LockEntry): Slot {
  let markDrained!: () => void;
  const drained = new Promise<void>((resolve) => {
    markDrained = resolve;
  });
  return {
    entry,
    state: PluginState.Discovered,
    disabledContributions: [],
    commandSchemas: new Map(),
    data: new Map(),
    stopping: new AbortController(),
    drained,
    markDrained,
    inFlight: 0,
  };
}

function reject(slot: Slot, reason: string): void {
  slot.state = PluginState.Rejected;
  slot.reason = reason;
}

function fault(slot: Slot, reason: string): void {
  slot.state = PluginState.Faulted;
  slot.reason = reason;
}

function isDisabled(slot: Slot, contributionId: string): boolean {
  return slot.disabledContributions.some((d) => d === contributionId || d.startsWith(`${contributionId}:`));
}

// One operation at a time, in arrival order, as the .NET host's SemaphoreSlim(1, 1). A waiter whose signal
// aborts leaves the queue with the signal's reason; its turn passes to the next.
class Gate {
  #tail: Promise<void> = Promise.resolve();

  async enter(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.#tail;
    this.#tail = previous.then(() => turn);
    try {
      await waitFor(previous, signal);
    } catch (error) {
      void previous.then(release);
      throw error;
    }
    return release;
  }
}

// Waits for `promise`, or rejects with the signal's reason when it aborts first.
function waitFor(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return promise;
  signal.throwIfAborted();
  return new Promise<void>((resolve, rejectWait) => {
    const onAbort = (): void => rejectWait(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, (error: unknown) => {
      signal.removeEventListener('abort', onAbort);
      rejectWait(error);
    });
  });
}

/**
 * The plugin lifecycle under the app-extension profile. Install and uninstall change the active set only by
 * atomically replacing the lock; running plugins are unaffected until the host is started again.
 */
export class PluginHost implements AsyncDisposable {
  readonly #options: PluginHostOptions;
  readonly #invoker: PluginInvoker;
  readonly #policy: PluginPolicy;
  readonly #packagePolicy: PackagePolicy;
  readonly #runtimeExecutables: Readonly<Record<string, string>>;
  readonly #gate = new Gate();
  readonly #slots = new Map<string, Slot>();
  #currentLock: PluginLock | undefined;
  #activationOrder: readonly string[] = [];
  #disposed = false;

  /** Creates a host. Nothing is read until {@link discover}. */
  constructor(options: PluginHostOptions) {
    if (options === null || typeof options !== 'object') throw new TypeError('options is required.');
    this.#options = options;
    this.#runtimeExecutables = options.runtimeExecutables ?? {};
    this.#policy = options.policy ?? new DenyAllPolicy();
    this.#packagePolicy = options.packagePolicy ?? {};
    this.#invoker = options.invoker ?? new ProcessPluginInvoker({ runtimeExecutables: this.#runtimeExecutables });
  }

  /** Runs discover, validate, resolve and activate in order. */
  async start(signal?: AbortSignal): Promise<HostInspection> {
    await this.discover(signal);
    await this.validate(signal);
    await this.resolve(signal);
    await this.activate(signal);
    return this.inspect();
  }

  /** Reads the lock. Every entry becomes Discovered; nothing else is looked at. Refused while any plugin is Active. */
  async discover(signal?: AbortSignal): Promise<void> {
    const release = await this.#enter(signal);
    try {
      if ([...this.#slots.values()].some((s) => s.state === PluginState.Active)) {
        throw Object.assign(new Error('deactivate active plugins before discovering again'), { code: 'host-active' });
      }
      this.#slots.clear();
      this.#activationOrder = [];
      this.#currentLock = this.#options.store.readLock();
      for (const entry of this.#currentLock?.plugins ?? []) {
        const slot = newSlot(entry);
        if (this.#currentLock!.hostId !== this.#options.host.hostId) {
          reject(slot, 'lock-host-mismatch: the lock was resolved for another host');
        }
        this.#slots.set(entry.id, slot);
      }
    } finally {
      release();
    }
  }

  /** Verifies every discovered package and checks it against its lock entry. */
  async validate(signal?: AbortSignal): Promise<void> {
    const release = await this.#enter(signal);
    try {
      for (const slot of [...this.#slots.values()].filter((s) => s.state === PluginState.Discovered)) {
        let directory: string;
        try {
          directory = this.#options.store.directoryOf(slot.entry);
        } catch (error) {
          if (!(error instanceof PackageFileError)) throw error;
          reject(slot, `lock-path-invalid: ${error.message}`);
          continue;
        }
        const verification = await PackageVerifier.verify(directory, this.#packagePolicy, signal);
        const mismatch = lockMismatch(slot.entry, verification);
        if (mismatch !== undefined) {
          reject(slot, mismatch);
          continue;
        }
        slot.directory = directory;
        slot.verification = verification;
        slot.state = PluginState.Validated;
      }
    } finally {
      release();
    }
  }

  /** Resolves the validated set with the lock's versions pinned. */
  async resolve(signal?: AbortSignal): Promise<void> {
    const release = await this.#enter(signal);
    try {
      const validated = [...this.#slots.values()].filter((s) => s.state === PluginState.Validated);
      const result = PluginResolver.resolve(this.#options.host, validated.map((s) => candidate(s.verification!)), pinsOf(this.#currentLock));
      for (const slot of validated) {
        const outcome = result.byIdentity.get(identityOf(slot.verification!.extension!));
        if (outcome === undefined) {
          reject(slot, 'resolution produced no outcome');
          continue;
        }
        slot.disabledContributions.push(...outcome.disabledContributions);
        if (outcome.state === ResolutionStates.Resolved) {
          slot.state = PluginState.Resolved;
        } else if (outcome.state === ResolutionStates.NotSelected) {
          slot.state = PluginState.NotSelected;
          if (outcome.reason === undefined) delete slot.reason;
          else slot.reason = outcome.reason;
        } else {
          reject(slot, outcome.reason ?? 'rejected');
        }
      }
      this.#activationOrder = Object.freeze(result.activationOrder.map((c) => c.identity));
    } finally {
      release();
    }
  }

  /**
   * In activation order: applies the policy, refuses a plugin whose required dependency did not activate,
   * re-checks the package digest, selects the runtime, loads command schemas and data contributions, and marks
   * the plugin Active.
   */
  async activate(signal?: AbortSignal): Promise<void> {
    const release = await this.#enter(signal);
    try {
      const byIdentity = new Map<string, Slot>();
      for (const slot of this.#slots.values()) {
        if (slot.verification?.extension !== undefined) byIdentity.set(identityOf(slot.verification.extension), slot);
      }
      for (const identity of this.#activationOrder) {
        const slot = byIdentity.get(identity);
        if (slot === undefined || slot.state !== PluginState.Resolved) continue;
        await this.#activateOne(slot, signal);
      }
    } finally {
      release();
    }
  }

  /**
   * Runs a command contribution. The input is validated before the process starts and the envelope after it
   * exits; see {@link InvocationResult}. Deactivating the plugin cancels the invocation.
   */
  async invoke(pluginId: string, contributionId: string, input: JsonValue, options: InvokeOptions = {}): Promise<InvocationResult> {
    let slot: Slot;
    let command: PluginCommand;
    let signal: AbortSignal;
    const release = await this.#enter(options.signal);
    try {
      slot = this.#activeSlot(pluginId);
      const contribution = slot.verification!.extension!.contributions.find((c) => c.id === contributionId);
      if (contribution === undefined) throw new PluginUnavailableError(`${pluginId} has no contribution ${contributionId}`);
      if (contribution.kind !== ContributionKinds.Command || isDisabled(slot, contributionId)) {
        throw new PluginUnavailableError(`${pluginId}/${contributionId} is not an enabled command contribution`);
      }
      command = findCommand(slot.verification!.manifest!, contribution.command!)!;
      signal = options.signal === undefined ? slot.stopping.signal : AbortSignal.any([options.signal, slot.stopping.signal]);
      slot.inFlight++;
    } finally {
      release();
    }

    try {
      const secrets: Record<string, string> = {};
      for (const secretId of slot.decision!.grantedSecrets) {
        const value = this.#options.secrets?.getSecret(pluginId, secretId);
        if (value !== undefined && value !== null) {
          Object.defineProperty(secrets, secretId, { value, enumerable: true, writable: true, configurable: true });
        }
      }
      const schemas = slot.commandSchemas.get(command.id)!;
      return await this.#invoker.invoke({
        packageDirectory: slot.directory!,
        manifest: slot.verification!.manifest!,
        runtime: slot.runtime!,
        command,
        input,
        workRoot: this.#options.workRoot,
        ...(options.configPath === undefined ? {} : { configPath: options.configPath }),
        dryRun: options.dryRun ?? false,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        secrets,
        ...(this.#options.cacheRoot === undefined ? {} : { cacheDirectory: join(this.#options.cacheRoot, pluginId) }),
        ...(options.outputDirectory === undefined ? {} : { outputDirectory: options.outputDirectory }),
        inputSchema: schemas.input,
        outputSchema: schemas.output,
        signal,
      });
    } finally {
      // Only a deactivation waits on `drained`: resolving it earlier would let a later deactivation return
      // while a newer invocation still runs.
      if (--slot.inFlight === 0 && slot.state === PluginState.Stopping) slot.markDrained();
    }
  }

  /**
   * The validated document of a data contribution, as a copy. Fails closed: a point that registers no data
   * schema, or a document that does not satisfy it, makes the contribution unavailable.
   */
  getData(pluginId: string, contributionId: string): JsonValue {
    this.#throwIfDisposed();
    const slot = this.#activeSlot(pluginId);
    if (!slot.data.has(contributionId)) {
      throw new PluginUnavailableError(`${pluginId}/${contributionId} is not an enabled data contribution`);
    }
    return structuredClone(slot.data.get(contributionId)!);
  }

  /**
   * Deactivates `pluginId`, or every active plugin when it is omitted: cancels in-flight invocations and waits
   * for them to return. Dependents are deactivated first.
   */
  async deactivate(pluginId?: string, signal?: AbortSignal): Promise<void> {
    this.#throwIfDisposed();
    await this.#deactivate(pluginId, signal);
  }

  /** A snapshot of every locked plugin. */
  inspect(): HostInspection {
    this.#throwIfDisposed();
    const plugins = [...this.#slots.values()]
      .sort((a, b) => ordinal(a.entry.id, b.entry.id))
      .map((s): PluginStatus => {
        const runtime = s.runtime?.id ?? s.entry.runtime;
        return Object.freeze({
          id: s.entry.id,
          version: s.entry.version,
          state: s.state,
          ...(s.reason === undefined ? {} : { reason: s.reason }),
          mode: s.entry.mode,
          contentDigest: s.entry.contentDigest,
          ...(runtime === undefined ? {} : { runtime }),
          grantedCapabilities: Object.freeze([...(s.decision?.grantedCapabilities ?? [])]),
          grantedSecrets: Object.freeze([...(s.decision?.grantedSecrets ?? [])]),
          disabledContributions: Object.freeze([...s.disabledContributions]),
          skippedChecks: Object.freeze([...(s.verification?.skippedChecks ?? [])]),
        });
      });
    return Object.freeze({
      host: this.#options.host,
      lockGeneration: this.#currentLock?.generation ?? 0,
      plugins: Object.freeze(plugins),
      activationOrder: this.#activationOrder,
    });
  }

  /**
   * Stores `sourceDirectory` and commits a lock that includes it, replacing any other version of the same
   * plugin. The lock changes only if the package verifies, the whole resulting set still resolves, and the
   * policy allows the plugin; otherwise the committed lock is untouched.
   */
  async install(sourceDirectory: string, signal?: AbortSignal): Promise<InstallResult> {
    const release = await this.#enter(signal);
    try {
      const stored = await this.#options.store.store(sourceDirectory, this.#packagePolicy, signal);
      if (!stored.verification.isAccepted) {
        return failed(`${stored.verification.outcome}: ${stored.verification.detail ?? ''}`);
      }
      const incoming = stored.verification;
      const extension = incoming.extension!;
      const pluginId = extension.pluginId;
      const committed: PluginLock = this.#options.store.readLock()
        ?? { lockVersion: 1, generation: 0, hostId: this.#options.host.hostId, plugins: [] };
      if (committed.hostId !== this.#options.host.hostId) {
        return failed('lock-host-mismatch: the committed lock was resolved for another host');
      }

      const others = await this.#verifyLocked(PluginLocks.without(committed, pluginId), signal);
      if (others.problem !== undefined) return failed(others.problem);

      const candidates = [...others.verified.map(candidate), candidate(incoming)];
      const resolution = PluginResolver.resolve(this.#options.host, candidates, pinsOf(PluginLocks.without(committed, pluginId)));
      for (const c of candidates) {
        const outcome = resolution.byIdentity.get(c.identity);
        if (outcome === undefined || outcome.state !== ResolutionStates.Resolved) {
          return failed(c.descriptor.pluginId === pluginId
            ? `${c.identity} does not resolve: ${outcome?.reason ?? ''}`
            : `installing ${identityOf(extension)} would leave ${c.identity} unresolved: ${outcome?.reason ?? ''}`);
        }
      }

      const decision = this.#policy.evaluate(policyRequest(incoming));
      if (!decision.allowed) return failed(decision.reason ?? 'policy-denied');

      const runtime = this.#selectRuntime(stored.directory!, incoming.manifest!, undefined);
      if (runtime === undefined) return failed('no-runtime: no declared runtime can be started by this host');

      const entry: LockEntry = Object.freeze({
        id: pluginId,
        version: extension.pluginVersion,
        contentDigest: incoming.contentDigest!,
        mode: incoming.descriptor!.mode,
        path: stored.lockPath!,
        runtime: runtime.id,
        grantedCapabilities: Object.freeze([...decision.grantedCapabilities]),
        grantedSecrets: Object.freeze([...decision.grantedSecrets]),
      });
      const next: PluginLock = { ...PluginLocks.with(committed, entry), generation: committed.generation + 1 };
      await this.#options.store.commitLock(next);
      return Object.freeze({ succeeded: true, entry, generation: next.generation });
    } finally {
      release();
    }
  }

  /**
   * Commits a lock without `pluginId`. Refused when another locked plugin requires it. The package directory
   * stays until {@link PluginStore.prune}.
   */
  async uninstall(pluginId: string, signal?: AbortSignal): Promise<InstallResult> {
    const release = await this.#enter(signal);
    try {
      const committed = this.#options.store.readLock();
      if (committed === undefined || PluginLocks.find(committed, pluginId) === undefined) {
        return failed(`${pluginId} is not installed`);
      }
      const others = await this.#verifyLocked(PluginLocks.without(committed, pluginId), signal);
      const dependent = others.verified.find((v) => v.extension!.dependencies.some((d) => d.id === pluginId && d.optional !== true));
      if (dependent !== undefined) return failed(`${identityOf(dependent.extension!)} requires ${pluginId}`);

      const next: PluginLock = { ...PluginLocks.without(committed, pluginId), generation: committed.generation + 1 };
      await this.#options.store.commitLock(next);
      return Object.freeze({ succeeded: true, generation: next.generation });
    } finally {
      release();
    }
  }

  /** Deactivates every plugin, then refuses every later call, a second dispose included. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#throwIfDisposed();
    // Refused from here on, so a call queued on the gate while the plugins drain cannot activate one again.
    this.#disposed = true;
    await this.#deactivate(undefined, undefined);
  }

  #throwIfDisposed(): void {
    if (this.#disposed) throw new HostDisposedError();
  }

  async #enter(signal: AbortSignal | undefined): Promise<() => void> {
    this.#throwIfDisposed();
    const release = await this.#gate.enter(signal);
    if (this.#disposed) {
      release();
      throw new HostDisposedError();
    }
    return release;
  }

  async #deactivate(pluginId: string | undefined, signal: AbortSignal | undefined): Promise<void> {
    let stopping: Slot[];
    let release = await this.#gate.enter(signal);
    try {
      const targets = pluginId === undefined
        ? [...this.#slots.values()].filter((s) => s.state === PluginState.Active)
        : this.#dependentsClosure(pluginId);
      const order = new Map(this.#activationOrder.map((identity, index) => [identity, index] as const));
      const rank = (s: Slot): number => {
        const extension = s.verification?.extension;
        return extension === undefined ? -1 : order.get(identityOf(extension)) ?? -1;
      };
      stopping = [...targets].sort((a, b) => rank(b) - rank(a));
      for (const slot of stopping) {
        slot.state = PluginState.Stopping;
        slot.stopping.abort();
        if (slot.inFlight === 0) slot.markDrained();
      }
    } finally {
      release();
    }

    for (const slot of stopping) await waitFor(slot.drained, signal);

    release = await this.#gate.enter(signal);
    try {
      for (const slot of stopping) slot.state = PluginState.Stopped;
    } finally {
      release();
    }
  }

  // Every locked plugin that still verifies, and the first problem with one that does not. All of them are
  // verified, so that uninstall sees a dependent listed after a broken entry.
  async #verifyLocked(lock: PluginLock, signal?: AbortSignal): Promise<{ verified: PackageVerification[]; problem?: string }> {
    const verified: PackageVerification[] = [];
    let problem: string | undefined;
    for (const entry of lock.plugins) {
      let verification: PackageVerification;
      try {
        verification = await PackageVerifier.verify(this.#options.store.directoryOf(entry), this.#packagePolicy, signal);
      } catch (error) {
        if (!(error instanceof PackageFileError)) throw error;
        problem ??= `${entry.id}: ${error.message}`;
        continue;
      }
      const mismatch = lockMismatch(entry, verification);
      if (mismatch !== undefined) {
        problem ??= `locked plugin ${entry.id} no longer verifies: ${mismatch}`;
        continue;
      }
      verified.push(verification);
    }
    return problem === undefined ? { verified } : { verified, problem };
  }

  async #activateOne(slot: Slot, signal: AbortSignal | undefined): Promise<void> {
    const extension = slot.verification!.extension!;
    for (const dependency of extension.dependencies.filter((d) => d.optional !== true)) {
      if (this.#slots.get(dependency.id)?.state !== PluginState.Active) {
        reject(slot, `${ResolutionReasons.DependencyRejected}: ${dependency.id} did not activate`);
        return;
      }
    }

    const decision = this.#policy.evaluate(policyRequest(slot.verification!));
    if (!decision.allowed) {
      reject(slot, decision.reason ?? 'policy-denied');
      return;
    }
    slot.decision = decision;
    slot.state = PluginState.Enabled;

    const again = await PackageVerifier.verify(slot.directory!, this.#packagePolicy, signal);
    const mismatch = lockMismatch(slot.entry, again);
    if (mismatch !== undefined) {
      fault(slot, mismatch);
      return;
    }
    slot.verification = again;
    const manifest = again.manifest!;
    const runtime = this.#selectRuntime(slot.directory!, manifest, slot.entry.runtime ?? null);
    if (runtime === undefined) {
      delete slot.runtime;
      fault(slot, 'no-runtime: no declared runtime can be started by this host');
      return;
    }
    slot.runtime = runtime;

    try {
      for (const contribution of again.extension!.contributions.filter((c) => !isDisabled(slot, c.id))) {
        if (contribution.kind === ContributionKinds.Command) {
          const command = findCommand(manifest, contribution.command!)!;
          if (!slot.commandSchemas.has(command.id)) {
            if (typeof command.inputSchema !== 'string' || typeof command.outputSchema !== 'string') {
              throw new PackageFileError(`command ${command.id} does not declare inputSchema and outputSchema`);
            }
            slot.commandSchemas.set(command.id, {
              input: await loadSchema(slot, command.inputSchema, signal),
              output: await loadSchema(slot, command.outputSchema, signal),
            });
          }
        } else if (contribution.kind === ContributionKinds.Data) {
          const problem = await this.#loadData(slot, contribution, signal);
          if (problem !== undefined) slot.disabledContributions.push(`${contribution.id}: ${problem}`);
        }
      }
    } catch (error) {
      // The failures .NET faults the plugin for (PackageFileException, JsonSchemaException, JsonException,
      // IOException); anything else, an abort included, is the caller's.
      if (!isPluginFault(error)) throw error;
      fault(slot, `activation-failed: ${error.message}`);
      return;
    }

    slot.state = PluginState.Active;
  }

  async #loadData(slot: Slot, contribution: Contribution, signal: AbortSignal | undefined): Promise<string | undefined> {
    const point = this.#options.host.points.find((p) => p.id === contribution.point);
    if (point === undefined || point.dataSchema === undefined || point.dataSchema === null) {
      return 'data-schema-missing: the point registers no data schema';
    }
    const bytes = await PackageFiles.read(slot.directory!, slot.verification!.descriptor!, contribution.data!, PackageVerifier.maxDocumentBytes, signal);
    const document = tryParseStrictJson(bytes);
    if (document === undefined) return 'data-invalid: the document is not strict JSON';

    const schema = schemaWithId(point.dataSchema, `urn:subzerodev-host:${escapeDataString(this.#options.host.hostId)}:point:${escapeDataString(point.id)}`);
    const result = CommandSchema.validate(schema, document);
    if (!result.valid) return `data-invalid: ${result.errors[0]}`;
    slot.data.set(contribution.id, document);
    return undefined;
  }

  #selectRuntime(directory: string, manifest: PluginManifest, preferred: string | null | undefined): PluginRuntime | undefined {
    if (preferred !== undefined && preferred !== null) {
      const runtimes = (manifest['runtimes'] as readonly PluginRuntime[] | undefined) ?? [];
      const locked = runtimes.find((r) => r.id === preferred);
      return locked !== undefined && EntrypointResolver.resolve(directory, locked, this.#runtimeExecutables).argv !== undefined
        ? locked
        : undefined;
    }
    return EntrypointResolver.select(directory, manifest, this.#runtimeExecutables);
  }

  #activeSlot(pluginId: string): Slot {
    const slot = this.#slots.get(pluginId);
    if (slot === undefined || slot.state !== PluginState.Active) throw new PluginUnavailableError(`${pluginId} is not active`);
    return slot;
  }

  #dependentsClosure(pluginId: string): Slot[] {
    const result: Slot[] = [];
    const pending = [pluginId];
    const seen = new Set<string>();
    while (pending.length > 0) {
      const id = pending.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const slot = this.#slots.get(id);
      if (slot === undefined || slot.state !== PluginState.Active) continue;
      result.push(slot);
      for (const dependent of this.#slots.values()) {
        if (dependent.verification?.extension?.dependencies.some((d) => d.id === id && d.optional !== true) === true) {
          pending.push(dependent.entry.id);
        }
      }
    }
    return result;
  }
}

function failed(reason: string): InstallResult {
  return Object.freeze({ succeeded: false, reason, generation: 0 });
}

function candidate(verification: PackageVerification): ResolutionCandidate {
  return resolutionCandidate(verification.extension!, verification.manifest!.commands.map((c) => c.id));
}

function pinsOf(lock: PluginLock | undefined): Record<string, string> {
  const pins: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const entry of lock?.plugins ?? []) pins[entry.id] = entry.version;
  return pins;
}

function policyRequest(verification: PackageVerification): PluginPolicyRequest {
  return {
    manifest: verification.manifest!,
    extension: verification.extension!,
    contentDigest: verification.contentDigest!,
    mode: verification.descriptor!.mode,
    skippedChecks: verification.skippedChecks,
  };
}

function lockMismatch(entry: LockEntry, verification: PackageVerification): string | undefined {
  if (!verification.isAccepted) return `${verification.outcome}: ${verification.detail ?? ''}`;
  const extension = verification.extension!;
  if (extension.pluginId !== entry.id || extension.pluginVersion !== entry.version) {
    return `identity-mismatch: the package is ${identityOf(extension)}, the lock names ${entry.id}@${entry.version}`;
  }
  if (verification.contentDigest !== entry.contentDigest) return 'digest-mismatch: the package differs from the locked content digest';
  return verification.descriptor!.mode !== entry.mode ? 'mode-mismatch: the package mode differs from the lock' : undefined;
}

// A schema a plugin or the host supplied that cannot be compiled: .NET's JsonSchemaException.
class SchemaLoadError extends Error {
  override readonly name = 'SchemaLoadError';
}

function isPluginFault(error: unknown): error is Error {
  if (error instanceof PackageFileError || error instanceof SchemaLoadError || error instanceof SyntaxError) return true;
  // A file system error, .NET's IOException.
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string' && 'syscall' in error;
}

function findCommand(manifest: PluginManifest, id: string): PluginCommand | undefined {
  return manifest.commands.find((c) => c.id === id);
}

async function loadSchema(slot: Slot, relativePath: string, signal: AbortSignal | undefined): Promise<CommandSchema> {
  const bytes = await PackageFiles.read(slot.directory!, slot.verification!.descriptor!, relativePath, maxSchemaBytes, signal);
  const document = parseStrictJson(bytes);
  const retrieval = `urn:subzerodev-plugin:${escapeDataString(slot.entry.id)}:${escapeDataString(slot.entry.version)}:${escapeDataString(relativePath.replaceAll('\\', '/'))}`;
  return schemaWithId(document, retrieval);
}

// A set holding `schema`, identified by its own `$id` when it has one (an absolute URI without a fragment),
// otherwise by `retrieval`, and compiled now, as the .NET JsonSchemaSet.Add does, so a schema that cannot be
// used faults the plugin at activation rather than failing every invocation.
function schemaWithId(schema: JsonValue, retrieval: string): CommandSchema {
  let record: Record<string, unknown>;
  let id = retrieval;
  if (typeof schema === 'boolean') {
    record = { $id: retrieval, allOf: [schema] };
  } else if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new SchemaLoadError('A schema must be an object or a boolean.');
  } else if (!Object.hasOwn(schema, '$id')) {
    record = { ...(schema as Record<string, unknown>), $id: retrieval };
  } else {
    record = schema as Record<string, unknown>;
    const own = record['$id'];
    if (typeof own !== 'string' || !URL.canParse(own) || new URL(own).hash.length > 1) {
      throw new SchemaLoadError('$id must be an absolute URI without a fragment.');
    }
    id = own;
  }
  try {
    const set = new SchemaSet().add(record);
    set.validate(id, null);
    return { set, id };
  } catch (error) {
    throw new SchemaLoadError(error instanceof Error ? error.message : String(error));
  }
}

// .NET Uri.EscapeDataString: percent-encodes everything but the RFC 3986 unreserved characters.
function escapeDataString(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function ordinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
