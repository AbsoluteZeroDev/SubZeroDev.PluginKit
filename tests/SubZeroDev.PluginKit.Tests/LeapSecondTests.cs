using System.Text.Json;
using SubZeroDev.PluginKit.Json;

namespace SubZeroDev.PluginKit.Tests;

/// <summary>
/// RFC 3339 allows a leap second at 23:59:60 UTC and .NET has none, so the contract's reader takes it as the
/// last tick of 23:59:59 rather than throwing.
/// </summary>
public sealed class LeapSecondTests
{
    private static readonly DateTimeOffset LastTick = new DateTimeOffset(2016, 12, 31, 23, 59, 59, TimeSpan.Zero).AddTicks(TimeSpan.TicksPerSecond - 1);

    private static DateTimeOffset Read(string text) =>
        JsonSerializer.Deserialize<DateTimeOffset>(JsonSerializer.Serialize(text), ContractJson.Options);

    [Theory]
    [InlineData("2016-12-31T23:59:60Z")]
    [InlineData("2016-12-31T23:59:60.5Z")]
    [InlineData("2016-12-31T23:59:60.9999999Z")]
    public void A_leap_second_reads_as_the_last_tick_of_the_second_before(string text)
    {
        var value = Read(text);
        Assert.Equal(LastTick, value);
        Assert.Equal(TimeSpan.Zero, value.Offset);
    }

    [Fact]
    public void A_leap_second_with_an_offset_keeps_the_offset()
    {
        var value = Read("2016-12-31T18:59:60-05:00");
        Assert.Equal(LastTick, value);
        Assert.Equal(TimeSpan.FromHours(-5), value.Offset);
    }

    [Theory]
    [InlineData("2016-12-31T12:00:60Z")]
    [InlineData("2016-12-31T23:59:61Z")]
    [InlineData("2016-12-31T23:59:60")]
    [InlineData("not a timestamp")]
    public void Other_text_that_does_not_parse_still_fails(string text) =>
        Assert.Throws<JsonException>(() => Read(text));

    [Fact]
    public void An_ordinary_timestamp_reads_as_before() =>
        Assert.Equal(new DateTimeOffset(2026, 12, 12, 0, 0, 0, TimeSpan.Zero).AddTicks(1234567), Read("2026-12-12T00:00:00.1234567Z"));
}
