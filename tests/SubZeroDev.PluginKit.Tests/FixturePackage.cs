using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using SubZeroDev.PluginKit.Authoring;
using SubZeroDev.PluginKit.Hosting.Installation;
using SubZeroDev.PluginKit.Hosting.Invocation;
using SubZeroDev.PluginKit.Hosting.Lifecycle;
using SubZeroDev.PluginKit.Hosting.Packages;
using SubZeroDev.PluginKit.Hosting.Policy;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Tests;

/// <summary>The fixture plugin's two builds: one with the .NET kit, one with the Node kit.</summary>
public enum FixtureRuntime
{
    DotNet,
    Node,
}

/// <summary>A scratch directory holding a built copy of the fixture plugin as a development package.</summary>
internal sealed class FixturePackage : IDisposable
{
    public const string PluginId = "fixture.tools";

    private FixturePackage(string root, FixtureRuntime runtime)
    {
        Runtime = runtime;
        Root = root;
        Source = Path.Combine(root, "source");
        StoreRoot = Path.Combine(root, "store");
        WorkRoot = Path.Combine(root, "work");
    }

    public FixtureRuntime Runtime { get; }

    public string Root { get; }

    public string Source { get; }

    public string StoreRoot { get; }

    public string WorkRoot { get; }

    public static string BuildOutput { get; } = Path.GetFullPath(Metadata("FixturePluginOutput"));

    /// <summary>The Node fixture's own files: its manifest and entry script.</summary>
    public static string NodeSource { get; } = Path.GetFullPath(Metadata("NodeFixturePluginSource"));

    /// <summary>The .NET fixture's source directory, whose schemas, data and extension the Node fixture shares.</summary>
    public static string DotNetSource { get; } = Path.GetFullPath(Metadata("FixturePluginSource"));

    /// <summary>The Node package, <c>node/</c>, which must be built before these tests run.</summary>
    public static string NodePackage { get; } = Path.GetFullPath(Metadata("NodePackageRoot"));

    public static string DotNet { get; } = FindDotNet();

    private static readonly Lazy<string> NodeExecutable = new(() =>
        FindOnPath(OperatingSystem.IsWindows() ? "node.exe" : "node")
            ?? throw new InvalidOperationException("The Node fixture needs node on PATH."));

    /// <summary>Node, found on PATH only when a Node test asks, so the .NET tests run without it.</summary>
    public static string Node => NodeExecutable.Value;

    public static HostDescription Host { get; } = new()
    {
        HostId = "fixture",
        HostApi = "1.2.0",
        Points =
        [
            new ExtensionPoint { Id = "fixture.commands", Api = "1.0.0", Kinds = [ContributionKinds.Command] },
            new ExtensionPoint
            {
                Id = "fixture.labels",
                Api = "1.0.0",
                Kinds = [ContributionKinds.Data],
                DataSchema = JsonDocument.Parse("""
                    {"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","required":["labels"],
                     "properties":{"labels":{"type":"array","items":{"type":"string"}}}}
                    """).RootElement.Clone(),
            },
        ],
    };

    public static async Task<FixturePackage> CreateAsync(string mode = PackageModes.Development, FixtureRuntime runtime = FixtureRuntime.DotNet)
    {
        var package = new FixturePackage(Path.Combine(Path.GetTempPath(), "pluginkit-tests", Guid.NewGuid().ToString("N")), runtime);
        if (runtime == FixtureRuntime.Node)
        {
            AssembleNodeFixture(package.Source);
        }
        else
        {
            CopyDirectory(BuildOutput, package.Source);
        }

        await PackageBuilder.WriteDescriptorAsync(package.Source, mode);
        if (mode == PackageModes.Release)
        {
            // A placeholder: the signature must exist, and SkipSignature leaves its content unchecked.
            await File.WriteAllTextAsync(Path.Combine(package.Source, PackageDescriptor.SignatureFileName), "{}\n");
        }
        return package;
    }

    public PluginHostOptions Options(IPluginPolicy? policy = null, ISecretSource? secrets = null) => new()
    {
        Host = Host,
        Store = new PluginStore(StoreRoot),
        WorkRoot = WorkRoot,
        // Release fixtures are unsigned, so the signature check is skipped; every byte is still checked.
        PackagePolicy = new PackagePolicy { AllowDevelopment = true, SkipSignature = true },
        Policy = policy ?? Grant(),
        RuntimeExecutables = Runtime == FixtureRuntime.Node
            ? new Dictionary<string, string> { [RuntimeTypes.Node] = Node }
            : new Dictionary<string, string> { [RuntimeTypes.DotNet] = DotNet },
        Secrets = secrets,
        CacheRoot = Path.Combine(Root, "cache"),
    };

