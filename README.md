# SubZeroDev.PluginKit

Reusable .NET packages for hosts and authors of [SubZeroDev PluginContract](https://github.com/The-Running-Dev/SubZeroDev.PluginContract)
app-extension plugins. The contract decides; these packages implement it once so every host and plugin
does not have to.

| Package | For | What it holds |
| --- | --- | --- |
| `SubZeroDev.PluginKit.Abstractions` | hosts and authors | Contract model, strict JSON, canonical JSON, the contract's JSON Schemas, the shared SemVer and range implementation |
| `SubZeroDev.PluginKit.Hosting` | hosts | Passive discovery, package verification, resolution, policy, immutable installs with an atomic lock, process invocation, the `PluginHost` lifecycle |
| `SubZeroDev.PluginKit.Authoring` | plugin authors | The required CLI surface (`PluginApp`), artifacts, logging, and `PackageBuilder` |

The packages carry no host-specific types and no UI framework. They target `net10.0`.

## Hosting

```csharp
await using var host = new PluginHost(new PluginHostOptions
{
    Host = new HostDescription
    {
        HostId = "sample",
        HostApi = "1.0.0",
        Points = [new ExtensionPoint { Id = "sample.report", Api = "1.0.0", Kinds = [ContributionKinds.Command] }],
    },
    Store = new PluginStore(storeRoot),
    WorkRoot = workRoot,
    Policy = new GrantPolicy(grants), // the default denies everything
    RuntimeExecutables = new Dictionary<string, string> { ["dotnet"] = dotnetPath },
});

await host.InstallAsync(packageDirectory);          // verify, store immutably, commit a new lock generation
var inspection = await host.StartAsync();            // Discover → Validate → Resolve → Activate
var result = await host.InvokeAsync("sample.report-tools", "summary", input);
await host.DeactivateAsync();
```

The lifecycle is Discover, Validate, Resolve, Activate, Invoke, Deactivate and Inspect.

- **Discovery is passive.** Nothing in a package runs until it is invoked, and only after its bytes were
  checked against the descriptor, its identity against the lock, and its grants against the host policy.
- **Installs are immutable.** Each package version lives in a content-addressed read-only directory; the
  active set is a lock file replaced atomically with a generation number, so a crash leaves the previous
  set intact.
- **Invocation is a process boundary.** Argument vectors are built without a shell, secrets travel only by
  environment variable, stdout must hold exactly one schema-valid envelope, and timeouts and cancellation
  map to exit codes 124 and 130.
- **A store can be shared.** Hosts in several processes, .NET and Node alike, may use one store at once:
  each takes the store lock, an owner file naming its process, before it writes, and breaks a lock left by a
  process on the same machine that has died. A host built on PluginKit 0.2.0 or earlier takes only the old
  `.store.lock` file, which does not exclude newer hosts on Linux or macOS, so it must not share a store
  with a newer host.

## Authoring

```csharp
var app = PluginApp.FromManifestFile()
    .Command("summarize", async context =>
    {
        var report = context.GetInput<Report>();
        await context.Artifacts.WriteTextAsync("summary", "summary.md", Summarize(report));
        return CommandResult.Success("Summarized the report.", new { lines = report.Lines.Count });
    });

return await app.RunAsync(args);
```

`PluginApp` provides `manifest`, `validate`, `--help` and `--version`, parses the contract's options,
keeps stdout machine-only, logs JSON lines to stderr, and maps results to the contract's exit codes.
`PackageBuilder.WriteDescriptorAsync` writes `plugin-package.json` for a package directory.

## Node

`node/` holds `@subzerodevelopment/plugin-kit`, the Node counterpart for plugin authors and hosts. ESM, TypeScript
declarations, Node 22 or later, one runtime dependency (Ajv). It is on npm, released by the same tag as the
.NET packages; the design is in [design/10-design.md](design/10-design.md).

```js
import { PluginVersion, VersionRange, parseStrictJson, canonicalSha256Hex, validateContract } from '@subzerodevelopment/plugin-kit';

VersionRange.parse('>=1.0.0 <2.0.0').isSatisfiedBy(PluginVersion.parse('1.4.2')); // true
const manifest = parseStrictJson(bytes); // duplicate member names refused
validateContract('plugin-manifest', manifest); // { valid, errors }
canonicalSha256Hex(manifest); // RFC 8785, as the .NET packages hash it
```

A plugin is a manifest and a handler per command. `PluginApp` supplies the required CLI surface
(`manifest`, `validate`, `--help`, `--version`, the contract's options), one envelope on stdout in JSON
mode, JSON-line logs on stderr, and the contract's exit codes, 130 on SIGINT or SIGTERM:

```js
import { CommandResult, PluginApp } from '@subzerodevelopment/plugin-kit';

const app = PluginApp.fromManifestFile() // plugin.json beside the entry script
  .command('report', async (context) => {
    if (!context.dryRun) {
      await context.artifacts.writeText('report', 'report.txt', `# ${context.input.title}\n`);
    }
    return CommandResult.success('Wrote the report.', { lines: 1 });
  });

