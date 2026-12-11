using SubZeroDev.PluginKit.Hosting.Installation;
using SubZeroDev.PluginKit.Hosting.Packages;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Tests;

// The Node host mirrors these in node/test/store.test.mjs; keep the two in step.
public sealed class PluginStoreTests : IDisposable
{
    private const string Digest = "61bc70fa6509c077fc1b3fdc82b5de633ab4ad4185387c46561e7ae5c4f7ed3d";
    private const string PluginId = "sample.report-tools";

    private readonly string root = Directory.CreateDirectory(
        Path.Combine(Path.GetTempPath(), "pluginkit-store", Guid.NewGuid().ToString("N"))).FullName;

    private string StoreRoot => Path.Combine(root, "store");

    public void Dispose()
    {
        foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            File.SetAttributes(file, FileAttributes.Normal);
        }

        Directory.Delete(root, recursive: true);
    }

    [Fact]
    public async Task Stores_a_release_package_under_its_digest()
    {
        var store = new PluginStore(StoreRoot);
        var stored = await store.StoreAsync(Source("P01-release-valid"), Skip);

        Assert.Equal(PackageOutcomes.Verified, stored.Verification.Outcome);
        Assert.Equal($"packages/{PluginId}/1.2.0/{Digest}", stored.LockPath);
        Assert.Equal(Path.Combine(StoreRoot, "packages", PluginId, "1.2.0", Digest), stored.Directory);
        Assert.True(File.Exists(Path.Combine(stored.Directory!, "plugin.json")));
        Assert.Empty(Directory.EnumerateFileSystemEntries(Path.Combine(StoreRoot, "staging")));
        Assert.Null(store.ReadLock());
    }

    [Fact]
    public async Task Storing_the_same_digest_again_reuses_the_stored_copy()
    {
        var store = new PluginStore(StoreRoot);
        var source = Source("P01-release-valid");
        var first = await store.StoreAsync(source, Skip);
        var second = await store.StoreAsync(source, Skip);

        Assert.Equal(PackageOutcomes.Verified, second.Verification.Outcome);
        Assert.Equal(first.Directory, second.Directory);
        Assert.Single(Directory.EnumerateDirectories(Path.Combine(StoreRoot, "packages", PluginId, "1.2.0")));
    }

    [Fact]
    public async Task A_development_package_is_recorded_in_place()
    {
        var store = new PluginStore(StoreRoot);
        var source = Source("P02-development-valid");
        var stored = await store.StoreAsync(source, new PackagePolicy { AllowDevelopment = true, SkipSignature = true });

        Assert.Equal(PackageOutcomes.Development, stored.Verification.Outcome);
        Assert.Equal(source, stored.Directory);
        Assert.Equal(source, stored.LockPath);
        Assert.False(Directory.Exists(Path.Combine(StoreRoot, "packages")));
    }

    [Fact]
    public async Task A_source_that_changes_after_it_is_verified_is_not_stored()
    {
        var store = new PluginStore(StoreRoot);
        var source = Source("P01-release-valid");
        var verifier = new ChangeOnFirstCall(Path.Combine(source, "bin", "report-tools"));
        var stored = await store.StoreAsync(source, new PackagePolicy { SignatureVerifier = verifier });

        // The source passed (the signature is the last check); the copy did not.
        Assert.Equal(1, verifier.Calls);
        Assert.Equal(PackageOutcomes.DigestMismatch, stored.Verification.Outcome);
        Assert.Equal("bin/report-tools: size differs", stored.Verification.Detail);
        Assert.Null(stored.Directory);
        Assert.False(Directory.Exists(Path.Combine(StoreRoot, "packages")));
        Assert.Empty(Directory.EnumerateFileSystemEntries(Path.Combine(StoreRoot, "staging")));
    }

    [Fact]
    public void The_first_commit_writes_generation_one()
    {
        var store = new PluginStore(StoreRoot);
        Assert.Throws<LockConflictException>(() => store.CommitLock(new PluginLock { Generation = 2, HostId = "h" }));
        Assert.False(File.Exists(store.LockPath));

        store.CommitLock(new PluginLock { Generation = 1, HostId = "h" });
        Assert.Equal(1, store.ReadLock()!.Generation);
    }

    [Fact]
    public void A_commit_at_the_wrong_generation_leaves_the_lock_unchanged()
    {
        var store = new PluginStore(StoreRoot);
        store.CommitLock(new PluginLock { Generation = 1, HostId = "first" });
        var before = File.ReadAllBytes(store.LockPath);

        var conflict = Assert.Throws<LockConflictException>(() => store.CommitLock(new PluginLock { Generation = 1, HostId = "second" }));
        Assert.Equal("lock generation 1 does not follow the committed generation 1", conflict.Message);
        Assert.Throws<LockConflictException>(() => store.CommitLock(new PluginLock { Generation = 3, HostId = "second" }));
        Assert.Equal(before, File.ReadAllBytes(store.LockPath));
        Assert.Single(Directory.EnumerateFileSystemEntries(StoreRoot), path => Path.GetFileName(path) == PluginLock.FileName);
    }

    [Fact]
    public void DirectoryOf_resolves_both_modes_and_refuses_an_escaping_path()
    {
        var store = new PluginStore(StoreRoot);
        var release = Entry(PackageModes.Release, $"packages/{PluginId}/1.2.0/{Digest}");
        var development = Entry(PackageModes.Development, Path.Combine(root, "dev", ".", "plugin"));

        Assert.Equal(Path.Combine(StoreRoot, "packages", PluginId, "1.2.0", Digest), store.DirectoryOf(release));
        Assert.Equal(Path.Combine(root, "dev", "plugin"), store.DirectoryOf(development));
        var escaping = Assert.Throws<PackageFileException>(() => store.DirectoryOf(Entry(PackageModes.Release, "staging/x")));
        Assert.Equal($"{PluginId}: locked path is outside the package store", escaping.Message);
        Assert.Throws<PackageFileException>(() => store.DirectoryOf(Entry(PackageModes.Release, "packages/../../x")));
    }

    [Fact]
    public async Task Prune_removes_an_old_package_that_no_lock_names()
    {
        var store = new PluginStore(StoreRoot);
        var stored = await store.StoreAsync(Source("P01-release-valid"), Skip);

        Assert.Equal(0, store.Prune());
        Assert.True(Directory.Exists(stored.Directory));
        Assert.Equal(1, store.PruneOlderThan(TimeSpan.Zero));
        Assert.False(Directory.Exists(Path.Combine(StoreRoot, "packages", PluginId)));
    }

    private static PackagePolicy Skip { get; } = new() { SkipSignature = true };

    private static LockEntry Entry(string mode, string path) => new()
    {
        Id = PluginId,
        Version = "1.2.0",
        ContentDigest = Digest,
        Mode = mode,
        Path = path,
    };

    private string Source(string package)
    {
        var target = Path.Combine(root, "sources", package);
        var from = Corpus.PathOf("fixtures", "packages", package);
        foreach (var file in Directory.EnumerateFiles(from, "*", SearchOption.AllDirectories))
        {
            var copy = Path.Combine(target, Path.GetRelativePath(from, file));
            Directory.CreateDirectory(Path.GetDirectoryName(copy)!);
            File.Copy(file, copy);
        }

        return target;
    }

    // Signs off on the source, then changes one of its listed files before the copy is made.
    private sealed class ChangeOnFirstCall(string file) : IPackageSignatureVerifier
    {
        private int calls;

        public int Calls => calls;

        public ValueTask<bool> VerifyAsync(ReadOnlyMemory<byte> descriptorBytes, string bundlePath, CancellationToken cancellationToken)
        {
            if (Interlocked.Increment(ref calls) == 1)
            {
                File.AppendAllText(file, "changed");
            }

            return ValueTask.FromResult(true);
        }
    }
}
