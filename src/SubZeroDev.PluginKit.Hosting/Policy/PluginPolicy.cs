using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Hosting.Policy;

/// <summary>What a policy is asked to decide: one verified plugin, before it is enabled.</summary>
public sealed record PluginPolicyRequest
{
    /// <summary>The verified manifest.</summary>
    public required PluginManifest Manifest { get; init; }

    /// <summary>The verified extension descriptor.</summary>
    public required ExtensionDescriptor Extension { get; init; }

    /// <summary>SHA-256 of the package descriptor's canonical JSON.</summary>
    public required string ContentDigest { get; init; }

    /// <summary><c>release</c> or <c>development</c>.</summary>
    public required string Mode { get; init; }

    /// <summary>Checks the verifier skipped, as the development trust level requires them to be recorded.</summary>
    public IReadOnlyList<string> SkippedChecks { get; init; } = [];

    /// <summary>The capabilities the manifest asks for, as <see cref="CapabilityNames"/> spells them.</summary>
    public IReadOnlyList<string> RequestedCapabilities => CapabilityNames.Of(Manifest.Capabilities);
}

/// <summary>A policy's answer. A denial always carries a reason.</summary>
public sealed record PolicyDecision
{
    /// <summary>Whether the plugin may be enabled.</summary>
    public required bool Allowed { get; init; }

    /// <summary>Why it was denied, as a short code with detail after a colon.</summary>
    public string? Reason { get; init; }

    /// <summary>The capabilities granted, which a host records in its lock.</summary>
    public IReadOnlyList<string> GrantedCapabilities { get; init; } = [];

    /// <summary>The secret IDs the host may hand to the plugin, never their values.</summary>
    public IReadOnlyList<string> GrantedSecrets { get; init; } = [];

    /// <summary>A denial with <paramref name="reason"/>.</summary>
    public static PolicyDecision Deny(string reason) => new() { Allowed = false, Reason = reason };
}

/// <summary>
/// Decides whether a verified plugin may be enabled and what it is granted. A host asks once per
/// plugin per activation. Capabilities are a consent gate, not a sandbox: the process invoker does
/// not confine network or file system access, so a host that needs confinement adds it around the
/// process.
/// </summary>
public interface IPluginPolicy
{
    /// <summary>Evaluates <paramref name="request"/>.</summary>
    PolicyDecision Evaluate(PluginPolicyRequest request);
}

/// <summary>The default: nothing is enabled until a host states a policy.</summary>
public sealed class DenyAllPolicy : IPluginPolicy
{
    /// <inheritdoc />
    public PolicyDecision Evaluate(PluginPolicyRequest request) => PolicyDecision.Deny("policy-denied: no policy grants any plugin");
}

/// <summary>What an operator grants one plugin. Everything not granted is denied.</summary>
public sealed record PluginGrant
{
    /// <summary>Allows <c>capabilities.network</c>.</summary>
    public bool Network { get; init; }

    /// <summary>Allows <c>capabilities.processExecution</c>.</summary>
    public bool ProcessExecution { get; init; }

    /// <summary>Allows <c>capabilities.dockerAccess</c>.</summary>
    public bool DockerAccess { get; init; }

    /// <summary>Devices the plugin may name.</summary>
    public IReadOnlyList<string> Devices { get; init; } = [];

    /// <summary>File system scopes the plugin may read. <c>config</c> is granted by default.</summary>
    public IReadOnlyList<string> FilesystemRead { get; init; } = [FilesystemScopes.Config];

    /// <summary>File system scopes the plugin may write. <c>output</c> and <c>cache</c> are granted by default.</summary>
    public IReadOnlyList<string> FilesystemWrite { get; init; } = [FilesystemScopes.Output, FilesystemScopes.Cache];

    /// <summary>Secret IDs the host may pass.</summary>
    public IReadOnlyList<string> Secrets { get; init; } = [];

    /// <summary>Allows a development package. Off by default.</summary>
    public bool AllowDevelopment { get; init; }

    /// <summary>When set, only the package with this content digest is allowed.</summary>
    public string? ContentDigest { get; init; }
}

/// <summary>
/// Allows exactly the plugins it has a <see cref="PluginGrant"/> for, and only when every capability
/// and required secret the manifest declares is granted. <c>elevatedPrivileges</c> is never granted.
/// </summary>
public sealed class GrantPolicy : IPluginPolicy
{
    private readonly Dictionary<string, PluginGrant> _grants;

