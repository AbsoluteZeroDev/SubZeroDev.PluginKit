# Slices — `@subzerodevelopment/plugin-kit` for Node

The Node package's build order. Scope, shape and conformance are in [10-design.md](10-design.md). S1 to S4
were N1 to N4 in the original plan; N4's release job is S5 here, so the fixture and cross-language tests,
which need no owner action, are not held behind the npm setup.

S8 on build the Node host, the `host` subpath described in [10-design.md](10-design.md) and
[20-contract.md](20-contract.md). The riskiest part, containing a process tree on Windows from Node, goes first.

## S1 — `versioning`, `json`, `schemas`
Status: done. PR #5
Depends on: none
Acceptance:
- S1.1 The contract's corpora run against the Node package exactly as they run against .NET.
- S1.2 The shared vectors in `tests/vectors/` (SemVer ranges, canonical JSON, timestamps) pass in both test suites.
Out of scope: the `app`, `artifacts` and `package` modules.

## S2 — `app`, `artifacts`
Status: done. PR #6
Depends on: S1
Acceptance:
- S2.1 In-process app tests pass, mirroring the .NET authoring tests (`AuthoringTests.cs`, except the package builder test).
Out of scope: `package`; a Node host surface.

## S3 — `package`
Status: done
Depends on: S2
Acceptance:
- S3.1 A `package` module writes `plugin-package.json`: every file hashed, `/` paths in ordinal order, links refused, LF.
- S3.2 Descriptors match the .NET `PackageBuilder` byte for byte on the shared vectors in `tests/vectors/`, read by both test suites.
- S3.3 The package builder test of `AuthoringTests.cs` has a Node mirror.
Out of scope: the fixture plugin, cross-language tests, the npm release job.

## S4 — Node fixture plugin and cross-language tests
Status: done
Depends on: S3
Acceptance:
- S4.1 A Node fixture plugin with runtime type `node`, built with this package.
- S4.2 The .NET `PluginHost` passes every lifecycle test against it: install, start, invoke, crash, timeout and cancellation.
- S4.3 CI runs the cross-language tests on Windows and Linux.
Out of scope: publishing to npm.

## S5 — npm release job
Status: done
Depends on: S4
Acceptance:
- S5.1 A tag `v*.*.*` releases the Node package alongside the .NET packages, at the same version.
- S5.2 CI publishes through npm trusted publishing, with provenance (automatic since the repository went public).
Out of scope: a Node host surface.

## S6 — Release guards
Status: done
Depends on: S5
Acceptance:
- S6.1 CI fails when the npm tarball holds a file other than package.json, the licence, a README and the built
  JavaScript with its declarations, or lacks a declared export.
- S6.2 The release job fails before the NuGet push when the version is already on npm or npm does not accept
  the run as the package's trusted publisher.
Out of scope: checking that the trusted publisher allows `npm publish` rather than only `npm stage publish`.

## S7 — `@` in package paths
Status: done
Depends on: S6
Acceptance:
- S7.0 The contract submodule pins PluginContract's package descriptor schema 1.1.0 (its ADR-006).
- S7.1 Both package builders write descriptor schema 1.1.0 when a path holds `@`, and 1.0.0 otherwise, byte for
  byte on a shared vector.
- S7.2 The .NET verifier passes the contract's package corpus, including P17 (a scoped path, verified) and P18
  (the same under 1.0.0, `schema-invalid`).
- S7.3 The Node fixture ships the kit at `node_modules/@subzerodevelopment/plugin-kit`, with no alias, and the
  lifecycle tests pass against it.
Out of scope: a Node host surface.

