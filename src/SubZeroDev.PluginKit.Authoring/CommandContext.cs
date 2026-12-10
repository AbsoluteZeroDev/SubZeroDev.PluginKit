using System.Text.Json;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Authoring;

/// <summary>Log levels, most severe first.</summary>
public enum PluginLogLevel
{
    /// <summary>Errors only.</summary>
    Error,

    /// <summary>Warnings and errors.</summary>
    Warn,

    /// <summary>Once per operation, not per item.</summary>
    Info,

    /// <summary>Per item.</summary>
    Debug,

    /// <summary>Everything.</summary>
    Trace,
}

/// <summary>A structured logger that writes JSON lines to stderr and never to stdout.</summary>
public sealed class PluginLog
{
    private readonly TextWriter writer;
    private readonly Lock gate = new();

    internal PluginLog(TextWriter writer, PluginLogLevel level, bool quiet)
    {
        this.writer = writer;
        Level = level;
        Quiet = quiet;
    }

    /// <summary>The most verbose level written.</summary>
    public PluginLogLevel Level { get; }

    /// <summary>Whether non-essential output (below warn) is suppressed.</summary>
    public bool Quiet { get; }

    /// <summary>Logs an error.</summary>
    public void Error(string message) => Write(PluginLogLevel.Error, message);

    /// <summary>Logs a warning.</summary>
    public void Warn(string message) => Write(PluginLogLevel.Warn, message);

    /// <summary>Logs once-per-operation information.</summary>
    public void Info(string message) => Write(PluginLogLevel.Info, message);

    /// <summary>Logs per-item detail.</summary>
    public void Debug(string message) => Write(PluginLogLevel.Debug, message);

    /// <summary>Logs everything else.</summary>
    public void Trace(string message) => Write(PluginLogLevel.Trace, message);

    /// <summary>Writes one record when <paramref name="level"/> is enabled. Never pass a secret.</summary>
    public void Write(PluginLogLevel level, string message)
    {
        if (level > Level || (Quiet && level > PluginLogLevel.Warn))
        {
            return;
        }

        var line = JsonSerializer.Serialize(new LogRecord(SubZeroDev.PluginKit.Json.ContractJson.FormatTimestamp(DateTimeOffset.UtcNow), level.ToString().ToLowerInvariant(), message), LogJson.Options);
        lock (gate)
        {
            writer.Write(line + "\n");
            writer.Flush();
        }
    }

    private sealed record LogRecord(string Time, string Level, string Message);

    private static class LogJson
    {
        public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);
    }
}

/// <summary>Everything a command handler receives.</summary>
public sealed class CommandContext
{
    private readonly PluginManifest manifest;
    private readonly Func<string, string?> environment;

    internal CommandContext(
        PluginManifest manifest,
        string command,
        JsonElement input,
        JsonElement? configuration,
        string? configPath,
        bool dryRun,
        ArtifactWriter artifacts,
        string? cacheDirectory,
        PluginLog log,
        Func<string, string?> environment,
        CancellationToken cancellationToken)
    {
        this.manifest = manifest;
        this.environment = environment;
        Command = command;
        Input = input;
        Configuration = configuration;
        ConfigPath = configPath;
        DryRun = dryRun;
        Artifacts = artifacts;
        CacheDirectory = cacheDirectory;
        Log = log;
        CancellationToken = cancellationToken;
    }

    /// <summary>The command ID being run.</summary>
    public string Command { get; }

    /// <summary>The parsed <c>--input</c> object; <c>{}</c> for <c>validate</c> without input.</summary>
    public JsonElement Input { get; }

    /// <summary>The parsed <c>--config</c> document, when one was given.</summary>
    public JsonElement? Configuration { get; }

    /// <summary>The absolute configuration path. Paths inside the file resolve relative to it.</summary>
    public string? ConfigPath { get; }

    /// <summary>Whether to read and validate everything but write nothing.</summary>
    public bool DryRun { get; }

    /// <summary>Writes and records artifacts.</summary>
    public ArtifactWriter Artifacts { get; }

    /// <summary>The cache directory the host provided, if any.</summary>
    public string? CacheDirectory { get; }

    /// <summary>Logs to stderr.</summary>
    public PluginLog Log { get; }

    /// <summary>Signalled when the host cancels; return promptly and the app exits 130.</summary>
    public CancellationToken CancellationToken { get; }

    /// <summary>Deserializes <see cref="Input"/>.</summary>
    public T GetInput<T>() =>
        Input.Deserialize<T>(CommandResult.DataOptions) ?? throw new JsonException($"input is not a {typeof(T).Name}");

    /// <summary>
    /// The value of a secret the manifest declares, read from its environment variable. Secrets come
    /// only from the environment, never from configuration or input.
    /// </summary>
    public string? GetSecret(string secretId)
    {
        var declaration = manifest.Secrets.FirstOrDefault(s => s.Id == secretId)
            ?? throw new ArgumentException($"the manifest declares no secret {secretId}", nameof(secretId));
        var value = environment(declaration.EnvironmentVariable);
        return string.IsNullOrEmpty(value) ? null : value;
    }

    /// <summary>Resolves a path from the configuration file relative to that file.</summary>
    public string ResolveConfigPath(string path)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        var baseDirectory = ConfigPath is null ? Directory.GetCurrentDirectory() : Path.GetDirectoryName(ConfigPath)!;
        return Path.GetFullPath(Path.Combine(baseDirectory, path));
    }
}
