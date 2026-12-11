using System.Runtime.InteropServices;

namespace SubZeroDev.PluginKit.JobHelper;

/// <summary>The Win32 calls the helper makes: the host's process, the Job Object, the start and the wait.</summary>
internal static unsafe partial class Native
{
    public const uint Synchronize = 0x0010_0000;

    private const int ExtendedLimitInformation = 9;
    private const uint KillOnJobClose = 0x2000;
    private const uint ExtendedStartupInfoPresent = 0x0008_0000;
    private const uint CreateUnicodeEnvironment = 0x0000_0400;
    private const uint CreateNoWindow = 0x0800_0000;
    private const int UseStdHandles = 0x0000_0100;
    private const uint HandleFlagInherit = 0x1;
    private const nuint AttributeHandleList = 0x0002_0002;
    private const nuint AttributeJobList = 0x0002_000D;
    private const uint Infinite = 0xFFFF_FFFF;

    public static int LastError => Marshal.GetLastPInvokeError();

    /// <summary>Creates a Job Object that kills its members when its last handle closes. The handle is not inheritable.</summary>
    public static IntPtr CreateKillOnCloseJob(out int error)
    {
        var job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        if (job == IntPtr.Zero)
        {
            error = LastError;
            return IntPtr.Zero;
        }

        var info = new ExtendedLimit { BasicLimitInformation = new BasicLimit { LimitFlags = KillOnJobClose } };
        if (!SetInformationJobObject(job, ExtendedLimitInformation, &info, (uint)sizeof(ExtendedLimit)))
        {
            error = LastError;
            _ = CloseHandle(job);
            return IntPtr.Zero;
        }

        error = 0;
        return job;
    }

    /// <summary>Ends every process in the job and closes the helper's handle, the only one.</summary>
    public static void EndJob(IntPtr job)
    {
        _ = TerminateJobObject(job, 1);
        _ = CloseHandle(job);
    }

    /// <summary>
    /// Starts the plugin with the job in its attribute list, so it is created inside the job and never runs,
    /// or waits suspended, outside it. It inherits the helper's standard handles and nothing else, and its
    /// environment is <paramref name="environmentBlock"/>, not the helper's.
    /// </summary>
    public static IntPtr StartInJob(IntPtr job, string commandLine, string workingDirectory, string environmentBlock, out int processId, out int error)
    {
        processId = 0;
        var handles = stackalloc IntPtr[3];
        var count = 0;
        foreach (var which in (ReadOnlySpan<int>)[-10, -11, -12])
        {
            var handle = GetStdHandle(which);
            if (handle == IntPtr.Zero || handle == new IntPtr(-1) || Contains(handles, count, handle))
            {
                continue;
            }

            if (!SetHandleInformation(handle, HandleFlagInherit, HandleFlagInherit))
            {
                error = LastError;
                return IntPtr.Zero;
            }

            handles[count++] = handle;
        }

        nuint size = 0;
        _ = InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, &size);
        var list = Marshal.AllocHGlobal((nint)size);
        var initialized = false;
        try
        {
            if (!InitializeProcThreadAttributeList(list, 2, 0, &size))
            {
                error = LastError;
                return IntPtr.Zero;
            }

            initialized = true;
            var jobs = stackalloc IntPtr[1];
            jobs[0] = job;
            if (!UpdateProcThreadAttribute(list, 0, AttributeJobList, jobs, (nuint)sizeof(IntPtr), IntPtr.Zero, IntPtr.Zero)
                || (count > 0 && !UpdateProcThreadAttribute(list, 0, AttributeHandleList, handles, (nuint)(count * sizeof(IntPtr)), IntPtr.Zero, IntPtr.Zero)))
            {
                error = LastError;
                return IntPtr.Zero;
            }

            var startup = new StartupInfoEx();
            startup.StartupInfo.Size = sizeof(StartupInfoEx);
            startup.AttributeList = list;
            if (count > 0)
            {
                startup.StartupInfo.Flags = UseStdHandles;
                startup.StartupInfo.StdInput = GetStdHandle(-10);
                startup.StartupInfo.StdOutput = GetStdHandle(-11);
                startup.StartupInfo.StdError = GetStdHandle(-12);
            }

            // CreateProcessW may write to the command line, so it gets its own buffer.
            var line = new char[commandLine.Length + 1];
            commandLine.CopyTo(line);
            ProcessInformation information;
            fixed (char* linePointer = line)
            fixed (char* directory = workingDirectory)
            fixed (char* environment = environmentBlock)
            {
                if (!CreateProcessW(
                        null, linePointer, IntPtr.Zero, IntPtr.Zero, count > 0,
                        ExtendedStartupInfoPresent | CreateUnicodeEnvironment | CreateNoWindow,
                        (IntPtr)environment, directory, &startup, &information))
                {
                    error = LastError;
                    return IntPtr.Zero;
                }
            }

            _ = CloseHandle(information.Thread);
            processId = information.ProcessId;
            error = 0;
            return information.Process;
        }
        finally
        {
            if (initialized)
            {
                DeleteProcThreadAttributeList(list);
            }

            Marshal.FreeHGlobal(list);
        }
    }

    /// <summary>Waits for the first of two handles to be signalled and returns its index.</summary>
    public static uint WaitForFirst(IntPtr first, IntPtr second)
    {
        var handles = stackalloc IntPtr[2];
        handles[0] = first;
        handles[1] = second;
        return WaitForMultipleObjects(2, handles, false, Infinite);
    }

    public static uint ExitCode(IntPtr process) => GetExitCodeProcess(process, out var code) ? code : 1;

    private static bool Contains(IntPtr* handles, int count, IntPtr handle)
    {
        for (var index = 0; index < count; index++)
        {
            if (handles[index] == handle)
            {
                return true;
            }
        }

        return false;
    }

    [LibraryImport("kernel32.dll", SetLastError = true)]
    public static partial IntPtr OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint processId);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetInformationJobObject(IntPtr job, int infoClass, ExtendedLimit* info, uint length);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool TerminateJobObject(IntPtr job, uint exitCode);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool CloseHandle(IntPtr handle);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial IntPtr GetStdHandle(int which);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, nuint* size);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool UpdateProcThreadAttribute(IntPtr list, uint flags, nuint attribute, void* value, nuint size, IntPtr previous, IntPtr returnSize);

    [LibraryImport("kernel32.dll")]
    private static partial void DeleteProcThreadAttributeList(IntPtr list);

    [LibraryImport("kernel32.dll", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool CreateProcessW(
        string? application, char* commandLine, IntPtr processAttributes, IntPtr threadAttributes,
        [MarshalAs(UnmanagedType.Bool)] bool inheritHandles, uint flags, IntPtr environment, char* directory,
        StartupInfoEx* startup, ProcessInformation* information);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial uint WaitForMultipleObjects(uint count, IntPtr* handles, [MarshalAs(UnmanagedType.Bool)] bool waitAll, uint milliseconds);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimit
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimit
    {
        public BasicLimit BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved;
        public IntPtr Desktop;
        public IntPtr Title;
        public int X;
        public int Y;
        public int XSize;
        public int YSize;
        public int XCountChars;
        public int YCountChars;
        public int FillAttribute;
        public int Flags;
        public short ShowWindow;
        public short Reserved2Size;
        public IntPtr Reserved2;
        public IntPtr StdInput;
        public IntPtr StdOutput;
        public IntPtr StdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        public StartupInfo StartupInfo;
        public IntPtr AttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr Process;
        public IntPtr Thread;
        public int ProcessId;
        public int ThreadId;
    }
}
