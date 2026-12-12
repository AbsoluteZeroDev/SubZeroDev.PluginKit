using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Authoring;

/// <summary>
/// Writes artifacts into the output directory and records them for the envelope. Paths are relative,
/// confined to the output directory, and each file is replaced by one atomic rename.
/// </summary>
public sealed class ArtifactWriter
{
    private readonly string root;
    private readonly PluginCommand? command;
    private readonly Dictionary<string, ArtifactReference> written = new(StringComparer.Ordinal);
    private readonly Lock gate = new();

    internal ArtifactWriter(string outputDirectory, PluginCommand? command)
    {
        root = Path.GetFullPath(outputDirectory);
        this.command = command;
    }

    /// <summary>The absolute output directory.</summary>
    public string OutputDirectory => root;

    /// <summary>Everything recorded so far, in name order.</summary>
    public IReadOnlyList<ArtifactReference> Written
    {
        get
        {
            lock (gate)
            {
                return [.. written.Values.OrderBy(a => a.Name, StringComparer.Ordinal)];
            }
        }
    }

    /// <summary>
    /// Writes <paramref name="content"/> to <paramref name="relativePath"/> and records it as
    /// <paramref name="name"/>. The media type defaults to the manifest's declaration.
    /// </summary>
    public async Task<ArtifactReference> WriteAsync(
        string name,
        string relativePath,
        ReadOnlyMemory<byte> content,
        string? mediaType = null,
        CancellationToken cancellationToken = default)
    {
        var full = Resolve(relativePath);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        var temporary = full + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, FileOptions.Asynchronous);
            await using (stream.ConfigureAwait(false))
            {
                await stream.WriteAsync(content, cancellationToken).ConfigureAwait(false);
                await stream.FlushAsync(cancellationToken).ConfigureAwait(false);
            }

            File.Move(temporary, full, overwrite: true);
        }
        finally
        {
            File.Delete(temporary);
        }

        return Record(name, relativePath, full, content.Length, Convert.ToHexStringLower(SHA256.HashData(content.Span)), mediaType);
    }

    /// <summary>Writes UTF-8 text, normalized to LF with one trailing newline.</summary>
    public Task<ArtifactReference> WriteTextAsync(string name, string relativePath, string text, string? mediaType = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(text);
        var normalized = text.Replace("\r\n", "\n", StringComparison.Ordinal).TrimEnd('\n') + "\n";
        return WriteAsync(name, relativePath, Encoding.UTF8.GetBytes(normalized), mediaType ?? "text/plain", cancellationToken);
    }

    /// <summary>Writes <paramref name="value"/> as canonical JSON with one trailing newline.</summary>
    public Task<ArtifactReference> WriteJsonAsync(string name, string relativePath, object? value, string? mediaType = null, CancellationToken cancellationToken = default)
    {
        var element = CommandResult.ToData(value) ?? JsonSerializer.SerializeToElement<object?>(null);
        var bytes = Encoding.UTF8.GetBytes(CanonicalJson.Serialize(element) + "\n");
        return WriteAsync(name, relativePath, bytes, mediaType ?? "application/json", cancellationToken);
    }

    /// <summary>
    /// Records a file the plugin already wrote under the output directory. Links and other Windows reparse points,
    /// such as cloud placeholders, are refused: a host refuses them as artifacts too.
    /// </summary>
    public async Task<ArtifactReference> RegisterAsync(string name, string relativePath, string? mediaType = null, CancellationToken cancellationToken = default)
    {
        var full = Resolve(relativePath);
        var info = new FileInfo(full);
        if (!info.Exists || info.LinkTarget is not null || info.Attributes.HasFlag(FileAttributes.ReparsePoint))
        {
            throw new FileNotFoundException($"artifact {relativePath} is not a regular file in the output directory");
        }

        var stream = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.Asynchronous);
        await using (stream.ConfigureAwait(false))
        {
            var hash = await SHA256.HashDataAsync(stream, cancellationToken).ConfigureAwait(false);
            return Record(name, relativePath, full, info.Length, Convert.ToHexStringLower(hash), mediaType);
        }
    }

    private ArtifactReference Record(string name, string relativePath, string full, long bytes, string sha256, string? mediaType)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        var declared = command?.Artifacts.FirstOrDefault(a => a.Name == name);
        var reference = new ArtifactReference
        {
            Name = name,
            Path = Path.GetRelativePath(root, full).Replace('\\', '/'),
            Bytes = bytes,
            Sha256 = sha256,
            MediaType = mediaType ?? declared?.MediaType,
        };
        lock (gate)
        {
            written[name] = reference;
        }

        return reference;
    }

    private string Resolve(string relativePath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(relativePath);
        if (Path.IsPathRooted(relativePath) || relativePath.Contains(':', StringComparison.Ordinal)
            || relativePath.Replace('\\', '/').Split('/').Any(s => s is ".." or "."))
        {
            throw new ArgumentException($"artifact path {relativePath} must be relative and stay inside the output directory", nameof(relativePath));
        }

        var full = Path.GetFullPath(Path.Combine(root, relativePath));
        var prefix = root.EndsWith(Path.DirectorySeparatorChar) ? root : root + Path.DirectorySeparatorChar;
        if (!full.StartsWith(prefix, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
        {
            throw new ArgumentException($"artifact path {relativePath} leaves the output directory", nameof(relativePath));
        }

        return full;
    }
}
