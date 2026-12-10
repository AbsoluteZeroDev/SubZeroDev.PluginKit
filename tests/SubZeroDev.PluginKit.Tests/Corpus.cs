using System.Reflection;
using System.Text.Json;
using SubZeroDev.PluginKit.Json;

namespace SubZeroDev.PluginKit.Tests;

[AttributeUsage(AttributeTargets.Assembly)]
public sealed class ContractRootAttribute(string path) : Attribute
{
    public string Path { get; } = path;
}

/// <summary>Reads the shared PluginContract corpora from the pinned submodule.</summary>
internal static class Corpus
{
    public static string Root { get; } = Path.GetFullPath(
        typeof(Corpus).Assembly.GetCustomAttribute<ContractRootAttribute>()!.Path);

    public static string PathOf(params string[] parts) => Path.Combine([Root, .. parts]);

    public static JsonElement Read(params string[] parts)
    {
        using var document = StrictJson.Parse(File.ReadAllText(PathOf(parts)));
        return document.RootElement.Clone();
    }

    public static TheoryData<string> Ids(JsonElement cases) =>
        new(cases.EnumerateArray().Select(c => c.GetProperty("id").GetString()!));

    public static JsonElement Case(string file, string id) =>
        Read("fixtures", file, "cases.json").GetProperty("cases").EnumerateArray()
            .Single(c => c.GetProperty("id").GetString() == id);
}
