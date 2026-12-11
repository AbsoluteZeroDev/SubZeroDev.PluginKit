using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Hosting.Invocation;

/// <summary>Runs one plugin command.</summary>
public interface IPluginInvoker
{
    /// <summary>Runs <paramref name="context"/> and reports what happened. It does not throw for plugin failures.</summary>
    Task<InvocationResult> InvokeAsync(InvocationContext context, CancellationToken cancellationToken = default);
}

/// <summary>Everything one invocation needs.</summary>
public sealed record InvocationContext
{
    /// <summary>The verified package directory.</summary>
    public required string PackageDirectory { get; init; }

    /// <summary>The plugin's manifest.</summary>
    public required PluginManifest Manifest { get; init; }

    /// <summary>The selected runtime.</summary>
    public required PluginRuntime Runtime { get; init; }

    /// <summary>The command to run.</summary>
    public required PluginCommand Command { get; init; }

    /// <summary>The command input object, written to the input file.</summary>
    public required JsonElement Input { get; init; }

    /// <summary>Parent of the fresh per-invocation directory.</summary>
    public required string WorkRoot { get; init; }

    /// <summary>An absolute configuration file path, when the host has one.</summary>
    public string? ConfigPath { get; init; }

    /// <summary>Whether this is a dry run.</summary>
    public bool DryRun { get; init; }

    /// <summary>Overrides the command's declared timeout.</summary>
    public TimeSpan? Timeout { get; init; }

    /// <summary>Granted secret values by secret ID. Only secrets the manifest declares are passed.</summary>
    public IReadOnlyDictionary<string, string> Secrets { get; init; } = new Dictionary<string, string>();

    /// <summary>The plugin's persistent cache directory; a fresh one per invocation when omitted.</summary>
    public string? CacheDirectory { get; init; }

    /// <summary>The output directory; a fresh one per invocation when omitted.</summary>
    public string? OutputDirectory { get; init; }

    /// <summary>The command's input schema, checked before the process starts.</summary>
    public CommandSchema? InputSchema { get; init; }

    /// <summary>The command's output schema, checked against <c>data</c> after exit.</summary>
    public CommandSchema? OutputSchema { get; init; }
}

/// <summary>How an invocation ended.</summary>
public enum InvocationOutcome
{
    /// <summary>The process exited and its envelope satisfied every rule.</summary>
    Completed,

    /// <summary>The host refused to start the process; nothing ran.</summary>
    Refused,

    /// <summary>The process could not be started.</summary>
    StartFailed,

    /// <summary>The process exited without an envelope and with a non-zero code.</summary>
    Crashed,

    /// <summary>The process exited zero without writing an envelope.</summary>
    EnvelopeMissing,

    /// <summary>The envelope broke a rule.</summary>
    EnvelopeInvalid,

    /// <summary>The timeout elapsed and the process was killed.</summary>
    TimedOut,

    /// <summary>The caller cancelled.</summary>
    Cancelled,

    /// <summary>The process could not be confirmed dead after it was killed.</summary>
    TerminationUnresolved,
}

/// <summary>The record of one invocation.</summary>
public sealed record InvocationResult
{
    /// <summary>How it ended.</summary>
    public required InvocationOutcome Outcome { get; init; }

    /// <summary>The checked envelope, when one was parsed.</summary>
    public ResultEnvelope? Envelope { get; init; }

    /// <summary>The envelope text as written to stdout.</summary>
    public string? EnvelopeJson { get; init; }

    /// <summary>The exit code: the process's, or 124 on timeout and 130 on a forced cancel.</summary>
    public int? ExitCode { get; init; }

    /// <summary>One line on why, when the outcome is not <see cref="InvocationOutcome.Completed"/>.</summary>
    public string? Detail { get; init; }

    /// <summary>The end of stderr, which carries the plugin's logs.</summary>
    public string StandardErrorTail { get; init; } = "";

