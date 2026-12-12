using System.Text.Json;
using SubZeroDev.PluginKit.Authoring;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;
using SubZeroDev.PluginKit.Schema;

namespace SubZeroDev.PluginKit.Tests;

public sealed class AuthoringTests : IDisposable
{
    private readonly string root = Path.Combine(Path.GetTempPath(), "pluginkit-authoring", Guid.NewGuid().ToString("N"));
    private readonly StringWriter output = new() { NewLine = "\n" };
    private readonly StringWriter error = new() { NewLine = "\n" };

    public AuthoringTests() => Directory.CreateDirectory(root);

    private static string ManifestJson => File.ReadAllText(Path.Combine(FixturePackage.BuildOutput, "plugin.json"));

    public void Dispose()
    {
        output.Dispose();
        error.Dispose();
        Directory.Delete(root, recursive: true);
    }

    [Fact]
    public async Task Manifest_prints_canonical_json_and_needs_no_configuration()
    {
        var app = App();
        Assert.Equal(0, await app.RunAsync(["manifest"]));
        Assert.Equal(CanonicalJson.Serialize(FixturePackage.Json(ManifestJson)) + "\n", output.ToString());
        Assert.Equal("", error.ToString());
    }

    [Theory]
    [InlineData("--version")]
    [InlineData("-v")]
    public async Task Version_goes_to_stdout(string flag)
    {
        Assert.Equal(0, await App().RunAsync([flag]));
        Assert.Equal("1.0.0\n", output.ToString());
    }

