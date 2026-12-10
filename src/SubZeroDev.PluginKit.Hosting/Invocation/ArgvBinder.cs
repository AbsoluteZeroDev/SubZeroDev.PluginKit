using System.Text.RegularExpressions;

namespace SubZeroDev.PluginKit.Hosting.Invocation;

/// <summary>An invocation request before it becomes an argument vector.</summary>
public sealed record InvocationRequest
{
    /// <summary>The runtime's entrypoint, already resolved by the host. Never searched on PATH.</summary>
    public required IReadOnlyList<string> Entrypoint { get; init; }

    public required string Command { get; init; }

    /// <summary>Absolute path of the configuration file, if any.</summary>
    public string? ConfigPath { get; init; }

    /// <summary>Absolute path of the input file. Required: input never travels on stdin.</summary>
    public string? InputPath { get; init; }

    public bool DryRun { get; init; }
}

/// <summary>Builds the contract's argument vector. Each element is passed to process creation as one argument; no shell is involved.</summary>
public static partial class ArgvBinder
{
    /// <returns>The argument vector, or null when the host must not spawn.</returns>
    public static IReadOnlyList<string>? Bind(InvocationRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (request.Entrypoint.Count == 0 || request.InputPath is null)
        {
            return null;
        }

        foreach (var path in new[] { request.ConfigPath, request.InputPath })
        {
            if (path is not null && (!IsAbsolute(path) || path.Contains('\0', StringComparison.Ordinal)))
            {
                return null;
            }
        }

        var argv = new List<string>(request.Entrypoint) { request.Command, "--output-format", "json" };
        if (request.ConfigPath is not null)
        {
            argv.Add("--config");
            argv.Add(request.ConfigPath);
        }

        argv.Add("--input");
        argv.Add(request.InputPath);
        if (request.DryRun)
        {
            argv.Add("--dry-run");
        }

        return argv;
    }

    /// <summary>Absolute on either platform: <c>/…</c>, <c>C:\…</c> or <c>C:/…</c>, or <c>\\…</c>.</summary>
    public static bool IsAbsolute(string path) => AbsolutePath().IsMatch(path);

    [GeneratedRegex(@"^(?:/|[A-Za-z]:[\\/]|\\\\)", RegexOptions.CultureInvariant)]
    private static partial Regex AbsolutePath();
}
