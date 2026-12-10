using System.Diagnostics.CodeAnalysis;
using System.Text.RegularExpressions;

namespace SubZeroDev.PluginKit.Versioning;

public enum RangeOperator
{
    Equal,
    Greater,
    GreaterOrEqual,
    Less,
    LessOrEqual,
}

public sealed record RangeComparator(RangeOperator Operator, PluginVersion Version);

/// <summary>
/// A version range under the app-extension profile grammar: comparators separated by single spaces,
/// all of which must hold. Each comparator is <c>&gt;=</c>, <c>&lt;=</c>, <c>&gt;</c>, <c>&lt;</c>,
/// <c>=</c> or nothing (exact) followed by a release version. No caret, tilde, wildcard, hyphen
/// range or <c>||</c>. This is the kit's only range implementation; every component uses it.
/// </summary>
public sealed partial class VersionRange
{
    private VersionRange(string text, RangeComparator[] comparators)
    {
        Text = text;
        Comparators = comparators;
    }

    public string Text { get; }

    public IReadOnlyList<RangeComparator> Comparators { get; }

    public static VersionRange Parse(string text) =>
        TryParse(text, out var range)
            ? range
            : throw new FormatException($"'{text}' is not a version range under the app-extension profile.");

    public static bool TryParse([NotNullWhen(true)] string? text, [NotNullWhen(true)] out VersionRange? range)
    {
        range = null;
        if (string.IsNullOrEmpty(text))
        {
            return false;
        }

        var parts = text.Split(' ');
        var comparators = new RangeComparator[parts.Length];
        for (var i = 0; i < parts.Length; i++)
        {
            var match = Comparator().Match(parts[i]);
            if (!match.Success)
            {
                return false;
            }

            var op = match.Groups[1].Value switch
            {
                ">=" => RangeOperator.GreaterOrEqual,
                "<=" => RangeOperator.LessOrEqual,
                ">" => RangeOperator.Greater,
                "<" => RangeOperator.Less,
                _ => RangeOperator.Equal,
            };
            comparators[i] = new RangeComparator(op, PluginVersion.Parse(match.Groups[2].Value));
        }

        range = new VersionRange(text, comparators);
        return true;
    }

    /// <summary>
    /// True when every comparator holds. A prerelease version matches only when
    /// <paramref name="allowPrerelease"/> is set, and then by plain precedence.
    /// </summary>
    public bool IsSatisfiedBy(PluginVersion version, bool allowPrerelease)
    {
        ArgumentNullException.ThrowIfNull(version);
        if (version.IsPrerelease && !allowPrerelease)
        {
            return false;
        }

        foreach (var comparator in Comparators)
        {
            var c = version.CompareTo(comparator.Version);
            var holds = comparator.Operator switch
            {
                RangeOperator.Equal => c == 0,
                RangeOperator.Greater => c > 0,
                RangeOperator.GreaterOrEqual => c >= 0,
                RangeOperator.Less => c < 0,
                RangeOperator.LessOrEqual => c <= 0,
                _ => false,
            };
            if (!holds)
            {
                return false;
            }
        }

        return true;
    }

    public override string ToString() => Text;

    [GeneratedRegex(
        @"^(>=|<=|>|<|=)?((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))\z",
        RegexOptions.CultureInvariant)]
    private static partial Regex Comparator();
}