    /// <summary>Rule violations found in the envelope or input.</summary>
    public IReadOnlyList<string> Problems { get; init; } = [];

    /// <summary>Things recorded but not failed, such as undeclared artifacts.</summary>
    public IReadOnlyList<string> Notes { get; init; } = [];

    /// <summary>Whether stdout exceeded the cap.</summary>
    public bool StandardOutputTruncated { get; init; }

    /// <summary>Whether the host had to kill the process.</summary>
    public bool Killed { get; init; }

    /// <summary>Wall-clock time.</summary>
    public TimeSpan Duration { get; init; }

    /// <summary>The output directory artifacts were written to.</summary>
    public string? OutputDirectory { get; init; }

    /// <summary>Whether the run succeeded or partly succeeded with a valid envelope.</summary>
    public bool Succeeded => Outcome == InvocationOutcome.Completed
        && Envelope?.Status is EnvelopeStatus.Succeeded or EnvelopeStatus.Partial;
}

/// <summary>Limits and environment for <see cref="ProcessPluginInvoker"/>.</summary>
public sealed record ProcessInvokerOptions
{
    /// <summary>Absolute interpreter paths by runtime type (dotnet, node, python, powershell).</summary>
    public IReadOnlyDictionary<string, string> RuntimeExecutables { get; init; } = new Dictionary<string, string>();

    /// <summary>Environment variable names copied from the host. Nothing else is inherited.</summary>
    public IReadOnlyList<string> InheritedEnvironment { get; init; } =
    [
        "SystemRoot", "windir", "SystemDrive", "PATHEXT", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
        "LANG", "LC_ALL", "TZ",
    ];

    /// <summary>Timeout used when neither the context nor the command declares one.</summary>
    public TimeSpan DefaultTimeout { get; init; } = TimeSpan.FromMinutes(10);

    /// <summary>No invocation runs longer than this, whatever the command declares.</summary>
    public TimeSpan MaxTimeout { get; init; } = TimeSpan.FromHours(6);

    /// <summary>The most stdout kept; beyond it the envelope is invalid.</summary>
    public int MaxStandardOutputBytes { get; init; } = 4 * 1024 * 1024;

    /// <summary>How much of the end of stderr is kept.</summary>
    public int StandardErrorTailBytes { get; init; } = 64 * 1024;

    /// <summary>How long a cancelled plugin has to exit after the interrupt before it is killed.</summary>
    public TimeSpan TerminationGrace { get; init; } = TimeSpan.FromSeconds(5);
}

/// <summary>
/// Starts a plugin command as a process under the app-extension profile: exact argv, no shell, stdin
/// closed, a fresh working directory, an allowlisted environment, capped stdout, and every descendant
/// killed when the run ends (a Job Object on Windows, the process tree elsewhere). On POSIX a cancel
/// sends SIGINT and waits <see cref="ProcessInvokerOptions.TerminationGrace"/>; Windows has no
/// interrupt a host can send to a child without a shared console, so a cancel there kills at once.
/// </summary>
public sealed class ProcessPluginInvoker(ProcessInvokerOptions? options = null) : IPluginInvoker
{
    /// <summary>The cache directory environment variable.</summary>
    public const string CacheVariable = PluginEnvironment.CacheVariable;

    /// <summary>The output directory environment variable.</summary>
    public const string OutputVariable = PluginEnvironment.OutputVariable;

    private readonly ProcessInvokerOptions options = options ?? new ProcessInvokerOptions();

    /// <inheritdoc />
    public async Task<InvocationResult> InvokeAsync(InvocationContext context, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(context);
        var clock = Stopwatch.StartNew();

        if (context.InputSchema is not null)
        {
            var input = context.InputSchema.Validate(context.Input);
            if (!input.IsValid)
            {
                return Refuse("the input does not satisfy the command's inputSchema", [.. input.Errors.Take(10).Select(e => e.ToString())]);
            }
        }

        var secretEnvironment = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var secret in context.Manifest.Secrets)
        {
            if (context.Secrets.TryGetValue(secret.Id, out var value))
            {
                secretEnvironment[secret.EnvironmentVariable] = value;
            }
            else if (secret.Required)
            {
                return Refuse($"required secret {secret.Id} was not granted", []);
            }
        }

