using SubZeroDev.PluginKit.Authoring;

string[] stopWords = ["a", "an", "and", "the"];

var app = PluginApp.FromManifestFile()
    .Command("count", context =>
    {
        var text = context.Input.GetProperty("text").GetString()!;
        var words = text
            .Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)
            .Count(word => !stopWords.Contains(word.ToLowerInvariant()));
        var lines = text.Length == 0 ? 0 : text.TrimEnd('\n').Split('\n').Length;
        context.Log.Info($"counted {words} words");
        return Task.FromResult(CommandResult.Success($"{words} words on {lines} lines.", new { words, lines }));
    });

return await app.RunAsync(args);
