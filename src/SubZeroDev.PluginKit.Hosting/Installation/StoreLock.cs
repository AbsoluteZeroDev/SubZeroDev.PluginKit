using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using SubZeroDev.PluginKit.Json;

namespace SubZeroDev.PluginKit.Hosting.Installation;

/// <summary>The process that holds, or held, a store's lock, as its owner file records it.</summary>
internal sealed record StoreOwner(int Pid, string Host, string Token, string AcquiredAt)
{
    public override string ToString() => $"process {Pid} on {Host} since {AcquiredAt}";
}

/// <summary>
/// The store lock that .NET and Node hosts share. One attempt opens <c>.store.lock</c> without sharing (which
/// is all a host before the owner file took), then places <c>.store.owner</c> by linking a complete, flushed
/// temporary file into place without replacing (link(2) on Unix, a move on Windows). An owner on this host whose process is gone is broken under
/// <c>.store.owner.break</c>, which is placed and judged the same way; any other owner is never broken, and
/// the attempts end in an <see cref="IOException"/> once the budget runs out.
/// </summary>
internal sealed partial class StoreLock : IDisposable
{
    internal const string MutexFileName = ".store.lock";
    internal const string OwnerFileName = ".store.owner";
    internal const string BreakSuffix = ".break";
    internal static readonly TimeSpan DefaultBudget = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan RetryInterval = TimeSpan.FromMilliseconds(50);

    // Each level breaks the one below it, and is needed only when a breaker died while breaking.
    private const int MaxBreakDepth = 4;

    private readonly string ownerPath;
    private FileStream? mutex;

    private StoreLock(string ownerPath, FileStream mutex, StoreOwner owner)
    {
        this.ownerPath = ownerPath;
        this.mutex = mutex;
        Owner = owner;
    }

    /// <summary>The owner record this lock placed.</summary>
    public StoreOwner Owner { get; }

    /// <summary>This host as the owner file records it: the host name, and on Linux the pid namespace.</summary>
    internal static string ThisHost { get; } = HostIdentity();

    /// <summary>
    /// Takes the lock of the store at <paramref name="root"/>, retrying every 50 ms within
    /// <paramref name="budget"/> (10 seconds by default). <paramref name="beforeLink"/> is a test seam that
    /// runs after a temporary owner file is written and before it is moved into place.
    /// </summary>
    /// <exception cref="IOException">Another process held the lock for the whole budget.</exception>
    public static StoreLock Acquire(string root, TimeSpan? budget = null, Action<string>? beforeLink = null)
    {
        var limit = budget ?? DefaultBudget;
        var started = Stopwatch.GetTimestamp();
        var me = NewOwner();
        var ownerPath = Path.Combine(root, OwnerFileName);
        StoreOwner? seen = null;
        while (true)
        {
            var mutex = TryOpenMutex(Path.Combine(root, MutexFileName));
            if (mutex is not null)
            {
                var held = false;
                try
                {
                    if (TryPlace(ownerPath, me, beforeLink))
                    {
                        held = true;
                    }
                    else
                    {
                        var observed = Read(ownerPath, out _);
                        seen = observed ?? seen;
                        held = observed is not null && IsStale(observed) && TryBreak(ownerPath, observed, me, beforeLink, 0);
                    }

                    if (held)
                    {
                        return new StoreLock(ownerPath, mutex, me);
                    }
                }
                finally
                {
                    if (!held)
                    {
                        mutex.Dispose();
                    }
                }
            }
            else
            {
                // Only to name the holder in the exception; an owner is judged only while holding .store.lock.
                seen = Read(ownerPath, out _) ?? seen;
            }

            if (Stopwatch.GetElapsedTime(started) >= limit)
            {
                throw new IOException(seen is null
                    ? $"the plugin store is busy: {root}"
                    : $"the plugin store is busy: {root} is held by {seen}");
            }

            Thread.Sleep(RetryInterval);
        }
    }

    /// <summary>Whether a process with <paramref name="pid"/> is running on this machine.</summary>
    internal static bool IsRunning(int pid)
    {
        if (pid == Environment.ProcessId)
        {
            return true;
        }

        try
        {
            using var process = Process.GetProcessById(pid);
            try
            {
                return !process.HasExited;
            }
            catch (Exception e) when (e is Win32Exception or NotSupportedException)
            {
                // It exists but cannot be inspected: alive, so never broken.
                return true;
            }
        }
        catch (ArgumentException)
        {
            return false;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    /// <summary>A new random token: 32 lowercase hex characters.</summary>
    internal static string NewToken() => Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(16));

    /// <summary>
    /// Reads an owner or break file with read, write and delete sharing. Returns <see langword="null"/> when it
    /// is missing (<paramref name="exists"/> false) or when it is unreadable, not JSON, or of another
    /// version (<paramref name="exists"/> true): such a file is never stale.
    /// </summary>
    internal static StoreOwner? Read(string path, out bool exists)
    {
        byte[] bytes;
        try
        {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var buffer = new MemoryStream();
            stream.CopyTo(buffer);
            bytes = buffer.ToArray();
        }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException)
        {
            exists = false;
            return null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            // Being deleted (Windows) or locked: busy.
            exists = true;
            return null;
        }

        exists = true;
        return Parse(bytes);
    }

