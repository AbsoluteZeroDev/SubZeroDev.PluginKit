using System.Text.Json;

namespace SubZeroDev.PluginKit.Model;

/// <summary><c>plugin.json</c>, the PluginContract manifest: what a plugin is and how it runs, host-independent.</summary>
public sealed record PluginManifest
{
    public required string SchemaVersion { get; init; }

    public required string Id { get; init; }

    public required string Name { get; init; }

    public required string Version { get; init; }

    public required string Description { get; init; }

    public required string License { get; init; }

    public IReadOnlyList<PluginCommand> Commands { get; init; } = [];

    public IReadOnlyList<PluginRuntime> Runtimes { get; init; } = [];

    public IReadOnlyList<SecretDeclaration> Secrets { get; init; } = [];

    public PluginCapabilities Capabilities { get; init; } = new();

    public JsonElement? Compatibility { get; init; }

    public PluginCommand? FindCommand(string id) =>
        Commands.FirstOrDefault(c => string.Equals(c.Id, id, StringComparison.Ordinal));
}

public sealed record PluginCommand
{
    public required string Id { get; init; }

    public required string Description { get; init; }

    public required string Idempotency { get; init; }

    public string? IdempotencyCondition { get; init; }

    public string? InputSchema { get; init; }

    public string? OutputSchema { get; init; }

    /// <summary>ISO 8601 duration, e.g. <c>PT5M</c>.</summary>
    public string? Timeout { get; init; }

    public IReadOnlyList<ArtifactDeclaration> Artifacts { get; init; } = [];

    public IReadOnlyList<ExitCodeDeclaration> AdditionalExitCodes { get; init; } = [];
}

public sealed record ArtifactDeclaration
{
    public required string Name { get; init; }

    public required string Path { get; init; }

    public required string MediaType { get; init; }

    public string? SchemaRef { get; init; }

    public bool Required { get; init; }
}

public sealed record ExitCodeDeclaration
{
    public required int Code { get; init; }

    public required string Meaning { get; init; }
}

public sealed record PluginRuntime
{
    public required string Id { get; init; }

    public required string Type { get; init; }

    public string? Image { get; init; }

    public string? Digest { get; init; }

    public IReadOnlyList<string> Entrypoint { get; init; } = [];

    public string? PackagePath { get; init; }

    public bool Development { get; init; }
}

public sealed record SecretDeclaration
{
    public required string Id { get; init; }

    public required bool Required { get; init; }

    public required string EnvironmentVariable { get; init; }

    public string? Description { get; init; }

    public bool Sensitive { get; init; } = true;
}

public sealed record PluginCapabilities
{
    public NetworkCapability? Network { get; init; }

    public FilesystemCapability? Filesystem { get; init; }

    public bool ProcessExecution { get; init; }

    public bool DockerAccess { get; init; }

    public bool ElevatedPrivileges { get; init; }

    public IReadOnlyList<string> Devices { get; init; } = [];
}

public sealed record NetworkCapability
{
    public required bool Required { get; init; }

    /// <summary>Hostnames or CIDR ranges; null means every destination.</summary>
    public IReadOnlyList<string>? Destinations { get; init; }
}

public sealed record FilesystemCapability
{
    public IReadOnlyList<string> Read { get; init; } = [];

    public IReadOnlyList<string> Write { get; init; } = [];
}

public static class FilesystemScopes
{
    public const string Config = "config";
    public const string Cache = "cache";
    public const string Output = "output";
    public const string Workspace = "workspace";
}
