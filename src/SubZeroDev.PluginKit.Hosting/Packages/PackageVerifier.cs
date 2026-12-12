using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;
using SubZeroDev.PluginKit.Schema;

namespace SubZeroDev.PluginKit.Hosting.Packages;

/// <summary>Verification outcomes, in the order the profile checks them.</summary>
public static class PackageOutcomes
{
    public const string Verified = "verified";
    public const string Development = "development";
    public const string SchemaInvalid = "schema-invalid";
    public const string DevelopmentRefused = "development-refused";
    public const string DescriptorInvalid = "descriptor-invalid";
    public const string PathCollision = "path-collision";
    public const string SignatureMissing = "signature-missing";
    public const string LinkRefused = "link-refused";
    public const string FileMissing = "file-missing";
    public const string UnlistedFile = "unlisted-file";
    public const string DigestMismatch = "digest-mismatch";
    public const string IdentityMismatch = "identity-mismatch";
    public const string SignatureInvalid = "signature-invalid";
}

public sealed record PackagePolicy
{
    /// <summary>Whether development packages (unsigned, unlisted, loaded in place) are accepted.</summary>
    public bool AllowDevelopment { get; init; }

    /// <summary>Checks the Sigstore bundle of a release package. Without one, every release package fails closed with <c>signature-invalid</c>.</summary>
    public IPackageSignatureVerifier? SignatureVerifier { get; init; }

    /// <summary>
    /// Skip the signature itself and stop at structural verification. For conformance corpora, which
    /// leave the signature outside their scope; a host never sets this.
    /// </summary>
    public bool SkipSignature { get; init; }
}

/// <summary>Verifies a release package's Sigstore bundle against the host's trust policy.</summary>
public interface IPackageSignatureVerifier
{
    /// <param name="descriptorBytes">The exact bytes of <c>plugin-package.json</c> the bundle signs.</param>
    /// <param name="bundlePath">The absolute path of <c>plugin-package.sigstore.json</c>.</param>
    /// <param name="cancellationToken">Cancels the check.</param>
    /// <returns>True only when the signature is valid and its identity is trusted.</returns>
    ValueTask<bool> VerifyAsync(ReadOnlyMemory<byte> descriptorBytes, string bundlePath, CancellationToken cancellationToken);
}

public sealed record PackageVerification
{
    public required string Outcome { get; init; }

    public string? Detail { get; init; }

    /// <summary>SHA-256 of the descriptor's RFC 8785 canonical form; the value the lock pins.</summary>
    public string? ContentDigest { get; init; }

    public PackageDescriptor? Descriptor { get; init; }

    public PluginManifest? Manifest { get; init; }

    public ExtensionDescriptor? Extension { get; init; }

    /// <summary>Checks not run: development mode skips files and signature; a corpus run skips the signature.</summary>
    public IReadOnlyList<string> SkippedChecks { get; init; } = [];

    public bool IsAccepted => Outcome is PackageOutcomes.Verified or PackageOutcomes.Development;

    internal static PackageVerification Fail(string outcome, string? detail = null) => new() { Outcome = outcome, Detail = detail };
}

/// <summary>
/// Package verification as the app-extension profile orders it. Release packages are checked file by
/// file without following links; development packages are read in place and say so.
/// </summary>
public static class PackageVerifier
{
    /// <summary>The most bytes read from a descriptor, manifest or extension document.</summary>
    public const int MaxDocumentBytes = 1024 * 1024;