process.exitCode = await app.run(process.argv.slice(2));
```

Set `process.exitCode` rather than calling `process.exit`, so stdout drains first. Artifacts stay inside
the output directory and are replaced atomically; the envelope records each one's size and SHA-256.

`PackageBuilder.writeDescriptor` writes `plugin-package.json` for a package directory, with the same bytes
as the .NET builder:

```js
import { PackageBuilder, PackageModes } from '@subzerodevelopment/plugin-kit';

await PackageBuilder.writeDescriptor('dist/my-plugin', { mode: PackageModes.development });
```

The shared vectors in `tests/vectors/` run against both implementations, so they agree byte for byte.

A plugin ships its `node_modules` as npm installed it, scoped packages included:

```powershell
npm install @subzerodevelopment/plugin-kit
```

A package path may hold letters, digits and `. _ + - @`. `@` arrived in package descriptor schema 1.1.0, so
both builders write 1.1.0 when a path holds `@` and 1.0.0 otherwise. A host built on PluginKit 0.2.0 or
earlier knows only 1.0.0 and refuses a 1.1.0 package as `schema-invalid`.

`tests/SubZeroDev.PluginKit.NodeFixturePlugin` is a plugin laid out that way. The .NET `PluginHost` runs
the same lifecycle tests against it as against the .NET fixture, on Windows and Linux.

### Hosting from Node

The `./host` subpath holds the Node `PluginHost`. It has the same lifecycle, store, lock, policy and process
boundary as the .NET host, and both can share one store. The package root imports none of it.

```js
import { GrantPolicy, PluginHost, PluginStore } from '@subzerodevelopment/plugin-kit/host';

await using host = new PluginHost({
  host: { hostId: 'sample', hostApi: '1.0.0', points: [{ id: 'sample.report', api: '1.0.0', kinds: ['command'] }] },
  store: new PluginStore(storeRoot),
  workRoot,
  policy: new GrantPolicy(grants), // the default denies everything
  runtimeExecutables: { node: process.execPath, dotnet: dotnetPath },
});

await host.install(packageDirectory);
const inspection = await host.start();
const result = await host.invoke('sample.report-tools', 'summary', input);
```

Each method takes an optional `AbortSignal`, and `invoke` also takes `timeoutMs`. Where the Node host
differs from the .NET one, [design/20-contract.md](design/20-contract.md) records it.

#### The job helper on Windows

On Windows a plugin runs inside a kill-on-close Job Object, so a timeout, a cancel or a host exit ends the
plugin and everything it started. Node cannot create a Job Object, so the package ships a small helper,
`subzerodev-plugin-job.exe`, built with NativeAOT for x64 and arm64:

```text
node_modules/@subzerodevelopment/plugin-kit/dist/host/bin/win-x64/subzerodev-plugin-job.exe
node_modules/@subzerodevelopment/plugin-kit/dist/host/bin/win-arm64/subzerodev-plugin-job.exe
```

Nothing is compiled or downloaded on install. On Linux and macOS no helper is used: the plugin runs in its
own process group.

The helper is not signed. Endpoint protection may block or quarantine it, and then every invocation ends as
`StartFailed` with a message about the job helper. To allow it:

- **Microsoft Defender:** add an exclusion for the helper's file, or for its folder.
- **AppLocker or App Control (WDAC):** allow the helper by path, or by file hash. A hash rule must be
  renewed with each kit version.
- **Another product:** allow `subzerodev-plugin-job.exe` by path or by hash, as that product does.

To run the helper from a folder your policy already allows, copy it there and pass that path to an invoker
of your own. A host given an invoker does not pass its `runtimeExecutables` to it, so give the invoker
the same map:

```js
import { ProcessPluginInvoker } from '@subzerodevelopment/plugin-kit/host';

const invoker = new ProcessPluginInvoker({
  runtimeExecutables: options.runtimeExecutables,
  jobHelperPath: 'C:\\Program Files\\MyHost\\subzerodev-plugin-job.exe',
});
await using host = new PluginHost({ ...options, invoker });
```

## Samples

`samples/` holds a second host (`SampleHost`, a notes app) and a plugin for it (`SamplePlugin`, a word
counter). They reference the PluginKit **packages**, not the source projects, so they prove a host can use
the packages unchanged. The host runs the lifecycle end to end and exits non-zero if any step departs from
the contract.

```powershell
dotnet pack SubZeroDev.PluginKit.slnx -c Release -o artifacts/packages
dotnet run --project samples/SampleHost -c Release
```

## Building

```powershell
git clone --recurse-submodules https://github.com/AbsoluteZeroDev/SubZeroDev.PluginKit
npm --prefix node ci
npm --prefix node run build
npm --prefix node test
dotnet test SubZeroDev.PluginKit.slnx
```

Build the Node package before `dotnet test`: the lifecycle tests run the Node fixture plugin, which loads it.

On Windows the Node host tests need the job helper: `npm --prefix node run build:helper` (add `-- --jit`
where the MSVC linker is missing). `npm --prefix node run check:installed` packs the package, installs the
tarball into an empty project and runs a plugin from there.

The `contract` submodule pins the PluginContract commit whose schemas and conformance corpora the tests run.

## Licence

MIT. See [LICENSE](LICENSE).
