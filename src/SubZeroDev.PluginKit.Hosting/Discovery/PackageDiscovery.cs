using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Hosting.Discovery;

/// <summary>A directory that looks like a plugin package. Nothing in it has been read or run.</summary>
public sealed record DiscoveredPackage(string Directory);

/// <summary>
/// Passive discovery: lists candidate package directories without reading, loading or running anything
/// in them. A candidate becomes usable only by verification and install; activation reads the lock,
/// never a scanned directory.
/// </summary>
public static class PackageDiscovery
{
    /// <summary>
    /// The immediate subdirectories of <paramref name="directory"/> that contain a package descriptor,
    /// in ordinal order. Links and junctions are skipped so a scan cannot be pointed elsewhere.
    /// </summary>
    public static IReadOnlyList<DiscoveredPackage> Scan(string directory)
    {
        var root = new DirectoryInfo(Path.GetFullPath(directory));
        if (!root.Exists)
        {
            return [];
        }

        return
        [
            .. root.EnumerateDirectories()
                .Where(d => !d.Attributes.HasFlag(FileAttributes.ReparsePoint) && d.LinkTarget is null)
                .Where(d =>
                {
                    var descriptor = new FileInfo(Path.Combine(d.FullName, PackageDescriptor.FileName));
                    return descriptor.Exists && !descriptor.Attributes.HasFlag(FileAttributes.ReparsePoint);
                })
                .Select(d => d.FullName)
                .Order(StringComparer.Ordinal)
                .Select(d => new DiscoveredPackage(d)),
        ];
    }
}
