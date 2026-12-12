using System.Text.Json;
using SubZeroDev.PluginKit.Hosting.Installation;
using SubZeroDev.PluginKit.Hosting.Invocation;
using SubZeroDev.PluginKit.Hosting.Packages;
using SubZeroDev.PluginKit.Hosting.Policy;
using SubZeroDev.PluginKit.Hosting.Resolution;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;
using SubZeroDev.PluginKit.Schema;

namespace SubZeroDev.PluginKit.Hosting.Lifecycle;

/// <summary>Where a plugin is in its lifecycle.</summary>
public enum PluginState
{
    /// <summary>Named by the lock.</summary>
    Discovered,

    /// <summary>Its package verified and matches the lock.</summary>
    Validated,

    /// <summary>Refused; <see cref="PluginStatus.Reason"/> says why.</summary>
    Rejected,

    /// <summary>Valid, but another version of the plugin was selected.</summary>
    NotSelected,

    /// <summary>Resolution selected it.</summary>
    Resolved,

    /// <summary>Policy allowed it.</summary>
    Enabled,

    /// <summary>Its contributions are available.</summary>
    Active,

    /// <summary>Being deactivated; in-flight invocations are being cancelled.</summary>
    Stopping,

    /// <summary>Deactivated.</summary>
    Stopped,

    /// <summary>Activation failed after policy allowed it.</summary>
    Faulted,
}

/// <summary>Supplies secret values at invocation time. Values are never stored in the lock.</summary>
public interface ISecretSource
{
    /// <summary>The value of <paramref name="secretId"/> for <paramref name="pluginId"/>, or <see langword="null"/>.</summary>
    string? GetSecret(string pluginId, string secretId);
}

/// <summary>Configuration for <see cref="PluginHost"/>.</summary>
public sealed record PluginHostOptions
{
    /// <summary>What the host offers.</summary>
    public required HostDescription Host { get; init; }

    /// <summary>The package store and lock.</summary>
    public required PluginStore Store { get; init; }

    /// <summary>Parent directory for per-invocation working directories.</summary>
    public required string WorkRoot { get; init; }

    /// <summary>Package verification rules.</summary>
    public PackagePolicy PackagePolicy { get; init; } = new();

    /// <summary>Which plugins may activate and with what. Denies everything by default.</summary>
    public IPluginPolicy Policy { get; init; } = new DenyAllPolicy();

    /// <summary>Starts plugin commands. A <see cref="ProcessPluginInvoker"/> by default.</summary>
    public IPluginInvoker? Invoker { get; init; }

    /// <summary>Absolute interpreter paths by runtime type, used to select a runtime.</summary>
    public IReadOnlyDictionary<string, string> RuntimeExecutables { get; init; } = new Dictionary<string, string>();

    /// <summary>Secret values; none are passed when omitted.</summary>
    public ISecretSource? Secrets { get; init; }

    /// <summary>Per-plugin cache directories live here; a fresh cache per invocation when omitted.</summary>
    public string? CacheRoot { get; init; }
}

/// <summary>One plugin as the host sees it.</summary>
public sealed record PluginStatus
{
    /// <summary>Plugin ID.</summary>
    public required string Id { get; init; }

    /// <summary>Locked version.</summary>
    public required string Version { get; init; }

    /// <summary>Lifecycle state.</summary>
    public required PluginState State { get; init; }

    /// <summary>Why it was rejected or faulted.</summary>
    public string? Reason { get; init; }

    /// <summary><c>release</c> or <c>development</c>.</summary>
    public required string Mode { get; init; }

    /// <summary>Locked content digest.</summary>
    public required string ContentDigest { get; init; }

    /// <summary>The selected runtime ID.</summary>
    public string? Runtime { get; init; }

    /// <summary>Granted capabilities, once enabled.</summary>
    public IReadOnlyList<string> GrantedCapabilities { get; init; } = [];

    /// <summary>Granted secret IDs, once enabled.</summary>
    public IReadOnlyList<string> GrantedSecrets { get; init; } = [];

