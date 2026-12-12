using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using SubZeroDev.PluginKit.Hosting.Packages;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;
using SubZeroDev.PluginKit.Schema;

namespace SubZeroDev.PluginKit.Hosting.Invocation;

/// <summary>What an envelope is checked against.</summary>
public sealed record EnvelopeExpectation
{
    /// <summary>The plugin that was invoked.</summary>
    public required PluginReference Plugin { get; init; }

    /// <summary>The command that was invoked.</summary>
    public required PluginCommand Command { get; init; }

    /// <summary>The process's exit code, which the envelope must repeat.</summary>
    public required int ExitCode { get; init; }

    /// <summary>The output directory artifacts must be confined to.</summary>
    public required string OutputDirectory { get; init; }

    /// <summary>The command's output schema, when it declares one.</summary>
    public CommandSchema? OutputSchema { get; init; }
}

/// <summary>A plugin's command schema, loaded from its verified package.</summary>
public sealed record CommandSchema(JsonSchemaSet Set, Uri Id)
{
    /// <summary>Validates <paramref name="instance"/>. A schema that cannot be evaluated fails the instance.</summary>
    public SchemaValidationResult Validate(JsonElement instance)
    {
        try
        {
            return Set.Validate(instance, Id);
        }
        catch (JsonSchemaException exception)
        {
            return new SchemaValidationResult([new SchemaError("", $"schema unusable: {exception.Message}")]);
        }
    }
}

/// <summary>The result of checking an envelope.</summary>
public sealed record EnvelopeCheck
{
    /// <summary>The parsed envelope, when it is schema-valid.</summary>
    public ResultEnvelope? Envelope { get; init; }

    /// <summary>Rule violations. Any one makes the envelope invalid.</summary>
    public IReadOnlyList<string> Problems { get; init; } = [];

    /// <summary>Things recorded but not failed, such as an undeclared artifact.</summary>
    public IReadOnlyList<string> Notes { get; init; } = [];

    /// <summary>Whether the envelope satisfies every rule.</summary>
    public bool IsValid => Envelope is not null && Problems.Count == 0;
}

/// <summary>
/// Checks a result envelope: the schema, then the rules the schema cannot express — the 256 KiB cap
/// on <c>data</c>, <c>finishedAt</c> at or after <c>startedAt</c> — then agreement with what was
/// invoked, artifact confinement and digests, required artifacts, and <c>data</c> against the
/// command's output schema.
/// </summary>
public static partial class EnvelopeValidator
{
    /// <summary>The cap on serialized <c>data</c>.</summary>
    public const int MaxDataBytes = 256 * 1024;

    /// <summary>Checks <paramref name="envelope"/> against <paramref name="expectation"/>.</summary>
    public static EnvelopeCheck Check(JsonElement envelope, EnvelopeExpectation expectation)
    {
        ArgumentNullException.ThrowIfNull(expectation);
        var schema = ContractSchemas.Validate(ContractSchema.ResultEnvelope, envelope);
        if (!schema.IsValid)
        {
            return new EnvelopeCheck { Problems = [.. schema.Errors.Take(10).Select(e => $"schema: {e}")] };
        }

        var parsed = ContractJson.Deserialize<ResultEnvelope>(envelope);
        var problems = new List<string>();
        var notes = new List<string>();

        var dataBytes = System.Text.Encoding.UTF8.GetByteCount(envelope.GetProperty("data").GetRawText());
        if (dataBytes > MaxDataBytes)
        {
            problems.Add($"data is {dataBytes} bytes; the cap is {MaxDataBytes}");
        }

        if (string.CompareOrdinal(
                TimestampKey(envelope.GetProperty("finishedAt").GetString()!),
                TimestampKey(envelope.GetProperty("startedAt").GetString()!)) < 0)
        {
            problems.Add("finishedAt is before startedAt");
        }

        if (parsed.Plugin != expectation.Plugin)
        {
            problems.Add($"envelope names {parsed.Plugin.Id}@{parsed.Plugin.Version}, not {expectation.Plugin.Id}@{expectation.Plugin.Version}");
        }

        if (!string.Equals(parsed.Command, expectation.Command.Id, StringComparison.Ordinal))
        {
            problems.Add($"envelope names command {parsed.Command}, not {expectation.Command.Id}");
        }

        if (parsed.ExitCode != expectation.ExitCode)
        {
            problems.Add(string.Create(CultureInfo.InvariantCulture, $"envelope exitCode {parsed.ExitCode} differs from the process exit code {expectation.ExitCode}"));
        }

        CheckArtifacts(parsed, expectation, problems, notes);

        if (expectation.OutputSchema is not null && parsed.Status is EnvelopeStatus.Succeeded or EnvelopeStatus.Partial)
        {
            var output = expectation.OutputSchema.Validate(envelope.GetProperty("data"));
            problems.AddRange(output.Errors.Take(10).Select(e => $"data: {e}"));
        }

        return new EnvelopeCheck { Envelope = parsed, Problems = problems, Notes = notes };
    }

