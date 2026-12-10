# Working in PluginKit

**Read `AGENTS.shared.md` completely before this file.** It holds the rules every repository using the kit
shares, resolved from the `AGENTKIT_HOME` environment variable if set, else `.agent-kit` in the home
directory.

PluginKit implements SubZeroDev PluginContract for .NET hosts and plugin authors, with a Node package for
plugin authors under `node/`. The contract decides; this repository obeys it.

## The contract is pinned, not copied

`contract/` is a submodule pinned to a PluginContract commit. Schemas are embedded from it at build time
and the conformance tests read its corpora. Never copy a schema or fixture into this repository, and never
edit the submodule here: change the contract in its own repository, then move the pin in its own commit.

## Rules

- **No host types.** Nothing here may name a specific host, its UI framework, or its domain. A second host
  must be able to use the packages unchanged; `tests/SubZeroDev.PluginKit.FixturePlugin` and the sample host
  exist to prove it.
- **One range implementation per language.** Version parsing and range matching live only in
  `SubZeroDev.PluginKit.Versioning` and `node/src/versioning.ts`. Do not add a third.
- **Shared vectors hold the languages together.** `tests/vectors/` is read by both test suites. A behaviour
  the two must agree on gets a vector there, never a test on one side only.
- **Fail closed.** An unknown runtime type, contribution kind, schema keyword, capability or point is
  refused. A missing schema disables what it would have validated.
- **Passive until invoked.** Discovery and validation read files; they never run plugin code.
- **Secrets by environment only**, never argv, config, logs, or exception messages.
- **Conformance is the test of record.** A change that alters behaviour a corpus covers must keep the
  corpus passing; a behaviour the corpus misses gets a test here and, if generic, a corpus case upstream.

## Checks

```powershell
npm --prefix node ci
npm --prefix node run build
npm --prefix node test
dotnet build SubZeroDev.PluginKit.slnx
dotnet test SubZeroDev.PluginKit.slnx
```

The Node package is built first: `dotnet test` runs the Node fixture plugin, which loads `node/dist`.

Warnings are errors. CI runs both on Windows and Linux.