    /// <summary>Contributions disabled at activation, each with its reason.</summary>
    public IReadOnlyList<string> DisabledContributions { get; init; } = [];

    /// <summary>Verification checks that were skipped, such as the signature.</summary>
    public IReadOnlyList<string> SkippedChecks { get; init; } = [];
}

/// <summary>A snapshot of the host.</summary>
public sealed record HostInspection
{
    /// <summary>The host description.</summary>
    public required HostDescription Host { get; init; }

    /// <summary>The generation of the lock that was read, or 0.</summary>
    public long LockGeneration { get; init; }

    /// <summary>Every locked plugin, in ID order.</summary>
    public IReadOnlyList<PluginStatus> Plugins { get; init; } = [];

    /// <summary>Plugin identities in activation order.</summary>
    public IReadOnlyList<string> ActivationOrder { get; init; } = [];
}

/// <summary>The result of an install or uninstall.</summary>
public sealed record InstallResult
{
    /// <summary>Whether the lock was replaced.</summary>
    public required bool Succeeded { get; init; }

    /// <summary>Why not, when it failed.</summary>
    public string? Reason { get; init; }

    /// <summary>The committed entry, for an install.</summary>
    public LockEntry? Entry { get; init; }

    /// <summary>The committed lock generation.</summary>
    public long Generation { get; init; }
}

/// <summary>Options for one invocation.</summary>
public sealed record InvokeOptions
{
    /// <summary>An absolute configuration file path.</summary>
    public string? ConfigPath { get; init; }

    /// <summary>Whether this is a dry run.</summary>
    public bool DryRun { get; init; }

    /// <summary>Overrides the command's timeout.</summary>
    public TimeSpan? Timeout { get; init; }

    /// <summary>Where artifacts go; a fresh directory when omitted.</summary>
    public string? OutputDirectory { get; init; }
}

/// <summary>Thrown when an operation names a plugin or contribution that is not usable.</summary>
public sealed class PluginUnavailableException : Exception
{
    /// <summary>Creates the exception.</summary>
    public PluginUnavailableException()
    {
    }

    /// <summary>Creates the exception with <paramref name="message"/>.</summary>
    public PluginUnavailableException(string message)
        : base(message)
    {
    }

    /// <summary>Creates the exception with <paramref name="message"/> and <paramref name="innerException"/>.</summary>
    public PluginUnavailableException(string message, Exception innerException)
        : base(message, innerException)
    {
    }
}

/// <summary>
/// The plugin lifecycle under the app-extension profile: Discover (from the lock), Validate, Resolve,
/// Activate, Invoke, Deactivate and Inspect, plus Install and Uninstall that change the active set only
/// by atomically replacing the lock. Nothing is loaded from a directory the lock does not name, and no
/// plugin activates unless the policy allows it.
/// </summary>
public sealed class PluginHost : IAsyncDisposable
{
    private const int MaxSchemaBytes = 1024 * 1024;

    private readonly PluginHostOptions options;
    private readonly IPluginInvoker invoker;
    private readonly SemaphoreSlim gate = new(1, 1);
    private readonly Dictionary<string, Slot> slots = new(StringComparer.Ordinal);
    private PluginLock? currentLock;
    private IReadOnlyList<string> activationOrder = [];

    /// <summary>Creates a host. Nothing is read until <see cref="DiscoverAsync"/>.</summary>
    public PluginHost(PluginHostOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        this.options = options;
        invoker = options.Invoker ?? new ProcessPluginInvoker(new ProcessInvokerOptions { RuntimeExecutables = options.RuntimeExecutables });
    }

    /// <summary>Runs Discover, Validate, Resolve and Activate in order.</summary>
    public async Task<HostInspection> StartAsync(CancellationToken cancellationToken = default)
    {
        await DiscoverAsync(cancellationToken).ConfigureAwait(false);
        await ValidateAsync(cancellationToken).ConfigureAwait(false);
        await ResolveAsync(cancellationToken).ConfigureAwait(false);
        await ActivateAsync(cancellationToken).ConfigureAwait(false);
        return Inspect();
    }

