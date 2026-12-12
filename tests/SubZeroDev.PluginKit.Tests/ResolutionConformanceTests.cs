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

    [Fact]
    public void A_chain_of_20000_plugins_resolves_dependencies_first()
    {
        // Listed last-first, so the order starts at the far end of the chain and walks all of it. The resolver
        // runs on a thread with a 256 KiB stack, where a recursive walk of 20,000 plugins overflows.
        const int count = 20_000;
        static string Id(int i) => $"p{i:D5}";
        var host = new HostDescription { HostId = "chain", HostApi = "1.0.0", Points = [] };
        var candidates = Enumerable.Range(0, count).Reverse().Select(i => new ResolutionCandidate(
            new ExtensionDescriptor
            {
                SchemaVersion = "1.0.0",
                PluginId = Id(i),
                PluginVersion = "1.0.0",
                Requires = new HostRequirement { HostId = "chain", HostApi = ">=1.0.0", PluginContractProfile = "1.0.0" },
                Dependencies = i == 0 ? [] : [new DependencyDeclaration { Id = Id(i - 1), Range = ">=1.0.0" }],
                Contributions = [],
            },
            [])).ToList();

        ResolutionResult? result = null;
        var thread = new Thread(() => result = PluginResolver.Resolve(host, candidates, null), 256 * 1024);
        thread.Start();
        thread.Join();

        Assert.Equal(count, result!.ByIdentity.Count(p => p.Value.IsResolved));
        Assert.Equal(Enumerable.Range(0, count).Select(Id), result.ActivationOrder.Select(c => c.Descriptor.PluginId));
    }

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
