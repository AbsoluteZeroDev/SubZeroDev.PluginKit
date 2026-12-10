namespace SubZeroDev.PluginKit.Model;

/// <summary>What a host offers plugins: its identity, API version, profile and extension points.</summary>
public sealed record HostDescription
{
    public required string HostId { get; init; }

    /// <summary>The host API version, a release SemVer.</summary>
    public required string HostApi { get; init; }

    /// <summary>The app-extension profile version the host implements.</summary>
    public string Profile { get; init; } = "1.0.0";

    /// <summary>Whether prerelease plugin versions may resolve. Off by default.</summary>
    public bool AllowPrerelease { get; init; }

    public IReadOnlyList<ExtensionPoint> Points { get; init; } = [];
}

public sealed record ExtensionPoint
{
    public required string Id { get; init; }

    public required string Api { get; init; }

    public IReadOnlyList<string> Kinds { get; init; } = [];

    /// <summary>
    /// The JSON Schema a <c>data</c> contribution to this point must satisfy. A point that accepts data
    /// but registers no schema accepts no data: the host fails closed.
    /// </summary>
    public System.Text.Json.JsonElement? DataSchema { get; init; }
}