    /// <summary>The bytes of an owner file for <paramref name="owner"/>.</summary>
    internal static byte[] Serialize(StoreOwner owner)
    {
        using var buffer = new MemoryStream();
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteNumber("ownerVersion", 1);
            writer.WriteNumber("pid", owner.Pid);
            writer.WriteString("host", owner.Host);
            writer.WriteString("token", owner.Token);
            writer.WriteString("acquiredAt", owner.AcquiredAt);
            writer.WriteEndObject();
        }

        buffer.WriteByte((byte)'\n');
        return buffer.ToArray();
    }

    /// <summary>Releases the lock: deletes the owner file if it still holds this lock's token, then closes <c>.store.lock</c>.</summary>
    public void Dispose()
    {
        if (mutex is null)
        {
            return;
        }

        try
        {
            DeleteIfMine(ownerPath, Owner.Token, DefaultBudget);
        }
        finally
        {
            mutex.Dispose();
            mutex = null;
        }
    }

    // Processes that share a host name need not share a process table: WSL beside Windows, or containers. On
    // Linux the pid namespace joins the name, so an owner in another namespace is remote and never judged gone.
    private static string HostIdentity()
    {
        var name = Dns.GetHostName().ToLowerInvariant();
        if (!OperatingSystem.IsLinux())
        {
            return name;
        }

        try
        {
            var target = new FileInfo("/proc/self/ns/pid").LinkTarget;
            var digits = target is not null && target.StartsWith("pid:[", StringComparison.Ordinal) && target.EndsWith(']')
                ? target[5..^1]
                : string.Empty;
            return digits.Length > 0 && digits.All(char.IsAsciiDigit) ? $"{name}+{digits}" : name;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return name;
        }
    }

    private static StoreOwner NewOwner() => new(
        Environment.ProcessId,
        ThisHost,
        NewToken(),
        ContractJson.FormatTimestamp(DateTimeOffset.UtcNow));

    private static FileStream? TryOpenMutex(string path)
    {
        try
        {
            return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        }
        catch (IOException e) when (e is not DirectoryNotFoundException)
        {
            // Held by another host (a sharing violation on Windows, an advisory lock on POSIX).
            return null;
        }
        catch (UnauthorizedAccessException) when (OperatingSystem.IsWindows())
        {
            // Being deleted, as Node reports EPERM or EACCES: busy.
            return null;
        }
    }

    private static bool IsStale(StoreOwner owner) =>
        string.Equals(owner.Host, ThisHost, StringComparison.OrdinalIgnoreCase) && !IsRunning(owner.Pid);

    private static StoreOwner? Parse(byte[] bytes)
    {
        try
        {
            using var document = StrictJson.Parse(bytes);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("ownerVersion", out var version) || version.ValueKind != JsonValueKind.Number
                || !version.TryGetInt32(out var versionNumber) || versionNumber != 1
                || !root.TryGetProperty("pid", out var pid) || pid.ValueKind != JsonValueKind.Number
                || !pid.TryGetInt32(out var pidNumber) || pidNumber <= 0
                || !root.TryGetProperty("host", out var host) || host.ValueKind != JsonValueKind.String
                || !root.TryGetProperty("token", out var token) || token.ValueKind != JsonValueKind.String
                || !root.TryGetProperty("acquiredAt", out var acquiredAt) || acquiredAt.ValueKind != JsonValueKind.String)
            {
                return null;
            }

            var tokenText = token.GetString()!;
            return tokenText.Length == 32 && tokenText.All(char.IsAsciiHexDigitLower)
                ? new StoreOwner(pidNumber, host.GetString()!, tokenText, acquiredAt.GetString()!)
                : null;
        }
        catch (Exception e) when (e is JsonException or FormatException or InvalidOperationException or ArgumentException)
        {
            return null;
        }
    }

    // Writes and flushes a temporary file, then moves it to path without replacing: a hard link on POSIX,
    // a no-replace move on Windows. False when path exists or is being deleted.
    private static bool TryPlace(string path, StoreOwner owner, Action<string>? beforeLink)
    {
        var temporary = $"{path}.{owner.Token}.tmp";
        try
        {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
            {
                stream.Write(Serialize(owner));
                stream.Flush(flushToDisk: true);
            }

            beforeLink?.Invoke(temporary);
            return LinkWithoutReplacing(temporary, path);
        }
        finally
        {
            TryDelete(temporary);
        }
    }

    // Places source at destination unless destination exists. On Unix, File.Move without overwrite checks
    // for the destination and then renames, which replaces a file placed between the two; link(2) refuses.
    // False when the destination is taken or access is refused, as Node's fs.link reports busy.
    private static bool LinkWithoutReplacing(string source, string destination)
    {
        if (OperatingSystem.IsWindows())
        {
            try
            {
                File.Move(source, destination, overwrite: false);
                return true;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                return false;
            }
        }

        if (Link(source, destination) == 0)
        {
            return true;
        }

        var errno = Marshal.GetLastPInvokeError();
        return errno is PosixBusy.Exists or PosixBusy.NotPermitted or PosixBusy.AccessDenied or PosixBusy.Busy
            ? false
            : throw new IOException($"the store lock could not be placed at {destination}: {Marshal.GetPInvokeErrorMessage(errno)}");
    }

    // errno values that Linux and macOS share.
    private static class PosixBusy
    {
        public const int NotPermitted = 1;
        public const int AccessDenied = 13;
        public const int Busy = 16;
        public const int Exists = 17;
    }

    [LibraryImport("libc", EntryPoint = "link", SetLastError = true, StringMarshalling = StringMarshalling.Utf8)]
    private static partial int Link(string existing, string created);

    // Breaks target, judged stale as observed, while holding target's break file; then places this
    // process's record at target while it still holds the break file. True when the record was placed.
    private static bool TryBreak(string target, StoreOwner observed, StoreOwner me, Action<string>? beforeLink, int depth)
    {
        if (depth >= MaxBreakDepth)
        {
            return false;
        }

        var breakPath = target + BreakSuffix;
        if (!TryPlace(breakPath, me, beforeLink))
        {
            var breaker = Read(breakPath, out _);
            if (breaker is null || !IsStale(breaker) || !TryBreak(breakPath, breaker, me, beforeLink, depth + 1))
            {
                return false;
            }
        }

        try
        {
            var current = Read(target, out var exists);
            if (current is not null && string.Equals(current.Token, observed.Token, StringComparison.Ordinal))
            {
                try
                {
                    File.Delete(target);
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException)
                {
                    return false;
                }
            }
            else if (exists)
            {
                // Replaced or released and taken since it was judged: not ours to break.
                return false;
            }

            return TryPlace(target, me, beforeLink);
        }
        finally
        {
            // A break file left behind names this live process, so it is stale once this process ends and is
            // broken a level up. Failing here would leave a placed owner file held by nobody.
            try
            {
                DeleteIfMine(breakPath, me.Token, DefaultBudget);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
            }
        }
    }

    // Deletes path only while it still holds token, retrying a delete a reader blocks within budget.
    private static void DeleteIfMine(string path, string token, TimeSpan budget)
    {
        var started = Stopwatch.GetTimestamp();
        while (true)
        {
            var current = Read(path, out var exists);
            if (!exists || (current is not null && !string.Equals(current.Token, token, StringComparison.Ordinal)))
            {
                return;
            }

            if (current is not null)
            {
                try
                {
                    File.Delete(path);
                    return;
                }
                catch (Exception e) when ((e is IOException or UnauthorizedAccessException) && Stopwatch.GetElapsedTime(started) < budget)
                {
                }
            }
            else if (Stopwatch.GetElapsedTime(started) >= budget)
            {
                throw new IOException(string.Create(CultureInfo.InvariantCulture, $"the store lock could not be released: {path} stayed unreadable"));
            }

            Thread.Sleep(RetryInterval);
        }
    }

    private static void TryDelete(string path)
    {
        try
        {
            File.Delete(path);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
        }
    }

    // Retries an action that a reader without delete sharing (a host before the owner file) can block, within budget.
    internal static void Retry(Action action, TimeSpan? budget = null)
    {
        var limit = budget ?? DefaultBudget;
        var started = Stopwatch.GetTimestamp();
        while (true)
        {
            try
            {
                action();
                return;
            }
            catch (Exception e) when ((e is IOException or UnauthorizedAccessException) && Stopwatch.GetElapsedTime(started) < limit)
            {
                Thread.Sleep(RetryInterval);
            }
        }
    }
}