    private static void CheckArtifacts(ResultEnvelope envelope, EnvelopeExpectation expectation, List<string> problems, List<string> notes)
    {
        var output = Path.GetFullPath(expectation.OutputDirectory);
        var declared = expectation.Command.Artifacts.ToDictionary(a => a.Name, StringComparer.Ordinal);
        var reported = new HashSet<string>(StringComparer.Ordinal);
        foreach (var artifact in envelope.Artifacts)
        {
            reported.Add(artifact.Name);
            if (!declared.ContainsKey(artifact.Name))
            {
                notes.Add($"artifact {artifact.Name} is not declared in the manifest");
            }

            string full;
            try
            {
                full = PackageFiles.ResolveInside(output, artifact.Path);
            }
            catch (PackageFileException)
            {
                problems.Add($"artifact {artifact.Name} path escapes the output directory");
                continue;
            }

            // A parent directory that is a link or junction can lead out of the output directory even
            // though the path is lexically inside it; the link check below sees only the last component.
            if (!PackageFiles.IsReallyInside(output, full))
            {
                problems.Add($"artifact {artifact.Name} path escapes the output directory");
                continue;
            }

            var info = new FileInfo(full);
            if (!info.Exists || info.LinkTarget is not null || info.Attributes.HasFlag(FileAttributes.ReparsePoint))
            {
                problems.Add($"artifact {artifact.Name} is missing or is a link");
                continue;
            }

            if (info.Length != artifact.Bytes)
            {
                problems.Add($"artifact {artifact.Name} size differs from the envelope");
                continue;
            }

            using var stream = info.OpenRead();
            var digest = Convert.ToHexStringLower(SHA256.HashData(stream));
            if (!string.Equals(digest, StripPrefix(artifact.Sha256), StringComparison.Ordinal))
            {
                problems.Add($"artifact {artifact.Name} digest differs from the envelope");
            }
        }

        if (envelope.Status is EnvelopeStatus.Succeeded or EnvelopeStatus.Partial)
        {
            foreach (var required in expectation.Command.Artifacts.Where(a => a.Required && !reported.Contains(a.Name)))
            {
                problems.Add($"required artifact {required.Name} is absent");
            }
        }
    }

    private static string StripPrefix(string sha256) =>
        sha256.StartsWith("sha256:", StringComparison.Ordinal) ? sha256["sha256:".Length..] : sha256;

    /// <summary>
    /// A key that sorts a contract timestamp (UTC, <c>Z</c>, up to nine fraction digits) at tick precision: the
    /// fraction is cut or padded to seven digits. It works on the text, so a leap second (<c>23:59:60</c>) sorts
    /// after all of <c>23:59:59</c>, as it does in the Node host.
    /// </summary>
    private static string TimestampKey(string timestamp)
    {
        var fraction = timestamp.Length > 20 ? timestamp[20..^1] : string.Empty;
        return string.Concat(timestamp.AsSpan(0, 19), (fraction + "0000000").AsSpan(0, 7));
    }

    /// <summary>
    /// Parses an ISO-8601 duration as the manifest's <c>duration</c> pattern allows. A year counts as
    /// 365 days and a month as 30, which is adequate for a timeout and stated so it is not a surprise.
    /// </summary>
    public static bool TryParseDuration(string? text, out TimeSpan duration)
    {
        duration = default;
        if (text is null)
        {
            return false;
        }

        var match = Duration().Match(text);
        if (!match.Success || text == "P" || text.EndsWith('T'))
        {
            return false;
        }

        static double Part(Match m, string name) =>
            m.Groups[name].Success ? double.Parse(m.Groups[name].Value, NumberStyles.None, CultureInfo.InvariantCulture) : 0;

        var seconds = (Part(match, "y") * 365 * 86400) + (Part(match, "mo") * 30 * 86400) + (Part(match, "w") * 7 * 86400)
            + (Part(match, "d") * 86400) + (Part(match, "h") * 3600) + (Part(match, "mi") * 60) + Part(match, "s");
        duration = seconds >= TimeSpan.MaxValue.TotalSeconds ? TimeSpan.MaxValue : TimeSpan.FromSeconds(seconds);
        return true;
    }

    [GeneratedRegex(@"^P(?:(?<y>[0-9]+)Y)?(?:(?<mo>[0-9]+)M)?(?:(?<w>[0-9]+)W)?(?:(?<d>[0-9]+)D)?(?:T(?:(?<h>[0-9]+)H)?(?:(?<mi>[0-9]+)M)?(?:(?<s>[0-9]+)S)?)?\z", RegexOptions.CultureInvariant)]
    private static partial Regex Duration();
}
