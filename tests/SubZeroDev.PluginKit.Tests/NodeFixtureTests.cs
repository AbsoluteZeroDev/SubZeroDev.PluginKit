using System.Text.Json.Nodes;

namespace SubZeroDev.PluginKit.Tests;

public sealed class NodeFixtureTests
{
    [Fact]
    public void The_node_fixture_declares_what_the_dotnet_fixture_declares_but_its_runtime()
    {
        var node = JsonNode.Parse(File.ReadAllText(Path.Combine(FixturePackage.NodeSource, "plugin.json")))!.AsObject();
        var dotnet = JsonNode.Parse(File.ReadAllText(Path.Combine(FixturePackage.DotNetSource, "plugin.json")))!.AsObject();
        var runtime = Assert.Single(node["runtimes"]!.AsArray())!;
        Assert.Equal("node", (string?)runtime["type"]);
        Assert.Equal("main.mjs", (string?)runtime["entrypoint"]![0]);

        node.Remove("runtimes");
        dotnet.Remove("runtimes");
        Assert.True(JsonNode.DeepEquals(node, dotnet), "the two fixtures' manifests differ in more than their runtimes");
    }
}
