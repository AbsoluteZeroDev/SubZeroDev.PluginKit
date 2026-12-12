# Gives an empty file or directory a reparse point that no file system filter serves (a third-party tag), so
# tests can check that a host refuses every Windows reparse point and not only links and junctions. Needs no
# privilege. Writes the Win32 error code: 0 on success.
param([Parameter(Mandatory = $true)][string]$Path)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class PluginKitReparse {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(IntPtr handle, uint code, byte[] input, int inputLength, IntPtr output, int outputLength, out int returned, IntPtr overlapped);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  public static int Set(string path) {
    const uint GenericWrite = 0x40000000, OpenExisting = 3, OpenReparsePoint = 0x00200000, BackupSemantics = 0x02000000;
    const uint SetReparsePoint = 0x000900A4;
    IntPtr handle = CreateFileW(path, GenericWrite, 0, IntPtr.Zero, OpenExisting, OpenReparsePoint | BackupSemantics, IntPtr.Zero);
    if (handle == new IntPtr(-1)) return Marshal.GetLastWin32Error();
    // REPARSE_GUID_DATA_BUFFER: tag, data length, reserved, GUID, then the data.
    byte[] buffer = new byte[24 + 4];
    BitConverter.GetBytes((uint)0x00000077).CopyTo(buffer, 0);
    BitConverter.GetBytes((ushort)4).CopyTo(buffer, 4);
    new Guid("6f1c2b0e-0d6a-4a39-9b8e-6b0f6a5c2d11").ToByteArray().CopyTo(buffer, 8);
    int returned;
    bool ok = DeviceIoControl(handle, SetReparsePoint, buffer, buffer.Length, IntPtr.Zero, 0, out returned, IntPtr.Zero);
    int error = ok ? 0 : Marshal.GetLastWin32Error();
    CloseHandle(handle);
    return error;
  }
}
"@
[PluginKitReparse]::Set($Path)
