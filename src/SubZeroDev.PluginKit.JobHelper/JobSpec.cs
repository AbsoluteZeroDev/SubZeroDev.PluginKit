using System.Globalization;
using System.Text;
using System.Text.Json;

namespace SubZeroDev.PluginKit.JobHelper;

/// <summary>The job spec: <c>{"specVersion":1,"hostPid":N,"argv":[…],"cwd":"…","status":"…"}</c>.</summary>
internal sealed record JobSpec(uint HostPid, IReadOnlyList<string> Argv, string WorkingDirectory)
{
    public readonly record struct ReadResult(JobSpec? Spec, string? StatusPath);

    /// <summary>Reads the spec. The status path is returned whenever it can be read, so a bad spec can still be reported.</summary>
    public static ReadResult Read(string path)
    {
        if (!Path.IsPathFullyQualified(path))
        {
            return default;
        }

        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(File.ReadAllBytes(path));
        }
        catch (JsonException)
        {
            return default;
        }
        catch (IOException)
        {
            return default;
        }
        catch (UnauthorizedAccessException)
        {
            return default;
        }

        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return default;
            }

            var status = Text(root, "status");
            if (status is null || !Path.IsPathFullyQualified(status))
            {
                return default;
            }

            var version = root.TryGetProperty("specVersion", out var versionElement)
                && versionElement.ValueKind == JsonValueKind.Number
                && versionElement.TryGetInt32(out var number) ? number : 0;
            var hostPid = root.TryGetProperty("hostPid", out var hostElement)
                && hostElement.ValueKind == JsonValueKind.Number
                && hostElement.TryGetUInt32(out var pid) ? pid : 0;
            var cwd = Text(root, "cwd");
            var argv = Arguments(root);
            if (version != 1 || hostPid == 0 || cwd is null || !Path.IsPathFullyQualified(cwd) || argv is null)
            {
                return new ReadResult(null, status);
            }

            return new ReadResult(new JobSpec(hostPid, argv, cwd), status);
        }
    }

    private static List<string>? Arguments(JsonElement root)
    {
        if (!root.TryGetProperty("argv", out var element) || element.ValueKind != JsonValueKind.Array || element.GetArrayLength() == 0)
        {
            return null;
        }

        var argv = new List<string>();
        foreach (var item in element.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String)
            {
                return null;
            }

            var argument = Unescape(item.GetRawText());
            if (argument is null || argument.Contains('\0', StringComparison.Ordinal))
            {
                return null;
            }

            argv.Add(argument);
        }

        // argv[0] is the executable: an absolute path, with no quote to end the quoted program name early.
        return Path.IsPathFullyQualified(argv[0]) && !argv[0].Contains('"', StringComparison.Ordinal) ? argv : null;
    }

    private static string? Text(JsonElement root, string name) =>
        root.TryGetProperty(name, out var element) && element.ValueKind == JsonValueKind.String
            ? Unescape(element.GetRawText())
            : null;

    /// <summary>
    /// Decodes a JSON string token from its raw text. <see cref="JsonElement.GetString"/> refuses a lone
    /// surrogate escape; the contract passes one through as the UTF-16 unit it is.
    /// </summary>
    internal static string? Unescape(string raw)
    {
        if (raw.Length < 2 || raw[0] != '"' || raw[^1] != '"')
        {
            return null;
        }

        var text = new StringBuilder(raw.Length);
        for (var index = 1; index < raw.Length - 1; index++)
        {
            var character = raw[index];
            if (character != '\\')
            {
                text.Append(character);
                continue;
            }

            index++;
            switch (raw[index])
            {
                case '"': text.Append('"'); break;
                case '\\': text.Append('\\'); break;
                case '/': text.Append('/'); break;
                case 'b': text.Append('\b'); break;
                case 'f': text.Append('\f'); break;
                case 'n': text.Append('\n'); break;
                case 'r': text.Append('\r'); break;
                case 't': text.Append('\t'); break;
                case 'u':
                    if (index + 4 >= raw.Length - 1 || !ushort.TryParse(raw.AsSpan(index + 1, 4), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var unit))
                    {
                        return null;
                    }

                    text.Append((char)unit);
                    index += 4;
                    break;
                default:
                    return null;
            }
        }

        return text.ToString();
    }
}
