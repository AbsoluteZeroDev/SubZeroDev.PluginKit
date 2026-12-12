using SubZeroDev.PluginKit.Model;
using SubZeroDev.PluginKit.Versioning;

namespace SubZeroDev.PluginKit.Hosting.Resolution;

/// <summary>A plugin offered for resolution: its extension descriptor and its manifest's command IDs.</summary>
public sealed record ResolutionCandidate(ExtensionDescriptor Descriptor, IReadOnlyList<string> Commands)
{
    public string Identity => Descriptor.Identity;
}

public static class ResolutionStates
{
    public const string Resolved = "resolved";
    public const string Rejected = "rejected";
    public const string NotSelected = "not-selected";
}

/// <summary>Rejection reasons, in the order the profile checks them.</summary>
public static class ResolutionReasons
{
    public const string DuplicateIdentity = "duplicate-identity";
    public const string DescriptorInvalid = "descriptor-invalid";
    public const string HostMismatch = "host-mismatch";
    public const string ProfileUnsupported = "profile-unsupported";
    public const string HostApiUnsupported = "host-api-unsupported";
    public const string PrereleaseRefused = "prerelease-refused";
    public const string PointUnknown = "point-unknown";
    public const string PointApiUnsupported = "point-api-unsupported";
    public const string KindNotAllowed = "kind-not-allowed";
    public const string DependencyMissing = "dependency-missing";
    public const string DependencyVersionMismatch = "dependency-version-mismatch";
    public const string DependencyCycle = "dependency-cycle";
    public const string DependencyRejected = "dependency-rejected";
}

public sealed record ResolutionOutcome(string State, string? Reason = null, IReadOnlyList<string>? DisabledContributions = null)
{
    public bool IsResolved => State == ResolutionStates.Resolved;
}

public sealed record ResolutionResult(IReadOnlyList<ResolutionCandidate> Candidates, IReadOnlyList<ResolutionOutcome> Outcomes)
{
    /// <summary>Outcomes keyed by <c>pluginId@pluginVersion</c>. With duplicate identities the last one wins, and all of them are rejected.</summary>
    public IReadOnlyDictionary<string, ResolutionOutcome> ByIdentity =>
        Candidates.Select((c, i) => (c.Identity, Outcomes[i]))
            .GroupBy(p => p.Identity, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.Last().Item2, StringComparer.Ordinal);

    /// <summary>Resolved candidates in dependency order: every plugin after the plugins it depends on.</summary>
    public IReadOnlyList<ResolutionCandidate> ActivationOrder { get; init; } = [];
}