    [Fact]
    public async Task Help_goes_to_stdout()
    {
        Assert.Equal(0, await App().RunAsync(["--help"]));
        Assert.Contains("Commands:", output.ToString(), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("")]
    [InlineData("nope")]
    [InlineData("echo --bogus")]
    [InlineData("echo --log-level loud")]
    [InlineData("echo --log-level 3")]
    [InlineData("echo --output-format xml")]
    [InlineData("echo")]
    public async Task Usage_errors_exit_two_in_text_mode_with_nothing_on_stdout(string commandLine)
    {
        Assert.Equal(2, await App().RunAsync(commandLine.Split(' ', StringSplitOptions.RemoveEmptyEntries)));
        Assert.Equal("", output.ToString());
        Assert.StartsWith("error: ", error.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task Usage_errors_in_json_mode_still_emit_a_valid_envelope()
    {
        Assert.Equal(2, await App().RunAsync(["echo", "--json"]));
        var envelope = AssertEnvelope();
        Assert.Equal(EnvelopeStatus.Failed, envelope.GetProperty("status").GetString());
        Assert.Equal("usage", envelope.GetProperty("errors")[0].GetProperty("code").GetString());
    }

    [Fact]
    public async Task Configuration_that_is_not_json_exits_two()
    {
        var config = Write("config.json", "{ nope");
        Assert.Equal(2, await App().RunAsync(["echo", "--config", config, "--input", Write("in.json", "{}")]));
    }

    [Fact]
    public async Task Input_must_be_a_json_object()
    {
        Assert.Equal(2, await App().RunAsync(["echo", "--input", Write("in.json", "[1]")]));
    }

    [Fact]
    public async Task A_missing_handler_is_a_crash()
    {
        var app = new PluginApp(ManifestJson) { Output = output, Error = error };
        Assert.Equal(1, await app.RunAsync(["manifest"]));
    }

    [Fact]
    public async Task Json_mode_writes_one_schema_valid_envelope_and_logs_to_stderr()
    {
        var app = App(echo: context =>
        {
            context.Log.Info("working");
            context.Log.Debug("hidden at info");
            return Task.FromResult(CommandResult.Success("Done.", new { value = context.Input.GetProperty("value").GetInt32() * 2 }));
        });

        Assert.Equal(0, await app.RunAsync(["echo", "--output-format", "json", "--input", Write("in.json", """{"value":21}""")]));
        var envelope = AssertEnvelope();
        Assert.Equal(42, envelope.GetProperty("data").GetProperty("value").GetInt32());
        Assert.EndsWith("Z", envelope.GetProperty("startedAt").GetString(), StringComparison.Ordinal);
        var logs = error.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries);
        var log = Assert.Single(logs);
        Assert.Equal("working", JsonDocument.Parse(log).RootElement.GetProperty("message").GetString());
    }

    [Fact]
    public async Task Text_mode_prints_status_and_summary()
    {
        Assert.Equal(0, await App().RunAsync(["echo", "--input", Write("in.json", "{}")]));
        Assert.Equal("succeeded: Echoed.\n", output.ToString());
    }

    [Fact]
    public async Task Quiet_suppresses_info_logs()
    {
        var app = App(echo: context =>
        {
            context.Log.Info("chatter");
            return Task.FromResult(CommandResult.Success("Done."));
        });
        Assert.Equal(0, await app.RunAsync(["echo", "--quiet", "--input", Write("in.json", "{}")]));
        Assert.Equal("", error.ToString());
    }

    [Fact]
    public async Task Cancellation_yields_a_cancelled_envelope_and_exit_130()
    {
        using var cancellation = new CancellationTokenSource();
        var app = App(echo: async context =>
        {
            await cancellation.CancelAsync();
            await Task.Delay(Timeout.Infinite, context.CancellationToken);
            return CommandResult.Success("Unreachable.");
        });

        Assert.Equal(130, await app.RunAsync(["echo", "--json", "--input", Write("in.json", "{}")], cancellation.Token));
        Assert.Equal(EnvelopeStatus.Cancelled, AssertEnvelope().GetProperty("status").GetString());
    }

    [Fact]
    public async Task Config_paths_resolve_relative_to_the_config_file()
    {
        Directory.CreateDirectory(Path.Combine(root, "conf"));
        var config = Write(Path.Combine("conf", "config.json"), """{"rules":"rules.json"}""");
        string? resolved = null;
        var app = App(echo: context =>
        {
            resolved = context.ResolveConfigPath(context.Configuration!.Value.GetProperty("rules").GetString()!);
            return Task.FromResult(CommandResult.Success("Done."));
        });

        Assert.Equal(0, await app.RunAsync(["echo", "--config", config, "--input", Write("in.json", "{}")]));
        Assert.Equal(Path.Combine(root, "conf", "rules.json"), resolved);
    }

    [Fact]
    public async Task Secrets_come_only_from_declared_environment_variables()
    {
        string? token = null;
        var app = App(echo: context =>
        {
            token = context.GetSecret("token");
            Assert.Throws<ArgumentException>(() => context.GetSecret("undeclared"));
            return Task.FromResult(CommandResult.Success("Done."));
        }, environment: name => name == "FIXTURE_TOKEN" ? "abc" : null);

        Assert.Equal(0, await app.RunAsync(["echo", "--input", Write("in.json", "{}")]));
        Assert.Equal("abc", token);
    }

    [Theory]
    [InlineData("../escape.txt")]
    [InlineData("/abs.txt")]
    [InlineData("a/../../b.txt")]
    [InlineData("C:/x.txt")]
    public async Task Artifacts_cannot_leave_the_output_directory(string path)
    {
        var app = App(echo: async context =>
        {
            await context.Artifacts.WriteTextAsync("x", path, "nope");
            return CommandResult.Success("Unreachable.");
        });

        Assert.Equal(1, await app.RunAsync(["echo", "--input", Write("in.json", "{}")]));
        Assert.False(File.Exists(Path.Combine(root, "escape.txt")));
    }

    [Fact]
    public async Task Register_records_a_file_the_plugin_wrote()
    {
        var writer = new ArtifactWriter(root, null);
        File.WriteAllText(Path.Combine(root, "made.txt"), "made");
        var reference = await writer.RegisterAsync("made", "made.txt", "text/plain");
        Assert.Equal("made.txt", reference.Path);
        Assert.Equal(4, reference.Bytes);
    }

    [Fact]
    public async Task Register_refuses_a_reparse_point()
    {
        if (!OperatingSystem.IsWindows())
        {
            return; // Reparse points are Windows only.
        }

        var path = Path.Combine(root, "placeholder.txt");
        File.WriteAllBytes(path, []);
        try
        {
            ReparsePoint.Set(path);
            var writer = new ArtifactWriter(root, null);
            var refused = await Assert.ThrowsAsync<FileNotFoundException>(() => writer.RegisterAsync("x", "placeholder.txt"));
            Assert.Contains("placeholder.txt is not a regular file", refused.Message, StringComparison.Ordinal);
            Assert.Empty(writer.Written);
        }
        finally
        {
            File.Delete(path);
        }
    }

    [Fact]
    public async Task Dry_run_reaches_the_handler()
    {
        var dryRun = false;
        var app = App(echo: context =>
        {
            dryRun = context.DryRun;
            return Task.FromResult(CommandResult.Success("Done."));
        });
        Assert.Equal(0, await app.RunAsync(["echo", "--dry-run", "--input", Write("in.json", "{}")]));
        Assert.True(dryRun);
    }

    [Fact]
    public async Task Package_builder_lists_every_file_sorted_with_hashes()
    {
        var directory = Path.Combine(root, "pkg");
        foreach (var file in Directory.EnumerateFiles(FixturePackage.BuildOutput, "*", SearchOption.AllDirectories))
        {
            var target = Path.Combine(directory, Path.GetRelativePath(FixturePackage.BuildOutput, file));
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(file, target);
        }

        var descriptor = await PackageBuilder.WriteDescriptorAsync(directory);
        var paths = descriptor.Files.Select(f => f.Path).ToList();
        Assert.Equal(paths.Order(StringComparer.Ordinal), paths);
        Assert.Contains("schemas/any.schema.json", paths);
        Assert.DoesNotContain(PackageDescriptor.FileName, paths);
        var text = File.ReadAllText(Path.Combine(directory, PackageDescriptor.FileName));
        Assert.DoesNotContain("\r", text, StringComparison.Ordinal);
        Assert.EndsWith("}\n", text, StringComparison.Ordinal);
        Assert.True(ContractSchemas.Validate(ContractSchema.PackageDescriptor, FixturePackage.Json(text)).IsValid);
    }

    private PluginApp App(Func<CommandContext, Task<CommandResult>>? echo = null, Func<string, string?>? environment = null)
    {
        var app = new PluginApp(ManifestJson)
        {
            Output = output,
            Error = error,
            Environment = environment ?? (name => name == PluginEnvironment.OutputVariable ? Path.Combine(root, "out") : null),
        };
        app.Command("echo", echo ?? (context => Task.FromResult(CommandResult.Success("Echoed.", context.Input))));
        foreach (var command in app.Manifest.Commands.Where(c => c.Id != "echo"))
        {
            app.Command(command.Id, _ => Task.FromResult(CommandResult.Success("Stub.")));
        }

        return app;
    }

    private JsonElement AssertEnvelope()
    {
        var text = output.ToString();
        Assert.EndsWith("\n", text, StringComparison.Ordinal);
        Assert.Single(text.Split('\n', StringSplitOptions.RemoveEmptyEntries));
        var envelope = FixturePackage.Json(text);
        var result = ContractSchemas.Validate(ContractSchema.ResultEnvelope, envelope);
        Assert.True(result.IsValid, string.Join("; ", result.Errors));
        return envelope;
    }

    private string Write(string name, string content)
    {
        var path = Path.Combine(root, name);
        File.WriteAllText(path, content);
        return path;
    }
}
