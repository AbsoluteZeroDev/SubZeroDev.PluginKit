using System.Text.Json;
using System.Text.Json.Serialization;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Authoring;

/// <summary>What a command handler returns. <see cref="PluginApp"/> turns it into the result envelope.</summary>
public sealed record CommandResult
{
    /// <summary>
    /// Serializer settings for <c>data</c>: web naming, and absent values written as <c>null</c> rather
    /// than omitted, as the contract's serialization rules require.
    /// </summary>
    public static JsonSerializerOptions DataOptions { get; } = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.Never,
    };

    /// <summary>An <see cref="EnvelopeStatus"/> value.</summary>
    public string Status { get; init; } = EnvelopeStatus.Succeeded;

    /// <summary>One human-readable sentence.</summary>
    public required string Summary { get; init; }

    /// <summary>A JSON object summarizing the result; <c>{}</c> when omitted. Capped at 256 KiB.</summary>
    public JsonElement? Data { get; init; }

    /// <summary>Warnings.</summary>
    public IReadOnlyList<Diagnostic> Warnings { get; init; } = [];

    /// <summary>Errors. A partial result needs at least one.</summary>
    public IReadOnlyList<Diagnostic> Errors { get; init; } = [];

    /// <summary>Numeric counters.</summary>
    public IReadOnlyDictionary<string, double> Metrics { get; init; } = new Dictionary<string, double>();

    /// <summary>Set on the read-only half of a plan-apply pair.</summary>
    public PlanReference? Plan { get; init; }

    /// <summary>
    /// The exit code for a failure: 2, 3, 5, 6, or a plugin-defined code the manifest declares. Ignored for
    /// other statuses, whose codes are fixed.
    /// </summary>
    public int ExitCode { get; init; } = ExitCodes.Operational;

    /// <summary>A success carrying <paramref name="data"/>.</summary>
    public static CommandResult Success(string summary, object? data = null) =>
        new() { Summary = summary, Data = ToData(data) };

    /// <summary>A partial result: some work done, <paramref name="errors"/> describing what was not.</summary>
    public static CommandResult Partial(string summary, IReadOnlyList<Diagnostic> errors, object? data = null) =>
        new() { Status = EnvelopeStatus.Partial, Summary = summary, Errors = errors, Data = ToData(data) };

    /// <summary>A failure with one error.</summary>
    public static CommandResult Failure(string code, string message, int exitCode = ExitCodes.Operational) => new()
    {
        Status = EnvelopeStatus.Failed,
        Summary = message,
        Errors = [new Diagnostic { Code = code, Message = message }],
        ExitCode = exitCode,
    };

    /// <summary>Serializes <paramref name="data"/> with <see cref="DataOptions"/>.</summary>
    public static JsonElement? ToData(object? data) => data switch
    {
        null => null,
        JsonElement element => element,
        _ => JsonSerializer.SerializeToElement(data, data.GetType(), DataOptions),
    };
}
