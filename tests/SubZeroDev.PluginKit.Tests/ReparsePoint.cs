using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace SubZeroDev.PluginKit.Tests;

// Gives an empty file or directory a reparse point that no file system filter serves (a third-party tag), so tests
// can check that code refuses every Windows reparse point and not only links and junctions. Needs no privilege.
// The Node tests do the same through node/test/fixtures/set-reparse-point.ps1.
internal static class ReparsePoint
{
    private const uint GenericWrite = 0x40000000;
    private const uint OpenExisting = 3;
    private const uint OpenReparsePoint = 0x00200000;
    private const uint BackupSemantics = 0x02000000;
    private const uint SetReparsePoint = 0x000900A4;

    public static void Set(string path)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("reparse points are Windows only");
        }

        using var handle = CreateFileW(path, GenericWrite, 0, IntPtr.Zero, OpenExisting, OpenReparsePoint | BackupSemantics, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            throw new IOException($"cannot open {path}: Win32 error {Marshal.GetLastPInvokeError()}");
        }

        // REPARSE_GUID_DATA_BUFFER: tag, data length, reserved, GUID, then the data.
        var buffer = new byte[24 + 4];
        BitConverter.GetBytes(0x00000077u).CopyTo(buffer, 0);
        BitConverter.GetBytes((ushort)4).CopyTo(buffer, 4);
        new Guid("6f1c2b0e-0d6a-4a39-9b8e-6b0f6a5c2d11").ToByteArray().CopyTo(buffer, 8);
        if (!DeviceIoControl(handle, SetReparsePoint, buffer, buffer.Length, IntPtr.Zero, 0, out _, IntPtr.Zero))
        {
            throw new IOException($"cannot set a reparse point on {path}: Win32 error {Marshal.GetLastPInvokeError()}");
        }
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeviceIoControl(SafeFileHandle handle, uint code, byte[] input, int inputLength, IntPtr output, int outputLength, out int returned, IntPtr overlapped);
}
