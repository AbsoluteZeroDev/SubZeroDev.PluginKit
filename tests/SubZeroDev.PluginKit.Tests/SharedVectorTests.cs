using System.Globalization;
using System.Text;
using System.Text.Json;
using SubZeroDev.PluginKit.Authoring;
using SubZeroDev.PluginKit.Hosting.Installation;
using SubZeroDev.PluginKit.Hosting.Invocation;
using SubZeroDev.PluginKit.Hosting.Packages;
using SubZeroDev.PluginKit.Hosting.Policy;
using SubZeroDev.PluginKit.Hosting.Resolution;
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

    public static TheoryData<int> EnvelopeTimestampCases() => Indexes("envelope-timestamps.json", "cases");

    public static TheoryData<int> DescriptorCases() => Indexes("package-descriptors.json", "cases");

    public static TheoryData<int> RefusedDescriptors() => Indexes("package-descriptors.json", "refused");

    public static TheoryData<int> VerificationCases() => Indexes("package-verification.json", "cases");

    public static TheoryData<int> LockCases() => Indexes("plugin-locks.json", "cases");

    public static TheoryData<int> ParsedLocks() => Indexes("plugin-locks.json", "parsed");

    public static TheoryData<int> RefusedLocks() => Indexes("plugin-locks.json", "refused");

    public static TheoryData<int> PolicyCases() => Indexes("plugin-policy.json", "cases");

    public static TheoryData<int> CapabilityNameCases() => Indexes("plugin-policy.json", "capabilityNames");

    public static TheoryData<int> ResolutionCases() => Indexes("resolution.json", "cases");

    public static TheoryData<int> ValidDurations() => Indexes("durations.json", "valid");

    public static TheoryData<int> MaxDurations() => Indexes("durations.json", "max");

    public static TheoryData<int> InvalidDurations() => Indexes("durations.json", "invalid");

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
    [MemberData(nameof(ValidDurations))]
    public void Duration_is_read(int index)
    {
        var c = Vectors("durations.json").GetProperty("valid")[index];
        var text = c.GetProperty("text").GetString()!;
        Assert.True(EnvelopeValidator.TryParseDuration(text, out var duration), text);
        Assert.Equal(TimeSpan.FromSeconds(c.GetProperty("seconds").GetInt64()), duration);
    }

    [Theory]
    [MemberData(nameof(MaxDurations))]
    public void Duration_too_long_reads_as_the_longest(int index)
    {
        var text = Vectors("durations.json").GetProperty("max")[index].GetString()!;
        Assert.True(EnvelopeValidator.TryParseDuration(text, out var duration), text);
        Assert.Equal(TimeSpan.MaxValue, duration);
    }

    [Theory]
    [MemberData(nameof(InvalidDurations))]
    public void Duration_is_refused(int index)
    {
        var text = Vectors("durations.json").GetProperty("invalid")[index].GetString()!;
        Assert.False(EnvelopeValidator.TryParseDuration(text, out _), text);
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
    [MemberData(nameof(EnvelopeTimestampCases))]
    public void Envelope_timestamps_are_ordered_as_written(int index)
    {
        var c = Vectors("envelope-timestamps.json").GetProperty("cases")[index];
        var envelope = JsonSerializer.SerializeToElement(new
        {
            schemaVersion = "1.0.0",
            plugin = new { id = "fixture.tools", version = "1.0.0" },
            command = "report",
            status = "succeeded",
            summary = "Wrote the report.",
            startedAt = c.GetProperty("startedAt").GetString(),
            finishedAt = c.GetProperty("finishedAt").GetString(),
            data = new { },
            warnings = Array.Empty<object>(),
            errors = Array.Empty<object>(),
            artifacts = Array.Empty<object>(),
            metrics = new { },
            exitCode = 0,
        });
        var expectation = new EnvelopeExpectation
        {
            Plugin = new PluginReference("fixture.tools", "1.0.0"),
            Command = new PluginCommand { Id = "report", Description = "Write a report.", Idempotency = "idempotent" },
            ExitCode = 0,
            OutputDirectory = Path.GetTempPath(),
        };

        var check = EnvelopeValidator.Check(envelope, expectation);

        Assert.Equal<string>(c.GetProperty("before").GetBoolean() ? ["finishedAt is before startedAt"] : [], check.Problems);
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

    [Theory]
    [MemberData(nameof(VerificationCases))]
    public async Task Package_verification_gives_the_shared_detail(int index)
    {
        var expected = Vectors("package-verification.json").GetProperty("cases")[index];
        var c = Corpus.Case("packages", expected.GetProperty("id").GetString()!);
        var policy = new PackagePolicy
        {
            AllowDevelopment = c.GetProperty("policy").GetProperty("allowDevelopment").GetBoolean(),
            SkipSignature = true,
        };
        var result = await PackageVerifier.VerifyAsync(Corpus.PathOf("fixtures", "packages", c.GetProperty("package").GetString()!), policy);

        Assert.Equal(expected.GetProperty("outcome").GetString(), result.Outcome);
        if (expected.TryGetProperty("detailPrefix", out var prefix))
        {
            Assert.StartsWith(prefix.GetString()!, result.Detail, StringComparison.Ordinal);
        }
        else
        {
            Assert.Equal(expected.TryGetProperty("detail", out var detail) ? detail.GetString() : null, result.Detail);
        }
    }

    [Theory]
    [MemberData(nameof(LockCases))]
    public void Lock_is_written_byte_for_byte(int index)
    {
        var c = Vectors("plugin-locks.json").GetProperty("cases")[index];
        using var directory = new ScratchDirectory();
        var store = new PluginStore(directory.Path);
        store.CommitLock(ContractJson.Deserialize<PluginLock>(c.GetProperty("lock")));

        Assert.Equal(c.GetProperty("text").GetString(), File.ReadAllText(store.LockPath, new UTF8Encoding(false, true)));
        Assert.Equal(Serialize(ContractJson.Deserialize<PluginLock>(c.GetProperty("lock"))), Serialize(store.ReadLock()!));
    }

    [Theory]
    [MemberData(nameof(ParsedLocks))]
    public void Lock_is_read(int index)
    {
        var c = Vectors("plugin-locks.json").GetProperty("parsed")[index];
        using var directory = new ScratchDirectory();
        var store = new PluginStore(directory.Path);
        File.WriteAllText(store.LockPath, c.GetProperty("text").GetString(), new UTF8Encoding(false));

        Assert.Equal(Serialize(ContractJson.Deserialize<PluginLock>(c.GetProperty("lock"))), Serialize(store.ReadLock()!));
    }

    [Theory]
    [MemberData(nameof(RefusedLocks))]
    public void Lock_is_refused(int index)
    {
        var c = Vectors("plugin-locks.json").GetProperty("refused")[index];
        using var directory = new ScratchDirectory();
        var store = new PluginStore(directory.Path);
        File.WriteAllText(store.LockPath, c.GetProperty("text").GetString(), new UTF8Encoding(false));

        Assert.ThrowsAny<JsonException>(() => store.ReadLock());
    }

    [Theory]
    [MemberData(nameof(PolicyCases))]
    public void Grant_policy_decides_as_the_vector_says(int index)
    {
        var vectors = Vectors("plugin-policy.json");
        var c = vectors.GetProperty("cases")[index];
        var manifest = vectors.GetProperty("manifest").EnumerateObject().ToDictionary(p => p.Name, p => p.Value);
        foreach (var name in new[] { "capabilities", "secrets" })
        {
            if (c.TryGetProperty(name, out var value))
            {
                manifest[name] = value;
            }
        }

        var grants = c.GetProperty("grants").EnumerateObject()
            .ToDictionary(p => p.Name, p => ContractJson.Deserialize<PluginGrant>(p.Value), StringComparer.Ordinal);
        var request = new PluginPolicyRequest
        {
            Manifest = ContractJson.Deserialize<PluginManifest>(JsonSerializer.SerializeToElement(manifest)),
            Extension = new ExtensionDescriptor
            {
                SchemaVersion = "1.0.0",
                PluginId = "sample.plugin",
                PluginVersion = "1.0.0",
                Requires = new HostRequirement { HostId = "sample", HostApi = ">=1.0.0", PluginContractProfile = "1.0.0" },
            },
            ContentDigest = vectors.GetProperty("contentDigest").GetString()!,
            Mode = c.TryGetProperty("mode", out var mode) ? mode.GetString()! : PackageModes.Release,
        };

        var decision = new GrantPolicy(grants).Evaluate(request);

        var expected = c.GetProperty("expected");
        Assert.Equal(expected.GetProperty("allowed").GetBoolean(), decision.Allowed);
        Assert.Equal(expected.TryGetProperty("reason", out var reason) ? reason.GetString() : null, decision.Reason);
        Assert.Equal(Strings(expected, "grantedCapabilities"), decision.GrantedCapabilities);
        Assert.Equal(Strings(expected, "grantedSecrets"), decision.GrantedSecrets);
    }

    [Theory]
    [MemberData(nameof(CapabilityNameCases))]
    public void Capability_names_are_spelled_as_the_vector_says(int index)
    {
        var c = Vectors("plugin-policy.json").GetProperty("capabilityNames")[index];
        Assert.Equal(Strings(c, "names"), CapabilityNames.Of(ContractJson.Deserialize<PluginCapabilities>(c.GetProperty("capabilities"))));
    }

    [Theory]
    [MemberData(nameof(ResolutionConformanceTests.Cases), MemberType = typeof(ResolutionConformanceTests))]
    public void Corpus_activation_order_is_the_shared_one(string id)
    {
        var expected = Strings(Vectors("resolution.json").GetProperty("activationOrder"), id);
        Assert.Equal(expected, Resolve(Corpus.Case("resolution", id)).ActivationOrder.Select(x => x.Identity));
    }

    [Theory]
    [MemberData(nameof(ResolutionCases))]
    public void Resolution_case_resolves_as_the_vector_says(int index)
    {
        var c = Vectors("resolution.json").GetProperty("cases")[index];
        var result = Resolve(c);

        var expected = c.GetProperty("expected").EnumerateObject().ToDictionary(p => p.Name, p => p.Value);
        Assert.Equal(expected.Keys.Order(StringComparer.Ordinal), result.ByIdentity.Keys.Order(StringComparer.Ordinal));
        foreach (var (identity, e) in expected)
        {
            var outcome = result.ByIdentity[identity];
            Assert.Equal(e.GetProperty("state").GetString(), outcome.State);
            Assert.Equal(e.TryGetProperty("reason", out var r) ? r.GetString() : null, outcome.Reason);
            Assert.Equal(e.TryGetProperty("disabledContributions", out _) ? Strings(e, "disabledContributions") : null, outcome.DisabledContributions);
        }

        Assert.Equal(Strings(c, "activationOrder"), result.ActivationOrder.Select(x => x.Identity));
    }

    private static ResolutionResult Resolve(JsonElement c)
    {
        var host = ContractJson.Deserialize<HostDescription>(c.GetProperty("host"));
        var candidates = c.GetProperty("candidates").EnumerateArray().Select(ResolutionConformanceTests.Candidate).ToList();
        var locked = c.TryGetProperty("lock", out var l)
            ? l.EnumerateObject().ToDictionary(p => p.Name, p => p.Value.GetString()!, StringComparer.Ordinal)
            : null;
        return PluginResolver.Resolve(host, candidates, locked);
    }

    private static List<string> Strings(JsonElement element, string name) =>
        element.TryGetProperty(name, out var value) ? value.EnumerateArray().Select(x => x.GetString()!).ToList() : [];

    private static string Serialize(PluginLock value) => JsonSerializer.Serialize(value, ContractJson.Options);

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