    public static async Task<PackageVerification> VerifyAsync(string packageDirectory, PackagePolicy policy, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(policy);
        var root = Path.GetFullPath(packageDirectory);

        // 1. The descriptor parses and is schema-valid.
        var descriptorPath = Path.Combine(root, PackageDescriptor.FileName);
        var descriptorBytes = await ReadDocumentAsync(descriptorPath, cancellationToken).ConfigureAwait(false);
        if (descriptorBytes is null || !StrictJson.TryParse(descriptorBytes, out var descriptorDocument))
        {
            return PackageVerification.Fail(PackageOutcomes.SchemaInvalid, "the package descriptor is missing or is not JSON");
        }

        using (descriptorDocument)
        {
            var descriptorRoot = descriptorDocument!.RootElement;
            var schema = ContractSchemas.Validate(ContractSchema.PackageDescriptor, descriptorRoot);
            if (!schema.IsValid)
            {
                return PackageVerification.Fail(PackageOutcomes.SchemaInvalid, $"package descriptor: {schema.Errors[0]}");
            }

            var descriptor = ContractJson.Deserialize<PackageDescriptor>(descriptorRoot);
            var release = descriptor.Mode == PackageModes.Release;

            // 2. Development mode needs the host's opt-in.
            if (!release && !policy.AllowDevelopment)
            {
                return PackageVerification.Fail(PackageOutcomes.DevelopmentRefused);
            }

            // 3. The app-extension profile needs an extension descriptor.
            if (descriptor.Extension is null)
            {
                return PackageVerification.Fail(PackageOutcomes.DescriptorInvalid, "no extension descriptor is named");
            }

            var skipped = new List<string>();
            if (release)
            {
                var failure = await VerifyReleaseFilesAsync(root, descriptor, cancellationToken).ConfigureAwait(false);
                if (failure is not null)
                {
                    return failure;
                }
            }
            else
            {
                skipped.Add("files");
                skipped.Add("signature");
            }

            // 10. Manifest and extension parse and are schema-valid.
            using var manifestDocument = await ReadJsonInsideAsync(root, descriptor.Manifest, cancellationToken).ConfigureAwait(false);
            using var extensionDocument = await ReadJsonInsideAsync(root, descriptor.Extension, cancellationToken).ConfigureAwait(false);
            if (manifestDocument is null || extensionDocument is null)
            {
                return PackageVerification.Fail(PackageOutcomes.SchemaInvalid, "the manifest or extension descriptor is missing or is not JSON");
            }

            var manifestSchema = ContractSchemas.Validate(ContractSchema.AppProfileManifest, manifestDocument.RootElement);
            if (!manifestSchema.IsValid)
            {
                return PackageVerification.Fail(PackageOutcomes.SchemaInvalid, $"manifest: {manifestSchema.Errors[0]}");
            }

            var extensionSchema = ContractSchemas.Validate(ContractSchema.ExtensionDescriptor, extensionDocument.RootElement);
            if (!extensionSchema.IsValid)
            {
                return PackageVerification.Fail(PackageOutcomes.SchemaInvalid, $"extension descriptor: {extensionSchema.Errors[0]}");
            }

            var manifest = ContractJson.Deserialize<PluginManifest>(manifestDocument.RootElement);
            var extension = ContractJson.Deserialize<ExtensionDescriptor>(extensionDocument.RootElement);

            // 11. One identity across the three documents, compared as text.
            if (!string.Equals(descriptor.PluginId, manifest.Id, StringComparison.Ordinal)
                || !string.Equals(descriptor.PluginId, extension.PluginId, StringComparison.Ordinal)
                || !string.Equals(descriptor.PluginVersion, manifest.Version, StringComparison.Ordinal)
                || !string.Equals(descriptor.PluginVersion, extension.PluginVersion, StringComparison.Ordinal))
            {
                return PackageVerification.Fail(PackageOutcomes.IdentityMismatch);
            }

            // 12. The signature, against the host's trust policy.
            if (release)
            {
                if (policy.SkipSignature)
                {
                    skipped.Add("signature");
                }
                else if (policy.SignatureVerifier is null
                    || !await policy.SignatureVerifier.VerifyAsync(descriptorBytes, Path.Combine(root, PackageDescriptor.SignatureFileName), cancellationToken).ConfigureAwait(false))
                {
                    return PackageVerification.Fail(PackageOutcomes.SignatureInvalid, policy.SignatureVerifier is null ? "no signature verifier is configured" : null);
                }
            }

            return new PackageVerification
            {
                Outcome = release ? PackageOutcomes.Verified : PackageOutcomes.Development,
                ContentDigest = CanonicalJson.Sha256Hex(descriptorRoot),
                Descriptor = descriptor,
                Manifest = manifest,
                Extension = extension,
                SkippedChecks = skipped,
            };
        }
    }

