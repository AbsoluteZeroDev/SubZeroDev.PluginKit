using System.Globalization;
using System.Text;

namespace SubZeroDev.PluginKit.JobHelper;

/// <summary>
/// Reads a job spec, starts the plugin inside a kill-on-close Job Object, reports the start, and waits for
/// the plugin or the host process, whichever ends first. Writes nothing to its own standard handles: the
/// plugin inherits them.
/// </summary>
internal static class Program
{
    private const int HelperFailed = 1;

    private static int Main(string[] args)
    {
        string? statusPath = null;
        var job = IntPtr.Zero;
        try
        {
            if (args.Length != 1)
            {
                return HelperFailed;
            }

            var read = JobSpec.Read(args[0]);
            statusPath = read.StatusPath;
            if (read.Spec is not { } spec)
            {
                Report(statusPath, Failure("spec", 0));
                return HelperFailed;
            }

            var host = Native.OpenProcess(Native.Synchronize, false, spec.HostPid);
            if (host == IntPtr.Zero)
            {
                Report(statusPath, Failure("host", Native.LastError));
                return HelperFailed;
            }

            job = Native.CreateKillOnCloseJob(out var jobError);
            if (job == IntPtr.Zero)
            {
                Report(statusPath, Failure("job", jobError));
                return HelperFailed;
            }

            var process = Native.StartInJob(job, CommandLine.Build(spec.Argv), spec.WorkingDirectory, spec.EnvironmentBlock, out var processId, out var spawnError);
            if (process == IntPtr.Zero)
            {
                Report(statusPath, Failure("spawn", spawnError));
                return HelperFailed;
            }

            if (!Report(statusPath, $"{{\"statusVersion\":1,\"stage\":\"started\",\"pid\":{processId.ToString(CultureInfo.InvariantCulture)}}}"))
            {
                // Nobody can learn the plugin started: end it rather than leave it running unreported.
                return HelperFailed;
            }

            if (Native.WaitForFirst(process, host) == 0)
            {
                // The plugin exited. Closing the job ends anything it left running; its exit code is ours.
                var exitCode = Native.ExitCode(process);
                return unchecked((int)exitCode);
            }

            // The host process ended: nobody is waiting for the plugin any more.
            return HelperFailed;
        }
#pragma warning disable CA1031 // The helper must never print an unhandled exception to the plugin's stdio.
        catch (Exception)
#pragma warning restore CA1031
        {
            return HelperFailed;
        }
        finally
        {
            if (job != IntPtr.Zero)
            {
                Native.EndJob(job);
            }
        }
    }

    private static string Failure(string stage, int error) =>
        $"{{\"statusVersion\":1,\"stage\":\"{stage}\",\"error\":{error.ToString(CultureInfo.InvariantCulture)}}}";

    /// <summary>Writes the status to a temporary file renamed over the status path, so a reader sees all of it or none.</summary>
    private static bool Report(string? statusPath, string json)
    {
        if (statusPath is null)
        {
            return false;
        }

        var temporary = statusPath + ".tmp";
        try
        {
            File.WriteAllText(temporary, json, new UTF8Encoding(false));
            File.Move(temporary, statusPath, overwrite: true);
            return true;
        }
        catch (IOException)
        {
            return false;
        }
        catch (UnauthorizedAccessException)
        {
            return false;
        }
    }
}
