using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using SubZeroDev.PluginKit.Hosting.Invocation;
using SubZeroDev.PluginKit.Hosting.Packages;
using SubZeroDev.PluginKit.Model;

namespace SubZeroDev.PluginKit.Tests;

// A path lexically inside the output directory or package that leads out of it through a linked parent
// directory (slice S15). Junctions on Windows, which any account can make; symbolic links elsewhere.
public sealed class LinkConfinementTests : IDisposable
{
    private readonly string root = Directory.CreateTempSubdirectory("pluginkit-links-").FullName;

    // A recursive delete removes a symbolic link without following it, but Windows refuses it through a
    // junction: those go first.
    public void Dispose()
    {
        if (OperatingSystem.IsWindows())
        {
            RemoveJunctions(root);
        }

        Directory.Delete(root, recursive: true);
    }

    private static void RemoveJunctions(string directory)
    {
        foreach (var child in Directory.EnumerateDirectories(directory).ToList())
        {
            if (new DirectoryInfo(child).LinkTarget is not null)
            {
                Directory.Delete(child);
            }
            else
            {
                RemoveJunctions(child);
            }
        }
    }

    [Fact]
    public void An_artifact_under_a_directory_linked_out_of_the_output_directory_escapes()
    {
        Write(Path.Combine("outside", "secret.txt"), "ok\n");
        Directory.CreateDirectory(Path.Combine(root, "out"));
        LinkDirectory(Path.Combine(root, "out", "linked"), Path.Combine(root, "outside"));

        var check = EnvelopeValidator.Check(Envelope("linked/secret.txt", "ok\n"), Expectation());

        Assert.Equal(["artifact report path escapes the output directory"], check.Problems);
    }

    [Fact]
    public void A_directory_link_that_stays_inside_the_output_directory_is_followed()
    {
        Write(Path.Combine("out", "real", "report.txt"), "ok\n");
        LinkDirectory(Path.Combine(root, "out", "alias"), Path.Combine(root, "out", "real"));

        var check = EnvelopeValidator.Check(Envelope("alias/report.txt", "ok\n"), Expectation());

        Assert.Empty(check.Problems);
    }

    [Fact]
    public void A_dot_dot_in_a_link_target_is_resolved_as_the_operating_system_resolves_it()
    {
        // out/hop -> ../outside/deep, and out/up -> hop/.. : on Linux and macOS out/up is really outside,
        // while Windows takes the .. as text and reads out/up as out, where there is no secret.txt.
        Write(Path.Combine("outside", "secret.txt"), "ok\n");
        Directory.CreateDirectory(Path.Combine(root, "outside", "deep"));
        Directory.CreateDirectory(Path.Combine(root, "out"));
        if (!SymbolicLink(Path.Combine(root, "out", "hop"), Path.Combine("..", "outside", "deep"))
            || !SymbolicLink(Path.Combine(root, "out", "up"), Path.Combine("hop", "..")))
        {
            return;
        }

        var check = EnvelopeValidator.Check(Envelope("up/secret.txt", "ok\n"), Expectation());

        Assert.Equal(
            [OperatingSystem.IsWindows() ? "artifact report is missing or is a link" : "artifact report path escapes the output directory"],
            check.Problems);
    }

    [Fact]
    public void A_relative_link_that_stays_inside_the_output_directory_is_followed()
    {
        Write(Path.Combine("out", "real", "report.txt"), "ok\n");
        if (!SymbolicLink(Path.Combine(root, "out", "alias"), "real"))
        {
            return;
        }

        var check = EnvelopeValidator.Check(Envelope("alias/report.txt", "ok\n"), Expectation());

        Assert.Empty(check.Problems);
    }

    [Fact]
    public void A_link_loop_in_a_parent_directory_is_judged_outside()
    {
        Directory.CreateDirectory(Path.Combine(root, "out"));
        if (!SymbolicLink(Path.Combine(root, "out", "loop"), "loop"))
        {
            return;
        }

        var check = EnvelopeValidator.Check(Envelope("loop/report.txt", "ok\n"), Expectation());

        Assert.Equal(["artifact report path escapes the output directory"], check.Problems);
    }

