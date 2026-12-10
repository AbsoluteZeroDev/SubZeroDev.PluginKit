using System.Text.Json;

namespace SubZeroDev.PluginKit.Model;

/// <summary><c>extension.json</c>: how a plugin binds to one host under the app-extension profile.</summary>
public sealed record ExtensionDescriptor
{
    public string SchemaVersion { get; init; } = "1.0.0";

    public required string PluginId { get; init; }

    public required string PluginVersion { get; init; }

    public required HostRequirement Requires { get; init; }

    public IReadOnlyList<DependencyDeclaration> Dependencies { get; init; } = [];

    public IReadOnlyList<Contribution> Contributions { get; init; } = [];

    public JsonElement? Metadata { get; init; }

    public string Identity => $"{PluginId}@{PluginVersion}";
}

public sealed record HostRequirement
{
    public required string HostId { get; init; }

    public required string HostApi { get; init; }

    public required string PluginContractProfile { get; init; }
}

public sealed record DependencyDeclaration
{
    public required string Id { get; init; }

    public required string Range { get; init; }

    public bool Optional { get; init; }
}

public sealed record Contribution
{
    public required string Id { get; init; }

    public required string Point { get; init; }

    public required string PointApi { get; init; }

    public required string Kind { get; init; }

    public string? Command { get; init; }

    public string? Data { get; init; }

    public IReadOnlyList<string> DependsOn { get; init; } = [];
}

public static class ContributionKinds
{
    public const string Command = "command";
    public const string Data = "data";
}
