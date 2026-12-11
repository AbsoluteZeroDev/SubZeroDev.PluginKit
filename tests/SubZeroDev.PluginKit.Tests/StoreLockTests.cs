using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;
using SubZeroDev.PluginKit.Hosting.Installation;
using SubZeroDev.PluginKit.Hosting.Packages;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Tests;

/// <summary>The .NET side of the store lock both hosts share, and the prune rules that come with it (slice S9).</summary>
public sealed partial class StoreLockTests : IDisposable
{
    private static readonly TimeSpan Short = TimeSpan.FromMilliseconds(200);
    private readonly string root = Directory.CreateDirectory(
        Path.Combine(Path.GetTempPath(), "pluginkit-store-lock", Guid.NewGuid().ToString("N"))).FullName;

    private string OwnerPath => Path.Combine(root, StoreLock.OwnerFileName);

    public void Dispose()
    {
        foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            File.SetAttributes(file, FileAttributes.Normal);
        }

        Directory.Delete(root, recursive: true);
    }

    [Fact]
    public void Places_a_complete_owner_file_and_removes_it_on_release()
    {
        var held = StoreLock.Acquire(root);
        var text = File.ReadAllText(OwnerPath);
        Assert.Matches(OwnerPattern(), text);
        Assert.Equal(Encoding.UTF8.GetString(StoreLock.Serialize(held.Owner)), text);
        Assert.Equal(Environment.ProcessId, held.Owner.Pid);
        Assert.Equal(StoreLock.ThisHost, held.Owner.Host);
        Assert.Empty(Directory.EnumerateFiles(root, "*.tmp"));
        held.Dispose();
        held.Dispose();
        Assert.False(File.Exists(OwnerPath));
    }

    [Fact]
    public void A_second_taker_is_busy_for_its_budget_naming_the_owner()
    {
        using var held = StoreLock.Acquire(root);
        var started = Stopwatch.GetTimestamp();
        var error = Assert.Throws<IOException>(() => StoreLock.Acquire(root, Short));
        Assert.True(Stopwatch.GetElapsedTime(started) >= Short - TimeSpan.FromMilliseconds(10));
        Assert.Contains($"process {held.Owner.Pid} on {held.Owner.Host}", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Breaks_an_owner_on_this_host_whose_process_is_gone()
    {
        File.WriteAllText(OwnerPath, Record(DeadPid()));
        using var held = StoreLock.Acquire(root, TimeSpan.FromSeconds(1));
        Assert.Equal(held.Owner.Token, StoreLock.Read(OwnerPath, out _)!.Token);
        Assert.False(File.Exists(OwnerPath + StoreLock.BreakSuffix));
    }

    [Fact]
    public void Breaks_a_stale_break_file_then_the_stale_owner()
    {
        File.WriteAllText(OwnerPath, Record(DeadPid()));
        File.WriteAllText(OwnerPath + StoreLock.BreakSuffix, Record(DeadPid(), token: new string('b', 32)));
        using var held = StoreLock.Acquire(root, TimeSpan.FromSeconds(1));
        Assert.Equal(held.Owner.Token, StoreLock.Read(OwnerPath, out _)!.Token);
        Assert.Empty(Directory.EnumerateFiles(root, "*.break*"));
    }

    public static TheoryData<string, string> Unbreakable => new()
    {
        { "remote", Record(DeadPid(), host: "elsewhere.example") },
        { "live", Record(Environment.ProcessId, token: new string('c', 32)) },
        { "another version", Record(DeadPid(), version: 2) },
        { "malformed token", Record(DeadPid(), token: new string('A', 32)) },
        { "not JSON", "{\"ownerVersion\":1," },
    };

    [Theory]
    [MemberData(nameof(Unbreakable))]
    public void Never_breaks_an_owner_it_cannot_judge_gone(string kind, string text)
    {
        File.WriteAllText(OwnerPath, text);
        Assert.Throws<IOException>(() => StoreLock.Acquire(root, Short));
        Assert.True(File.ReadAllText(OwnerPath) == text, kind);
    }

    [Fact]
    public void A_live_break_file_keeps_a_stale_owner()
    {
        var owner = Record(DeadPid());
        var breaker = Record(Environment.ProcessId, token: new string('b', 32));
        File.WriteAllText(OwnerPath, owner);
        File.WriteAllText(OwnerPath + StoreLock.BreakSuffix, breaker);
        Assert.Throws<IOException>(() => StoreLock.Acquire(root, Short));
        Assert.Equal(owner, File.ReadAllText(OwnerPath));
        Assert.Equal(breaker, File.ReadAllText(OwnerPath + StoreLock.BreakSuffix));
    }

    [Fact]
    public void Release_leaves_an_owner_file_that_is_not_its_own()
    {
        var held = StoreLock.Acquire(root);
        var other = Record(Environment.ProcessId, token: new string('c', 32));
        File.WriteAllText(OwnerPath, other);
        held.Dispose();
        Assert.Equal(other, File.ReadAllText(OwnerPath));
    }

    [Fact]
    public async Task A_commit_waits_out_a_reader_that_has_the_lock_file_open()
    {
        var store = new PluginStore(root);
        store.CommitLock(new PluginLock { Generation = 1, HostId = "fixture" });
        var reader = new FileStream(store.LockPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        Assert.Equal(1, store.ReadLock()!.Generation);
        var closing = Task.Delay(300).ContinueWith(_ => reader.Dispose(), TaskScheduler.Default);
        store.CommitLock(new PluginLock { Generation = 2, HostId = "fixture" });
        await closing;

        Assert.Equal(2, store.ReadLock()!.Generation);
        Assert.False(File.Exists(OwnerPath));
    }

    [Fact]
    public void Prune_keeps_locked_and_recent_packages()
    {
        var store = new PluginStore(root);
        var locked = Package("locked", age: TimeSpan.FromDays(2));
        var recent = Package("recent", age: TimeSpan.FromMinutes(5));
        var old = Package("old", age: TimeSpan.FromHours(2));
        store.CommitLock(new PluginLock
        {
            Generation = 1,
            HostId = "fixture",
            Plugins = [Entry("locked", locked)],
        });

        Assert.Equal(1, store.Prune());
        Assert.True(Directory.Exists(locked));
        Assert.True(Directory.Exists(recent));
        Assert.False(Directory.Exists(old));
        Assert.False(Directory.Exists(Path.Combine(store.PackagesDirectory, "old")));
    }

    [Fact]
    public void Prune_removes_staging_only_when_its_owner_is_gone()
    {
        var store = new PluginStore(root);
        var token = new string('d', 32);
        var mine = Staging($"{StoreLock.ThisHost}-{Environment.ProcessId}-{token}", TimeSpan.FromDays(1));
        var dead = Staging($"{StoreLock.ThisHost}-{DeadPid()}-{token}", TimeSpan.Zero);
        var remote = Staging($"elsewhere.example-{DeadPid()}-{token}", TimeSpan.FromDays(1));
        var legacyNew = Staging(Guid.NewGuid().ToString("N"), TimeSpan.FromMinutes(5));
        var legacyOld = Staging(Guid.NewGuid().ToString("N"), TimeSpan.FromHours(2));

        Assert.Equal(0, store.Prune());
        Assert.True(Directory.Exists(mine));
        Assert.False(Directory.Exists(dead));
        Assert.True(Directory.Exists(remote));
        Assert.True(Directory.Exists(legacyNew));
        Assert.False(Directory.Exists(legacyOld));
    }

    [Fact]
    public async Task Storing_a_package_again_refreshes_it_for_prune()
    {
        using var fixture = await FixturePackage.CreateAsync(PackageModes.Release);
        var store = new PluginStore(fixture.StoreRoot);
        var policy = new PackagePolicy { SkipSignature = true };
        var first = await store.StoreAsync(fixture.Source, policy);
        Assert.Empty(Directory.EnumerateFileSystemEntries(Path.Combine(store.Root, "staging")));
        Directory.SetLastWriteTimeUtc(first.Directory!, DateTime.UtcNow - TimeSpan.FromDays(1));

        var second = await store.StoreAsync(fixture.Source, policy);
        Assert.Equal(first.Directory, second.Directory);
        Assert.True(DateTime.UtcNow - Directory.GetLastWriteTimeUtc(second.Directory!) < TimeSpan.FromMinutes(5));
        Assert.Equal(0, store.Prune());
        Assert.True(Directory.Exists(second.Directory));
        Assert.False(File.Exists(Path.Combine(store.Root, StoreLock.OwnerFileName)));
    }

    [Fact]
    public void IsRunning_knows_this_process_and_a_dead_one()
    {
        Assert.True(StoreLock.IsRunning(Environment.ProcessId));
        Assert.False(StoreLock.IsRunning(DeadPid()));
    }

    [Fact]
    public void ThisHost_names_the_pid_namespace_on_Linux()
    {
        var name = System.Net.Dns.GetHostName().ToLowerInvariant();
        if (OperatingSystem.IsLinux() && File.Exists("/proc/self/ns/pid"))
        {
            Assert.StartsWith(name + "+", StoreLock.ThisHost, StringComparison.Ordinal);
            Assert.True(StoreLock.ThisHost[(name.Length + 1)..].All(char.IsAsciiDigit), StoreLock.ThisHost);
        }
        else
        {
            Assert.Equal(name, StoreLock.ThisHost);
        }
    }

    private string Package(string id, TimeSpan age)
    {
        var directory = Directory.CreateDirectory(Path.Combine(root, "packages", id, "1.0.0", new string('e', 64))).FullName;
        File.WriteAllText(Path.Combine(directory, "plugin.json"), "{}");
        Directory.SetLastWriteTimeUtc(directory, DateTime.UtcNow - age);
        return directory;
    }

    private string Staging(string name, TimeSpan age)
    {
        var directory = Directory.CreateDirectory(Path.Combine(root, "staging", name)).FullName;
        Directory.SetLastWriteTimeUtc(directory, DateTime.UtcNow - age);
        return directory;
    }

    private LockEntry Entry(string id, string directory) => new()
    {
        Id = id,
        Version = "1.0.0",
        ContentDigest = new string('e', 64),
        Mode = PackageModes.Release,
        Path = Path.GetRelativePath(root, directory).Replace('\\', '/'),
    };

    private static string Record(int pid, string? host = null, string? token = null, int version = 1) =>
        $"{{\"ownerVersion\":{version},\"pid\":{pid},\"host\":\"{host ?? StoreLock.ThisHost}\",\"token\":\"{token ?? new string('a', 32)}\",\"acquiredAt\":\"2026-12-11T00:00:00.0000000Z\"}}\n";

    // The pid of a process that has exited and been waited for.
    private static int DeadPid()
    {
        using var process = Process.Start(new ProcessStartInfo(FixturePackage.DotNet, "--version")
        {
            RedirectStandardOutput = true,
            UseShellExecute = false,
        })!;
        process.StandardOutput.ReadToEnd();
        process.WaitForExit();
        var pid = process.Id;
        Assert.False(StoreLock.IsRunning(pid));
        return pid;
    }

    [GeneratedRegex("""^\{"ownerVersion":1,"pid":\d+,"host":"[^"]+","token":"[0-9a-f]{32}","acquiredAt":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z"\}\n$""")]
    private static partial Regex OwnerPattern();
}
