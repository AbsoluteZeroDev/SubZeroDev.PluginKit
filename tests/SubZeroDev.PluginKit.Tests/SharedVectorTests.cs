using System.Globalization;
using System.Text;
using System.Text.Json;
using SubZeroDev.PluginKit.Authoring;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;
using SubZeroDev.PluginKit.Schema;
using SubZeroDev.PluginKit.Versioning;

namespace SubZeroDev.PluginKit.Tests;

/// <summary>
/// The vectors under tests/vectors, which the Node package's tests read too. A case that fails here and
/// passes there (or the reverse) is the two implementations drifting apart.
/// </summary>
public sealed class SharedVectorTests
{
    private static JsonElement Vectors(string name)
    {
        var path = Path.GetFullPath(Path.Combine(Corpus.Root, "..", "tests", "vectors", name));
        using var document = StrictJson.Parse(File.ReadAllText(path));
        return document.RootElement.Clone();
    }

    private static TheoryData<int> Indexes(string file, string property) =>
        new(Enumerable.Range(0, Vectors(file).GetProperty(property).GetArrayLength()));

    public static TheoryData<int> ValidVersions() => Indexes("versions.json", "valid");

    public static TheoryData<int> InvalidVersions() => Indexes("versions.json", "invalid");

    public static TheoryData<int> EqualVersions() => Indexes("versions.json", "equalPrecedence");

    public static TheoryData<int> ReleaseVersions() => Indexes("versions.json", "release");

    public static TheoryData<int> StrictCases() => Indexes("strict-json.json", "cases");

    public static TheoryData<int> CanonicalCases() => Indexes("canonical-json.json", "cases");

    public static TheoryData<int> DateTimeCases() => Indexes("date-time.json", "cases");

    public static TheoryData<int> TimestampCases() => Indexes("timestamps.json", "cases");

    public static TheoryData<int> DescriptorCases() => Indexes("package-descriptors.json", "cases");

    public static TheoryData<int> RefusedDescriptors() => Indexes("package-descriptors.json", "refused");

    [Theory]
    [MemberData(nameof(ValidVersions))]
    public void Version_is_accepted(int index)
    {
        var text = Vectors("versions.json").GetProperty("valid")[index].GetString()!;
        Assert.True(PluginVersion.TryParse(text, out var version), text);
        Assert.Equal(text, version.Text);
    }

    [Theory]
    [MemberData(nameof(InvalidVersions))]
    public void Version_is_refused(int index)
    {
        var text = Vectors("versions.json").GetProperty("invalid")[index].GetString();
        Assert.False(PluginVersion.TryParse(text, out _), text);
    }

    [Theory]
    [MemberData(nameof(EqualVersions))]
    public void Build_metadata_is_ignored(int index)
    {
        var pair = Vectors("versions.json").GetProperty("equalPrecedence")[index];
        Assert.Equal(PluginVersion.Parse(pair[0].GetString()!), PluginVersion.Parse(pair[1].GetString()!));
    }

    [Fact]
    public void Versions_ascend()
    {
        var order = Vectors("versions.json").GetProperty("ascending").EnumerateArray()
            .Select(v => PluginVersion.Parse(v.GetString()!)).ToList();
        for (var i = 1; i < order.Count; i++)
        {
            Assert.True(order[i - 1] < order[i], $"{order[i - 1]} < {order[i]}");
        }
    }

    [Theory]
    [MemberData(nameof(ReleaseVersions))]
    public void Release_version(int index)
    {
        var c = Vectors("versions.json").GetProperty("release")[index];
        Assert.Equal(c.GetProperty("expected").GetBoolean(), PluginVersion.IsReleaseVersion(c.GetProperty("text").GetString()));
    }

