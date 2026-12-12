// The app-extension profile resolution algorithm (design/20-contract.md, Policy and resolution). Counterpart
// of the .NET PluginResolver: the same phases in the same order, so a candidate set gets the same outcomes,
// reasons, disabled contributions and activation order from either host.
import { PluginVersion, VersionRange } from '../versioning.js';
import {
  ContributionKinds,
  identityOf,
  type DependencyDeclaration,
  type ExtensionDescriptor,
  type ExtensionPoint,
  type HostDescription,
} from './model.js';

/** A plugin offered for resolution: its extension descriptor and its manifest's command IDs. */
export interface ResolutionCandidate {
  readonly descriptor: ExtensionDescriptor;
  readonly commands: readonly string[];
  /** `pluginId@pluginVersion`. */
  readonly identity: string;
}

export const ResolutionStates = Object.freeze({
  Resolved: 'resolved',
  Rejected: 'rejected',
  NotSelected: 'not-selected',
} as const);

/** Rejection reasons, in the order the profile checks them. */
export const ResolutionReasons = Object.freeze({
  DuplicateIdentity: 'duplicate-identity',
  DescriptorInvalid: 'descriptor-invalid',
  HostMismatch: 'host-mismatch',
  ProfileUnsupported: 'profile-unsupported',
  HostApiUnsupported: 'host-api-unsupported',
  PrereleaseRefused: 'prerelease-refused',
  PointUnknown: 'point-unknown',
  PointApiUnsupported: 'point-api-unsupported',
  KindNotAllowed: 'kind-not-allowed',
  DependencyMissing: 'dependency-missing',
  DependencyVersionMismatch: 'dependency-version-mismatch',
  DependencyCycle: 'dependency-cycle',
  DependencyRejected: 'dependency-rejected',
} as const);

export interface ResolutionOutcome {
  readonly state: string;
  readonly reason?: string;
  /** Contributions a resolved plugin disabled because an optional dependency is unavailable, sorted. */
  readonly disabledContributions: readonly string[];
}

export interface ResolutionResult {
  readonly candidates: readonly ResolutionCandidate[];
  /** One outcome per candidate, in candidate order. */
  readonly outcomes: readonly ResolutionOutcome[];
  /** Outcomes keyed by `pluginId@pluginVersion`. With duplicate identities the last one wins, and all of them are rejected. */
  readonly byIdentity: ReadonlyMap<string, ResolutionOutcome>;
  /** Resolved candidates in dependency order: every plugin after the plugins it depends on. */
  readonly activationOrder: readonly ResolutionCandidate[];
}

const none: readonly string[] = Object.freeze([]);

// A map nobody can change: a frozen Map still has a working set, delete and clear.
class ReadOnlyMap<K, V> implements ReadonlyMap<K, V> {
  readonly #map: Map<K, V>;

  constructor(map: Map<K, V>) {
    this.#map = map;
    Object.freeze(this);
  }

  get size(): number {
    return this.#map.size;
  }

  get(key: K): V | undefined {
    return this.#map.get(key);
  }

  has(key: K): boolean {
    return this.#map.has(key);
  }

