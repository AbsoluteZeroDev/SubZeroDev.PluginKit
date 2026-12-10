using System.Text.Json;
using SubZeroDev.PluginKit.Schema;
using SubZeroDev.PluginKit.Versioning;

namespace SubZeroDev.PluginKit.Tests;

public sealed class RangeConformanceTests
{
    private static readonly JsonElement Cases = Corpus.Read("fixtures", "semver-range", "cases.json");

    public static TheoryData<int> Matches() => new(Enumerable.Range(0, Cases.GetProperty("matches").GetArrayLength()));

    public static TheoryData<int> Invalid() => new(Enumerable.Range(0, Cases.GetProperty("invalidRanges").GetArrayLength()));

    [Theory]
    [MemberData(nameof(Matches))]
    public void Range_match(int index)
    {
        var c = Cases.GetProperty("matches")[index];
        var range = VersionRange.Parse(c.GetProperty("range").GetString()!);
        var version = PluginVersion.Parse(c.GetProperty("version").GetString()!);
        Assert.Equal(c.GetProperty("expected").GetBoolean(), range.IsSatisfiedBy(version, c.GetProperty("allowPrerelease").GetBoolean()));
    }

    [Theory]
    [MemberData(nameof(Invalid))]
    public void Invalid_range_is_refused_by_parser_and_schema(int index)
    {
        var text = Cases.GetProperty("invalidRanges")[index].GetString();
        Assert.False(VersionRange.TryParse(text, out _));

        var descriptor = JsonSerializer.SerializeToElement(new
        {
            schemaVersion = "1.0.0",
            pluginId = "a",
            pluginVersion = "1.0.0",
            requires = new { hostId = "h", hostApi = text, pluginContractProfile = "1.0.0" },
            dependencies = Array.Empty<object>(),
            contributions = new[] { new { id = "c", point = "h.p", pointApi = "1.0.0", kind = "command", command = "c" } },
        });
        Assert.False(ContractSchemas.Validate(ContractSchema.ExtensionDescriptor, descriptor).IsValid);
    }

    [Fact]
    public void Precedence_is_strictly_ascending()
    {
        var order = Cases.GetProperty("precedence").EnumerateArray().Select(v => PluginVersion.Parse(v.GetString()!)).ToList();
        Assert.True(order.Count > 1);
        for (var i = 1; i < order.Count; i++)
        {
            Assert.True(order[i - 1] < order[i], $"{order[i - 1]} < {order[i]}");
            Assert.True(order[i] > order[i - 1], $"{order[i]} > {order[i - 1]}");
        }
    }

    [Theory]
    [InlineData("1.0.0+build", "1.0.0")]
    [InlineData("1.0.0-alpha+a", "1.0.0-alpha+b")]
    public void Build_metadata_does_not_affect_precedence(string left, string right) =>
        Assert.Equal(PluginVersion.Parse(left), PluginVersion.Parse(right));

    [Theory]
    [InlineData("01.0.0")]
    [InlineData("1.0")]
    [InlineData("1.0.0-01")]
    [InlineData("1.0.0\n")]
    [InlineData("v1.0.0")]
    public void Invalid_versions_are_refused(string text) => Assert.False(PluginVersion.TryParse(text, out _));
}
