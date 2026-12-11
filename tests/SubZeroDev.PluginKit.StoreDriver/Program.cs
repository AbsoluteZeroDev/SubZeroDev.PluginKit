using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using SubZeroDev.PluginKit.Hosting.Installation;
using SubZeroDev.PluginKit.Hosting.Lifecycle;
using SubZeroDev.PluginKit.Hosting.Packages;
using SubZeroDev.PluginKit.Hosting.Policy;
using SubZeroDev.PluginKit.Json;
using SubZeroDev.PluginKit.Model;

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
//   host-install <root> <work> <source> <runtime> <exe>
//                                        installs a package with PluginHost and the fixture host; prints
//                                        {"succeeded","reason","generation"} as JSON
//   host-invoke <root> <work> <runtime> <exe>
//                                        starts PluginHost on the store and invokes fixture.tools/echo with
//                                        {"a":1}; prints {"state","runtime","outcome","exitCode","envelope"} as JSON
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

    case "host-install":
    {
        var host = new PluginHost(FixtureHost.Options(root, args[2], args[4], args[5]));
        await using var disposeHost = host.ConfigureAwait(false);
        var installed = await host.InstallAsync(args[3]).ConfigureAwait(false);
        Console.WriteLine(JsonSerializer.Serialize(new { succeeded = installed.Succeeded, reason = installed.Reason, generation = installed.Generation }));
        return installed.Succeeded ? 0 : 6;
    }

    case "host-invoke":
    {
        var host = new PluginHost(FixtureHost.Options(root, args[2], args[3], args[4]));
        await using var disposeHost = host.ConfigureAwait(false);
        var inspection = await host.StartAsync().ConfigureAwait(false);
        var status = inspection.Plugins.Single(p => p.Id == FixtureHost.PluginId);
        using var input = JsonDocument.Parse("{\"a\":1}");
        var result = await host.InvokeAsync(FixtureHost.PluginId, "echo", input.RootElement).ConfigureAwait(false);
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            state = status.State.ToString(),
            runtime = status.Runtime,
            outcome = result.Outcome.ToString(),
            exitCode = result.ExitCode,
            envelope = result.EnvelopeJson,
        }));
        return 0;
    }

    default:
        Console.Error.WriteLine("usage: store-driver hold|try|contend|commit|die-before-link|legacy|commit-file|read|store|prune|host-install|host-invoke <root> ...");
        return 2;
}

static void WaitForRelease()
{
    string? line;
    while ((line = Console.ReadLine()) is not null && line.Trim() != "release")
    {
    }
}

// The fixture host the lifecycle tests use (tests/SubZeroDev.PluginKit.Tests/FixturePackage.cs), so a store
// one host installed can be started by the other.
internal static class FixtureHost
{
    public const string PluginId = "fixture.tools";

    private static readonly HostDescription Host = new()
    {
        HostId = "fixture",
        HostApi = "1.2.0",
        Points =
        [
            new ExtensionPoint { Id = "fixture.commands", Api = "1.0.0", Kinds = [ContributionKinds.Command] },
            new ExtensionPoint
            {
                Id = "fixture.labels",
                Api = "1.0.0",
                Kinds = [ContributionKinds.Data],
                DataSchema = JsonDocument.Parse("""
                    {"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","required":["labels"],
                     "properties":{"labels":{"type":"array","items":{"type":"string"}}}}
                    """).RootElement.Clone(),
            },
        ],
    };

    public static PluginHostOptions Options(string storeRoot, string workRoot, string runtime, string executable) => new()
    {
        Host = Host,
        Store = new PluginStore(storeRoot),
        WorkRoot = workRoot,
        PackagePolicy = new PackagePolicy { AllowDevelopment = true, SkipSignature = true },
        Policy = new GrantPolicy(new Dictionary<string, PluginGrant>
        {
            [PluginId] = new PluginGrant { AllowDevelopment = true },
        }),
        RuntimeExecutables = new Dictionary<string, string> { [runtime] = executable },
    };
}