    [Theory]
    [MemberData(nameof(StrictCases))]
    public void Strict_parse(int index)
    {
        var c = Vectors("strict-json.json").GetProperty("cases")[index];
        var text = c.GetProperty("text").GetString()!;
        var valid = c.GetProperty("valid").GetBoolean();
        Exception? error = null;
        try
        {
            using var document = StrictJson.Parse(text);
        }
        catch (JsonException exception)
        {
            error = exception;
        }

        Assert.True(valid == (error is null), $"{c.GetProperty("name").GetString()}: {error?.Message ?? "accepted"}");
    }

    [Theory]
    [MemberData(nameof(CanonicalCases))]
    public void Canonical_form(int index)
    {
        var c = Vectors("canonical-json.json").GetProperty("cases")[index];
        using var document = StrictJson.Parse(c.GetProperty("input").GetString()!);
        if (c.TryGetProperty("error", out var error) && error.GetBoolean())
        {
            Assert.ThrowsAny<FormatException>(() => CanonicalJson.Serialize(document.RootElement));
        }
        else
        {
            Assert.Equal(c.GetProperty("output").GetString(), CanonicalJson.Serialize(document.RootElement));
        }
    }

    [Theory]
    [MemberData(nameof(DateTimeCases))]
    public void Date_time_format(int index)
    {
        var c = Vectors("date-time.json").GetProperty("cases")[index];
        var text = c.GetProperty("text").GetString()!;
        Assert.True(c.GetProperty("valid").GetBoolean() == DateTimeFormat.IsValid(text), text);
    }

    [Theory]
    [MemberData(nameof(TimestampCases))]
    public void Timestamp_is_written_in_utc(int index)
    {
        var c = Vectors("timestamps.json").GetProperty("cases")[index];
        var instant = DateTimeOffset.Parse(c.GetProperty("input").GetString()!, CultureInfo.InvariantCulture);
        Assert.Equal(c.GetProperty("output").GetString(), ContractJson.FormatTimestamp(instant));
    }

    [Theory]
    [MemberData(nameof(DescriptorCases))]
    public async Task Package_descriptor_is_written_byte_for_byte(int index)
    {
        var c = Vectors("package-descriptors.json").GetProperty("cases")[index];
        using var directory = new ScratchDirectory();
        WriteFiles(directory.Path, c.GetProperty("files"));
        var mode = c.TryGetProperty("mode", out var m) ? m.GetString()! : PackageModes.Release;
        var manifest = c.TryGetProperty("manifestPath", out var p) ? p.GetString()! : "plugin.json";
        var extension = c.TryGetProperty("extensionPath", out var e) ? e.GetString() : "extension.json";
        await PackageBuilder.WriteDescriptorAsync(directory.Path, mode, manifest, extension);
        var written = await File.ReadAllBytesAsync(Path.Combine(directory.Path, PackageDescriptor.FileName));
        Assert.Equal(c.GetProperty("descriptor").GetString(), new UTF8Encoding(false, true).GetString(written));
    }

    [Theory]
    [MemberData(nameof(RefusedDescriptors))]
    public async Task Package_descriptor_is_refused(int index)
    {
        var c = Vectors("package-descriptors.json").GetProperty("refused")[index];
        using var directory = new ScratchDirectory();
        WriteFiles(directory.Path, c.GetProperty("files"));
        await Assert.ThrowsAnyAsync<Exception>(() => PackageBuilder.WriteDescriptorAsync(directory.Path));
        Assert.False(File.Exists(Path.Combine(directory.Path, PackageDescriptor.FileName)));
    }

    private static void WriteFiles(string root, JsonElement files)
    {
        foreach (var file in files.EnumerateObject())
        {
            var path = Path.Combine([root, .. file.Name.Split('/')]);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            File.WriteAllBytes(path, new UTF8Encoding(false).GetBytes(file.Value.GetString()!));
        }
    }

    private sealed class ScratchDirectory : IDisposable
    {
        public string Path { get; } = Directory.CreateDirectory(
            System.IO.Path.Combine(System.IO.Path.GetTempPath(), "pluginkit-vectors", Guid.NewGuid().ToString("N"))).FullName;

        public void Dispose() => Directory.Delete(Path, recursive: true);
    }
}