    private static async Task<PackageVerification?> VerifyReleaseFilesAsync(string root, PackageDescriptor descriptor, CancellationToken cancellationToken)
    {
        var paths = descriptor.Files.Select(f => f.Path).ToList();
        for (var i = 1; i < paths.Count; i++)
        {
            if (string.CompareOrdinal(paths[i - 1], paths[i]) >= 0)
            {
                return PackageVerification.Fail(PackageOutcomes.DescriptorInvalid, "files are not in strictly ascending ordinal order");
            }
        }

        if (!paths.Contains(descriptor.Manifest, StringComparer.Ordinal) || !paths.Contains(descriptor.Extension!, StringComparer.Ordinal))
        {
            return PackageVerification.Fail(PackageOutcomes.DescriptorInvalid, "the manifest or extension descriptor is not listed");
        }

        // 4. Paths are ASCII, so ASCII lowercase folding is exact.
        if (paths.Select(AsciiLower).Distinct(StringComparer.Ordinal).Count() != paths.Count)
        {
            return PackageVerification.Fail(PackageOutcomes.PathCollision);
        }

        // 5. A release package carries its signature bundle.
        if (!File.Exists(Path.Combine(root, PackageDescriptor.SignatureFileName)))
        {
            return PackageVerification.Fail(PackageOutcomes.SignatureMissing);
        }

        // 6. Walk without following links.
        List<string> present;
        try
        {
            present = Walk(root)
                .Where(p => p is not (PackageDescriptor.FileName or PackageDescriptor.SignatureFileName))
                .ToList();
        }
        catch (LinkRefusedException exception)
        {
            return PackageVerification.Fail(PackageOutcomes.LinkRefused, exception.Message);
        }

        var presentSet = present.ToHashSet(StringComparer.Ordinal);
        var listedSet = paths.ToHashSet(StringComparer.Ordinal);

        // 7, 8. Every listed file is present, and nothing else is.
        var missing = paths.FirstOrDefault(p => !presentSet.Contains(p));
        if (missing is not null)
        {
            return PackageVerification.Fail(PackageOutcomes.FileMissing, missing);
        }

        var unlisted = present.FirstOrDefault(p => !listedSet.Contains(p));
        if (unlisted is not null)
        {
            return PackageVerification.Fail(PackageOutcomes.UnlistedFile, unlisted);
        }

        // 9. Size first, then the digest, never reading past the listed size.
        foreach (var file in descriptor.Files)
        {
            var result = await CheckFileAsync(Path.Combine(root, file.Path), file, cancellationToken).ConfigureAwait(false);
            if (result is not null)
            {
                return result;
            }
        }

        return null;
    }

    private static async Task<PackageVerification?> CheckFileAsync(string path, PackageFile file, CancellationToken cancellationToken)
    {
        using var handle = File.OpenHandle(path, FileMode.Open, FileAccess.Read, FileShare.Read, FileOptions.SequentialScan);
        if (HardLinks.Count(handle) > 1)
        {
            return PackageVerification.Fail(PackageOutcomes.LinkRefused, $"{file.Path} is a hard link");
        }

        if (RandomAccess.GetLength(handle) != file.Size)
        {
            return PackageVerification.Fail(PackageOutcomes.DigestMismatch, $"{file.Path}: size differs");
        }

        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new byte[81920];
        long offset = 0;
        while (offset < file.Size)
        {
            var want = (int)Math.Min(buffer.Length, file.Size - offset);
            var read = await RandomAccess.ReadAsync(handle, buffer.AsMemory(0, want), offset, cancellationToken).ConfigureAwait(false);
            if (read == 0)
            {
                return PackageVerification.Fail(PackageOutcomes.DigestMismatch, $"{file.Path}: shorter than listed");
            }

            hash.AppendData(buffer, 0, read);
            offset += read;
        }

        var digest = Convert.ToHexStringLower(hash.GetHashAndReset());
        return string.Equals(digest, file.Sha256, StringComparison.Ordinal)
            ? null
            : PackageVerification.Fail(PackageOutcomes.DigestMismatch, $"{file.Path}: digest differs");
    }

