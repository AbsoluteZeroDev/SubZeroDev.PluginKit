using System.Text.Json;
using SubZeroDev.PluginKit.Hosting.Packages;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Hosting.Installation;

/// <summary>The result of storing a package: its verification and, when accepted, where it now lives.</summary>
public sealed record StoredPackage
{
    /// <summary>The verification of the stored copy, or of the source when it was refused.</summary>
    public required PackageVerification Verification { get; init; }

    /// <summary>The absolute directory of the stored package, or <see langword="null"/> when refused.</summary>
    public string? Directory { get; init; }

    /// <summary>The path a lock entry records: store-relative for a release, absolute for development.</summary>
    public string? LockPath { get; init; }
}

/// <summary>Thrown when a lock commit loses a race with another writer.</summary>
public sealed class LockConflictException : Exception
{
    /// <summary>Creates the exception.</summary>
    public LockConflictException()
    {
    }

    /// <summary>Creates the exception with <paramref name="message"/>.</summary>
    public LockConflictException(string message)
        : base(message)
    {
    }

    /// <summary>Creates the exception with <paramref name="message"/> and <paramref name="innerException"/>.</summary>
    public LockConflictException(string message, Exception innerException)
        : base(message, innerException)
    {
    }
}

/// <summary>
/// Immutable, versioned package storage plus the lock that names the active set.
/// Layout under <see cref="Root"/>:
/// <c>packages/&lt;id&gt;/&lt;version&gt;/&lt;digest&gt;/</c> for installed releases, <c>staging/</c> for
/// copies in progress, and <see cref="PluginLock.FileName"/>. A package directory is written once, by
/// an atomic rename of a verified staging copy, and never changed; the active set changes only when
/// the lock is atomically replaced.
/// </summary>
public sealed class PluginStore
{
    private const string MutexFileName = ".store.lock";

    /// <summary>Creates a store rooted at <paramref name="root"/>, creating the directory if needed.</summary>
    public PluginStore(string root)
    {
        ArgumentException.ThrowIfNullOrEmpty(root);
        Root = Path.GetFullPath(root);
        System.IO.Directory.CreateDirectory(Root);
    }

    /// <summary>The store's root directory.</summary>
    public string Root { get; }

    /// <summary>Where installed packages live.</summary>
    public string PackagesDirectory => Path.Combine(Root, "packages");

    /// <summary>The lock file.</summary>
    public string LockPath => Path.Combine(Root, PluginLock.FileName);

    private string StagingDirectory => Path.Combine(Root, "staging");

    /// <summary>Reads the lock, or returns <see langword="null"/> when none has been committed.</summary>
    public PluginLock? ReadLock()
    {
        if (!File.Exists(LockPath))
        {
            return null;
        }

        var bytes = File.ReadAllBytes(LockPath);
        using var document = StrictJson.Parse(bytes);
        return ContractJson.Deserialize<PluginLock>(document.RootElement);
    }

    /// <summary>The absolute directory of a locked package.</summary>
    public string DirectoryOf(LockEntry entry)
    {
        ArgumentNullException.ThrowIfNull(entry);
        if (entry.IsDevelopment)
        {
            return Path.GetFullPath(entry.Path);
        }

        var full = PackageFiles.ResolveInside(Root, entry.Path);
        return PackageVerifier.IsInside(PackagesDirectory, full)
            ? full
            : throw new PackageFileException($"{entry.Id}: locked path is outside the package store");
    }

