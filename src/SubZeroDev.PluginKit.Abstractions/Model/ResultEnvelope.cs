using System.Text.Json;

namespace SubZeroDev.PluginKit.Model;

/// <summary>The one JSON document a plugin writes to stdout for each invocation.</summary>
public sealed record ResultEnvelope
{
    public string SchemaVersion { get; init; } = "1.0.0";

    public required PluginReference Plugin { get; init; }

    public required string Command { get; init; }

    public required string Status { get; init; }

    public required string Summary { get; init; }

    public required DateTimeOffset StartedAt { get; init; }

    public required DateTimeOffset FinishedAt { get; init; }

    public required JsonElement Data { get; init; }

    public IReadOnlyList<Diagnostic> Warnings { get; init; } = [];

    public IReadOnlyList<Diagnostic> Errors { get; init; } = [];

    public IReadOnlyList<ArtifactReference> Artifacts { get; init; } = [];

    public IReadOnlyDictionary<string, double> Metrics { get; init; } = new Dictionary<string, double>();

    public required int ExitCode { get; init; }

    public PlanReference? Plan { get; init; }
}

public sealed record PluginReference(string Id, string Version);

public sealed record Diagnostic
{
    public required string Code { get; init; }

    public required string Message { get; init; }

    public string? Subject { get; init; }

    public bool Retryable { get; init; }
}

public sealed record ArtifactReference
{
    public required string Name { get; init; }

    public required string Path { get; init; }

    public required long Bytes { get; init; }

    public required string Sha256 { get; init; }

    public string? MediaType { get; init; }
}

public sealed record PlanReference
{
    public required string PlanId { get; init; }

    public required DateTimeOffset ExpiresAt { get; init; }

    public required string Fingerprint { get; init; }

    public required string Rendering { get; init; }
}

public static class EnvelopeStatus
{
    public const string Succeeded = "succeeded";
    public const string Partial = "partial";
    public const string Failed = "failed";
    public const string Cancelled = "cancelled";
    public const string TimedOut = "timedOut";
}

/// <summary>Contract exit codes. 1 is reserved for an unhandled crash; plugin codes are 7 to 113.</summary>
public static class ExitCodes
{
    public const int Succeeded = 0;
    public const int Crash = 1;
    public const int Usage = 2;
    public const int Operational = 3;
    public const int Partial = 4;
    public const int Authentication = 5;
    public const int RateLimited = 6;
    public const int FirstPluginCode = 7;
    public const int LastPluginCode = 113;
    public const int TimedOut = 124;
    public const int Cancelled = 130;
}
