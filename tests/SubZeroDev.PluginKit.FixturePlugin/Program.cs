using System.Text.Json;
using SubZeroDev.PluginKit.Authoring;

var app = PluginApp.FromManifestFile()
    .Command("echo", context => Task.FromResult(CommandResult.Success("Echoed the input.", context.Input)))
    .Command("fail", _ => Task.FromResult(CommandResult.Failure("fixture_failed", "The fixture failed on purpose.")))
    .Command("partial", _ => Task.FromResult(CommandResult.Partial("Half done.", [new SubZeroDev.PluginKit.Model.Diagnostic { Code = "half_missing", Message = "One half is missing." }])))
    .Command("slow", async context =>
    {
        await Task.Delay(Timeout.Infinite, context.CancellationToken);
        return CommandResult.Success("Unreachable.");
    })
    .Command("crash", _ => throw new InvalidOperationException("the fixture crashed on purpose"))
    .Command("noisy", _ =>
    {
        Console.Out.Write("not json\n");
        return Task.FromResult(CommandResult.Success("Noisy."));
    })
    .Command("secret", context => Task.FromResult(CommandResult.Success(
        "Checked the secret.",
        CommandResult.ToData(new { present = context.GetSecret("token") is { Length: > 0 } }))))
    .Command("report", async context =>
    {
        var title = context.Input.GetProperty("title").GetString()!;
        if (!context.DryRun)
        {
            await context.Artifacts.WriteTextAsync("report", "report.txt", $"# {title}\nok\n", cancellationToken: context.CancellationToken);
        }

        context.Log.Info($"wrote report {title}");
        return CommandResult.Success("Wrote the report.", JsonSerializer.SerializeToElement(new { lines = context.DryRun ? 0 : 2 }));
    });

return await app.RunAsync(args);