        var vector = EntrypointResolver.Resolve(context.PackageDirectory, context.Runtime, options.RuntimeExecutables, out var refusal);
        if (vector is null)
        {
            return Refuse(refusal!, []);
        }

        var timeout = context.Timeout
            ?? (EnvelopeValidator.TryParseDuration(context.Command.Timeout, out var declared) ? declared : options.DefaultTimeout);
        if (timeout <= TimeSpan.Zero || timeout > options.MaxTimeout)
        {
            timeout = options.MaxTimeout;
        }

        var invocationDirectory = Path.Combine(Path.GetFullPath(context.WorkRoot), Guid.NewGuid().ToString("N"));
        var work = Path.Combine(invocationDirectory, "work");
        var temp = Path.Combine(invocationDirectory, "tmp");
        var output = Path.GetFullPath(context.OutputDirectory ?? Path.Combine(invocationDirectory, "output"));
        var cache = Path.GetFullPath(context.CacheDirectory ?? Path.Combine(invocationDirectory, "cache"));
        foreach (var directory in new[] { work, temp, output, cache })
        {
            Directory.CreateDirectory(directory);
        }

        var inputPath = Path.Combine(invocationDirectory, "input.json");
        JobObject? job = null;
        try
        {
            await File.WriteAllBytesAsync(inputPath, JsonSerializer.SerializeToUtf8Bytes(context.Input), cancellationToken).ConfigureAwait(false);

            var argv = ArgvBinder.Bind(new InvocationRequest
            {
                Entrypoint = vector,
                Command = context.Command.Id,
                ConfigPath = context.ConfigPath,
                InputPath = inputPath,
                DryRun = context.DryRun,
            });
            if (argv is null)
            {
                return Refuse("the argument vector could not be bound; the config path must be absolute", []);
            }

            var start = new ProcessStartInfo(argv[0])
            {
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                WorkingDirectory = work,
            };
            foreach (var argument in argv.Skip(1))
            {
                start.ArgumentList.Add(argument);
            }

            start.Environment.Clear();
            foreach (var name in options.InheritedEnvironment)
            {
                var value = Environment.GetEnvironmentVariable(name);
                if (value is not null)
                {
                    start.Environment[name] = value;
                }
            }

            start.Environment["TEMP"] = temp;
            start.Environment["TMP"] = temp;
            start.Environment["TMPDIR"] = temp;
            start.Environment[CacheVariable] = cache;
            start.Environment[OutputVariable] = output;
            foreach (var (name, value) in secretEnvironment)
            {
                start.Environment[name] = value;
            }

            job = OperatingSystem.IsWindows() ? new JobObject() : null;
            using var process = new Process { StartInfo = start };
            try
            {
                process.Start();
            }
            catch (Win32Exception exception)
            {
                return new InvocationResult { Outcome = InvocationOutcome.StartFailed, Detail = exception.Message, Duration = clock.Elapsed };
            }

            if (OperatingSystem.IsWindows() && !job!.TryAssign(process.Handle))
            {
                process.Kill(entireProcessTree: true);
                return new InvocationResult { Outcome = InvocationOutcome.StartFailed, Detail = "the process could not be placed in a job object", Duration = clock.Elapsed };
            }

            process.StandardInput.Close();
            var stdoutTask = ReadCappedAsync(process.StandardOutput.BaseStream, options.MaxStandardOutputBytes);
            var stderrTask = ReadTailAsync(process.StandardError.BaseStream, options.StandardErrorTailBytes);

            var timedOut = false;
            var cancelled = false;
            var killed = false;
            using (var timer = new CancellationTokenSource(timeout))
            using (var linked = CancellationTokenSource.CreateLinkedTokenSource(timer.Token, cancellationToken))
            {
                try
                {
                    await process.WaitForExitAsync(linked.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    cancelled = cancellationToken.IsCancellationRequested;
                    timedOut = !cancelled;
                    if (cancelled && PosixSignals.TryInterrupt(process.Id))
                    {
                        using var grace = new CancellationTokenSource(options.TerminationGrace);
                        try
                        {
                            await process.WaitForExitAsync(grace.Token).ConfigureAwait(false);
                        }
                        catch (OperationCanceledException)
                        {
                        }
                    }

                    if (!process.HasExited)
                    {
                        killed = true;
                        Kill(process, job);
                    }
                }
            }

            if (!process.HasExited)
            {
                using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                try
                {
                    await process.WaitForExitAsync(bound.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    return new InvocationResult
                    {
                        Outcome = InvocationOutcome.TerminationUnresolved,
                        Detail = "the process did not exit after it was killed",
                        Killed = true,
                        Duration = clock.Elapsed,
                        OutputDirectory = output,
                    };
                }
            }

            // Descendants that outlived the plugin hold the pipes open; end them before draining.
            Kill(process, job);
            var (stdout, truncated) = await WithinAsync(stdoutTask, TimeSpan.FromSeconds(10), ([], true)).ConfigureAwait(false);
            var stderr = await WithinAsync(stderrTask, TimeSpan.FromSeconds(10), "").ConfigureAwait(false);
            var exitCode = process.ExitCode;

            var plugin = new PluginReference(context.Manifest.Id, context.Manifest.Version);
            var result = Interpret(context, plugin, output, stdout, truncated, exitCode, timedOut, cancelled, killed) with
            {
                StandardErrorTail = stderr,
                StandardOutputTruncated = truncated,
                Killed = killed,
                Duration = clock.Elapsed,
                OutputDirectory = output,
            };
            return result;
        }
        finally
        {
            if (OperatingSystem.IsWindows())
            {
                job?.Dispose();
            }

            TryDelete(work);
            TryDelete(temp);
            TryDeleteFile(inputPath);
        }

        InvocationResult Refuse(string detail, IReadOnlyList<string> problems) => new()
        {
            Outcome = InvocationOutcome.Refused,
            Detail = detail,
            Problems = problems,
            Duration = clock.Elapsed,
        };
    }

    private static InvocationResult Interpret(
        InvocationContext context,
        PluginReference plugin,
        string output,
        byte[] stdout,
        bool truncated,
        int exitCode,
        bool timedOut,
        bool cancelled,
        bool killed)
    {
        if (timedOut)
        {
            return new InvocationResult { Outcome = InvocationOutcome.TimedOut, ExitCode = ExitCodes.TimedOut, Detail = "the command exceeded its timeout and was killed" };
        }

        if (cancelled && killed)
        {
            return new InvocationResult { Outcome = InvocationOutcome.Cancelled, ExitCode = ExitCodes.Cancelled, Detail = "the plugin ignored cancellation and was killed" };
        }

        if (truncated)
        {
            return new InvocationResult { Outcome = InvocationOutcome.EnvelopeInvalid, ExitCode = exitCode, Detail = "stdout exceeded the cap" };
        }

        var text = Encoding.UTF8.GetString(stdout);
        if (string.IsNullOrWhiteSpace(text))
        {
            return new InvocationResult
            {
                Outcome = cancelled ? InvocationOutcome.Cancelled : exitCode == 0 ? InvocationOutcome.EnvelopeMissing : InvocationOutcome.Crashed,
                ExitCode = exitCode,
                Detail = "the plugin wrote no envelope to stdout",
            };
        }

        if (!StrictJson.TryParse(stdout, out var document))
        {
            return new InvocationResult
            {
                Outcome = InvocationOutcome.EnvelopeInvalid,
                ExitCode = exitCode,
                EnvelopeJson = text,
                Detail = "stdout is not one strict JSON document; logs belong on stderr",
            };
        }

        using (document)
        {
            var check = EnvelopeValidator.Check(document!.RootElement, new EnvelopeExpectation
            {
                Plugin = plugin,
                Command = context.Command,
                ExitCode = exitCode,
                OutputDirectory = output,
                OutputSchema = context.OutputSchema,
            });

            var notes = check.Notes.Concat(UnreportedFiles(output, check.Envelope)).ToList();
            return new InvocationResult
            {
                Outcome = !check.IsValid ? InvocationOutcome.EnvelopeInvalid : cancelled ? InvocationOutcome.Cancelled : InvocationOutcome.Completed,
                Envelope = check.Envelope,
                EnvelopeJson = text,
                ExitCode = exitCode,
                Problems = check.Problems,
                Notes = notes,
                Detail = check.IsValid ? null : "the envelope broke the contract",
            };
        }
    }

    private static IEnumerable<string> UnreportedFiles(string output, ResultEnvelope? envelope)
    {
        if (envelope is null || !Directory.Exists(output))
        {
            yield break;
        }

        var reported = envelope.Artifacts
            .Select(a => Path.GetFullPath(Path.Combine(output, a.Path)))
            .ToHashSet(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
        foreach (var file in Directory.EnumerateFiles(output, "*", SearchOption.AllDirectories).Order(StringComparer.Ordinal))
        {
            if (!reported.Contains(Path.GetFullPath(file)))
            {
                yield return $"file {Path.GetRelativePath(output, file).Replace('\\', '/')} was written but not reported as an artifact";
            }
        }
    }

    private static void Kill(Process process, JobObject? job)
    {
        if (OperatingSystem.IsWindows() && job is not null)
        {
            job.Terminate(ExitCodes.Cancelled);
            return;
        }

        try
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
        }
        catch (InvalidOperationException)
        {
        }
        catch (Win32Exception)
        {
        }
    }

    private static async Task<(byte[] Bytes, bool Truncated)> ReadCappedAsync(Stream stream, int cap)
    {
        using var kept = new MemoryStream();
        var buffer = new byte[81920];
        var truncated = false;
        int read;
        while ((read = await stream.ReadAsync(buffer).ConfigureAwait(false)) > 0)
        {
            var room = cap - (int)kept.Length;
            if (room > 0)
            {
                kept.Write(buffer, 0, Math.Min(room, read));
            }

            truncated |= read > room;
        }

        return (kept.ToArray(), truncated);
    }

    private static async Task<string> ReadTailAsync(Stream stream, int tail)
    {
        var ring = new byte[tail];
        long total = 0;
        var buffer = new byte[16384];
        int read;
        while ((read = await stream.ReadAsync(buffer).ConfigureAwait(false)) > 0)
        {
            for (var i = 0; i < read; i++)
            {
                ring[(total + i) % tail] = buffer[i];
            }

            total += read;
        }

        if (total <= tail)
        {
            return Encoding.UTF8.GetString(ring, 0, (int)total);
        }

        var start = (int)(total % tail);
        var ordered = new byte[tail];
        Array.Copy(ring, start, ordered, 0, tail - start);
        Array.Copy(ring, 0, ordered, tail - start, start);
        return Encoding.UTF8.GetString(ordered);
    }

    private static async Task<T> WithinAsync<T>(Task<T> task, TimeSpan limit, T fallback)
    {
        var finished = await Task.WhenAny(task, Task.Delay(limit)).ConfigureAwait(false);
        return finished == task ? await task.ConfigureAwait(false) : fallback;
    }

    private static void TryDelete(string directory)
    {
        try
        {
            if (Directory.Exists(directory))
            {
                Directory.Delete(directory, recursive: true);
            }
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    private static void TryDeleteFile(string path)
    {
        try
        {
            File.Delete(path);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}