    public static GrantPolicy Grant(params string[] secrets) => new(new Dictionary<string, PluginGrant>
    {
        [PluginId] = new PluginGrant { AllowDevelopment = true, Secrets = secrets },
    });

    public static JsonElement Json(string text)
    {
        using var document = StrictJson.Parse(text);
        return document.RootElement.Clone();
    }

    public void Dispose()
    {
        try
        {
            foreach (var file in Directory.EnumerateFiles(Root, "*", SearchOption.AllDirectories))
            {
                File.SetAttributes(file, FileAttributes.Normal);
            }

            Directory.Delete(Root, recursive: true);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    /// <summary>
    /// Lays the Node fixture out as a plugin author would ship it: the manifest and entry script, the
    /// schemas, data and extension it shares with the .NET fixture, and a <c>node_modules</c> holding
    /// the built kit and its runtime dependencies, copied from <c>node/</c> without touching the network.
    /// The kit goes where npm installs it, <c>node_modules/@subzerodevelopment/plugin-kit</c>, so the package
    /// descriptor is schema 1.1.0, the first to admit <c>@</c> in a path.
    /// </summary>
    private static void AssembleNodeFixture(string target)
    {
        if (!File.Exists(Path.Combine(NodePackage, "dist", "index.js")))
        {
            throw new InvalidOperationException(
                "The Node fixture needs the built Node package: run npm --prefix node ci and npm --prefix node run build first.");
        }

        CopyDirectory(NodeSource, target);
        File.Copy(Path.Combine(DotNetSource, "extension.json"), Path.Combine(target, "extension.json"));
        CopyDirectory(Path.Combine(DotNetSource, "schemas"), Path.Combine(target, "schemas"));
        CopyDirectory(Path.Combine(DotNetSource, "data"), Path.Combine(target, "data"));

        var modules = Path.Combine(target, "node_modules");
        var kit = Path.Combine(modules, "@subzerodevelopment", "plugin-kit");
        Directory.CreateDirectory(kit);
        File.Copy(Path.Combine(NodePackage, "package.json"), Path.Combine(kit, "package.json"));
        CopyDirectory(Path.Combine(NodePackage, "dist"), Path.Combine(kit, "dist"));

        // The kit's runtime dependencies and theirs, as npm installed them (flat) under node/node_modules.
        var copied = new HashSet<string>(StringComparer.Ordinal);
        var pending = new Queue<string>(Dependencies(Path.Combine(NodePackage, "package.json")));
        while (pending.TryDequeue(out var name))
        {
            if (!copied.Add(name))
            {
                continue;
            }

            var from = Path.Combine(NodePackage, "node_modules", name);
            if (!File.Exists(Path.Combine(from, "package.json")))
            {
                throw new InvalidOperationException(
                    $"The Node fixture needs the kit's dependency {name} in node/node_modules: run npm --prefix node ci.");
            }

            CopyDirectory(from, Path.Combine(modules, name));
            foreach (var dependency in Dependencies(Path.Combine(from, "package.json")))
            {
                pending.Enqueue(dependency);
            }
        }
    }

    private static IEnumerable<string> Dependencies(string packageJson)
    {
        using var document = JsonDocument.Parse(File.ReadAllBytes(packageJson));
        return document.RootElement.TryGetProperty("dependencies", out var dependencies)
            ? [.. dependencies.EnumerateObject().Select(p => p.Name)]
            : [];
    }

    private static string Metadata(string key) =>
        typeof(FixturePackage).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Single(a => a.Key == key).Value!;

    private static string? FindOnPath(string name) =>
        (Environment.GetEnvironmentVariable("PATH") ?? "")
            .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
            .Select(d => Path.Combine(d.Trim('"'), name))
            .FirstOrDefault(File.Exists);

    internal static void CopyDirectory(string from, string to)
    {
        Directory.CreateDirectory(to);
        foreach (var file in Directory.EnumerateFiles(from, "*", SearchOption.AllDirectories))
        {
            var target = Path.Combine(to, Path.GetRelativePath(from, file));
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(file, target);
        }
    }

    private static string FindDotNet()
    {
        var name = OperatingSystem.IsWindows() ? "dotnet.exe" : "dotnet";
        if (Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") is { Length: > 0 } hostPath && File.Exists(hostPath))
        {
            return hostPath;
        }

        // The runtime directory is <dotnet>/shared/Microsoft.NETCore.App/<version>/.
        var fromRuntime = Path.GetFullPath(Path.Combine(RuntimeEnvironment.GetRuntimeDirectory(), "..", "..", "..", name));
        if (File.Exists(fromRuntime))
        {
            return fromRuntime;
        }

        return FindOnPath(name) ?? throw new InvalidOperationException("The fixture needs dotnet on PATH.");
    }
}
