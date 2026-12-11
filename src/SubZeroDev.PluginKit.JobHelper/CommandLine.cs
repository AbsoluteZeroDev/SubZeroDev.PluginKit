using System.Text;

namespace SubZeroDev.PluginKit.JobHelper;

/// <summary>
/// Builds a Windows command line that both <c>CommandLineToArgvW</c> and the Microsoft C runtime parse back
/// to the argument vector it came from.
/// </summary>
internal static class CommandLine
{
    public static string Build(IReadOnlyList<string> argv)
    {
        var line = new StringBuilder();

        // The program name is parsed without escapes: quoted to the next quote, else to the first space or
        // tab. The spec refuses a quote in it, so quoting it is always enough.
        var program = argv[0];
        if (program.Length == 0 || program.AsSpan().IndexOfAny(' ', '\t') >= 0)
        {
            line.Append('"').Append(program).Append('"');
        }
        else
        {
            line.Append(program);
        }

        for (var index = 1; index < argv.Count; index++)
        {
            line.Append(' ');
            Append(line, argv[index]);
        }

        return line.ToString();
    }

    private static void Append(StringBuilder line, string argument)
    {
        if (argument.Length > 0 && argument.AsSpan().IndexOfAny(" \t\n\v\"") < 0)
        {
            line.Append(argument);
            return;
        }

        line.Append('"');
        var backslashes = 0;
        foreach (var character in argument)
        {
            if (character == '\\')
            {
                backslashes++;
                continue;
            }

            if (character == '"')
            {
                // Each backslash before a quote is doubled, and the quote itself escaped.
                line.Append('\\', (backslashes * 2) + 1);
            }
            else
            {
                line.Append('\\', backslashes);
            }

            backslashes = 0;
            line.Append(character);
        }

        // Backslashes before the closing quote are doubled so they do not escape it.
        line.Append('\\', backslashes * 2);
        line.Append('"');
    }
}
