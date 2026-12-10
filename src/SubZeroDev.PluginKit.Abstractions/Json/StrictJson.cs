using System.Text.Json;

namespace SubZeroDev.PluginKit.Json;

/// <summary>
/// JSON parsing as the contract requires it: RFC 8259 only (no comments, no trailing commas) and a
/// duplicate member name refused, since two readers could otherwise see two different documents.
/// </summary>
public static class StrictJson
{
    public static JsonDocumentOptions Options { get; } = new()
    {
        AllowTrailingCommas = false,
        CommentHandling = JsonCommentHandling.Disallow,
        AllowDuplicateProperties = false,
        MaxDepth = 128,
    };

    public static JsonDocument Parse(ReadOnlyMemory<byte> utf8) => JsonDocument.Parse(utf8, Options);

    public static JsonDocument Parse(string json) => JsonDocument.Parse(json, Options);

    public static JsonDocument Parse(Stream stream) => JsonDocument.Parse(stream, Options);

    public static bool TryParse(ReadOnlyMemory<byte> utf8, out JsonDocument? document)
    {
        try
        {
            document = Parse(utf8);
            return true;
        }
        catch (JsonException)
        {
            document = null;
            return false;
        }
    }
}
