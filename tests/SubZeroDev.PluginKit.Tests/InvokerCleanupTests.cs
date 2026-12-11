using SubZeroDev.PluginKit.Hosting.Invocation;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Tests;

/// <summary>
/// The invoker leaves no <c>work</c>, <c>tmp</c> or <c>input.json</c> behind, on the paths that end after the
/// invocation directory is made and before the plugin starts.
/// </summary>
public sealed class InvokerCleanupTests : IDisposable
{
    private readonly string root = Path.Combine(Path.GetTempPath(), "pluginkit-tests", Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        if (Directory.Exists(root))
        {
            Directory.Delete(root, recursive: true);
        }
    }

    [Fact]
    public async Task A_refusal_after_the_run_directory_is_made_leaves_nothing_behind()
    {
        var result = await new ProcessPluginInvoker(Options()).InvokeAsync(Context() with { ConfigPath = "relative.json" });

        Assert.Equal(InvocationOutcome.Refused, result.Outcome);
        Assert.Equal("the argument vector could not be bound; the config path must be absolute", result.Detail);
        AssertCleaned();
    }

    [Fact]
    public async Task Cancellation_before_the_input_is_written_leaves_nothing_behind()
    {
        using var cancelled = new CancellationTokenSource();
        await cancelled.CancelAsync();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(
            () => new ProcessPluginInvoker(Options()).InvokeAsync(Context(), cancelled.Token));
        AssertCleaned();
    }

    private void AssertCleaned()
    {
        var run = Assert.Single(Directory.GetDirectories(Path.Combine(root, "work")));
        Assert.False(Directory.Exists(Path.Combine(run, "work")));
        Assert.False(Directory.Exists(Path.Combine(run, "tmp")));
        Assert.False(File.Exists(Path.Combine(run, "input.json")));
    }

    private static ProcessInvokerOptions Options() => new()
    {
        RuntimeExecutables = new Dictionary<string, string> { [RuntimeTypes.DotNet] = FixturePackage.DotNet },
    };

    private InvocationContext Context()
    {
        var source = FixturePackage.BuildOutput;
        var manifest = ContractJson.Deserialize<PluginManifest>(FixturePackage.Json(File.ReadAllText(Path.Combine(source, "plugin.json"))));
        return new InvocationContext
        {
            PackageDirectory = source,
            Manifest = manifest,
            Runtime = manifest.Runtimes[0],
            Command = manifest.FindCommand("echo")!,
            Input = FixturePackage.Json("{}"),
            WorkRoot = Path.Combine(root, "work"),
            OutputDirectory = Path.Combine(root, "output"),
            CacheDirectory = Path.Combine(root, "cache"),
        };
    }
}