  forEach(callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void {
    this.#map.forEach((value, key) => callback.call(thisArg, value, key, this));
  }

  entries(): MapIterator<[K, V]> {
    return this.#map.entries();
  }

  keys(): MapIterator<K> {
    return this.#map.keys();
  }

  values(): MapIterator<V> {
    return this.#map.values();
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.#map[Symbol.iterator]();
  }
}

function outcome(state: string, reason?: string, disabled: readonly string[] = none): ResolutionOutcome {
  return Object.freeze({ state, ...(reason === undefined ? {} : { reason }), disabledContributions: disabled });
}

const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const dependenciesOf = (d: ExtensionDescriptor): readonly DependencyDeclaration[] => d.dependencies ?? [];
const contributionsOf = (d: ExtensionDescriptor) => d.contributions ?? [];

/** A candidate for `descriptor` whose manifest declares `commands`. */
export function resolutionCandidate(descriptor: ExtensionDescriptor, commands: readonly string[]): ResolutionCandidate {
  return Object.freeze({ descriptor, commands: Object.freeze([...commands]), identity: identityOf(descriptor) });
}

/**
 * Per-candidate checks, one version per plugin ID (the locked version when it is acceptable), required
 * dependencies, cycles, then propagation of rejection to a fixed point. Deterministic for a given input order.
 */
export const PluginResolver = Object.freeze({
  /**
   * @param host The host and its extension points.
   * @param candidates Every discovered candidate.
   * @param locked The locked version text per plugin ID, if any.
   */
  resolve(
    host: HostDescription,
    candidates: readonly ResolutionCandidate[],
    locked: Readonly<Record<string, string>> = {},
  ): ResolutionResult {
    const state: (ResolutionOutcome | undefined)[] = candidates.map(() => undefined);
    const hostProfile = PluginVersion.parse(host.profile ?? '1.0.0');
    const hostApi = PluginVersion.parse(host.hostApi);
    const allowPrerelease = host.allowPrerelease ?? false;
    const points = new Map(host.points.map((p) => [p.id, p] as const));
    const reject = (i: number, reason: string): void => {
      state[i] = outcome(ResolutionStates.Rejected, reason);
    };

    // Phase 1: per-candidate checks; the first failure wins.
    const seen = new Map<string, number>();
    for (const c of candidates) {
      const identity = identityOf(c.descriptor);
      seen.set(identity, (seen.get(identity) ?? 0) + 1);
    }

    candidates.forEach((c, i) => {
      const reason = checkCandidate(c, seen, host, hostProfile, hostApi, allowPrerelease, points);
      if (reason !== undefined) reject(i, reason);
    });

    // Phase 2: one version per ID.
    const byId = new Map<string, number[]>();
    candidates.forEach((c, i) => {
      if (state[i] !== undefined) return;
      const id = c.descriptor.pluginId;
      const list = byId.get(id);
      if (list === undefined) byId.set(id, [i]);
      else list.push(i);
    });

    const selected = new Map<string, number>();
    for (const [id, indices] of byId) {
      const lockedVersion = Object.hasOwn(locked, id) ? locked[id] : undefined;
      let pick = lockedVersion === undefined ? -1 : indices.find((i) => candidates[i]!.descriptor.pluginVersion === lockedVersion) ?? -1;
      if (pick < 0) {
        pick = indices[0]!;
        for (const i of indices.slice(1)) {
          if (versionOf(candidates[pick]!).compareTo(versionOf(candidates[i]!)) < 0) pick = i;
        }
      }

      selected.set(id, pick);
      for (const i of indices) {
        if (i !== pick) state[i] = outcome(ResolutionStates.NotSelected);
      }
    }

    const live = (): number[] => [...selected.values()].filter((i) => state[i] === undefined);
    const target = (d: DependencyDeclaration): number | undefined => selected.get(d.id);
    const inRange = (d: DependencyDeclaration): boolean => {
      const t = target(d);
      return t !== undefined && VersionRange.parse(d.range).isSatisfiedBy(versionOf(candidates[t]!), allowPrerelease);
    };

    // Phase 3: required edges.
    for (const i of live()) {
      for (const d of dependenciesOf(candidates[i]!.descriptor)) {
        if (d.optional === true) continue;
        if (target(d) === undefined) {
          reject(i, ResolutionReasons.DependencyMissing);
          break;
        }

        if (!inRange(d)) {
          reject(i, ResolutionReasons.DependencyVersionMismatch);
          break;
        }
      }
    }

    // Phase 4: cycles over edges between live plugins; an optional edge counts when its target is in range.
    const alive = live();
    const aliveSet = new Set(alive);
    const edges = (i: number): number[] =>
      dependenciesOf(candidates[i]!.descriptor)
        .filter((d) => inRange(d) && aliveSet.has(target(d)!))
        .map((d) => target(d)!);
    for (const component of stronglyConnected(alive, edges)) {
      if (component.length > 1) {
        for (const member of component) reject(member, ResolutionReasons.DependencyCycle);
      }
    }

    // Phase 5: a plugin whose required dependency is rejected is rejected, to a fixed point.
    for (let changed = true; changed; ) {
      changed = false;
      for (const i of live()) {
        const rejectedDependency = dependenciesOf(candidates[i]!.descriptor).some((d) => {
          const t = target(d);
          return d.optional !== true && t !== undefined && state[t] !== undefined;
        });
        if (rejectedDependency) {
          reject(i, ResolutionReasons.DependencyRejected);
          changed = true;
        }
      }
    }

    // Resolved plugins disable contributions whose optional dependency is unavailable. The resolved set is
    // fixed before any outcome is written, so a plugin earlier in the list never reads as unavailable.
    const resolved = live();
    const resolvedSet = new Set(resolved);
    const disabledOf = resolved.map((i) => {
      const descriptor = candidates[i]!.descriptor;
      const unavailable = new Set(
        dependenciesOf(descriptor)
          .filter((d) => d.optional === true && (!inRange(d) || !resolvedSet.has(target(d)!)))
          .map((d) => d.id),
      );
      return contributionsOf(descriptor)
        .filter((k) => (k.dependsOn ?? []).some((id) => unavailable.has(id)))
        .map((k) => k.id)
        .sort(ordinal);
    });
    resolved.forEach((i, n) => {
      const disabled = disabledOf[n]!;
      state[i] = outcome(ResolutionStates.Resolved, undefined, disabled.length > 0 ? Object.freeze(disabled) : none);
    });

    const outcomes = Object.freeze(state.map((s) => s!));
    const outcomeOf = new Map<string, ResolutionOutcome>();
    candidates.forEach((c, i) => outcomeOf.set(identityOf(c.descriptor), outcomes[i]!));
    const byIdentity = new ReadOnlyMap(outcomeOf);
    const activationOrder = topologicalOrder(resolved, (i) =>
      dependenciesOf(candidates[i]!.descriptor)
        .filter((d) => inRange(d) && resolvedSet.has(target(d)!))
        .map((d) => target(d)!),
    ).map((i) => candidates[i]!);

    return Object.freeze({
      candidates: Object.freeze([...candidates]),
      outcomes,
      byIdentity,
      activationOrder: Object.freeze(activationOrder),
    });
  },

  /** Whether a descriptor is internally consistent beyond what its schema can say. */
  isDescriptorConsistent(descriptor: ExtensionDescriptor, commands: readonly string[]): boolean {
    if (PluginVersion.tryParse(descriptor.pluginVersion) === undefined
      || PluginVersion.tryParse(descriptor.requires?.pluginContractProfile) === undefined) {
      return false;
    }

    const dependencies = dependenciesOf(descriptor);
    const contributions = contributionsOf(descriptor);
    const ranges = [descriptor.requires.hostApi, ...dependencies.map((d) => d.range), ...contributions.map((k) => k.pointApi)];
    if (ranges.some((r) => VersionRange.tryParse(r) === undefined)) return false;

    const dependencyIds = dependencies.map((d) => d.id);
    if (new Set(dependencyIds).size !== dependencyIds.length || dependencyIds.includes(descriptor.pluginId)) return false;

    const contributionIds = contributions.map((k) => k.id);
    if (new Set(contributionIds).size !== contributionIds.length) return false;

    const optional = new Set(dependencies.filter((d) => d.optional === true).map((d) => d.id));
    for (const k of contributions) {
      if (k.kind === ContributionKinds.Command && (k.command == null || !commands.includes(k.command))) return false;
      if ((k.dependsOn ?? []).some((id) => !optional.has(id))) return false;
    }

    return true;
  },
});

function checkCandidate(
  candidate: ResolutionCandidate,
  seen: ReadonlyMap<string, number>,
  host: HostDescription,
  hostProfile: PluginVersion,
  hostApi: PluginVersion,
  allowPrerelease: boolean,
  points: ReadonlyMap<string, ExtensionPoint>,
): string | undefined {
  const c = candidate.descriptor;
  if (seen.get(identityOf(c))! > 1) return ResolutionReasons.DuplicateIdentity;
  if (!PluginResolver.isDescriptorConsistent(c, candidate.commands)) return ResolutionReasons.DescriptorInvalid;
  if (c.requires.hostId !== host.hostId) return ResolutionReasons.HostMismatch;

  const profile = PluginVersion.parse(c.requires.pluginContractProfile);
  if (profile.major !== hostProfile.major || profile.minor > hostProfile.minor) return ResolutionReasons.ProfileUnsupported;
  if (!VersionRange.parse(c.requires.hostApi).isSatisfiedBy(hostApi, true)) return ResolutionReasons.HostApiUnsupported;
  if (PluginVersion.parse(c.pluginVersion).isPrerelease && !allowPrerelease) return ResolutionReasons.PrereleaseRefused;

  for (const k of contributionsOf(c)) {
    const point = points.get(k.point);
    if (point === undefined) return ResolutionReasons.PointUnknown;
    if (!VersionRange.parse(k.pointApi).isSatisfiedBy(PluginVersion.parse(point.api), true)) return ResolutionReasons.PointApiUnsupported;
    if (!point.kinds.includes(k.kind)) return ResolutionReasons.KindNotAllowed;
  }

  return undefined;
}

function versionOf(candidate: ResolutionCandidate): PluginVersion {
  return PluginVersion.parse(candidate.descriptor.pluginVersion);
}

/** Tarjan's algorithm, iterative so a deep chain cannot overflow the stack. */
function stronglyConnected(vertices: readonly number[], edges: (v: number) => number[]): number[][] {
  let index = 0;
  const indexOf = new Map<number, number>();
  const low = new Map<number, number>();
  const stack: number[] = [];
  const onStack = new Set<number>();
  const components: number[][] = [];

  for (const root of vertices) {
    if (indexOf.has(root)) continue;

    const work: { vertex: number; next: number[]; position: number }[] = [];
    indexOf.set(root, index);
    low.set(root, index++);
    stack.push(root);
    onStack.add(root);
    work.push({ vertex: root, next: edges(root), position: 0 });
    while (work.length > 0) {
      const { vertex: v, next, position } = work.pop()!;
      if (position < next.length) {
        work.push({ vertex: v, next, position: position + 1 });
        const w = next[position]!;
        const wIndex = indexOf.get(w);
        if (wIndex === undefined) {
          indexOf.set(w, index);
          low.set(w, index++);
          stack.push(w);
          onStack.add(w);
          work.push({ vertex: w, next: edges(w), position: 0 });
        } else if (onStack.has(w)) {
          low.set(v, Math.min(low.get(v)!, wIndex));
        }

        continue;
      }

      if (low.get(v) === indexOf.get(v)) {
        const component: number[] = [];
        let w: number;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          component.push(w);
        } while (w !== v);
        components.push(component);
      }

      if (work.length > 0) {
        const parent = work[work.length - 1]!.vertex;
        low.set(parent, Math.min(low.get(parent)!, low.get(v)!));
      }
    }
  }

  return components;
}

/**
 * Dependencies first; ties keep input order. The resolved set is acyclic by construction. A depth-first
 * post-order kept on an explicit stack, so a deep chain cannot overflow the call stack.
 */
function topologicalOrder(vertices: readonly number[], dependencies: (v: number) => number[]): number[] {
  const order: number[] = [];
  const seen = new Set<number>();
  for (const root of [...vertices].sort((a, b) => a - b)) {
    if (seen.has(root)) continue;
    seen.add(root);
    const work: { vertex: number; next: number[]; position: number }[] = [{ vertex: root, next: dependencies(root), position: 0 }];
    while (work.length > 0) {
      const top = work[work.length - 1]!;
      if (top.position < top.next.length) {
        const d = top.next[top.position++]!;
        if (!seen.has(d)) {
          seen.add(d);
          work.push({ vertex: d, next: dependencies(d), position: 0 });
        }

        continue;
      }

      work.pop();
      order.push(top.vertex);
    }
  }

  return order;
}
