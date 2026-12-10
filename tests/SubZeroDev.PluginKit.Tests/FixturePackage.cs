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

/// <summary>A scratch directory holding a built copy of the fixture plugin as a development package.</summary>
internal sealed class FixturePackage : IDisposable
{
    public const string PluginId = "fixture.tools";

    private FixturePackage(string root)
    {
        Root = root;
        Source = Path.Combine(root, "source");
        StoreRoot = Path.Combine(root, "store");
        WorkRoot = Path.Combine(root, "work");
    }

    public string Root { get; }

    public string Source { get; }

    public string StoreRoot { get; }

    public string WorkRoot { get; }

    public static string BuildOutput { get; } = Path.GetFullPath(
        typeof(FixturePackage).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
            .Single(a => a.Key == "FixturePluginOutput").Value!);

    public static string DotNet { get; } = FindDotNet();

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

    public static async Task<FixturePackage> CreateAsync(string mode = PackageModes.Development)
    {
        var package = new FixturePackage(Path.Combine(Path.GetTempPath(), "pluginkit-tests", Guid.NewGuid().ToString("N")));
        CopyDirectory(BuildOutput, package.Source);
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
        RuntimeExecutables = new Dictionary<string, string> { [RuntimeTypes.DotNet] = DotNet },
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

    private static void CopyDirectory(string from, string to)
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

        return (Environment.GetEnvironmentVariable("PATH") ?? "")
            .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
            .Select(d => Path.Combine(d, name))
            .First(File.Exists);
    }
}