/// <summary>
/// The app-extension profile resolution algorithm: per-candidate checks, one version per plugin ID
/// (the locked version when it is acceptable), required dependencies, cycles, then propagation of
/// rejection to a fixed point. Deterministic for a given input order.
/// </summary>
public static class PluginResolver
{
    /// <param name="host">The host and its extension points.</param>
    /// <param name="candidates">Every discovered candidate.</param>
    /// <param name="locked">The locked version text per plugin ID, if any.</param>
    public static ResolutionResult Resolve(
        HostDescription host,
        IReadOnlyList<ResolutionCandidate> candidates,
        IReadOnlyDictionary<string, string>? locked = null)
    {
        ArgumentNullException.ThrowIfNull(host);
        ArgumentNullException.ThrowIfNull(candidates);
        locked ??= new Dictionary<string, string>(StringComparer.Ordinal);

        var state = new ResolutionOutcome?[candidates.Count];
        var hostProfile = PluginVersion.Parse(host.Profile);
        var hostApi = PluginVersion.Parse(host.HostApi);
        var points = host.Points.ToDictionary(p => p.Id, StringComparer.Ordinal);

        void Reject(int i, string reason) => state[i] = new ResolutionOutcome(ResolutionStates.Rejected, reason);

        // Phase 1: per-candidate checks; the first failure wins.
        var seen = candidates.GroupBy(c => c.Identity, StringComparer.Ordinal).ToDictionary(g => g.Key, g => g.Count(), StringComparer.Ordinal);
        for (var i = 0; i < candidates.Count; i++)
        {
            var reason = CheckCandidate(candidates[i], seen, host, hostProfile, hostApi, points);
            if (reason is not null)
            {
                Reject(i, reason);
            }
        }

        // Phase 2: one version per ID.
        var selected = new Dictionary<string, int>(StringComparer.Ordinal);
        var byId = new Dictionary<string, List<int>>(StringComparer.Ordinal);
        var idOrder = new List<string>();
        for (var i = 0; i < candidates.Count; i++)
        {
            if (state[i] is not null)
            {
                continue;
            }

            var id = candidates[i].Descriptor.PluginId;
            if (!byId.TryGetValue(id, out var list))
            {
                byId[id] = list = [];
                idOrder.Add(id);
            }

            list.Add(i);
        }

        foreach (var id in idOrder)
        {
            var indices = byId[id];
            var pick = -1;
            if (locked.TryGetValue(id, out var lockedVersion))
            {
                pick = indices.FirstOrDefault(i => string.Equals(candidates[i].Descriptor.PluginVersion, lockedVersion, StringComparison.Ordinal), -1);
            }

            if (pick < 0)
            {
                pick = indices[0];
                foreach (var i in indices.Skip(1))
                {
                    if (VersionOf(candidates[pick]).CompareTo(VersionOf(candidates[i])) < 0)
                    {
                        pick = i;
                    }
                }
            }

            selected[id] = pick;
            foreach (var i in indices.Where(i => i != pick))
            {
                state[i] = new ResolutionOutcome(ResolutionStates.NotSelected);
            }
        }

        List<int> Live() => selected.Values.Where(i => state[i] is null).ToList();
        int? Target(DependencyDeclaration d) => selected.TryGetValue(d.Id, out var t) ? t : null;
        bool InRange(DependencyDeclaration d) =>
            Target(d) is { } t && VersionRange.Parse(d.Range).IsSatisfiedBy(VersionOf(candidates[t]), host.AllowPrerelease);

        // Phase 3: required edges.
        foreach (var i in Live())
        {
            foreach (var d in candidates[i].Descriptor.Dependencies.Where(d => !d.Optional))
            {
                if (Target(d) is null)
                {
                    Reject(i, ResolutionReasons.DependencyMissing);
                    break;
                }

                if (!InRange(d))
                {
                    Reject(i, ResolutionReasons.DependencyVersionMismatch);
                    break;
                }
            }
        }

        // Phase 4: cycles over edges between live plugins; an optional edge counts when its target is in range.
        var alive = Live();
        var aliveSet = alive.ToHashSet();
        List<int> Edges(int i) => candidates[i].Descriptor.Dependencies
            .Where(d => InRange(d) && aliveSet.Contains(Target(d)!.Value))
            .Select(d => Target(d)!.Value)
            .ToList();
        foreach (var component in StronglyConnected(alive, Edges))
        {
            if (component.Count > 1)
            {
                foreach (var member in component)
                {
                    Reject(member, ResolutionReasons.DependencyCycle);
                }
            }
        }

        // Phase 5: a plugin whose required dependency is rejected is rejected, to a fixed point.
        for (var changed = true; changed;)
        {
            changed = false;
            foreach (var i in Live())
            {
                if (candidates[i].Descriptor.Dependencies.Any(d => !d.Optional && Target(d) is { } t && state[t] is not null))
                {
                    Reject(i, ResolutionReasons.DependencyRejected);
                    changed = true;
                }
            }
        }

        // Resolved plugins disable contributions whose optional dependency is unavailable. The resolved set is
        // fixed before any outcome is written, so a plugin earlier in the list never reads as unavailable.
        var resolved = Live();
        var resolvedSet = resolved.ToHashSet();
        foreach (var i in resolved)
        {
            var descriptor = candidates[i].Descriptor;
            var unavailable = descriptor.Dependencies
                .Where(d => d.Optional && (!InRange(d) || !resolvedSet.Contains(Target(d)!.Value)))
                .Select(d => d.Id)
                .ToHashSet(StringComparer.Ordinal);
            var disabled = descriptor.Contributions
                .Where(k => k.DependsOn.Any(unavailable.Contains))
                .Select(k => k.Id)
                .Order(StringComparer.Ordinal)
                .ToList();
            state[i] = new ResolutionOutcome(ResolutionStates.Resolved, null, disabled.Count > 0 ? disabled : null);
        }

        return new ResolutionResult(candidates, state.Select(s => s!).ToList())
        {
            ActivationOrder = TopologicalOrder(resolved, i => candidates[i].Descriptor.Dependencies
                    .Where(d => InRange(d) && resolved.Contains(Target(d)!.Value))
                    .Select(d => Target(d)!.Value))
                .Select(i => candidates[i])
                .ToList(),
        };
    }

