// A second host, unrelated to any real application, that uses the PluginKit packages exactly as NuGet
// serves them. It installs one plugin, runs the lifecycle end to end, and exits non-zero if any step
// behaves differently from the contract.
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using SubZeroDev.PluginKit.Authoring;
using SubZeroDev.PluginKit.Hosting.Installation;
using SubZeroDev.PluginKit.Hosting.Invocation;
using SubZeroDev.PluginKit.Hosting.Lifecycle;
using SubZeroDev.PluginKit.Hosting.Packages;
using SubZeroDev.PluginKit.Hosting.Policy;
using SubZeroDev.PluginKit.Model;

var pluginOutput = args.Length > 0
    ? Path.GetFullPath(args[0])
    : Path.GetFullPath(typeof(Program).Assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
        .Single(a => a.Key == "SamplePluginOutput").Value!);
var root = Path.Combine(Path.GetTempPath(), "pluginkit-sample", Guid.NewGuid().ToString("N"));
var failures = 0;

void Check(string name, bool passed, string? detail = null)
{
    Console.WriteLine($"{(passed ? "PASS" : "FAIL")}  {name}{(passed || detail is null ? "" : $"  ({detail})")}");
    failures += passed ? 0 : 1;
}

try
{
    // A plugin's build normally ships the descriptor; the sample writes it to stay one command.
    var source = Path.Combine(root, "source");
    CopyDirectory(pluginOutput, source);
    await PackageBuilder.WriteDescriptorAsync(source, PackageModes.Development);

    var host = new PluginHost(new PluginHostOptions
    {
        Host = new HostDescription
        {
            HostId = "sample.notes",
            HostApi = "1.0.0",
            Points =
            [
                new ExtensionPoint { Id = "notes.analyzers", Api = "1.0.0", Kinds = [ContributionKinds.Command] },
                // A data point without a schema is disabled: the host must say what it accepts.
                new ExtensionPoint
                {
                    Id = "notes.stopwords",
                    Api = "1.0.0",
                    Kinds = [ContributionKinds.Data],
                    DataSchema = JsonDocument.Parse("""
                        {"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","required":["words"],
                         "properties":{"words":{"type":"array","items":{"type":"string"}}},"additionalProperties":false}
                        """).RootElement.Clone(),
                },
            ],
        },
        Store = new PluginStore(Path.Combine(root, "store")),
        WorkRoot = Path.Combine(root, "work"),
        PackagePolicy = new PackagePolicy { AllowDevelopment = true },
        Policy = new GrantPolicy(new Dictionary<string, PluginGrant>
        {
            ["sample.wordcount"] = new PluginGrant { AllowDevelopment = true },
        }),
        RuntimeExecutables = new Dictionary<string, string> { [RuntimeTypes.DotNet] = FindDotNet() },
    });

    await using (host)
    {
        var install = await host.InstallAsync(source);
        Check("install commits lock generation 1", install.Succeeded && install.Generation == 1, install.Reason);

        var inspection = await host.StartAsync();
        var plugin = inspection.Plugins.Single();
        Check("start activates the plugin", plugin.State == PluginState.Active, plugin.Reason);
        Check("development package reports skipped checks", plugin.SkippedChecks.Contains("files"));
        Check("no contribution is disabled", plugin.DisabledContributions.Count == 0, string.Join(", ", plugin.DisabledContributions));

        using var input = JsonDocument.Parse("""{"text":"The quick fox\nand a lazy dog\n"}""");
        var result = await host.InvokeAsync("sample.wordcount", "count", input.RootElement);
        Check("count succeeds with exit 0", result.Succeeded && result.ExitCode == 0, result.Outcome.ToString());
        var data = result.Envelope?.Data;
        Check("count returns schema-valid data", data is { } d && d.GetProperty("words").GetInt32() == 4 && d.GetProperty("lines").GetInt32() == 2);

        using var invalid = JsonDocument.Parse("""{"words":1}""");
        var refused = await host.InvokeAsync("sample.wordcount", "count", invalid.RootElement);
        Check("input that breaks the schema is refused before launch", !refused.Succeeded && refused.ExitCode is null, refused.Outcome.ToString());

        var stopWords = host.GetData("sample.wordcount", "stopwords");
        Check("data contribution is served", stopWords.GetProperty("words").GetArrayLength() == 4);

        await host.DeactivateAsync();
        Check("deactivate stops the plugin", host.Inspect().Plugins.Single().State != PluginState.Active);

        var uninstall = await host.UninstallAsync("sample.wordcount");
        Check("uninstall commits lock generation 2", uninstall.Succeeded && uninstall.Generation == 2, uninstall.Reason);
    }
}
finally
{
    try
    {
        foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            File.SetAttributes(file, FileAttributes.Normal);
        }

        Directory.Delete(root, recursive: true);
    }
    catch (IOException)
    {
    }
    catch (UnauthorizedAccessException)
    {
    }
}

Console.WriteLine(failures == 0 ? "sample host: all checks passed" : $"sample host: {failures} check(s) failed");
return failures == 0 ? 0 : 1;

static void CopyDirectory(string from, string to)
{
    foreach (var file in Directory.EnumerateFiles(from, "*", SearchOption.AllDirectories))
    {
        var target = Path.Combine(to, Path.GetRelativePath(from, file));
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        File.Copy(file, target);
    }
}

static string FindDotNet()
{
    var name = OperatingSystem.IsWindows() ? "dotnet.exe" : "dotnet";
    if (Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") is { Length: > 0 } hostPath && File.Exists(hostPath))
    {
        return hostPath;
    }

    var fromRuntime = Path.GetFullPath(Path.Combine(RuntimeEnvironment.GetRuntimeDirectory(), "..", "..", "..", name));
    return File.Exists(fromRuntime) ? fromRuntime : name;
}
