using SubZeroDev.PluginKit.Hosting.Invocation;
using SubZeroDev.PluginKit.Hosting.Packages;

namespace SubZeroDev.PluginKit.Tests;

public sealed class PackageConformanceTests
{
    public static TheoryData<string> Cases() => Corpus.Ids(Corpus.Read("fixtures", "packages", "cases.json").GetProperty("cases"));

    [Theory]
    [MemberData(nameof(Cases))]
    public async Task Package_verification_matches_the_corpus(string id)
    {
        var c = Corpus.Case("packages", id);
        var policy = new PackagePolicy
        {
            AllowDevelopment = c.GetProperty("policy").GetProperty("allowDevelopment").GetBoolean(),
            SkipSignature = true,
        };

        var result = await PackageVerifier.VerifyAsync(Corpus.PathOf("fixtures", "packages", c.GetProperty("package").GetString()!), policy);

        Assert.True(c.GetProperty("expected").GetString() == result.Outcome, $"expected {c.GetProperty("expected").GetString()}, got {result.Outcome}: {result.Detail}");
        if (c.TryGetProperty("contentDigest", out var digest))
        {
            Assert.Equal(digest.GetString(), result.ContentDigest);
        }
    }

    [Fact]
    public async Task Release_package_fails_closed_without_a_signature_verifier()
    {
        var result = await PackageVerifier.VerifyAsync(Corpus.PathOf("fixtures", "packages", "P01-release-valid"), new PackagePolicy());
        Assert.Equal(PackageOutcomes.SignatureInvalid, result.Outcome);
    }

    [Fact]
    public async Task Release_package_verifies_with_a_trusting_verifier()
    {
        var result = await PackageVerifier.VerifyAsync(
            Corpus.PathOf("fixtures", "packages", "P01-release-valid"),
            new PackagePolicy { SignatureVerifier = new Trusting() });
        Assert.Equal(PackageOutcomes.Verified, result.Outcome);
        Assert.Empty(result.SkippedChecks);
    }

    private sealed class Trusting : IPackageSignatureVerifier
    {
        public ValueTask<bool> VerifyAsync(ReadOnlyMemory<byte> descriptorBytes, string bundlePath, CancellationToken cancellationToken) =>
            ValueTask.FromResult(File.Exists(bundlePath));
    }
}

public sealed class InvocationConformanceTests
{
    public static TheoryData<string> Cases() => Corpus.Ids(Corpus.Read("fixtures", "invocation", "cases.json").GetProperty("cases"));

    [Theory]
    [MemberData(nameof(Cases))]
    public void Argv_matches_the_corpus(string id)
    {
        var c = Corpus.Case("invocation", id);
        string? Optional(string name) => c.TryGetProperty(name, out var v) ? v.GetString() : null;
        var request = new InvocationRequest
        {
            Entrypoint = c.GetProperty("entrypoint").EnumerateArray().Select(e => e.GetString()!).ToList(),
            Command = c.GetProperty("command").GetString()!,
            ConfigPath = Optional("config"),
            InputPath = Optional("input"),
            DryRun = c.TryGetProperty("dryRun", out var dry) && dry.GetBoolean(),
        };

        var argv = ArgvBinder.Bind(request);

        var expected = c.GetProperty("expected");
        if (expected.ValueKind == System.Text.Json.JsonValueKind.String)
        {
            Assert.Equal("refused", expected.GetString());
            Assert.Null(argv);
        }
        else
        {
            Assert.Equal(expected.EnumerateArray().Select(e => e.GetString()!), argv);
        }
    }
}
