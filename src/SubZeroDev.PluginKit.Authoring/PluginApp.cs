using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;
using SubZeroDev.PluginKit.Schema;

namespace SubZeroDev.PluginKit.Authoring;

/// <summary>
/// The required plugin CLI surface. <c>manifest</c> prints the manifest and needs no configuration,
/// secrets or network; <c>validate</c> checks configuration; <c>--help</c> and <c>--version</c> are for
/// people; every work command takes <c>--output-format</c>, <c>--config</c>, <c>--input</c> and
/// <c>--dry-run</c>, writes exactly one envelope to stdout in JSON mode, logs only to stderr, and exits
/// with the contract's codes, 130 on cancellation.
/// </summary>
public sealed class PluginApp
{
    /// <summary>The built-in <c>validate</c> command ID.</summary>
    public const string ValidateCommand = "validate";

    private readonly JsonElement manifestDocument;
    private readonly Dictionary<string, Func<CommandContext, Task<CommandResult>>> handlers = new(StringComparer.Ordinal);
    private Func<CommandContext, Task<CommandResult>>? validator;

    /// <summary>Creates an app from the manifest JSON, which must satisfy the manifest schema.</summary>
    public PluginApp(string manifestJson)
    {
        using var document = StrictJson.Parse(manifestJson);
        var result = ContractSchemas.Validate(ContractSchema.PluginManifest, document.RootElement);
        if (!result.IsValid)
        {
            throw new ArgumentException($"the manifest is invalid: {string.Join("; ", result.Errors)}", nameof(manifestJson));
        }

        manifestDocument = document.RootElement.Clone();
        Manifest = ContractJson.Deserialize<PluginManifest>(manifestDocument);
    }

    /// <summary>The manifest.</summary>
    public PluginManifest Manifest { get; }

    /// <summary>Where machine output goes. Standard output by default.</summary>
    public TextWriter Output { get; init; } = Console.Out;

    /// <summary>Where logs and diagnostics go. Standard error by default.</summary>
    public TextWriter Error { get; init; } = Console.Error;

    /// <summary>Reads an environment variable. The process environment by default.</summary>
    public Func<string, string?> Environment { get; init; } = System.Environment.GetEnvironmentVariable;

    /// <summary>Loads the manifest from a file, by default <c>plugin.json</c> beside the executable.</summary>
    public static PluginApp FromManifestFile(string? path = null) =>
        new(File.ReadAllText(path ?? Path.Combine(AppContext.BaseDirectory, "plugin.json"), Encoding.UTF8));

    /// <summary>Registers the handler for a command the manifest declares.</summary>
    public PluginApp Command(string commandId, Func<CommandContext, Task<CommandResult>> handler)
    {
        ArgumentNullException.ThrowIfNull(handler);
        if (Manifest.FindCommand(commandId) is null)
        {
            throw new ArgumentException($"the manifest declares no command {commandId}", nameof(commandId));
        }

        handlers[commandId] = handler;
        return this;
    }

    /// <summary>
    /// Adds checks to <c>validate</c>, which by default only parses the configuration. The handler must
    /// not do the work.
    /// </summary>
    public PluginApp OnValidate(Func<CommandContext, Task<CommandResult>> handler)
    {
        validator = handler ?? throw new ArgumentNullException(nameof(handler));
        return this;
    }