    /// <summary>Creates a policy over <paramref name="grants"/>, keyed by plugin ID.</summary>
    public GrantPolicy(IReadOnlyDictionary<string, PluginGrant> grants)
    {
        ArgumentNullException.ThrowIfNull(grants);
        _grants = new Dictionary<string, PluginGrant>(grants, StringComparer.Ordinal);
    }

    /// <inheritdoc />
    public PolicyDecision Evaluate(PluginPolicyRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (!_grants.TryGetValue(request.Manifest.Id, out var grant))
        {
            return PolicyDecision.Deny($"policy-denied: {request.Manifest.Id} has no grant");
        }

        if (request.Mode == PackageModes.Development && !grant.AllowDevelopment)
        {
            return PolicyDecision.Deny("policy-denied: development packages are not allowed for this plugin");
        }

        if (grant.ContentDigest is not null && !string.Equals(grant.ContentDigest, request.ContentDigest, StringComparison.Ordinal))
        {
            return PolicyDecision.Deny("policy-denied: content digest is not the one granted");
        }

        var allowed = new HashSet<string>(CapabilityNames.OfGrant(grant), StringComparer.Ordinal);
        foreach (var capability in request.RequestedCapabilities)
        {
            if (!allowed.Contains(capability))
            {
                return PolicyDecision.Deny($"capability-not-granted: {capability}");
            }
        }

        var grantedSecrets = new HashSet<string>(grant.Secrets, StringComparer.Ordinal);
        foreach (var secret in request.Manifest.Secrets)
        {
            if (secret.Required && !grantedSecrets.Contains(secret.Id))
            {
                return PolicyDecision.Deny($"secret-not-granted: {secret.Id}");
            }
        }

        return new PolicyDecision
        {
            Allowed = true,
            GrantedCapabilities = request.RequestedCapabilities,
            GrantedSecrets = [.. request.Manifest.Secrets.Select(s => s.Id).Where(grantedSecrets.Contains).Order(StringComparer.Ordinal)],
        };
    }
}

/// <summary>The one spelling of capabilities that policies and locks share.</summary>
public static class CapabilityNames
{
    /// <summary><c>capabilities.network</c>.</summary>
    public const string Network = "network";

    /// <summary><c>capabilities.processExecution</c>.</summary>
    public const string ProcessExecution = "process-execution";

    /// <summary><c>capabilities.dockerAccess</c>.</summary>
    public const string DockerAccess = "docker-access";

    /// <summary><c>capabilities.elevatedPrivileges</c>.</summary>
    public const string ElevatedPrivileges = "elevated-privileges";

    /// <summary>The capabilities <paramref name="capabilities"/> asks for, sorted ordinally.</summary>
    public static IReadOnlyList<string> Of(PluginCapabilities capabilities)
    {
        ArgumentNullException.ThrowIfNull(capabilities);
        var names = new SortedSet<string>(StringComparer.Ordinal);
        if (capabilities.Network is not null)
        {
            names.Add(Network);
        }

        if (capabilities.ProcessExecution)
        {
            names.Add(ProcessExecution);
        }

        if (capabilities.DockerAccess)
        {
            names.Add(DockerAccess);
        }

        if (capabilities.ElevatedPrivileges)
        {
            names.Add(ElevatedPrivileges);
        }

        foreach (var device in capabilities.Devices)
        {
            names.Add("device:" + device);
        }

        foreach (var scope in capabilities.Filesystem?.Read ?? [])
        {
            names.Add("filesystem.read:" + scope);
        }

        foreach (var scope in capabilities.Filesystem?.Write ?? [])
        {
            names.Add("filesystem.write:" + scope);
        }

        return [.. names];
    }

    internal static IEnumerable<string> OfGrant(PluginGrant grant)
    {
        if (grant.Network)
        {
            yield return Network;
        }

        if (grant.ProcessExecution)
        {
            yield return ProcessExecution;
        }

        if (grant.DockerAccess)
        {
            yield return DockerAccess;
        }

        foreach (var device in grant.Devices)
        {
            yield return "device:" + device;
        }

        foreach (var scope in grant.FilesystemRead)
        {
            yield return "filesystem.read:" + scope;
        }

        foreach (var scope in grant.FilesystemWrite)
        {
            yield return "filesystem.write:" + scope;
        }
    }
}
