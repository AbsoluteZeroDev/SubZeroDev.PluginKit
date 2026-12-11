using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

namespace SubZeroDev.PluginKit.ArgvEcho;

/// <summary>
/// Prints <c>{"crt":[…],"shell32":[…]}</c>: each argument after the program name as its UTF-16 code units in
/// hex, so the comparison is exact whatever the text holds. <c>shell32</c> is null off Windows.
/// </summary>
internal static partial class Program
{
    private static void Main(string[] args)
    {
        var shell32 = OperatingSystem.IsWindows() ? Shell32Arguments() : null;
        var output = new StringBuilder("{\"crt\":");
        Append(output, args);
        output.Append(",\"shell32\":");
        if (shell32 is null)
        {
            output.Append("null");
        }
        else
        {
            Append(output, shell32);
        }

        output.Append('}');
        Console.Out.Write(output.ToString());
    }

    private static void Append(StringBuilder output, IEnumerable<string> arguments)
    {
        output.Append('[');
        var first = true;
        foreach (var argument in arguments)
        {
            output.Append(first ? "\"" : ",\"");
            first = false;
            output.AppendJoin(' ', argument.Select(unit => ((int)unit).ToString("x4", CultureInfo.InvariantCulture)));
            output.Append('"');
        }

        output.Append(']');
    }

    private static unsafe string[] Shell32Arguments()
    {
        var list = CommandLineToArgvW(GetCommandLineW(), out var count);
        try
        {
            var arguments = new string[Math.Max(0, count - 1)];
            for (var index = 1; index < count; index++)
            {
                arguments[index - 1] = new string(list[index]);
            }

            return arguments;
        }
        finally
        {
            _ = LocalFree((IntPtr)list);
        }
    }

    [LibraryImport("kernel32.dll")]
    private static unsafe partial char* GetCommandLineW();

    [LibraryImport("shell32.dll", SetLastError = true)]
    private static unsafe partial char** CommandLineToArgvW(char* commandLine, out int count);

    [LibraryImport("kernel32.dll")]
    private static partial IntPtr LocalFree(IntPtr memory);
}
