using System.Text.Json;
using SubZeroDev.PluginKit.Hosting.Invocation;
using SubZeroDev.PluginKit.Hosting.Lifecycle;
using SubZeroDev.PluginKit.Hosting.Policy;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Tests;

/// <summary>The lifecycle against the fixture plugin built with the .NET kit's Authoring package.</summary>
public sealed class DotNetHostLifecycleTests() : HostLifecycleTests(FixtureRuntime.DotNet);

/// <summary>
/// The same lifecycle against the fixture plugin built with the Node kit, <c>@subzerodevelopment/plugin-kit</c>,
/// run by Node under runtime type <c>node</c>: the path a real host takes with a Node plugin.
/// </summary>
public sealed class NodeHostLifecycleTests() : HostLifecycleTests(FixtureRuntime.Node);

/// <summary>Drives the whole lifecycle against a real process plugin.</summary>
public abstract class HostLifecycleTests(FixtureRuntime runtime) : IAsyncLifetime
{
    private FixturePackage package = null!;
    private PluginHost host = null!;

    public async Task InitializeAsync()
    {
        package = await FixturePackage.CreateAsync(runtime: runtime);
        host = new PluginHost(package.Options(secrets: new Secrets()));
        var install = await host.InstallAsync(package.Source);
        Assert.True(install.Succeeded, install.Reason);
        await host.StartAsync();
    }

    public async Task DisposeAsync()
    {
        await host.DisposeAsync();
        package.Dispose();
    }

    [Fact]
    public void Start_activates_the_installed_plugin()
    {
        var inspection = host.Inspect();
        var status = Assert.Single(inspection.Plugins);
        Assert.Equal(PluginState.Active, status.State);
        Assert.Equal(1, inspection.LockGeneration);
        Assert.Equal(runtime == FixtureRuntime.Node ? "node" : "dotnet", status.Runtime);
        Assert.Equal(["fixture.tools@1.0.0"], inspection.ActivationOrder);
        Assert.Empty(status.DisabledContributions);
    }

    [Fact]
    public async Task Echo_returns_a_valid_succeeded_envelope()
    {
        var result = await host.InvokeAsync(FixturePackage.PluginId, "echo", FixturePackage.Json("""{"a":1}"""));
        Assert.Equal(InvocationOutcome.Completed, result.Outcome);
        Assert.Equal(EnvelopeStatus.Succeeded, result.Envelope!.Status);
        Assert.Equal(1, result.Envelope.Data.GetProperty("a").GetInt32());
        Assert.Equal(0, result.ExitCode);
    }

    [Fact]
    public async Task Report_writes_a_hashed_artifact_into_the_output_directory()
    {
        var output = Path.Combine(package.Root, "out-report");
        var result = await host.InvokeAsync(FixturePackage.PluginId, "report", FixturePackage.Json("""{"title":"Q1"}"""), new InvokeOptions { OutputDirectory = output });
        Assert.Equal(InvocationOutcome.Completed, result.Outcome);
        var artifact = Assert.Single(result.Envelope!.Artifacts);
        Assert.Equal("report.txt", artifact.Path);
        Assert.Equal("# Q1\nok\n", File.ReadAllText(Path.Combine(output, "report.txt")));
        Assert.Equal(2, result.Envelope.Data.GetProperty("lines").GetInt32());
    }

    [Fact]
    public async Task Input_that_breaks_the_input_schema_is_refused_before_the_plugin_runs()
    {
        var result = await host.InvokeAsync(FixturePackage.PluginId, "report", FixturePackage.Json("""{"title":""}"""));
        Assert.Equal(InvocationOutcome.Refused, result.Outcome);
        Assert.NotEmpty(result.Problems);
    }

    [Fact]
    public async Task Failure_keeps_the_plugin_exit_code()
    {
        var result = await host.InvokeAsync(FixturePackage.PluginId, "fail", FixturePackage.Json("{}"));
        Assert.Equal(InvocationOutcome.Completed, result.Outcome);
        Assert.Equal(EnvelopeStatus.Failed, result.Envelope!.Status);
        Assert.Equal(3, result.ExitCode);
        Assert.Equal("fixture_failed", Assert.Single(result.Envelope.Errors).Code);
    }

    [Fact]
    public async Task Partial_maps_to_exit_four()
    {
        var result = await host.InvokeAsync(FixturePackage.PluginId, "partial", FixturePackage.Json("{}"));
        Assert.Equal(InvocationOutcome.Completed, result.Outcome);
        Assert.Equal(EnvelopeStatus.Partial, result.Envelope!.Status);
        Assert.Equal(4, result.ExitCode);
    }

