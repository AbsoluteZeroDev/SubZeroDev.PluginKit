using System.Text.Json;

namespace SubZeroDev.PluginKit.Model;

/// <summary><c>plugin-package.json</c>: what a package contains. It states content, never trust.</summary>
public sealed record PackageDescriptor
{
    public const string FileName = "plugin-package.json";
    public const string SignatureFileName = "plugin-package.sigstore.json";

    public string SchemaVersion { get; init; } = "1.0.0";

    public required string PluginId { get; init; }

    public required string PluginVersion { get; init; }

    public required string Mode { get; init; }

    public required string Manifest { get; init; }

    public string? Extension { get; init; }

    public IReadOnlyList<PackageFile> Files { get; init; } = [];

    public JsonElement? Metadata { get; init; }
}

public sealed record PackageFile
{
    public required string Path { get; init; }

    public required long Size { get; init; }

    public required string Sha256 { get; init; }
}

public static class PackageModes
{
    public const string Release = "release";
    public const string Development = "development";
}
