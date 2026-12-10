using SubZeroDev.PluginKit.Hosting.Packages;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Hosting.Invocation;

/// <summary>The runtime types a process invoker can start.</summary>
public static class RuntimeTypes
{
    /// <summary>A native executable in the package.</summary>
    public const string Process = "process";

    /// <summary>A .NET assembly run by the host's <c>dotnet</c>.</summary>
    public const string DotNet = "dotnet";

    /// <summary>A script run by the host's Node.js.</summary>
    public const string Node = "node";

    /// <summary>A script run by the host's Python.</summary>
    public const string Python = "python";

    /// <summary>A script run by the host's PowerShell.</summary>
    public const string PowerShell = "powershell";

    /// <summary>Whether a process invoker can start <paramref name="type"/>.</summary>
    public static bool IsProcessBased(string type) => type is Process or DotNet or Node or Python or PowerShell;
}

/// <summary>
/// Turns a manifest runtime into the absolute entrypoint a process is started with. The first
/// entrypoint element is a file in the package; an interpreter comes from the host's runtime map,
/// which holds absolute paths. Nothing is looked up on <c>PATH</c>, and a batch file is refused,
/// because Windows runs it through <c>cmd.exe</c> with that shell's own argument parsing.
/// </summary>
public static class EntrypointResolver
{
    private static readonly string[] RefusedExtensions = [".cmd", ".bat", ".com", ".lnk", ".url", ".scr", ".pif"];

    /// <summary>
    /// Resolves <paramref name="runtime"/> in <paramref name="packageDirectory"/>. Returns the vector,
    /// or <see langword="null"/> with <paramref name="refusal"/> saying why it cannot be started.
    /// </summary>
    public static IReadOnlyList<string>? Resolve(
        string packageDirectory,
        PluginRuntime runtime,
        IReadOnlyDictionary<string, string> runtimeExecutables,
        out string? refusal)
    {
        ArgumentNullException.ThrowIfNull(runtime);
        ArgumentNullException.ThrowIfNull(runtimeExecutables);
        refusal = null;
        if (!RuntimeTypes.IsProcessBased(runtime.Type))
        {
            refusal = $"runtime type {runtime.Type} cannot be started as a process";
            return null;
        }

        if (runtime.Entrypoint.Count == 0 || string.IsNullOrEmpty(runtime.Entrypoint[0]))
        {
            refusal = "the runtime has no entrypoint";
            return null;
        }

        string file;
        try
        {
            var root = Path.GetFullPath(packageDirectory);
            var baseDirectory = string.IsNullOrEmpty(runtime.PackagePath) ? root : PackageFiles.ResolveInside(root, runtime.PackagePath);
            file = PackageFiles.ResolveInside(baseDirectory, runtime.Entrypoint[0]);
            if (!PackageVerifier.IsInside(root, file))
            {
                refusal = "the entrypoint resolves outside the package";
                return null;
            }
        }
        catch (PackageFileException exception)
        {
            refusal = exception.Message;
            return null;
        }

        var info = new FileInfo(file);
        if (!info.Exists || info.LinkTarget is not null || info.Attributes.HasFlag(FileAttributes.ReparsePoint))
        {
            refusal = $"entrypoint {runtime.Entrypoint[0]} is missing or is a link";
            return null;
        }

        if (RefusedExtensions.Contains(info.Extension, StringComparer.OrdinalIgnoreCase))
        {
            refusal = $"entrypoint {runtime.Entrypoint[0]} would run through a shell";
            return null;
        }

        var vector = new List<string>();
        if (runtime.Type != RuntimeTypes.Process)
        {
            if (!runtimeExecutables.TryGetValue(runtime.Type, out var interpreter)
                || !ArgvBinder.IsAbsolute(interpreter)
                || !File.Exists(interpreter))
            {
                refusal = $"the host has no absolute executable configured for the {runtime.Type} runtime";
                return null;
            }

            vector.Add(interpreter);
            if (runtime.Type == RuntimeTypes.PowerShell)
            {
                vector.AddRange(["-NoLogo", "-NoProfile", "-NonInteractive", "-File"]);
            }
        }

        vector.Add(file);
        vector.AddRange(runtime.Entrypoint.Skip(1));
        return vector;
    }

    /// <summary>
    /// The first manifest runtime a process invoker can start here, in manifest order, or
    /// <see langword="null"/>.
    /// </summary>
    public static PluginRuntime? Select(string packageDirectory, PluginManifest manifest, IReadOnlyDictionary<string, string> runtimeExecutables)
    {
        ArgumentNullException.ThrowIfNull(manifest);
        return manifest.Runtimes.FirstOrDefault(r => Resolve(packageDirectory, r, runtimeExecutables, out _) is not null);
    }
}