    /// <summary>Runs the CLI and returns the exit code. Pass the result to <c>return</c> in <c>Main</c>.</summary>
    public async Task<int> RunAsync(string[] args, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(args);
        var missing = Manifest.Commands.Select(c => c.Id).Where(id => !handlers.ContainsKey(id)).ToList();
        if (missing.Count > 0)
        {
            return Usage($"no handler is registered for: {string.Join(", ", missing)}", ExitCodes.Crash);
        }

        if (args.Length == 0)
        {
            return Usage("a command is required", ExitCodes.Usage);
        }

        switch (args[0])
        {
            case "--help" or "-h":
                await WriteAsync(Output, HelpText()).ConfigureAwait(false);
                return ExitCodes.Succeeded;
            case "--version" or "-v":
                await WriteAsync(Output, Manifest.Version + "\n").ConfigureAwait(false);
                return ExitCodes.Succeeded;
            case "manifest":
                if (args.Length > 1 && args[1] is "--help" or "-h")
                {
                    await WriteAsync(Output, "Usage: manifest\n\nPrints the manifest as JSON.\n").ConfigureAwait(false);
                    return ExitCodes.Succeeded;
                }

                await WriteAsync(Output, CanonicalJson.Serialize(manifestDocument) + "\n").ConfigureAwait(false);
                return ExitCodes.Succeeded;
        }

        var commandId = args[0];
        var command = Manifest.FindCommand(commandId);
        if (command is null && commandId != ValidateCommand)
        {
            return Usage($"unknown command {commandId}", ExitCodes.Usage);
        }

        if (!TryParseOptions(args[1..], out var options, out var problem))
        {
            return await FailUsageAsync(commandId, options, problem!).ConfigureAwait(false);
        }

        if (options.Help)
        {
            await WriteAsync(Output, CommandHelp(commandId, command)).ConfigureAwait(false);
            return ExitCodes.Succeeded;
        }

        return await RunCommandAsync(commandId, command, options, cancellationToken).ConfigureAwait(false);
    }

    private static async Task WriteAsync(TextWriter writer, string text)
    {
        await writer.WriteAsync(text).ConfigureAwait(false);
        await writer.FlushAsync().ConfigureAwait(false);
    }

    private static bool TryParseOptions(string[] args, out CliOptions options, out string? problem)
    {
        options = new CliOptions();
        problem = null;
        for (var i = 0; i < args.Length; i++)
        {
            var arg = args[i];
            string? Next(ref int index) => index + 1 < args.Length ? args[++index] : null;

            switch (arg)
            {
                case "--help" or "-h":
                    options.Help = true;
                    break;
                case "--json":
                    options.Json = true;
                    break;
                case "--dry-run":
                    options.DryRun = true;
                    break;
                case "--quiet":
                    options.Quiet = true;
                    break;
                case "--output-format":
                    var format = Next(ref i);
                    if (format is not ("json" or "text"))
                    {
                        problem = "--output-format takes text or json";
                        return false;
                    }

                    options.Json = format == "json";
                    break;
                case "--config":
                    options.ConfigPath = Next(ref i);
                    if (options.ConfigPath is null)
                    {
                        problem = "--config takes a path";
                        return false;
                    }

                    break;
                case "--input":
                    options.InputPath = Next(ref i);
                    if (options.InputPath is null)
                    {
                        problem = "--input takes a path";
                        return false;
                    }

                    break;
                case "--log-level":
                    var level = Next(ref i);
                    if (!Enum.TryParse<PluginLogLevel>(level, ignoreCase: true, out var parsed) || level is null || level.Any(char.IsUpper) || int.TryParse(level, out _))
                    {
                        problem = "--log-level takes error, warn, info, debug or trace";
                        return false;
                    }

                    options.LogLevel = parsed;
                    break;
                default:
                    problem = $"unknown option {arg}";
                    return false;
            }
        }

        return true;
    }

