using System.Globalization;
using System.Text.RegularExpressions;

namespace SubZeroDev.PluginKit.Schema;

/// <summary>RFC 3339 <c>date-time</c>, as JSON Schema's <c>format</c> defines it.</summary>
public static partial class DateTimeFormat
{
    public static bool IsValid(string text)
    {
        var match = Rfc3339().Match(text);
        if (!match.Success)
        {
            return false;
        }

        var year = Number(match, 1);
        var month = Number(match, 2);
        var day = Number(match, 3);
        var hour = Number(match, 4);
        var minute = Number(match, 5);
        var second = Number(match, 6);
        if (month is < 1 or > 12 || day < 1 || day > DateTime.DaysInMonth(Math.Max(year, 1), month))
        {
            return false;
        }

        if (hour > 23 || minute > 59 || second > 60)
        {
            return false;
        }

        var offsetMinutes = 0;
        if (match.Groups[8].Success)
        {
            var offsetHour = Number(match, 9);
            var offsetMinute = Number(match, 10);
            if (offsetHour > 23 || offsetMinute > 59)
            {
                return false;
            }

            offsetMinutes = (offsetHour * 60) + offsetMinute;
            if (match.Groups[8].Value == "+")
            {
                offsetMinutes = -offsetMinutes;
            }
        }

        if (second == 60)
        {
            // A leap second is only ever inserted at 23:59:60 UTC.
            var utcMinutes = (((hour * 60) + minute + offsetMinutes) % 1440 + 1440) % 1440;
            return utcMinutes == (23 * 60) + 59;
        }

        return true;
    }

    private static int Number(Match match, int group) =>
        int.Parse(match.Groups[group].ValueSpan, NumberStyles.None, CultureInfo.InvariantCulture);

    [GeneratedRegex(
        @"^([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt]([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]+)?(?:[Zz]|([+-])([0-9]{2}):([0-9]{2}))\z",
        RegexOptions.CultureInvariant)]
    private static partial Regex Rfc3339();
}