    /// <summary>Reads the lock. Every entry becomes <see cref="PluginState.Discovered"/>; nothing else is looked at.</summary>
    public async Task DiscoverAsync(CancellationToken cancellationToken = default)
    {
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (slots.Values.Any(s => s.State == PluginState.Active))
            {
                throw new InvalidOperationException("deactivate active plugins before discovering again");
            }

            slots.Clear();
            activationOrder = [];
            currentLock = options.Store.ReadLock();
            foreach (var entry in currentLock?.Plugins ?? [])
            {
                var slot = new Slot(entry);
                if (!string.Equals(currentLock!.HostId, options.Host.HostId, StringComparison.Ordinal))
                {
                    slot.Reject("lock-host-mismatch: the lock was resolved for another host");
                }

                slots[entry.Id] = slot;
            }
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>Verifies every discovered package and checks it against its lock entry.</summary>
    public async Task ValidateAsync(CancellationToken cancellationToken = default)
    {
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            foreach (var slot in slots.Values.Where(s => s.State == PluginState.Discovered))
            {
                string directory;
                try
                {
                    directory = options.Store.DirectoryOf(slot.Entry);
                }
                catch (PackageFileException exception)
                {
                    slot.Reject($"lock-path-invalid: {exception.Message}");
                    continue;
                }

                var verification = await PackageVerifier.VerifyAsync(directory, options.PackagePolicy, cancellationToken).ConfigureAwait(false);
                var mismatch = LockMismatch(slot.Entry, verification);
                if (mismatch is not null)
                {
                    slot.Reject(mismatch);
                    continue;
                }

                slot.Directory = directory;
                slot.Verification = verification;
                slot.State = PluginState.Validated;
            }
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>Resolves the validated set with the lock's versions pinned.</summary>
    public async Task ResolveAsync(CancellationToken cancellationToken = default)
    {
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var validated = slots.Values.Where(s => s.State == PluginState.Validated).ToList();
            var result = PluginResolver.Resolve(options.Host, [.. validated.Select(Candidate)], PinsOf(currentLock));
            var outcomes = result.ByIdentity;
            foreach (var slot in validated)
            {
                if (!outcomes.TryGetValue(slot.Verification!.Extension!.Identity, out var outcome))
                {
                    slot.Reject("resolution produced no outcome");
                    continue;
                }

                slot.DisabledContributions.AddRange(outcome.DisabledContributions ?? []);
                switch (outcome.State)
                {
                    case ResolutionStates.Resolved:
                        slot.State = PluginState.Resolved;
                        break;
                    case ResolutionStates.NotSelected:
                        slot.State = PluginState.NotSelected;
                        slot.Reason = outcome.Reason;
                        break;
                    default:
                        slot.Reject(outcome.Reason ?? "rejected");
                        break;
                }
            }

            activationOrder = [.. result.ActivationOrder.Select(c => c.Identity)];
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>
    /// In activation order: applies the policy, refuses a plugin whose required dependency did not
    /// activate, re-checks the package digest, selects the runtime, loads command schemas and data
    /// contributions, and marks the plugin <see cref="PluginState.Active"/>.
    /// </summary>
    public async Task ActivateAsync(CancellationToken cancellationToken = default)
    {
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var byIdentity = slots.Values.Where(s => s.Verification?.Extension is not null)
                .ToDictionary(s => s.Verification!.Extension!.Identity, StringComparer.Ordinal);
            foreach (var identity in activationOrder)
            {
                if (!byIdentity.TryGetValue(identity, out var slot) || slot.State != PluginState.Resolved)
                {
                    continue;
                }

                await ActivateOneAsync(slot, cancellationToken).ConfigureAwait(false);
            }
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>
    /// Runs a command contribution. The input is validated before the process starts and the envelope
    /// after it exits; see <see cref="InvocationResult"/>.
    /// </summary>
    public async Task<InvocationResult> InvokeAsync(
        string pluginId,
        string contributionId,
        JsonElement input,
        InvokeOptions? invokeOptions = null,
        CancellationToken cancellationToken = default)
    {
        invokeOptions ??= new InvokeOptions();
        Slot slot;
        Contribution contribution;
        CancellationTokenSource linked;
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            slot = ActiveSlot(pluginId);
            contribution = slot.Verification!.Extension!.Contributions.FirstOrDefault(c => c.Id == contributionId)
                ?? throw new PluginUnavailableException($"{pluginId} has no contribution {contributionId}");
            if (contribution.Kind != ContributionKinds.Command || slot.IsDisabled(contributionId))
            {
                throw new PluginUnavailableException($"{pluginId}/{contributionId} is not an enabled command contribution");
            }

            linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, slot.Stopping.Token);
            slot.InFlight++;
        }
        finally
        {
            gate.Release();
        }

        try
        {
            var manifest = slot.Verification.Manifest!;
            var command = manifest.FindCommand(contribution.Command!)!;
            var secrets = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var secretId in slot.Decision!.GrantedSecrets)
            {
                var value = options.Secrets?.GetSecret(pluginId, secretId);
                if (value is not null)
                {
                    secrets[secretId] = value;
                }
            }

            string? cache = null;
            if (options.CacheRoot is not null)
            {
                cache = Path.Combine(options.CacheRoot, pluginId);
            }

            var schemas = slot.CommandSchemas[command.Id];
            return await invoker.InvokeAsync(
                new InvocationContext
                {
                    PackageDirectory = slot.Directory!,
                    Manifest = manifest,
                    Runtime = slot.Runtime!,
                    Command = command,
                    Input = input,
                    WorkRoot = options.WorkRoot,
                    ConfigPath = invokeOptions.ConfigPath,
                    DryRun = invokeOptions.DryRun,
                    Timeout = invokeOptions.Timeout,
                    Secrets = secrets,
                    CacheDirectory = cache,
                    OutputDirectory = invokeOptions.OutputDirectory,
                    InputSchema = schemas.Input,
                    OutputSchema = schemas.Output,
                },
                linked.Token).ConfigureAwait(false);
        }
        finally
        {
            linked.Dispose();
            await gate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
            try
            {
                // Only a deactivation waits on Drained: completing it earlier would let a later
                // deactivation return while a newer invocation still runs.
                if (--slot.InFlight == 0 && slot.State == PluginState.Stopping)
                {
                    slot.Drained.TrySetResult();
                }
            }
            finally
            {
                gate.Release();
            }
        }
    }

    /// <summary>
    /// The validated document of a data contribution. Fails closed: a point that registers no data
    /// schema, or a document that does not satisfy it, makes the contribution unavailable.
    /// </summary>
    public JsonElement GetData(string pluginId, string contributionId)
    {
        gate.Wait();
        try
        {
            var slot = ActiveSlot(pluginId);
            return slot.Data.TryGetValue(contributionId, out var data)
                ? data
                : throw new PluginUnavailableException($"{pluginId}/{contributionId} is not an enabled data contribution");
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>
    /// Deactivates <paramref name="pluginId"/>, or every active plugin when it is <see langword="null"/>:
    /// cancels in-flight invocations and waits for them to return. Dependents are deactivated first.
    /// </summary>
    public async Task DeactivateAsync(string? pluginId = null, CancellationToken cancellationToken = default)
    {
        List<Slot> stopping;
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var targets = pluginId is null
                ? slots.Values.Where(s => s.State == PluginState.Active).ToList()
                : DependentsClosure(pluginId);
            var order = activationOrder.Select((identity, index) => (identity, index)).ToDictionary(p => p.identity, p => p.index, StringComparer.Ordinal);
            stopping = [.. targets.OrderByDescending(s => order.GetValueOrDefault(s.Verification?.Extension?.Identity ?? "", -1))];
            foreach (var slot in stopping)
            {
                slot.State = PluginState.Stopping;
                await slot.Stopping.CancelAsync().ConfigureAwait(false);
                if (slot.InFlight == 0)
                {
                    slot.Drained.TrySetResult();
                }
            }
        }
        finally
        {
            gate.Release();
        }

        foreach (var slot in stopping)
        {
            await slot.Drained.Task.WaitAsync(cancellationToken).ConfigureAwait(false);
        }

        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            foreach (var slot in stopping)
            {
                slot.State = PluginState.Stopped;
            }
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>A snapshot of every locked plugin.</summary>
    public HostInspection Inspect()
    {
        gate.Wait();
        try
        {
            return new HostInspection
            {
                Host = options.Host,
                LockGeneration = currentLock?.Generation ?? 0,
                ActivationOrder = activationOrder,
                Plugins =
                [
                    .. slots.Values.OrderBy(s => s.Entry.Id, StringComparer.Ordinal).Select(s => new PluginStatus
                    {
                        Id = s.Entry.Id,
                        Version = s.Entry.Version,
                        State = s.State,
                        Reason = s.Reason,
                        Mode = s.Entry.Mode,
                        ContentDigest = s.Entry.ContentDigest,
                        Runtime = s.Runtime?.Id ?? s.Entry.Runtime,
                        GrantedCapabilities = s.Decision?.GrantedCapabilities ?? [],
                        GrantedSecrets = s.Decision?.GrantedSecrets ?? [],
                        DisabledContributions = [.. s.DisabledContributions],
                        SkippedChecks = s.Verification?.SkippedChecks ?? [],
                    }),
                ],
            };
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>
    /// Stores <paramref name="sourceDirectory"/> and commits a lock that includes it, replacing any
    /// other version of the same plugin. The lock changes only if the package verifies, the whole
    /// resulting set still resolves, and the policy allows the plugin; otherwise the committed lock is
    /// untouched. Running plugins are unaffected until the host is started again.
    /// </summary>
    public async Task<InstallResult> InstallAsync(string sourceDirectory, CancellationToken cancellationToken = default)
    {
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var stored = await options.Store.StoreAsync(sourceDirectory, options.PackagePolicy, cancellationToken).ConfigureAwait(false);
            if (!stored.Verification.IsAccepted)
            {
                return Failed($"{stored.Verification.Outcome}: {stored.Verification.Detail}");
            }

            var incoming = stored.Verification;
            var pluginId = incoming.Extension!.PluginId;
            var committed = options.Store.ReadLock() ?? new PluginLock { HostId = options.Host.HostId };
            if (!string.Equals(committed.HostId, options.Host.HostId, StringComparison.Ordinal))
            {
                return Failed("lock-host-mismatch: the committed lock was resolved for another host");
            }

            var others = await VerifyLockedAsync(committed.Without(pluginId), cancellationToken).ConfigureAwait(false);
            if (others.Problem is not null)
            {
                return Failed(others.Problem);
            }

            var candidates = others.Verified.Select(v => Candidate(v)).Append(Candidate(incoming)).ToList();
            var pins = PinsOf(committed.Without(pluginId));
            var resolution = PluginResolver.Resolve(options.Host, candidates, pins);
            var outcomes = resolution.ByIdentity;
            foreach (var candidate in candidates)
            {
                if (!outcomes.TryGetValue(candidate.Identity, out var outcome) || !outcome.IsResolved)
                {
                    return Failed(candidate.Descriptor.PluginId == pluginId
                        ? $"{candidate.Identity} does not resolve: {outcome?.Reason}"
                        : $"installing {incoming.Extension.Identity} would leave {candidate.Identity} unresolved: {outcome?.Reason}");
                }
            }

            var decision = options.Policy.Evaluate(PolicyRequest(incoming));
            if (!decision.Allowed)
            {
                return Failed(decision.Reason ?? "policy-denied");
            }

            var runtime = SelectRuntime(stored.Directory!, incoming.Manifest!, preferred: null);
            if (runtime is null)
            {
                return Failed("no-runtime: no declared runtime can be started by this host");
            }

            var entry = new LockEntry
            {
                Id = pluginId,
                Version = incoming.Extension.PluginVersion,
                ContentDigest = incoming.ContentDigest!,
                Mode = incoming.Descriptor!.Mode,
                Path = stored.LockPath!,
                Runtime = runtime.Id,
                GrantedCapabilities = decision.GrantedCapabilities,
                GrantedSecrets = decision.GrantedSecrets,
            };
            var next = committed.With(entry) with { Generation = committed.Generation + 1 };
            options.Store.CommitLock(next);
            return new InstallResult { Succeeded = true, Entry = entry, Generation = next.Generation };
        }
        finally
        {
            gate.Release();
        }
    }

    /// <summary>
    /// Commits a lock without <paramref name="pluginId"/>. Refused when another locked plugin requires
    /// it. The package directory stays until <see cref="PluginStore.Prune"/>.
    /// </summary>
    public async Task<InstallResult> UninstallAsync(string pluginId, CancellationToken cancellationToken = default)
    {
        await gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var committed = options.Store.ReadLock();
            if (committed?.Find(pluginId) is null)
            {
                return Failed($"{pluginId} is not installed");
            }

            var others = await VerifyLockedAsync(committed.Without(pluginId), cancellationToken).ConfigureAwait(false);
            var dependent = others.Verified.FirstOrDefault(v => v.Extension!.Dependencies.Any(d => d.Id == pluginId && !d.Optional));
            if (dependent is not null)
            {
                return Failed($"{dependent.Extension!.Identity} requires {pluginId}");
            }

            var next = committed.Without(pluginId) with { Generation = committed.Generation + 1 };
            options.Store.CommitLock(next);
            return new InstallResult { Succeeded = true, Generation = next.Generation };
        }
        finally
        {
            gate.Release();
        }
    }

    /// <inheritdoc />
    public async ValueTask DisposeAsync()
    {
        await DeactivateAsync().ConfigureAwait(false);
        gate.Dispose();
        foreach (var slot in slots.Values)
        {
            slot.Stopping.Dispose();
        }
    }

    private static InstallResult Failed(string reason) => new() { Succeeded = false, Reason = reason };

    private static ResolutionCandidate Candidate(Slot slot) => Candidate(slot.Verification!);

    private static ResolutionCandidate Candidate(PackageVerification verification) =>
        new(verification.Extension!, [.. verification.Manifest!.Commands.Select(c => c.Id)]);

    private static Dictionary<string, string> PinsOf(PluginLock? pluginLock) =>
        (pluginLock?.Plugins ?? []).ToDictionary(p => p.Id, p => p.Version, StringComparer.Ordinal);

    private static PluginPolicyRequest PolicyRequest(PackageVerification verification) => new()
    {
        Manifest = verification.Manifest!,
        Extension = verification.Extension!,
        ContentDigest = verification.ContentDigest!,
        Mode = verification.Descriptor!.Mode,
        SkippedChecks = verification.SkippedChecks,
    };

    private static string? LockMismatch(LockEntry entry, PackageVerification verification)
    {
        if (!verification.IsAccepted)
        {
            return $"{verification.Outcome}: {verification.Detail}";
        }

        if (verification.Extension!.PluginId != entry.Id || verification.Extension.PluginVersion != entry.Version)
        {
            return $"identity-mismatch: the package is {verification.Extension.Identity}, the lock names {entry.Id}@{entry.Version}";
        }

        if (!string.Equals(verification.ContentDigest, entry.ContentDigest, StringComparison.Ordinal))
        {
            return "digest-mismatch: the package differs from the locked content digest";
        }

        return verification.Descriptor!.Mode != entry.Mode ? "mode-mismatch: the package mode differs from the lock" : null;
    }

    // Every locked plugin that still verifies, and the first problem with one that does not. All of them are
    // verified, so that uninstall sees a dependent listed after a broken entry.
    private async Task<(List<PackageVerification> Verified, string? Problem)> VerifyLockedAsync(PluginLock pluginLock, CancellationToken cancellationToken)
    {
        var verified = new List<PackageVerification>();
        string? problem = null;
        foreach (var entry in pluginLock.Plugins)
        {
            PackageVerification verification;
            try
            {
                verification = await PackageVerifier.VerifyAsync(options.Store.DirectoryOf(entry), options.PackagePolicy, cancellationToken).ConfigureAwait(false);
            }
            catch (PackageFileException exception)
            {
                problem ??= $"{entry.Id}: {exception.Message}";
                continue;
            }

            var mismatch = LockMismatch(entry, verification);
            if (mismatch is not null)
            {
                problem ??= $"locked plugin {entry.Id} no longer verifies: {mismatch}";
                continue;
            }

            verified.Add(verification);
        }

        return (verified, problem);
    }

    private async Task ActivateOneAsync(Slot slot, CancellationToken cancellationToken)
    {
        var verification = slot.Verification!;
        var extension = verification.Extension!;
        foreach (var dependency in extension.Dependencies.Where(d => !d.Optional))
        {
            if (!slots.TryGetValue(dependency.Id, out var required) || required.State != PluginState.Active)
            {
                slot.Reject($"{ResolutionReasons.DependencyRejected}: {dependency.Id} did not activate");
                return;
            }
        }

        var decision = options.Policy.Evaluate(PolicyRequest(verification));
        if (!decision.Allowed)
        {
            slot.Reject(decision.Reason ?? "policy-denied");
            return;
        }

        slot.Decision = decision;
        slot.State = PluginState.Enabled;

        var again = await PackageVerifier.VerifyAsync(slot.Directory!, options.PackagePolicy, cancellationToken).ConfigureAwait(false);
        var mismatch = LockMismatch(slot.Entry, again);
        if (mismatch is not null)
        {
            slot.Fault(mismatch);
            return;
        }

        slot.Verification = again;
        var manifest = again.Manifest!;
        slot.Runtime = SelectRuntime(slot.Directory!, manifest, slot.Entry.Runtime);
        if (slot.Runtime is null)
        {
            slot.Fault("no-runtime: no declared runtime can be started by this host");
            return;
        }

        try
        {
            foreach (var contribution in again.Extension!.Contributions.Where(c => !slot.IsDisabled(c.Id)))
            {
                if (contribution.Kind == ContributionKinds.Command)
                {
                    var command = manifest.FindCommand(contribution.Command!)!;
                    if (!slot.CommandSchemas.ContainsKey(command.Id))
                    {
                        if (command.InputSchema is null || command.OutputSchema is null)
                        {
                            throw new PackageFileException($"command {command.Id} does not declare inputSchema and outputSchema");
                        }

                        slot.CommandSchemas[command.Id] = (
                            await LoadSchemaAsync(slot, command.InputSchema, cancellationToken).ConfigureAwait(false),
                            await LoadSchemaAsync(slot, command.OutputSchema, cancellationToken).ConfigureAwait(false));
                    }
                }
                else if (contribution.Kind == ContributionKinds.Data)
                {
                    var problem = await LoadDataAsync(slot, contribution, cancellationToken).ConfigureAwait(false);
                    if (problem is not null)
                    {
                        slot.DisabledContributions.Add($"{contribution.Id}: {problem}");
                    }
                }
            }
        }
        catch (Exception exception) when (exception is PackageFileException or JsonSchemaException or JsonException or IOException)
        {
            slot.Fault($"activation-failed: {exception.Message}");
            return;
        }

        slot.State = PluginState.Active;
    }

    private static async Task<CommandSchema> LoadSchemaAsync(Slot slot, string relativePath, CancellationToken cancellationToken)
    {
        var bytes = await PackageFiles.ReadAsync(slot.Directory!, slot.Verification!.Descriptor!, relativePath, MaxSchemaBytes, cancellationToken).ConfigureAwait(false);
        using var document = StrictJson.Parse(bytes);
        var set = new JsonSchemaSet();
        var retrieval = new Uri($"urn:subzerodev-plugin:{Uri.EscapeDataString(slot.Entry.Id)}:{Uri.EscapeDataString(slot.Entry.Version)}:{Uri.EscapeDataString(relativePath.Replace('\\', '/'))}");
        var id = set.Add(document.RootElement, retrieval);
        return new CommandSchema(set, id);
    }

    private async Task<string?> LoadDataAsync(Slot slot, Contribution contribution, CancellationToken cancellationToken)
    {
        var point = options.Host.Points.FirstOrDefault(p => p.Id == contribution.Point);
        if (point?.DataSchema is not { } schema)
        {
            return "data-schema-missing: the point registers no data schema";
        }

        var bytes = await PackageFiles.ReadAsync(slot.Directory!, slot.Verification!.Descriptor!, contribution.Data!, PackageVerifier.MaxDocumentBytes, cancellationToken).ConfigureAwait(false);
        if (!StrictJson.TryParse(bytes, out var document))
        {
            return "data-invalid: the document is not strict JSON";
        }

        using (document)
        {
            var set = new JsonSchemaSet();
            var id = set.Add(schema, new Uri($"urn:subzerodev-host:{Uri.EscapeDataString(options.Host.HostId)}:point:{Uri.EscapeDataString(point.Id)}"));
            var result = new CommandSchema(set, id).Validate(document!.RootElement);
            if (!result.IsValid)
            {
                return $"data-invalid: {result.Errors[0]}";
            }

            slot.Data[contribution.Id] = document.RootElement.Clone();
            return null;
        }
    }

    private PluginRuntime? SelectRuntime(string directory, PluginManifest manifest, string? preferred)
    {
        if (preferred is not null)
        {
            var locked = manifest.Runtimes.FirstOrDefault(r => r.Id == preferred);
            return locked is not null && EntrypointResolver.Resolve(directory, locked, options.RuntimeExecutables, out _) is not null ? locked : null;
        }

        return EntrypointResolver.Select(directory, manifest, options.RuntimeExecutables);
    }

    private Slot ActiveSlot(string pluginId) =>
        slots.TryGetValue(pluginId, out var slot) && slot.State == PluginState.Active
            ? slot
            : throw new PluginUnavailableException($"{pluginId} is not active");

    private List<Slot> DependentsClosure(string pluginId)
    {
        var result = new List<Slot>();
        var pending = new Queue<string>([pluginId]);
        var seen = new HashSet<string>(StringComparer.Ordinal);
        while (pending.TryDequeue(out var id))
        {
            if (!seen.Add(id) || !slots.TryGetValue(id, out var slot) || slot.State != PluginState.Active)
            {
                continue;
            }

            result.Add(slot);
            foreach (var dependent in slots.Values.Where(s => s.Verification?.Extension?.Dependencies.Any(d => d.Id == id && !d.Optional) == true))
            {
                pending.Enqueue(dependent.Entry.Id);
            }
        }

        return result;
    }

    private sealed class Slot(LockEntry entry)
    {
        public LockEntry Entry { get; } = entry;

        public PluginState State { get; set; } = PluginState.Discovered;

        public string? Reason { get; set; }

        public string? Directory { get; set; }

        public PackageVerification? Verification { get; set; }

        public PolicyDecision? Decision { get; set; }

        public PluginRuntime? Runtime { get; set; }

        public List<string> DisabledContributions { get; } = [];

        public Dictionary<string, (CommandSchema Input, CommandSchema Output)> CommandSchemas { get; } = new(StringComparer.Ordinal);

        public Dictionary<string, JsonElement> Data { get; } = new(StringComparer.Ordinal);

        public CancellationTokenSource Stopping { get; } = new();

        public TaskCompletionSource Drained { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public int InFlight { get; set; }

        public bool IsDisabled(string contributionId) =>
            DisabledContributions.Any(d => d == contributionId || d.StartsWith(contributionId + ":", StringComparison.Ordinal));

        public void Reject(string reason)
        {
            State = PluginState.Rejected;
            Reason = reason;
        }

        public void Fault(string reason)
        {
            State = PluginState.Faulted;
            Reason = reason;
        }
    }
}
