using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using SubZeroDev.PluginKit.Hosting.Installation;
using SubZeroDev.PluginKit.Hosting.Packages;
using SubZeroDev.PluginKit.Json;

// Run as `dotnet SubZeroDev.PluginKit.StoreDriver.dll <command> ...`. Usage, one line of output per step:
//   hold <root>                          takes the lock, prints "held <pid> <token>", releases on a "release" line or EOF
//   try <root> <budgetMs>                prints "held" (and releases) or "busy"
//   contend <root> <iterations> <probe>  takes the lock that many times, creating <probe> exclusively while it
//                                        holds it; prints "done <violations>"
//   commit <root> <generation> <hostId>  commits an empty lock; prints "committed" or "conflict"
//   die-before-link <root>               dies after writing its temporary owner file, before moving it into place
//   legacy <root>                        holds .store.lock as a host before the owner file did; releases as hold does
//   commit-file <root> <lockJson>        commits the lock in the file <lockJson>; prints "committed" or "conflict"
//   read <root>                          prints the committed lock as compact JSON, or "none"
//   store <root> <source>                stores a package (signature skipped) without committing; prints
//                                        "stored <lockPath>" or "refused <outcome>"
//   prune <root>                         prunes the store; prints "pruned <count>"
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

    case "commit-file":
        try
        {
            using (var document = StrictJson.Parse(File.ReadAllBytes(args[2])))
            {
                new PluginStore(root).CommitLock(ContractJson.Deserialize<PluginLock>(document.RootElement));
            }

            Console.WriteLine("committed");
            return 0;
        }
        catch (LockConflictException)
        {
            Console.WriteLine("conflict");
            return 4;
        }

    case "read":
        var current = new PluginStore(root).ReadLock();
        Console.WriteLine(current is null ? "none" : JsonSerializer.Serialize(current, ContractJson.Options));
        return 0;

    case "store":
        var stored = await new PluginStore(root).StoreAsync(args[2], new PackagePolicy { AllowDevelopment = true, SkipSignature = true }).ConfigureAwait(false);
        Console.WriteLine(stored.Verification.IsAccepted ? $"stored {stored.LockPath}" : $"refused {stored.Verification.Outcome}");
        return stored.Verification.IsAccepted ? 0 : 5;

    case "prune":
        Console.WriteLine($"pruned {new PluginStore(root).Prune()}");
        return 0;

    default:
        Console.Error.WriteLine("usage: store-driver hold|try|contend|commit|die-before-link|legacy|commit-file|read|store|prune <root> ...");
        return 2;
}

static void WaitForRelease()
{
    string? line;
    while ((line = Console.ReadLine()) is not null && line.Trim() != "release")
    {
    }
}