## S8 — Process containment: the job helper and `host/job`
Status: todo
Delivers: as a Node host, I can start a process and end it together with everything it started, on Windows the way the .NET host does.
Touches: the job helper (new C# NativeAOT project), `host/job`, CI
Depends on: none
Acceptance:
- S8.1 The helper builds with NativeAOT for win-x64 and win-arm64 on the CI Windows runner, or the PR records that win-arm64 cannot be built there and the decision taken.
- S8.2 On Windows, a test process that starts a grandchild and a detached child is ended with all of them when `host/job` ends it, and when the Node process that started it is killed.
- S8.3 The helper writes a `started` status before the plugin runs, a failure status naming the stage for a missing executable, and reports the plugin's exit code; the host tells a helper failure from a plugin exit of 2 or 3.
- S8.4 An argument vector with spaces, quotes, trailing backslashes and non-ASCII text reaches the child exactly, on Windows and POSIX.
- S8.5 On POSIX, cancellation sends SIGINT, waits the grace period, then kills the process group; a timeout kills the group at once; a grandchild that ignores SIGINT is gone afterwards.
- S8.6 CI runs these tests on Windows and Linux.
Out of scope: the invoker's envelope handling; packing the helper into the npm tarball (S14).

## S9 — The shared store lock
Status: todo
Delivers: as an operator, I can run .NET and Node hosts against one store at the same time without corrupting it.
Touches: `host/store-lock`, the .NET `PluginStore`
Depends on: none
Acceptance:
- S9.1 Both languages take the store lock as 20-contract.md describes: `.store.lock` without sharing on Windows, then `.store.owner` by exclusive create; release removes only an owner file with its own token.
- S9.2 A stale owner (same host, dead pid) is broken under `.store.owner.break`; a live, remote, unreadable or unknown-version owner is never broken and ends in `StoreBusyError` (Node) or `IOException` (.NET) after the retry budget.
- S9.3 A cross-process test, on Windows and Linux, runs a .NET process and a Node process that each take the lock many times, and proves they never hold it together.
- S9.4 The .NET store's existing tests pass unchanged.
- S9.5 The README says that hosts on 0.2.0 or earlier must not share a store with newer hosts.
Out of scope: the rest of the Node store.

## S10 — Package verification and the store
Status: todo
Delivers: as a Node host, I can verify a package and store it, and read and commit the lock a .NET host writes.
Touches: `host/files`, `host/verifier`, `host/store`
Depends on: S9
Acceptance:
- S10.1 The contract's package corpus (P01 to P18) gives the same outcome and detail from the Node verifier as from the .NET one.
- S10.2 A hard-linked listed file is `link-refused` on Windows and POSIX.
- S10.3 `PluginLocks.serialize` writes the bytes the .NET store writes, on a shared lock vector read by both test suites.
- S10.4 The .NET `PluginStore` tests have Node mirrors: store, re-store of the same digest, a source changed during copy, commit at the wrong generation, `directoryOf` for both modes and an escaping path, prune.
- S10.5 A lock committed by Node is read by .NET and the other way round.
Out of scope: signature verification beyond the hook (as in .NET, a release package without a verifier fails closed).

## S11 — Resolution and policy
Status: todo
Delivers: as a Node host, I resolve and authorize plugins with the same answers as the .NET host.
Touches: `host/resolver`, `host/policy`
Depends on: none
Acceptance:
- S11.1 The contract's resolution corpus (R01 to R22) gives the same outcomes, reasons, disabled contributions and activation order from the Node resolver as from the .NET one.
- S11.2 The .NET policy tests have Node mirrors, including every `GrantPolicy` refusal in order and `elevated-privileges` never granted.
Out of scope: the lifecycle that calls them.

## S12 — The process invoker
Status: todo
Delivers: as a Node host, I invoke a plugin command and get the same result the .NET invoker gives.
Touches: `host/invoker`
Depends on: S8
Acceptance:
- S12.1 The contract's invocation corpus (I01 to I09) binds the same argument vectors as .NET.
- S12.2 The shared ISO 8601 duration vectors pass in both suites.
- S12.3 Against both fixture plugins, every fixture command gives the outcome, exit code, problems and notes the .NET invoker gives: echo, fail, partial, slow (timed out and cancelled), crash, noisy, secret, report.
- S12.4 `work`, `tmp` and `input.json` are gone after every invocation, and stdout past 4 MiB is `EnvelopeInvalid`.
Out of scope: the host's gate and slots.

## S13 — `PluginHost` for Node
Status: todo
Delivers: as a Node application, I install, start, invoke, deactivate and uninstall plugins with `PluginHost` from the `host` subpath.
Touches: `host/lifecycle`, `host` (index), `node/package.json`
Depends on: S10, S11, S12
Acceptance:
- S13.1 The .NET lifecycle suite (`HostLifecycleTests`) has a Node mirror that passes against the .NET and the Node fixture plugin.
- S13.2 A store installed by the Node host is started and invoked by the .NET host, and the other way round.
- S13.3 `package.json` exports `./host`; the package root imports no host module.
- S13.4 Every public name in 20-contract.md's surface is exported from the `host` subpath, and no other.
Out of scope: release.

## S14 — Ship the host
Status: todo
Delivers: as a Node developer, I install the kit from npm and the host works on Windows x64, Windows arm64, Linux and macOS with nothing compiled on install.
Touches: `.github/workflows/release.yml`, `.github/workflows/ci.yml`, `node/scripts/check-pack.mjs`, README
Depends on: S13
Acceptance:
- S14.1 The release builds the helper for both Windows architectures before packing, and the tarball holds both.
- S14.2 `check:pack` accepts the two helper binaries and the `./host` export, and still fails on any other file.
- S14.3 A packed tarball, installed into an empty project on Windows and Linux in CI, runs the S13 install-start-invoke test from the installed package.
- S14.4 The README documents the host, the helper and how to allow it under endpoint protection.
Out of scope: signing the helper.
