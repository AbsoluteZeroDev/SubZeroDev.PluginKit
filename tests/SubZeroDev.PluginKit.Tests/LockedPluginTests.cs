using System.Text.Json.Nodes;
using SubZeroDev.PluginKit.Authoring;
using SubZeroDev.PluginKit.Hosting.Installation;
using SubZeroDev.PluginKit.Hosting.Lifecycle;
using SubZeroDev.PluginKit.Hosting.Policy;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Tests;

/// <summary>
/// Install and uninstall against a lock with an entry that no longer verifies (slice S16): fixture.tools,
/// fixture.user, which requires it, and fixture.broken, whose package is gone and which sorts first.
/// </summary>
public sealed class LockedPluginTests : IAsyncLifetime
{
    private const string UserId = "fixture.user";
    private const string BrokenId = "fixture.broken";

    private FixturePackage package = null!;
    private PluginHost host = null!;

    public async Task InitializeAsync()
    {
        package = await FixturePackage.CreateAsync();
        var user = Path.Combine(package.Root, "user");
        FixturePackage.CopyDirectory(package.Source, user);
        await RewriteAsync(Path.Combine(user, "plugin.json"), m => m["id"] = UserId);
        await RewriteAsync(Path.Combine(user, "extension.json"), m =>
        {
            m["pluginId"] = UserId;
            m["dependencies"] = new JsonArray(new JsonObject { ["id"] = FixturePackage.PluginId, ["range"] = ">=1.0.0" });
        });
        File.Delete(Path.Combine(user, PackageDescriptor.FileName));
        await PackageBuilder.WriteDescriptorAsync(user, PackageModes.Development);

        var grant = new PluginGrant { AllowDevelopment = true };
        host = new PluginHost(package.Options(new GrantPolicy(new Dictionary<string, PluginGrant>
        {
            [FixturePackage.PluginId] = grant,
            [UserId] = grant,
        })));
        foreach (var source in new[] { package.Source, user })
        {
            var install = await host.InstallAsync(source);
            Assert.True(install.Succeeded, install.Reason);
        }

        var store = new PluginStore(package.StoreRoot);
        var committed = store.ReadLock()!;
        store.CommitLock(committed.With(new LockEntry
        {
            Id = BrokenId,
            Version = "1.0.0",
            ContentDigest = $"sha256:{new string('0', 64)}",
            Mode = PackageModes.Development,
            Path = Path.Combine(package.Root, "gone"),
        }) with { Generation = committed.Generation + 1 });
    }

    public async Task DisposeAsync()
    {
        await host.DisposeAsync();
        package.Dispose();
    }

    [Fact]
    public async Task Uninstall_sees_a_dependent_listed_after_a_broken_entry()
    {
        var result = await host.UninstallAsync(FixturePackage.PluginId);
        Assert.False(result.Succeeded);
        Assert.Equal($"{UserId}@1.0.0 requires {FixturePackage.PluginId}", result.Reason);
    }

    [Fact]
    public async Task The_broken_entry_can_be_uninstalled()
    {
        var result = await host.UninstallAsync(BrokenId);
        Assert.True(result.Succeeded, result.Reason);
        Assert.Null(new PluginStore(package.StoreRoot).ReadLock()!.Find(BrokenId));
    }

    [Fact]
    public async Task Install_still_fails_on_the_broken_entry()
    {
        var result = await host.InstallAsync(package.Source);
        Assert.False(result.Succeeded);
        Assert.StartsWith($"locked plugin {BrokenId} no longer verifies: ", result.Reason, StringComparison.Ordinal);
    }

    private static async Task RewriteAsync(string path, Action<JsonObject> change)
    {
        var manifest = JsonNode.Parse(await File.ReadAllTextAsync(path))!.AsObject();
        change(manifest);
        await File.WriteAllTextAsync(path, manifest.ToJsonString());
    }
}