    [Fact]
    public async Task A_package_read_through_a_directory_linked_out_of_the_package_is_refused()
    {
        Write(Path.Combine("outside", "secret.txt"), "ok\n");
        Directory.CreateDirectory(Path.Combine(root, "pkg"));
        LinkDirectory(Path.Combine(root, "pkg", "linked"), Path.Combine(root, "outside"));

        var refused = await Assert.ThrowsAsync<PackageFileException>(
            () => PackageFiles.ReadAsync(Path.Combine(root, "pkg"), Development(), "linked/secret.txt", 1024));

        Assert.Equal("linked/secret.txt resolves outside the package", refused.Message);
    }

    [Fact]
    public async Task A_package_read_through_a_directory_link_that_stays_inside_is_followed()
    {
        Write(Path.Combine("pkg", "real", "file.txt"), "ok\n");
        LinkDirectory(Path.Combine(root, "pkg", "alias"), Path.Combine(root, "pkg", "real"));

        var bytes = await PackageFiles.ReadAsync(Path.Combine(root, "pkg"), Development(), "alias/file.txt", 1024);

        Assert.Equal("ok\n", Encoding.UTF8.GetString(bytes));
    }

    private void Write(string relative, string text)
    {
        var full = Path.Combine(root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllText(full, text);
    }

    // A directory symbolic link with the target as given, relative ones included. Windows lets only an
    // elevated account or developer mode make one; there the test has nothing to check and passes, and the
    // Linux CI leg runs it.
    private static bool SymbolicLink(string link, string target)
    {
        try
        {
            Directory.CreateSymbolicLink(link, target);
            return true;
        }
        catch (IOException) when (OperatingSystem.IsWindows())
        {
            return false;
        }
        catch (UnauthorizedAccessException) when (OperatingSystem.IsWindows())
        {
            return false;
        }
    }

    private static void LinkDirectory(string link, string target)
    {
        if (!OperatingSystem.IsWindows())
        {
            Directory.CreateSymbolicLink(link, target);
            return;
        }

        var start = new ProcessStartInfo("cmd.exe") { RedirectStandardOutput = true, RedirectStandardError = true };
        foreach (var argument in new[] { "/c", "mklink", "/J", link, target })
        {
            start.ArgumentList.Add(argument);
        }

        using var process = Process.Start(start)!;
        var error = process.StandardError.ReadToEnd();
        process.StandardOutput.ReadToEnd();
        process.WaitForExit();
        Assert.True(process.ExitCode == 0, $"mklink /J failed: {error}");
    }

    private static PackageDescriptor Development() => new()
    {
        PluginId = "fixture.tools",
        PluginVersion = "1.0.0",
        Mode = PackageModes.Development,
        Manifest = "plugin.json",
    };

    private EnvelopeExpectation Expectation() => new()
    {
        Plugin = new PluginReference("fixture.tools", "1.0.0"),
        Command = new PluginCommand
        {
            Id = "report",
            Description = "Write a report.",
            Idempotency = "idempotent",
            Artifacts = [new ArtifactDeclaration { Name = "report", Path = "report.txt", MediaType = "text/plain", Required = true }],
        },
        ExitCode = 0,
        OutputDirectory = Path.Combine(root, "out"),
    };

    private static JsonElement Envelope(string artifactPath, string text)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        var envelope = new
        {
            schemaVersion = "1.0.0",
            plugin = new { id = "fixture.tools", version = "1.0.0" },
            command = "report",
            status = "succeeded",
            summary = "Wrote the report.",
            startedAt = "2026-12-12T00:00:00Z",
            finishedAt = "2026-12-12T00:00:01Z",
            data = new { },
            warnings = Array.Empty<object>(),
            errors = Array.Empty<object>(),
            artifacts = new[] { new { name = "report", path = artifactPath, bytes = bytes.Length, sha256 = Convert.ToHexStringLower(SHA256.HashData(bytes)) } },
            metrics = new { },
            exitCode = 0,
        };
        return JsonSerializer.SerializeToElement(envelope);
    }
}