    /// <summary>Whether a descriptor is internally consistent beyond what its schema can say.</summary>
    public static bool IsDescriptorConsistent(ExtensionDescriptor descriptor, IReadOnlyCollection<string> commands)
    {
        ArgumentNullException.ThrowIfNull(descriptor);
        ArgumentNullException.ThrowIfNull(commands);
        if (!PluginVersion.TryParse(descriptor.PluginVersion, out _)
            || !PluginVersion.TryParse(descriptor.Requires.PluginContractProfile, out _))
        {
            return false;
        }

        var ranges = new[] { descriptor.Requires.HostApi }
            .Concat(descriptor.Dependencies.Select(d => d.Range))
            .Concat(descriptor.Contributions.Select(k => k.PointApi));
        if (ranges.Any(r => !VersionRange.TryParse(r, out _)))
        {
            return false;
        }

        var dependencyIds = descriptor.Dependencies.Select(d => d.Id).ToList();
        if (dependencyIds.Distinct(StringComparer.Ordinal).Count() != dependencyIds.Count
            || dependencyIds.Contains(descriptor.PluginId, StringComparer.Ordinal))
        {
            return false;
        }

        var contributionIds = descriptor.Contributions.Select(k => k.Id).ToList();
        if (contributionIds.Distinct(StringComparer.Ordinal).Count() != contributionIds.Count)
        {
            return false;
        }

        var optional = descriptor.Dependencies.Where(d => d.Optional).Select(d => d.Id).ToHashSet(StringComparer.Ordinal);
        foreach (var k in descriptor.Contributions)
        {
            if (k.Kind == ContributionKinds.Command && (k.Command is null || !commands.Contains(k.Command, StringComparer.Ordinal)))
            {
                return false;
            }

            if (k.DependsOn.Any(id => !optional.Contains(id)))
            {
                return false;
            }
        }

        return true;
    }

    private static string? CheckCandidate(
        ResolutionCandidate candidate,
        Dictionary<string, int> seen,
        HostDescription host,
        PluginVersion hostProfile,
        PluginVersion hostApi,
        Dictionary<string, ExtensionPoint> points)
    {
        var c = candidate.Descriptor;
        if (seen[candidate.Identity] > 1)
        {
            return ResolutionReasons.DuplicateIdentity;
        }

        if (!IsDescriptorConsistent(c, candidate.Commands))
        {
            return ResolutionReasons.DescriptorInvalid;
        }

        if (!string.Equals(c.Requires.HostId, host.HostId, StringComparison.Ordinal))
        {
            return ResolutionReasons.HostMismatch;
        }

        var profile = PluginVersion.Parse(c.Requires.PluginContractProfile);
        if (profile.Major != hostProfile.Major || profile.Minor > hostProfile.Minor)
        {
            return ResolutionReasons.ProfileUnsupported;
        }

        if (!VersionRange.Parse(c.Requires.HostApi).IsSatisfiedBy(hostApi, allowPrerelease: true))
        {
            return ResolutionReasons.HostApiUnsupported;
        }

        if (PluginVersion.Parse(c.PluginVersion).IsPrerelease && !host.AllowPrerelease)
        {
            return ResolutionReasons.PrereleaseRefused;
        }

        foreach (var k in c.Contributions)
        {
            if (!points.TryGetValue(k.Point, out var point))
            {
                return ResolutionReasons.PointUnknown;
            }

            if (!VersionRange.Parse(k.PointApi).IsSatisfiedBy(PluginVersion.Parse(point.Api), allowPrerelease: true))
            {
                return ResolutionReasons.PointApiUnsupported;
            }

            if (!point.Kinds.Contains(k.Kind, StringComparer.Ordinal))
            {
                return ResolutionReasons.KindNotAllowed;
            }
        }

        return null;
    }

