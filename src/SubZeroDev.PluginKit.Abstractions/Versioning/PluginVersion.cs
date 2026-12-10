using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Numerics;
using System.Text.RegularExpressions;

namespace SubZeroDev.PluginKit.Versioning;

/// <summary>
/// A Semantic Versioning 2.0.0 version. Precedence ignores build metadata, as SemVer requires; the
/// original text is kept because identity (<c>id@version</c>) compares the text, not precedence.
/// </summary>
public sealed partial class PluginVersion : IComparable<PluginVersion>, IEquatable<PluginVersion>
{
    private PluginVersion(string text, BigInteger major, BigInteger minor, BigInteger patch, string[] prerelease, string? build)
    {
        Text = text;
        Major = major;
        Minor = minor;
        Patch = patch;
        Prerelease = prerelease;
        Build = build;
    }

    public string Text { get; }

    public BigInteger Major { get; }

    public BigInteger Minor { get; }

    public BigInteger Patch { get; }

    public IReadOnlyList<string> Prerelease { get; }

    public string? Build { get; }

    public bool IsPrerelease => Prerelease.Count > 0;

    public static PluginVersion Parse(string text) =>
        TryParse(text, out var version)
            ? version
            : throw new FormatException($"'{text}' is not a semantic version.");

    public static bool TryParse([NotNullWhen(true)] string? text, [NotNullWhen(true)] out PluginVersion? version)
    {
        version = null;
        if (text is null)
        {
            return false;
        }

        var match = SemVer().Match(text);
        if (!match.Success)
        {
            return false;
        }

        var prerelease = match.Groups[4].Success ? match.Groups[4].Value.Split('.') : [];
        version = new PluginVersion(
            text,
            BigInteger.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture),
            BigInteger.Parse(match.Groups[2].Value, CultureInfo.InvariantCulture),
            BigInteger.Parse(match.Groups[3].Value, CultureInfo.InvariantCulture),
            prerelease,
            match.Groups[5].Success ? match.Groups[5].Value : null);
        return true;
    }

    /// <summary>True when <paramref name="text"/> is a release version: no prerelease, no build metadata.</summary>
    public static bool IsReleaseVersion(string? text) => text is not null && ReleaseVersion().IsMatch(text);

    public int CompareTo(PluginVersion? other)
    {
        if (other is null)
        {
            return 1;
        }

        var core = Major.CompareTo(other.Major);
        if (core == 0)
        {
            core = Minor.CompareTo(other.Minor);
        }

        if (core == 0)
        {
            core = Patch.CompareTo(other.Patch);
        }

        if (core != 0)
        {
            return Math.Sign(core);
        }

        // A version without a prerelease has higher precedence than one with.
        if (Prerelease.Count == 0 || other.Prerelease.Count == 0)
        {
            return Prerelease.Count == other.Prerelease.Count ? 0 : Prerelease.Count == 0 ? 1 : -1;
        }

        var length = Math.Max(Prerelease.Count, other.Prerelease.Count);
        for (var i = 0; i < length; i++)
        {
            if (i >= Prerelease.Count)
            {
                return -1;
            }

            if (i >= other.Prerelease.Count)
            {
                return 1;
            }

            var x = Prerelease[i];
            var y = other.Prerelease[i];
            var xNumeric = IsNumeric(x);
            var yNumeric = IsNumeric(y);
            if (xNumeric && yNumeric)
            {
                var difference = BigInteger.Parse(x, CultureInfo.InvariantCulture)
                    .CompareTo(BigInteger.Parse(y, CultureInfo.InvariantCulture));
                if (difference != 0)
                {
                    return Math.Sign(difference);
                }
            }
            else if (xNumeric != yNumeric)
            {
                // Numeric identifiers have lower precedence than alphanumeric ones.
                return xNumeric ? -1 : 1;
            }
            else
            {
                var difference = string.CompareOrdinal(x, y);
                if (difference != 0)
                {
                    return Math.Sign(difference);
                }
            }
        }

        return 0;
    }

    /// <summary>Precedence equality: build metadata is ignored.</summary>
    public bool Equals(PluginVersion? other) => other is not null && CompareTo(other) == 0;

    public override bool Equals(object? obj) => obj is PluginVersion other && Equals(other);

    public override int GetHashCode()
    {
        var hash = new HashCode();
        hash.Add(Major);
        hash.Add(Minor);
        hash.Add(Patch);
        foreach (var identifier in Prerelease)
        {
            hash.Add(identifier, StringComparer.Ordinal);
        }

        return hash.ToHashCode();
    }

    public override string ToString() => Text;

    public static bool operator ==(PluginVersion? left, PluginVersion? right) =>
        left is null ? right is null : left.Equals(right);

    public static bool operator !=(PluginVersion? left, PluginVersion? right) => !(left == right);

    public static bool operator <(PluginVersion? left, PluginVersion? right) => Compare(left, right) < 0;

    public static bool operator <=(PluginVersion? left, PluginVersion? right) => Compare(left, right) <= 0;

    public static bool operator >(PluginVersion? left, PluginVersion? right) => Compare(left, right) > 0;

    public static bool operator >=(PluginVersion? left, PluginVersion? right) => Compare(left, right) >= 0;

    private static int Compare(PluginVersion? left, PluginVersion? right) =>
        left is null ? (right is null ? 0 : -1) : left.CompareTo(right);

    private static bool IsNumeric(string identifier)
    {
        foreach (var c in identifier)
        {
            if (c is < '0' or > '9')
            {
                return false;
            }
        }

        return identifier.Length > 0;
    }

    // The SemVer 2.0.0 reference expression with ASCII digit classes and an absolute end anchor:
    // .NET's \d matches every Unicode digit and its $ also matches before a final newline.
    [GeneratedRegex(
        @"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?\z",
        RegexOptions.CultureInvariant)]
    private static partial Regex SemVer();

    [GeneratedRegex(@"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\z", RegexOptions.CultureInvariant)]
    private static partial Regex ReleaseVersion();
}