    [Fact]
    public async Task A_crash_is_reported_without_an_envelope()
    {
        var result = await host.InvokeAsync(FixturePackage.PluginId, "crash", FixturePackage.Json("{}"));
        Assert.Equal(InvocationOutcome.Crashed, result.Outcome);
        Assert.Null(result.Envelope);
        Assert.Equal(1, result.ExitCode);
        Assert.Contains("crashed on purpose", result.StandardErrorTail, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Stdout_noise_invalidates_the_envelope()
    {
        var result = await host.InvokeAsync(FixturePackage.PluginId, "noisy", FixturePackage.Json("{}"));
        Assert.Equal(InvocationOutcome.EnvelopeInvalid, result.Outcome);
        Assert.Null(result.Envelope);
    }

    [Fact]
    public async Task A_command_past_its_timeout_is_killed()
    {
        var result = await host.InvokeAsync(FixturePackage.PluginId, "slow", FixturePackage.Json("{}"), new InvokeOptions { Timeout = TimeSpan.FromSeconds(2) });
        Assert.Equal(InvocationOutcome.TimedOut, result.Outcome);
        Assert.Equal(124, result.ExitCode);
    }

    [Fact]
    public async Task Cancellation_stops_the_command()
    {
        using var cancellation = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        var result = await host.InvokeAsync(FixturePackage.PluginId, "slow", FixturePackage.Json("{}"), cancellationToken: cancellation.Token);
        Assert.Equal(InvocationOutcome.Cancelled, result.Outcome);
        Assert.Equal(130, result.ExitCode);
    }

    [Fact]
    public async Task Granted_secrets_reach_the_plugin_only_through_the_environment()
    {
        await using var granted = new PluginHost(package.Options(FixturePackage.Grant("token"), new Secrets()));
        await granted.StartAsync();
        var result = await granted.InvokeAsync(FixturePackage.PluginId, "secret", FixturePackage.Json("{}"));
        Assert.True(result.Envelope!.Data.GetProperty("present").GetBoolean());

        var withheld = await host.InvokeAsync(FixturePackage.PluginId, "secret", FixturePackage.Json("{}"));
        Assert.False(withheld.Envelope!.Data.GetProperty("present").GetBoolean());
    }

    [Fact]
    public void Data_contributions_are_validated_against_the_point_schema()
    {
        var data = host.GetData(FixturePackage.PluginId, "labels");
        Assert.Equal(["alpha", "beta"], data.GetProperty("labels").EnumerateArray().Select(e => e.GetString()));
    }

    [Fact]
    public async Task Deactivating_after_an_earlier_invocation_finished_still_waits_for_the_running_one()
    {
        Assert.Equal(InvocationOutcome.Completed, (await host.InvokeAsync(FixturePackage.PluginId, "echo", FixturePackage.Json("{}"))).Outcome);
        var running = host.InvokeAsync(FixturePackage.PluginId, "slow", FixturePackage.Json("{}"));
        await Task.Delay(TimeSpan.FromSeconds(1.5));
        await host.DeactivateAsync(FixturePackage.PluginId);
        Assert.True(running.IsCompleted, "deactivate returned before the running invocation ended");
        Assert.Equal(InvocationOutcome.Cancelled, (await running).Outcome);
    }

    [Fact]
    public async Task A_deactivated_plugin_cannot_be_invoked()
    {
        await host.DeactivateAsync(FixturePackage.PluginId);
        Assert.Equal(PluginState.Stopped, Assert.Single(host.Inspect().Plugins).State);
        await Assert.ThrowsAsync<PluginUnavailableException>(() => host.InvokeAsync(FixturePackage.PluginId, "echo", FixturePackage.Json("{}")));
    }

    [Fact]
    public async Task Tampered_release_content_is_not_activated()
    {
        using var release = await FixturePackage.CreateAsync(PackageModes.Release, runtime);
        await using (var installer = new PluginHost(release.Options()))
        {
            var install = await installer.InstallAsync(release.Source);
            Assert.True(install.Succeeded, install.Reason);
        }

        var store = new SubZeroDev.PluginKit.Hosting.Installation.PluginStore(release.StoreRoot);
        var directory = store.DirectoryOf(store.ReadLock()!.Find(FixturePackage.PluginId)!);
        var target = Path.Combine(directory, "schemas", "any.schema.json");
        File.SetAttributes(target, FileAttributes.Normal);
        File.AppendAllText(target, " ");

        await using var restarted = new PluginHost(release.Options());
        var status = Assert.Single((await restarted.StartAsync()).Plugins);
        Assert.NotEqual(PluginState.Active, status.State);
        Assert.NotNull(status.Reason);
    }

    [Fact]
    public async Task Development_packages_say_which_checks_they_skipped()
    {
        var status = Assert.Single(host.Inspect().Plugins);
        Assert.Equal(PackageModes.Development, status.Mode);
        Assert.Contains("files", status.SkippedChecks);
    }

    [Fact]
    public async Task The_default_policy_denies_installation()
    {
        using var other = await FixturePackage.CreateAsync(runtime: runtime);
        await using var denying = new PluginHost(other.Options(new DenyAllPolicy()));
        var install = await denying.InstallAsync(other.Source);
        Assert.False(install.Succeeded);
        Assert.Contains("policy-denied", install.Reason, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Uninstall_commits_a_lock_without_the_plugin()
    {
        await host.DeactivateAsync();
        var result = await host.UninstallAsync(FixturePackage.PluginId);
        Assert.True(result.Succeeded, result.Reason);
        Assert.Equal(2, result.Generation);
        await using var restarted = new PluginHost(package.Options());
        Assert.Empty((await restarted.StartAsync()).Plugins);
    }

    private sealed class Secrets : ISecretSource
    {
        public string? GetSecret(string pluginId, string secretId) => secretId == "token" ? "s3cret" : null;
    }
}
