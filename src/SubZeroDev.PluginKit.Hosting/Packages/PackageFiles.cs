using System.Security.Cryptography;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Hosting.Packages;

/// <summary>Thrown when a file a host reads from a verified package is not the file that was verified.</summary>
public sealed class PackageFileException : Exception
{
    /// <summary>Creates the exception.</summary>
    public PackageFileException()
    {
    }

    /// <summary>Creates the exception with <paramref name="message"/>.</summary>
    public PackageFileException(string message)
        : base(message)
    {
    }

    /// <summary>Creates the exception with <paramref name="message"/> and <paramref name="innerException"/>.</summary>
    public PackageFileException(string message, Exception innerException)
        : base(message, innerException)
    {
    }
}

/// <summary>
/// Reads one file from a package after verification. In a release package the bytes read are checked
/// against the descriptor's entry again, so a file swapped after verification is never used.
/// </summary>
public static class PackageFiles
{
    /// <summary>
    /// Reads <paramref name="relativePath"/> from <paramref name="packageDirectory"/>. The path must stay
    /// inside the package, must not be a link, and may not exceed <paramref name="maxBytes"/>.
    /// </summary>
    public static async Task<byte[]> ReadAsync(
        string packageDirectory,
        PackageDescriptor descriptor,
        string relativePath,
        int maxBytes,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(descriptor);
        ArgumentException.ThrowIfNullOrEmpty(relativePath);
        var root = Path.GetFullPath(packageDirectory);
        var full = ResolveInside(root, relativePath);

        PackageFile? entry = null;
        if (descriptor.Mode == PackageModes.Release)
        {
            var normalized = relativePath.Replace('\\', '/');
            entry = descriptor.Files.FirstOrDefault(f => string.Equals(f.Path, normalized, StringComparison.Ordinal))
                ?? throw new PackageFileException($"{relativePath} is not listed in the package descriptor");
            if (entry.Size > maxBytes)
            {
                throw new PackageFileException($"{relativePath} is larger than {maxBytes} bytes");
            }
        }

        if (!IsReallyInside(root, full))
        {
            throw new PackageFileException($"{relativePath} resolves outside the package");
        }

        var info = new FileInfo(full);
        if (!info.Exists || info.LinkTarget is not null || info.Attributes.HasFlag(FileAttributes.ReparsePoint))
        {
            throw new PackageFileException($"{relativePath} is missing or is a link");
        }

        var stream = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.Read, 4096, FileOptions.Asynchronous);
        await using var streamScope = stream.ConfigureAwait(false);
        var limit = entry is null ? maxBytes : (int)entry.Size;
        var buffer = new byte[limit + 1];
        var read = 0;
        while (read < buffer.Length)
        {
            var n = await stream.ReadAsync(buffer.AsMemory(read), cancellationToken).ConfigureAwait(false);
            if (n == 0)
            {
                break;
            }

            read += n;
        }

        if (read > limit)
        {
            throw new PackageFileException(entry is null
                ? $"{relativePath} is larger than {maxBytes} bytes"
                : $"{relativePath} is larger than its descriptor entry");
        }

        var bytes = buffer.AsSpan(0, read).ToArray();
        if (entry is not null)
        {
            var digest = Convert.ToHexStringLower(SHA256.HashData(bytes));
            if (read != entry.Size || !string.Equals(digest, entry.Sha256, StringComparison.Ordinal))
            {
                throw new PackageFileException($"{relativePath} no longer matches its descriptor entry");
            }
        }