    /// <summary>
    /// Verifies <paramref name="sourceDirectory"/> and, for a release, copies it into the store. The
    /// copy is verified again before the rename that makes it visible, so what is stored is exactly
    /// what was verified. A development package is not copied: it is recorded by absolute path. The
    /// lock is not touched.
    /// </summary>
    public async Task<StoredPackage> StoreAsync(string sourceDirectory, PackagePolicy policy, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(policy);
        var source = Path.GetFullPath(sourceDirectory);
        var verification = await PackageVerifier.VerifyAsync(source, policy, cancellationToken).ConfigureAwait(false);
        if (!verification.IsAccepted)
        {
            return new StoredPackage { Verification = verification };
        }

        var descriptor = verification.Descriptor!;
        if (descriptor.Mode == PackageModes.Development)
        {
            return new StoredPackage { Verification = verification, Directory = source, LockPath = source };
        }

        var relative = Path.Combine("packages", descriptor.PluginId, descriptor.PluginVersion, verification.ContentDigest!);
        var target = Path.Combine(Root, relative);
        var lockPath = relative.Replace('\\', '/');

        if (System.IO.Directory.Exists(target))
        {
            return await ExistingAsync(target, lockPath, verification.ContentDigest!, policy, cancellationToken).ConfigureAwait(false);
        }

        var staging = Path.Combine(StagingDirectory, Guid.NewGuid().ToString("N"));
        try
        {
            await CopyPackageAsync(source, staging, descriptor, cancellationToken).ConfigureAwait(false);
            var staged = await PackageVerifier.VerifyAsync(staging, policy, cancellationToken).ConfigureAwait(false);
            if (!staged.IsAccepted || !string.Equals(staged.ContentDigest, verification.ContentDigest, StringComparison.Ordinal))
            {
                return new StoredPackage
                {
                    Verification = staged.IsAccepted
                        ? PackageVerification.Fail(PackageOutcomes.DigestMismatch, "the package changed while it was being copied")
                        : staged,
                };
            }

            MarkReadOnly(staging);
            System.IO.Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            using (AcquireMutex())
            {
                if (!System.IO.Directory.Exists(target))
                {
                    System.IO.Directory.Move(staging, target);
                    return new StoredPackage { Verification = staged, Directory = target, LockPath = lockPath };
                }
            }

            return await ExistingAsync(target, lockPath, verification.ContentDigest!, policy, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            DeleteTree(staging);
        }
    }

    /// <summary>
    /// Atomically replaces the lock with <paramref name="next"/>. Its <see cref="PluginLock.Generation"/>
    /// must be one more than the committed lock's (or 1 when none exists); otherwise another writer got
    /// there first and <see cref="LockConflictException"/> is thrown with the lock unchanged.
    /// </summary>
    public void CommitLock(PluginLock next)
    {
        ArgumentNullException.ThrowIfNull(next);
        using var mutex = AcquireMutex();
        var current = ReadLock();
        var expected = (current?.Generation ?? 0) + 1;
        if (next.Generation != expected)
        {
            throw new LockConflictException($"lock generation {next.Generation} does not follow the committed generation {expected - 1}");
        }

        var bytes = JsonSerializer.SerializeToUtf8Bytes(next, ContractJson.Options);
        var temporary = Path.Combine(Root, $".{PluginLock.FileName}.{Guid.NewGuid():N}.tmp");
        try
        {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
            {
                stream.Write(bytes);
                stream.Write("\n"u8);
                stream.Flush(flushToDisk: true);
            }

            File.Move(temporary, LockPath, overwrite: true);
        }
        finally
        {
            if (File.Exists(temporary))
            {
                File.Delete(temporary);
            }
        }
    }

    /// <summary>
    /// Deletes installed package directories the committed lock does not name, and abandoned staging
    /// copies. Returns how many package directories were removed.
    /// </summary>
    public int Prune()
    {
        using var mutex = AcquireMutex();
        var keep = new HashSet<string>(
            (ReadLock()?.Plugins ?? []).Where(p => !p.IsDevelopment).Select(p => Path.GetFullPath(Path.Combine(Root, p.Path))),
            OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);

        var removed = 0;
        if (System.IO.Directory.Exists(PackagesDirectory))
        {
            foreach (var idDirectory in System.IO.Directory.EnumerateDirectories(PackagesDirectory))
            {
                foreach (var versionDirectory in System.IO.Directory.EnumerateDirectories(idDirectory))
                {
                    foreach (var digestDirectory in System.IO.Directory.EnumerateDirectories(versionDirectory))
                    {
                        if (!keep.Contains(Path.GetFullPath(digestDirectory)))
                        {
                            DeleteTree(digestDirectory);
                            removed++;
                        }
                    }

                    DeleteIfEmpty(versionDirectory);
                }

                DeleteIfEmpty(idDirectory);
            }
        }

        DeleteTree(StagingDirectory);
        return removed;
    }

    private static async Task<StoredPackage> ExistingAsync(string target, string lockPath, string digest, PackagePolicy policy, CancellationToken cancellationToken)
    {
        var existing = await PackageVerifier.VerifyAsync(target, policy, cancellationToken).ConfigureAwait(false);
        if (existing.IsAccepted && string.Equals(existing.ContentDigest, digest, StringComparison.Ordinal))
        {
            return new StoredPackage { Verification = existing, Directory = target, LockPath = lockPath };
        }

        return new StoredPackage
        {
            Verification = existing.IsAccepted
                ? PackageVerification.Fail(PackageOutcomes.DigestMismatch, "the stored copy does not match its directory name")
                : existing,
        };
    }

    private static async Task CopyPackageAsync(string source, string staging, PackageDescriptor descriptor, CancellationToken cancellationToken)
    {
        System.IO.Directory.CreateDirectory(staging);
        var names = descriptor.Files.Select(f => f.Path).Append(PackageDescriptor.FileName);
        if (File.Exists(Path.Combine(source, PackageDescriptor.SignatureFileName)))
        {
            names = names.Append(PackageDescriptor.SignatureFileName);
        }

        foreach (var name in names)
        {
            var from = PackageFiles.ResolveInside(source, name);
            var to = PackageFiles.ResolveInside(staging, name);
            System.IO.Directory.CreateDirectory(Path.GetDirectoryName(to)!);
            var input = new FileStream(from, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.Asynchronous);
            await using var inputScope = input.ConfigureAwait(false);
            var output = new FileStream(to, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, FileOptions.Asynchronous);
            await using var outputScope = output.ConfigureAwait(false);
            await input.CopyToAsync(output, cancellationToken).ConfigureAwait(false);
        }
    }

    private static void MarkReadOnly(string directory)
    {
        foreach (var file in System.IO.Directory.EnumerateFiles(directory, "*", SearchOption.AllDirectories))
        {
            File.SetAttributes(file, File.GetAttributes(file) | FileAttributes.ReadOnly);
        }
    }

    private static void DeleteTree(string directory)
    {
        if (!System.IO.Directory.Exists(directory))
        {
            return;
        }

        foreach (var file in System.IO.Directory.EnumerateFiles(directory, "*", SearchOption.AllDirectories))
        {
            File.SetAttributes(file, FileAttributes.Normal);
        }

        System.IO.Directory.Delete(directory, recursive: true);
    }

    private static void DeleteIfEmpty(string directory)
    {
        if (System.IO.Directory.Exists(directory) && !System.IO.Directory.EnumerateFileSystemEntries(directory).Any())
        {
            System.IO.Directory.Delete(directory);
        }
    }

    private FileStream AcquireMutex()
    {
        var path = Path.Combine(Root, MutexFileName);
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException) when (attempt < 200)
            {
                Thread.Sleep(50);
            }
        }
    }
}