    private static async Task<(JsonElement? Value, string? Problem)> ReadJsonFileAsync(string path, string what, bool requireObject, CancellationToken cancellationToken)
    {
        try
        {
            var bytes = await File.ReadAllBytesAsync(path, cancellationToken).ConfigureAwait(false);
            if (!StrictJson.TryParse(bytes, out var document))
            {
                return (null, $"the {what} file is not strict JSON");
            }

            using (document)
            {
                if (requireObject && document!.RootElement.ValueKind != JsonValueKind.Object)
                {
                    return (null, $"the {what} file must hold a JSON object");
                }

                return (document!.RootElement.Clone(), null);
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            return (null, $"the {what} file cannot be read: {exception.Message}");
        }
    }

    private async Task<int> RunCommandAsync(string commandId, PluginCommand? command, CliOptions options, CancellationToken cancellationToken)
    {
        var startedAt = DateTimeOffset.UtcNow;
        var log = new PluginLog(Error, options.LogLevel, options.Quiet);
        if (options.InputPath is null && command is not null)
        {
            return await FailUsageAsync(commandId, options, "--input is required").ConfigureAwait(false);
        }

        JsonElement? configuration = null;
        string? configPath = null;
        if (options.ConfigPath is not null)
        {
            configPath = Path.GetFullPath(options.ConfigPath);
            var (value, problem) = await ReadJsonFileAsync(configPath, "configuration", requireObject: false, cancellationToken).ConfigureAwait(false);
            if (problem is not null)
            {
                return await FailUsageAsync(commandId, options, problem).ConfigureAwait(false);
            }

            configuration = value;
        }

        JsonElement input;
        if (options.InputPath is not null)
        {
            var (value, problem) = await ReadJsonFileAsync(Path.GetFullPath(options.InputPath), "input", requireObject: true, cancellationToken).ConfigureAwait(false);
            if (problem is not null)
            {
                return await FailUsageAsync(commandId, options, problem).ConfigureAwait(false);
            }

            input = value!.Value;
        }
        else
        {
            input = JsonSerializer.SerializeToElement(new Dictionary<string, object>());
        }

        var outputDirectory = Environment(PluginEnvironment.OutputVariable) is { Length: > 0 } output
            ? Path.GetFullPath(output)
            : Path.Combine(Directory.GetCurrentDirectory(), "output");
        var cache = Environment(PluginEnvironment.CacheVariable) is { Length: > 0 } cacheValue ? Path.GetFullPath(cacheValue) : null;
        var artifacts = new ArtifactWriter(outputDirectory, command);

        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        using var interrupt = PosixSignalRegistration.Create(PosixSignal.SIGINT, Cancel);
        using var terminate = PosixSignalRegistration.Create(PosixSignal.SIGTERM, Cancel);
        var context = new CommandContext(Manifest, commandId, input, configuration, configPath, options.DryRun, artifacts, cache, log, Environment, cancellation.Token);

        CommandResult result;
        try
        {
            var handler = command is null
                ? validator ?? (_ => Task.FromResult(CommandResult.Success("The configuration is valid.")))
                : handlers[commandId];
            result = await handler(context).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
        {
            result = new CommandResult { Status = EnvelopeStatus.Cancelled, Summary = "The command was cancelled." };
        }
#pragma warning disable CA1031 // A plugin crash must be reported as exit 1, whatever the exception.
        catch (Exception exception)
#pragma warning restore CA1031
        {
            log.Error($"unhandled {exception.GetType().Name}: {exception.Message}");
            log.Debug(exception.ToString());
            return ExitCodes.Crash;
        }

        if (cancellation.IsCancellationRequested && result.Status != EnvelopeStatus.Cancelled)
        {
            result = result with { Status = EnvelopeStatus.Cancelled };
        }

        return await EmitAsync(commandId, options, result, artifacts.Written, startedAt, log).ConfigureAwait(false);

        void Cancel(PosixSignalContext signal)
        {
            signal.Cancel = true;
            log.Warn($"received {signal.Signal}; cancelling");
            cancellation.Cancel();
        }
    }

    private async Task<int> EmitAsync(string commandId, CliOptions options, CommandResult result, IReadOnlyList<ArtifactReference> artifacts, DateTimeOffset startedAt, PluginLog log)
    {
        var exitCode = result.Status switch
        {
            EnvelopeStatus.Succeeded => ExitCodes.Succeeded,
            EnvelopeStatus.Partial => ExitCodes.Partial,
            EnvelopeStatus.Cancelled => ExitCodes.Cancelled,
            EnvelopeStatus.TimedOut => ExitCodes.TimedOut,
            _ => result.ExitCode,
        };
        var finishedAt = DateTimeOffset.UtcNow;
        var envelope = new ResultEnvelope
        {
            Plugin = new PluginReference(Manifest.Id, Manifest.Version),
            Command = commandId,
            Status = result.Status,
            Summary = string.IsNullOrWhiteSpace(result.Summary) ? result.Status : result.Summary,
            StartedAt = startedAt,
            FinishedAt = finishedAt < startedAt ? startedAt : finishedAt,
            Data = result.Data ?? JsonSerializer.SerializeToElement(new Dictionary<string, object>()),
            Warnings = result.Warnings,
            Errors = result.Errors,
            Artifacts = artifacts,
            Metrics = result.Metrics,
            ExitCode = exitCode,
            Plan = result.Plan,
        };

        var element = JsonSerializer.SerializeToElement(envelope, ContractJson.Options);
        var problems = ContractSchemas.Validate(ContractSchema.ResultEnvelope, element);
        var json = CanonicalJson.Serialize(element);
        if (!problems.IsValid || Encoding.UTF8.GetByteCount(CanonicalJson.Serialize(envelope.Data)) > 256 * 1024)
        {
            log.Error($"the plugin produced an invalid envelope: {(problems.IsValid ? "data exceeds 256 KiB" : string.Join("; ", problems.Errors))}");
            return ExitCodes.Crash;
        }

        foreach (var warning in result.Warnings)
        {
            log.Warn($"{warning.Code}: {warning.Message}");
        }

        foreach (var error in result.Errors)
        {
            log.Error($"{error.Code}: {error.Message}");
        }

        await WriteAsync(Output, options.Json ? json + "\n" : $"{envelope.Status}: {envelope.Summary}\n").ConfigureAwait(false);
        return exitCode;
    }

    private async Task<int> FailUsageAsync(string commandId, CliOptions options, string problem)
    {
        if (!options.Json || !IsCommandId(commandId))
        {
            return Usage(problem, ExitCodes.Usage);
        }

        var log = new PluginLog(Error, options.LogLevel, options.Quiet);
        return await EmitAsync(commandId, options, CommandResult.Failure("usage", problem, ExitCodes.Usage), [], DateTimeOffset.UtcNow, log).ConfigureAwait(false);
    }

    private static bool IsCommandId(string id) =>
        id.Length > 0 && id.Split('-').All(part => part.Length > 0 && part.All(c => char.IsAsciiLetterLower(c) || char.IsAsciiDigit(c)));

    private int Usage(string problem, int exitCode)
    {
        Error.Write($"error: {problem}\n\n{HelpText()}");
        Error.Flush();
        return exitCode;
    }

    private string HelpText()
    {
        var text = new StringBuilder();
        text.Append(Manifest.Name).Append(' ').Append(Manifest.Version).Append('\n');
        text.Append(Manifest.Description).Append("\n\n");
        text.Append("Usage: <command> [--output-format text|json] [--config <path>] --input <path> [--dry-run]\n\n");
        text.Append("Commands:\n");
        text.Append("  manifest    Print the manifest as JSON.\n");
        text.Append("  validate    Check configuration and readiness without doing the work.\n");
        foreach (var command in Manifest.Commands.OrderBy(c => c.Id, StringComparer.Ordinal))
        {
            text.Append("  ").Append(command.Id.PadRight(11)).Append(' ').Append(command.Description).Append('\n');
        }

        text.Append("\nOptions:\n");
        text.Append("  -h, --help                  Show help.\n");
        text.Append("  -v, --version               Show the plugin version.\n");
        text.Append("  --output-format text|json   Output channel contract; --json is short for json.\n");
        text.Append("  --config <path>             Configuration file.\n");
        text.Append("  --input <path>              JSON file holding the command input.\n");
        text.Append("  --dry-run                   Read and validate, write nothing.\n");
        text.Append("  --log-level <level>         error, warn, info, debug or trace.\n");
        text.Append("  --quiet                     Suppress non-essential stderr output.\n");
        return text.ToString();
    }

    private static string CommandHelp(string commandId, PluginCommand? command) =>
        $"Usage: {commandId} [--output-format text|json] [--config <path>] {(command is null ? "[--input <path>]" : "--input <path>")} [--dry-run]\n\n"
        + (command?.Description ?? "Check configuration and readiness without doing the work.") + "\n";

    private sealed class CliOptions
    {
        public bool Help { get; set; }

        public bool Json { get; set; }

        public bool DryRun { get; set; }

        public bool Quiet { get; set; }

        public string? ConfigPath { get; set; }

        public string? InputPath { get; set; }

        public PluginLogLevel LogLevel { get; set; } = PluginLogLevel.Info;
    }
}
