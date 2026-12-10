using System.Text.Json;
using SubZeroDev.PluginKit.Hosting.Resolution;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;
using SubZeroDev.PluginKit.Schema;

namespace SubZeroDev.PluginKit.Tests;

public sealed class ResolutionConformanceTests
{
    public static TheoryData<string> Cases() => Corpus.Ids(Corpus.Read("fixtures", "resolution", "cases.json").GetProperty("cases"));

    internal static ResolutionCandidate Candidate(JsonElement element) => new(
        ContractJson.Deserialize<ExtensionDescriptor>(element),
        element.GetProperty("commands").EnumerateArray().Select(c => c.GetString()!).ToList());

    [Theory]
    [MemberData(nameof(Cases))]
    public void Resolution_inputs_are_schema_valid(string id)
    {
        var c = Corpus.Case("resolution", id);
        foreach (var candidate in c.GetProperty("candidates").EnumerateArray())
        {
            var members = candidate.EnumerateObject().Where(p => p.Name != "commands").ToDictionary(p => p.Name, p => p.Value);
            members["schemaVersion"] = JsonSerializer.SerializeToElement("1.0.0");
            var valid = ContractSchemas.Validate(ContractSchema.ExtensionDescriptor, JsonSerializer.SerializeToElement(members));
            Assert.True(valid.IsValid || id == "R06-descriptor-cross-references", string.Join("; ", valid.Errors));
        }
    }

    [Theory]
    [MemberData(nameof(Cases))]
    public void Resolution_matches_the_corpus(string id)
    {
        var c = Corpus.Case("resolution", id);
        var host = ContractJson.Deserialize<HostDescription>(c.GetProperty("host"));
        var candidates = c.GetProperty("candidates").EnumerateArray().Select(Candidate).ToList();
        var locked = c.TryGetProperty("lock", out var l)
            ? l.EnumerateObject().ToDictionary(p => p.Name, p => p.Value.GetString()!, StringComparer.Ordinal)
            : null;

        var result = PluginResolver.Resolve(host, candidates, locked);

        var expected = c.GetProperty("expected").EnumerateObject().ToDictionary(p => p.Name, p => p.Value);
        var actual = result.ByIdentity;
        Assert.Equal(expected.Keys.Order(StringComparer.Ordinal), actual.Keys.Order(StringComparer.Ordinal));
        foreach (var (identity, e) in expected)
        {
            var outcome = actual[identity];
            Assert.Equal(e.GetProperty("state").GetString(), outcome.State);
            Assert.Equal(e.TryGetProperty("reason", out var r) ? r.GetString() : null, outcome.Reason);
            Assert.Equal(
                e.TryGetProperty("disabledContributions", out var d) ? d.EnumerateArray().Select(x => x.GetString()!).ToList() : null,
                outcome.DisabledContributions);
        }

        var resolved = result.ActivationOrder.Select(x => x.Identity).ToList();
        Assert.Equal(actual.Count(p => p.Value.IsResolved), resolved.Count);
        foreach (var candidate in result.ActivationOrder)
        {
            foreach (var dependency in candidate.Descriptor.Dependencies.Where(d => !d.Optional))
            {
                var position = result.ActivationOrder.ToList().FindIndex(x => x.Descriptor.PluginId == dependency.Id);
                Assert.True(position < 0 || position < resolved.IndexOf(candidate.Identity), $"{candidate.Identity} activates after {dependency.Id}");
            }
        }
    }
}
