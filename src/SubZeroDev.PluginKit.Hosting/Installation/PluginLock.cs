using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Hosting.Installation;

/// <summary>
/// The active set. Activation reads the lock, never the directory, so a package that has not been
/// committed here is never loaded. The format is this library's; the content is the contract's: per
/// plugin, its exact version, content digest, selected runtime and granted capabilities.
/// </summary>
public sealed record PluginLock
{
    /// <summary>The lock's file name under a store root.</summary>
    public const string FileName = "plugins.lock.json";

    /// <summary>The format of this file.</summary>
    public int LockVersion { get; init; } = 1;

    /// <summary>Increases by one on every commit, so two writers cannot both replace the same lock.</summary>
    public long Generation { get; init; }

    /// <summary>The host the set was resolved for.</summary>
    public required string HostId { get; init; }

    /// <summary>One entry per plugin ID, sorted by ID.</summary>
    public IReadOnlyList<LockEntry> Plugins { get; init; } = [];

    /// <summary>The entry for <paramref name="pluginId"/>, if any.</summary>
    public LockEntry? Find(string pluginId) =>
        Plugins.FirstOrDefault(p => string.Equals(p.Id, pluginId, StringComparison.Ordinal));

    /// <summary>A copy with <paramref name="entry"/> in place of any entry with the same ID.</summary>
    public PluginLock With(LockEntry entry)
    {
        ArgumentNullException.ThrowIfNull(entry);
        return this with
        {
            Plugins = [.. Plugins.Where(p => !string.Equals(p.Id, entry.Id, StringComparison.Ordinal)).Append(entry).OrderBy(p => p.Id, StringComparer.Ordinal)],
        };
    }

    /// <summary>A copy without the entry for <paramref name="pluginId"/>.</summary>
    public PluginLock Without(string pluginId) =>
        this with { Plugins = [.. Plugins.Where(p => !string.Equals(p.Id, pluginId, StringComparison.Ordinal))] };
}

/// <summary>One locked plugin.</summary>
public sealed record LockEntry
{
    /// <summary>Plugin ID.</summary>
    public required string Id { get; init; }

    /// <summary>Exact version.</summary>
    public required string Version { get; init; }

    /// <summary>SHA-256 of the package descriptor's canonical JSON.</summary>
    public required string ContentDigest { get; init; }

    /// <summary><c>release</c> or <c>development</c>.</summary>
    public required string Mode { get; init; }

    /// <summary>
    /// For a release, the package's path relative to the store root; for a development package, its
    /// absolute path, so the two are never confused.
    /// </summary>
    public required string Path { get; init; }

    /// <summary>The runtime ID selected from the manifest.</summary>
    public string? Runtime { get; init; }

    /// <summary>Capabilities granted when the entry was committed.</summary>
    public IReadOnlyList<string> GrantedCapabilities { get; init; } = [];

    /// <summary>Secret IDs granted when the entry was committed. Values are never stored.</summary>
    public IReadOnlyList<string> GrantedSecrets { get; init; } = [];

    /// <summary>Whether this is a development package.</summary>
    public bool IsDevelopment => Mode == PackageModes.Development;
}