    private static PluginVersion VersionOf(ResolutionCandidate candidate) => PluginVersion.Parse(candidate.Descriptor.PluginVersion);

    /// <summary>Tarjan's algorithm, iterative so a deep chain cannot overflow the stack.</summary>
    private static List<List<int>> StronglyConnected(IReadOnlyList<int> vertices, Func<int, List<int>> edges)
    {
        var index = 0;
        var indexOf = new Dictionary<int, int>();
        var low = new Dictionary<int, int>();
        var stack = new Stack<int>();
        var onStack = new HashSet<int>();
        var components = new List<List<int>>();

        foreach (var root in vertices)
        {
            if (indexOf.ContainsKey(root))
            {
                continue;
            }

            var work = new Stack<(int Vertex, List<int> Next, int Position)>();
            indexOf[root] = low[root] = index++;
            stack.Push(root);
            onStack.Add(root);
            work.Push((root, edges(root), 0));
            while (work.Count > 0)
            {
                var (v, next, position) = work.Pop();
                if (position < next.Count)
                {
                    work.Push((v, next, position + 1));
                    var w = next[position];
                    if (!indexOf.TryGetValue(w, out var wIndex))
                    {
                        indexOf[w] = low[w] = index++;
                        stack.Push(w);
                        onStack.Add(w);
                        work.Push((w, edges(w), 0));
                    }
                    else if (onStack.Contains(w))
                    {
                        low[v] = Math.Min(low[v], wIndex);
                    }

                    continue;
                }

                if (low[v] == indexOf[v])
                {
                    var component = new List<int>();
                    int w;
                    do
                    {
                        w = stack.Pop();
                        onStack.Remove(w);
                        component.Add(w);
                    }
                    while (w != v);
                    components.Add(component);
                }

                if (work.Count > 0)
                {
                    var parent = work.Peek().Vertex;
                    low[parent] = Math.Min(low[parent], low[v]);
                }
            }
        }

        return components;
    }

    /// <summary>
    /// Dependencies first; ties keep input order. The resolved set is acyclic by construction. A
    /// depth-first post-order kept on an explicit stack, so a deep chain cannot overflow the call stack.
    /// </summary>
    private static List<int> TopologicalOrder(List<int> vertices, Func<int, IEnumerable<int>> dependencies)
    {
        var order = new List<int>();
        var seen = new HashSet<int>();
        foreach (var root in vertices.Order())
        {
            if (!seen.Add(root))
            {
                continue;
            }

            var work = new Stack<(int Vertex, List<int> Next, int Position)>();
            work.Push((root, [.. dependencies(root)], 0));
            while (work.Count > 0)
            {
                var (v, next, position) = work.Pop();
                if (position < next.Count)
                {
                    work.Push((v, next, position + 1));
                    var d = next[position];
                    if (seen.Add(d))
                    {
                        work.Push((d, [.. dependencies(d)], 0));
                    }

                    continue;
                }

                order.Add(v);
            }
        }

        return order;
    }
}