    /// <summary>Relative paths, with forward slashes, of every regular file under <paramref name="root"/>. Throws on any link or reparse point.</summary>
    internal static List<string> Walk(string root)
    {
        var rootInfo = new DirectoryInfo(root);
        if (IsLink(rootInfo))
        {
            throw new LinkRefusedException("the package directory is itself a link");
        }

        var result = new List<string>();
        var pending = new Stack<DirectoryInfo>();
        pending.Push(rootInfo);
        while (pending.Count > 0)
        {
            var directory = pending.Pop();
            foreach (var entry in directory.EnumerateFileSystemInfos("*", new EnumerationOptions
            {
                RecurseSubdirectories = false,
                AttributesToSkip = 0,
                IgnoreInaccessible = false,
                ReturnSpecialDirectories = false,
                MatchType = MatchType.Simple,
            }))
            {
                var relative = Path.GetRelativePath(root, entry.FullName).Replace('\\', '/');
                if (IsLink(entry))
                {
                    throw new LinkRefusedException($"{relative} is a link");
                }

                if (!IsInside(root, entry.FullName))
                {
                    throw new LinkRefusedException($"{relative} resolves outside the package");
                }

                if (entry is DirectoryInfo subdirectory)
                {
                    pending.Push(subdirectory);
                }
                else
                {
                    result.Add(relative);
                }
            }
        }

        return result;
    }

    private static bool IsLink(FileSystemInfo info) =>
        info.LinkTarget is not null || (info.Attributes & FileAttributes.ReparsePoint) != 0;

    internal static bool IsInside(string root, string fullPath)
    {
        var relative = Path.GetRelativePath(root, fullPath);
        return relative != ".." && !relative.StartsWith("../", StringComparison.Ordinal)
            && !relative.StartsWith(@"..\", StringComparison.Ordinal) && !Path.IsPathRooted(relative);
    }

    private static string AsciiLower(string text) =>
        string.Create(text.Length, text, static (span, source) =>
        {
            for (var i = 0; i < source.Length; i++)
            {
                var c = source[i];
                span[i] = c is >= 'A' and <= 'Z' ? (char)(c + 32) : c;
            }
        });

    private static async Task<byte[]?> ReadDocumentAsync(string path, CancellationToken cancellationToken)
    {
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists || info.Length > MaxDocumentBytes)
            {
                return null;
            }

            return await File.ReadAllBytesAsync(path, cancellationToken).ConfigureAwait(false);
        }
        catch (IOException)
        {
            return null;
        }
        catch (UnauthorizedAccessException)
        {
            return null;
        }
    }

    private static async Task<JsonDocument?> ReadJsonInsideAsync(string root, string relativePath, CancellationToken cancellationToken)
    {
        var full = Path.GetFullPath(Path.Combine(root, relativePath));
        // Lexically inside, and inside once a linked parent directory is followed.
        if (!IsInside(root, full) || !PackageFiles.IsReallyInside(root, full))
        {
            return null;
        }

        var bytes = await ReadDocumentAsync(full, cancellationToken).ConfigureAwait(false);
        return bytes is not null && StrictJson.TryParse(bytes, out var document) ? document : null;
    }

    private sealed class LinkRefusedException(string message) : Exception(message);
}

/// <summary>Hard-link detection. Windows reads the link count from the file handle; elsewhere it is not detected (documented limitation).</summary>
internal static partial class HardLinks
{
    public static uint Count(SafeFileHandle handle)
    {
        if (!OperatingSystem.IsWindows())
        {
            return 1;
        }

        return GetFileInformationByHandle(handle, out var information)
            ? information.NumberOfLinks
            : throw new IOException("Could not read the file's link count.", System.Runtime.InteropServices.Marshal.GetLastPInvokeError());
    }

    [System.Runtime.InteropServices.LibraryImport("kernel32.dll", SetLastError = true)]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    private static partial bool GetFileInformationByHandle(SafeFileHandle handle, out ByHandleFileInformation information);

    // FILETIME is two DWORDs, so the native struct is 4-byte packed.
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential, Pack = 4)]
    private struct ByHandleFileInformation
    {
        public uint FileAttributes;
        public long CreationTime;
        public long LastAccessTime;
        public long LastWriteTime;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }
}