        return bytes;
    }

    /// <summary>
    /// Resolves <paramref name="relativePath"/> under <paramref name="root"/>, refusing a rooted path, a
    /// drive, a traversal segment, or a result outside the root.
    /// </summary>
    public static string ResolveInside(string root, string relativePath)
    {
        ArgumentException.ThrowIfNullOrEmpty(relativePath);
        if (relativePath[0] is '/' or '\\'
            || (relativePath.Length >= 2 && char.IsAsciiLetter(relativePath[0]) && relativePath[1] == ':')
            || relativePath.Split('/', '\\').Any(segment => segment == ".."))
        {
            throw new PackageFileException($"{relativePath} is not a relative path inside the package");
        }

        var full = Path.GetFullPath(Path.Combine(root, relativePath));
        if (!PackageVerifier.IsInside(Path.GetFullPath(root), full))
        {
            throw new PackageFileException($"{relativePath} resolves outside the package");
        }

        return full;
    }

    /// <summary>
    /// Whether <paramref name="fullPath"/>, whose parent directories may be links or junctions, still lies
    /// inside <paramref name="root"/> once they are followed. A parent that does not exist is not judged
    /// here; reading the file then fails as missing. A parent that cannot be resolved (links nested past the
    /// limit, an unreadable link, a target that names no path) is judged outside.
    /// </summary>
    internal static bool IsReallyInside(string root, string fullPath)
    {
        try
        {
            var parent = Path.GetDirectoryName(Path.GetFullPath(fullPath));
            if (parent is null)
            {
                return true;
            }

            var realParent = RealPath(parent);
            if (realParent.Missing)
            {
                return true;
            }

            var realRoot = RealPath(Path.GetFullPath(root));
            return realParent.Path is not null && realRoot.Path is not null && PackageVerifier.IsInside(realRoot.Path, realParent.Path);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            return false;
        }
    }

    // The most links one resolution follows: Windows stops at 63 reparse points, Linux at 40.
    private const int MaxLinks = 63;

    // The path with every link and junction in it followed, as the operating system resolves it. Each
    // segment is resolved against the real path built so far, so on Linux and macOS a `..` in a link target
    // leaves the real directory the link leads to, not the link's own. Missing when a component does not exist; Path null when the path
    // cannot be resolved.
    private static (string? Path, bool Missing) RealPath(string fullPath)
    {
        var current = Path.GetPathRoot(fullPath);
        if (string.IsNullOrEmpty(current))
        {
            return (null, false);
        }

        var pending = new Stack<string>(Segments(fullPath[current.Length..]).Reverse());
        var links = 0;
        while (pending.Count > 0)
        {
            var segment = pending.Pop();
            if (segment == ".")
            {
                continue;
            }

            if (segment == "..")
            {
                current = Path.GetDirectoryName(current) ?? current;
                continue;
            }

            var next = Path.Combine(current, segment);
            var target = new FileInfo(next).LinkTarget;
            if (target is null)
            {
                if (!Directory.Exists(next) && !File.Exists(next))
                {
                    return (null, true);
                }

                current = next;
                continue;
            }

            if (++links > MaxLinks)
            {
                return (null, false);
            }

            target = Qualified(target);
            if (target is null)
            {
                return (null, false);
            }

            // Windows takes a `..` in a link target as text, against the directory that holds the link;
            // POSIX resolves it against the target's real directory, segment by segment, as below.
            if (OperatingSystem.IsWindows())
            {
                target = Path.GetFullPath(Path.IsPathRooted(target) ? target : Path.Combine(current, target));
            }

            if (Path.IsPathRooted(target))
            {
                current = Path.GetPathRoot(target)!;
                target = target[current.Length..];
            }

            foreach (var part in Segments(target).Reverse())
            {
                pending.Push(part);
            }
        }

        return (current, false);
    }

    private static IEnumerable<string> Segments(string path) =>
        path.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).Where(s => s.Length > 0);

    // A link target as a path: relative, or fully qualified. A Windows target can carry the \\?\ or \??\
    // prefix that names a path to the object manager; a volume GUID or a target rooted on the current
    // drive or directory (\foo, C:foo) names no path this can judge, and is null.
    private static string? Qualified(string target)
    {
        if (OperatingSystem.IsWindows())
        {
            foreach (var prefix in new[] { @"\\?\", @"\??\" })
            {
                if (target.StartsWith(prefix + @"UNC\", StringComparison.OrdinalIgnoreCase))
                {
                    target = @"\\" + target[(prefix.Length + 4)..];
                    break;
                }

                if (target.StartsWith(prefix, StringComparison.Ordinal))
                {
                    target = target[prefix.Length..];
                    break;
                }
            }

            if (target.StartsWith("Volume{", StringComparison.OrdinalIgnoreCase))
            {
                return null;
            }
        }

        return Path.IsPathRooted(target) && !Path.IsPathFullyQualified(target) ? null : target;
    }
}
