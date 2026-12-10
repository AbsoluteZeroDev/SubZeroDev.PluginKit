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
}
