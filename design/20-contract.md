# Contract — PluginKit

PluginKit implements SubZeroDev PluginContract. The contract itself is not restated here: `contract/` is a
submodule pinned to a PluginContract commit, and its schemas, specification and conformance corpora are
the contract of record. Never copy them into this repository.

## Gates

Every change passes, on Windows and Linux (`.github/workflows/ci.yml`):

| Gate | Command |
| --- | --- |
| .NET build | `dotnet build SubZeroDev.PluginKit.slnx` (warnings are errors) |
| .NET tests | `dotnet test SubZeroDev.PluginKit.slnx` |
| Node restore | `npm --prefix node ci` |
| Node build | `npm --prefix node run build` |
| Node tests | `npm --prefix node test` |

## Public surface

| Package | Language | Released by |
| --- | --- | --- |
| `SubZeroDev.PluginKit.Abstractions`, `.Hosting`, `.Authoring` | .NET | `.github/workflows/release.yml` on a `v*.*.*` tag, NuGet trusted publishing |
| `@subzerodevelopment/plugin-kit` | Node | the same workflow and tag, npm trusted publishing (0.1.0 was published by hand to create the package) |
