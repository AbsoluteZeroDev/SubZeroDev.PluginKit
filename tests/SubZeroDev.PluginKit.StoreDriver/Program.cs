using System.Diagnostics;
using System.Globalization;
using SubZeroDev.PluginKit.Hosting.Installation;

// Run as `dotnet SubZeroDev.PluginKit.StoreDriver.dll <command> ...`. Usage, one line of output per step:
//   hold <root>                          takes the lock, prints "held <pid> <token>", releases on a "release" line or EOF
//   try <root> <budgetMs>                prints "held" (and releases) or "busy"
//   contend <root> <iterations> <probe>  takes the lock that many times, creating <probe> exclusively while it
//                                        holds it; prints "done <violations>"
//   commit <root> <generation> <hostId>  commits an empty lock; prints "committed" or "conflict"
//   die-before-link <root>               dies after writing its temporary owner file, before moving it into place
//   legacy <root>                        holds .store.lock as a host before the owner file did; releases as hold does
var command = args.Length > 1 ? args[0] : "";
var root = args.Length > 1 ? args[1] : "";
switch (command)
{
    case "hold":
        using (var held = StoreLock.Acquire(root))
        {
            Console.WriteLine($"held {held.Owner.Pid} {held.Owner.Token}");
            WaitForRelease();
        }

        Console.WriteLine("released");
        return 0;

    case "try":
        try
        {
            using var held = StoreLock.Acquire(root, TimeSpan.FromMilliseconds(int.Parse(args[2], CultureInfo.InvariantCulture)));
            Console.WriteLine("held");
            return 0;
        }
        catch (IOException e)
        {
            Console.WriteLine($"busy {e.Message}");
            return 3;
        }

    case "contend":
        var iterations = int.Parse(args[2], CultureInfo.InvariantCulture);
        var probe = args[3];
        var violations = 0;
        for (var i = 0; i < iterations; i++)
        {
            using var held = StoreLock.Acquire(root);
            try
            {
                using (new FileStream(probe, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                }

                Thread.Sleep(Random.Shared.Next(0, 4));
                File.Delete(probe);
            }
            catch (IOException)
            {
                violations++;
            }
        }

        Console.WriteLine($"done {violations}");
        return 0;

    case "commit":
        try
        {
            new PluginStore(root).CommitLock(new PluginLock
            {
                Generation = long.Parse(args[2], CultureInfo.InvariantCulture),
                HostId = args[3],
            });
            Console.WriteLine("committed");
            return 0;
        }
        catch (LockConflictException)
        {
            Console.WriteLine("conflict");
            return 4;
        }

    case "die-before-link":
        StoreLock.Acquire(root, beforeLink: _ =>
        {
            Console.WriteLine("linking");
            Process.GetCurrentProcess().Kill();
            Thread.Sleep(Timeout.Infinite);
        });
        return 1;

    case "legacy":
        using (new FileStream(Path.Combine(root, ".store.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None))
        {
            Console.WriteLine("held");
            WaitForRelease();
        }

        Console.WriteLine("released");
        return 0;

    default:
        Console.Error.WriteLine("usage: store-driver hold|try|contend|commit|die-before-link|legacy <root> ...");
        return 2;
}

static void WaitForRelease()
{
    string? line;
    while ((line = Console.ReadLine()) is not null && line.Trim() != "release")
    {
    }
}
