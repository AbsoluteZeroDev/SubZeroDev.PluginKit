using System.Diagnostics;
using SubZeroDev.PluginKit.Hosting.Packages;

namespace SubZeroDev.PluginKit.Tests;

// S21: a listed file with a second hard link is refused on every platform, as the Node host refuses it. A hard
// link into a stored package is how its bytes could change after verification.
public sealed class HardLinkTests : IDisposable
{
    private readonly string root = Directory.CreateTempSubdirectory("pluginkit-hardlinks-").FullName;

    public void Dispose() => Directory.Delete(root, recursive: true);

    [Fact]
    public async Task A_package_with_single_links_verifies()
    {
        var package = Copy();

        var result = await PackageVerifier.VerifyAsync(package, Unsigned);

        Assert.Equal(PackageOutcomes.Verified, result.Outcome);
    }

    [Fact]
    public async Task A_listed_file_with_a_second_hard_link_is_refused()
    {
        var package = Copy();
        HardLink(Path.Combine(root, "elsewhere"), Path.Combine(package, "bin", "report-tools"));

        var result = await PackageVerifier.VerifyAsync(package, Unsigned);

        Assert.Equal(PackageOutcomes.LinkRefused, result.Outcome);
        Assert.Equal("bin/report-tools is a hard link", result.Detail);
    }

    // The fixture is a release package; its signature is not what these tests check.
    private static PackagePolicy Unsigned => new() { SkipSignature = true };

    private string Copy()
    {
        var source = Corpus.PathOf("fixtures", "packages", "P01-release-valid");
        var target = Path.Combine(root, "package");
        foreach (var file in Directory.EnumerateFiles(source, "*", SearchOption.AllDirectories))
        {
            var copy = Path.Combine(target, Path.GetRelativePath(source, file));
            Directory.CreateDirectory(Path.GetDirectoryName(copy)!);
            File.Copy(file, copy);
        }

        return target;
    }

    private static void HardLink(string link, string target)
    {
        var start = OperatingSystem.IsWindows()
            ? new ProcessStartInfo("cmd.exe") { ArgumentList = { "/c", "mklink", "/H", link, target } }
            : new ProcessStartInfo("ln") { ArgumentList = { target, link } };
        start.RedirectStandardOutput = true;
        start.RedirectStandardError = true;

        using var process = Process.Start(start)!;
        var error = process.StandardError.ReadToEnd();
        process.StandardOutput.ReadToEnd();
        process.WaitForExit();
        Assert.True(process.ExitCode == 0, $"making the hard link failed: {error}");
    }
}
