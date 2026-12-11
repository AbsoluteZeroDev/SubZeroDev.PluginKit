using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;
using SubZeroDev.PluginKit.Schema;

namespace SubZeroDev.PluginKit.Authoring;

/// <summary>Writes the package descriptor for a plugin directory.</summary>
public static class PackageBuilder
{
    private static readonly JsonSerializerOptions Indented = new() { WriteIndented = true };

    /// <summary>
    /// Lists every file under <paramref name="directory"/> (except the descriptor and its signature) with
    /// its size and SHA-256, reads the plugin ID and version from the manifest, and writes
    /// <c>plugin-package.json</c>. Links are refused, because a host refuses them too. A release package
    /// still needs a signature from the publishing pipeline.
    /// </summary>
    public static async Task<PackageDescriptor> WriteDescriptorAsync(
        string directory,
        string mode = PackageModes.Release,
        string manifestPath = "plugin.json",
        string? extensionPath = "extension.json",
        CancellationToken cancellationToken = default)
    {
        var root = Path.GetFullPath(directory);
        var manifestBytes = await File.ReadAllBytesAsync(Path.Combine(root, manifestPath), cancellationToken).ConfigureAwait(false);
        using var manifestDocument = StrictJson.Parse(manifestBytes);
        var manifest = ContractJson.Deserialize<PluginManifest>(manifestDocument.RootElement);

        var files = new List<PackageFile>();
        foreach (var file in new DirectoryInfo(root).EnumerateFiles("*", new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = 0 }))
        {
            var relative = Path.GetRelativePath(root, file.FullName).Replace('\\', '/');
            if (relative is PackageDescriptor.FileName or PackageDescriptor.SignatureFileName)
            {
                continue;
            }

            if (file.Attributes.HasFlag(FileAttributes.ReparsePoint) || file.LinkTarget is not null || HasLinkedParent(root, file.Directory))
            {
                throw new IOException($"{relative} is a link; packages cannot contain links");
            }

            var stream = new FileStream(file.FullName, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.Asynchronous);
            await using (stream.ConfigureAwait(false))
            {
                var hash = await SHA256.HashDataAsync(stream, cancellationToken).ConfigureAwait(false);
                files.Add(new PackageFile { Path = relative, Size = file.Length, Sha256 = Convert.ToHexStringLower(hash) });
            }
        }

        var manifestEntry = manifestPath.Replace('\\', '/');
        var extensionEntry = extensionPath?.Replace('\\', '/');
        var descriptor = new PackageDescriptor
        {
            SchemaVersion = SchemaVersionFor(files, manifestEntry, extensionEntry),
            PluginId = manifest.Id,
            PluginVersion = manifest.Version,
            Mode = mode,
            Manifest = manifestEntry,
            Extension = extensionEntry,
            Files = [.. files.OrderBy(f => f.Path, StringComparer.Ordinal)],
        };

        var element = JsonSerializer.SerializeToElement(descriptor, ContractJson.Options);
        var result = ContractSchemas.Validate(ContractSchema.PackageDescriptor, element);
        if (!result.IsValid)
        {
            throw new InvalidOperationException($"the package descriptor is invalid: {string.Join("; ", result.Errors)}");
        }

        var json = JsonSerializer.Serialize(element, Indented).Replace("\r\n", "\n", StringComparison.Ordinal) + "\n";
        var target = Path.Combine(root, PackageDescriptor.FileName);
        var temporary = target + ".tmp";
        await File.WriteAllTextAsync(temporary, json, new UTF8Encoding(false), cancellationToken).ConfigureAwait(false);
        File.Move(temporary, target, overwrite: true);
        return descriptor;
    }

    /// <summary>
    /// The lowest descriptor schema version that admits every path: 1.1.0 added <c>@</c> to the path alphabet, for
    /// scoped npm packages under <c>node_modules/@scope/name</c>. Anything else stays 1.0.0, which hosts that predate
    /// 1.1 still accept.
    /// </summary>
    private static string SchemaVersionFor(IEnumerable<PackageFile> files, string manifest, string? extension) =>
        manifest.Contains('@', StringComparison.Ordinal)
        || (extension?.Contains('@', StringComparison.Ordinal) ?? false)
        || files.Any(f => f.Path.Contains('@', StringComparison.Ordinal))
            ? "1.1.0"
            : "1.0.0";

    private static bool HasLinkedParent(string root, DirectoryInfo? directory)
    {
        for (var current = directory; current is not null && current.FullName.Length > root.Length; current = current.Parent)
        {
            if (current.Attributes.HasFlag(FileAttributes.ReparsePoint) || current.LinkTarget is not null)
            {
                return true;
            }
        }

        return false;
    }
}
