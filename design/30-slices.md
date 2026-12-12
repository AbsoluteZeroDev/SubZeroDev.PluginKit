# Slices — `@subzerodevelopment/plugin-kit` for Node

The Node package's build order. Scope, shape and conformance are in [10-design.md](10-design.md). S1 to S4
were N1 to N4 in the original plan; N4's release job is S5 here, so the fixture and cross-language tests,
which need no owner action, are not held behind the npm setup.

From S8 on, the slices build the Node host: the `host` subpath described in [10-design.md](10-design.md)
and [20-contract.md](20-contract.md). The riskiest part, containing a process tree on Windows from Node, goes
first. Each slice wires its own corpus runner and tests into the node CI job.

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
Status: done
Delivers: as a Node host, I can start a process and end it together with everything it started, on Windows the way the .NET host does.
Touches: the job helper (new C# NativeAOT project), `host/job`, `node/scripts/check-pack.mjs`, CI
Depends on: none
Acceptance:
- S8.1 The helper builds with NativeAOT for win-x64 on the CI Windows runner, and for win-arm64 if that runner can cross-compile it; the PR records which, and the host falls back to the x64 helper on arm64.
- S8.2 On Windows, a test process that starts a grandchild and a child that detaches itself is ended with all of them when `host/job` ends it, when the plugin exits by itself, and when the Node process that started the helper is killed.
- S8.3 The plugin is created inside the job (no suspended start); the helper writes a `started` status, a failure status naming the stage for a malformed spec and for a missing executable, and exits with the plugin's exit code; a plugin that exits 2 or 3 is reported as its own exit, because the host reads the status.
- S8.4 An argument vector with spaces, quotes, trailing backslashes, empty strings and non-ASCII text reaches the child exactly, through both `CommandLineToArgvW` and the C runtime parser, on Windows; and exactly on POSIX.
- S8.5 On POSIX, cancellation sends SIGINT to the plugin, waits the grace period, then kills the process group; a timeout kills the group at once; a plugin that exits leaves no process of its group behind; a signal death reports `128 + n`.
- S8.6 The node CI job builds the helper on Windows and runs these tests on Windows and Linux; `check:pack` accepts the helper binaries under `dist/host/bin/` and still fails on any other file.
Out of scope: the invoker's envelope handling; publishing the helper (S14).

## S9 — The shared store lock
Status: done
Delivers: as an operator, I can run .NET and Node hosts against one store at the same time without corrupting it.
Touches: `host/store-lock`, the .NET `PluginStore`, a .NET cross-host test driver, CI
Depends on: none
Acceptance:
- S9.1 Both languages take the store lock as 20-contract.md describes: `.store.lock` without sharing on Windows, then `.store.owner` placed by a no-replace link of a complete temporary file; release removes only an owner file with its own token; one budget of 10 s covers every attempt, and `.store.lock` is closed between attempts.
- S9.2 A stale owner (same host, dead pid) is broken under `.store.owner.break`, itself judged by the same rule; a live, remote, unreadable or unknown-version owner is never broken and ends in `StoreBusyError` (Node) or `IOException` (.NET) after the budget.
- S9.3 The .NET store reads the lock and owner files with read, write and delete sharing, retries the lock rename and the owner delete, and treats `UnauthorizedAccessException` on the owner file as busy.
- S9.4 The .NET prune removes only package directories past the grace period that no entry names, and only staging directories whose owner is gone; staging directories are named `<host>-<pid>-<token>`.
- S9.5 A .NET test driver, run from the Node tests, takes and holds the lock, commits a lock, and dies on request. With it, on Windows and Linux: Node and Node, and .NET and Node, each take the lock many times and never hold it together; a process killed while holding the lock, and one killed between writing its temporary owner file and linking it, leave a store the next taker can use.
- S9.6 The .NET store's existing tests pass unchanged; the node CI job has the .NET SDK.
- S9.7 The README says that hosts on 0.2.0 or earlier must not share a store with newer hosts.
Out of scope: the rest of the Node store.

## S10 — Package verification and the store
Status: done
Delivers: as a Node host, I can verify a package and store it, and read and commit the lock a .NET host writes.
Touches: `host/files`, `host/verifier`, `host/store`
Depends on: S9
Acceptance:
- S10.1 The contract's package corpus (P01 to P18) gives the same outcome and detail from the Node verifier as from the .NET one.
- S10.2 A hard-linked listed file is `link-refused` on Windows and POSIX.
- S10.3 `PluginLocks.serialize` writes the bytes the .NET store writes, on a shared lock vector read by both test suites.
- S10.4 The .NET `PluginStore` tests have Node mirrors: store, re-store of the same digest, a source changed during copy, commit at the wrong generation, the first commit writing generation 1, `directoryOf` for both modes and an escaping path, prune.
- S10.5 A lock committed by Node is read by .NET and the other way round, through the S9 test driver.
- S10.6 Prune run by one host keeps a package another host has placed and not yet committed, and a staging directory whose owner is alive.
Out of scope: signature verification beyond the hook (as in .NET, a release package without a verifier fails closed).

## S11 — Resolution and policy
Status: done
Delivers: as a Node host, I resolve and authorize plugins with the same answers as the .NET host.
Touches: `host/resolver`, `host/policy`
Depends on: none
Acceptance:
- S11.1 The contract's resolution corpus (R01 to R22) gives the same outcomes, reasons, disabled contributions and activation order from the Node resolver as from the .NET one.
- S11.2 The .NET policy tests have Node mirrors, including every `GrantPolicy` refusal in order and `elevated-privileges` never granted.
Out of scope: the lifecycle that calls them.

## S12 — The process invoker
Status: done
Delivers: as a Node host, I invoke a plugin command and get the same result the .NET invoker gives.
Touches: `host/invoker`
Depends on: S8
Acceptance:
- S12.1 The contract's invocation corpus (I01 to I09) binds the same argument vectors as .NET.
- S12.2 The shared ISO 8601 duration vectors pass in both suites.
- S12.3 Against both fixture plugins, every fixture command gives the outcome, exit code, problems and notes the .NET invoker gives: echo, fail, partial, slow (timed out and cancelled), crash, noisy, secret, report.
- S12.4 `work`, `tmp` and `input.json` are gone after every invocation, a refusal after the run directory is made included, in Node and in the .NET invoker (fixed here); stdout past 4 MiB is `EnvelopeInvalid` with `standardOutputTruncated`.
- S12.5 Every timeout is clamped to `maxTimeoutMs`; the environment holds only the inherited allowlist, granted secrets and the contract's variables.
Out of scope: the host's gate and slots.

## S13 — `PluginHost` for Node
Status: done
Delivers: as a Node application, I install, start, invoke, deactivate and uninstall plugins with `PluginHost` from the `host` subpath.
Touches: `host/lifecycle`, `host` (index), `node/package.json`
Depends on: S10, S11, S12
Acceptance:
- S13.1 The .NET lifecycle suite (`HostLifecycleTests`) has a Node mirror that passes against the .NET and the Node fixture plugin.
- S13.2 A store installed by the Node host is started and invoked by the .NET host, and the other way round, through the S9 test driver.
- S13.5 After dispose every method throws `HostDisposedError`; `discover` while a plugin is Active throws.
- S13.3 `package.json` exports `./host`; the package root imports no host module.
- S13.4 Every public name in 20-contract.md's surface is exported from the `host` subpath, and no other.
Out of scope: release.

## S14 — Ship the host
Status: done
Delivers: as a Node developer, I install the kit from npm and the host works on Windows x64, Windows arm64, Linux and macOS with nothing compiled on install.
Touches: `.github/workflows/release.yml`, `.github/workflows/ci.yml`, `node/scripts/check-pack.mjs`, README
Depends on: S13
Acceptance:
- S14.1 The release builds the helper for the Windows architectures S8 settled before packing, and the tarball holds them.
- S14.2 `check:pack` accepts the helper binaries and the `./host` export, and still fails on any other file.
- S14.3 A packed tarball, installed into an empty project on Windows and Linux in CI, runs the S13 install-start-invoke test from the installed package.
- S14.4 The README documents the host, the helper and how to allow it under endpoint protection.
Out of scope: signing the helper.

From S15 on, the slices close the defects the S8–S14 reviews found but left out of scope. Each is fixed in
both hosts where both have it.

## S15 — Links in parent directories
Status: done
Delivers: as a host, I never read or hash a file outside the package or the output directory through a
linked parent directory.
Touches: `host/envelope`, `host/files`, .NET `EnvelopeValidator`, `PackageFiles`, `PackageVerifier`
Depends on: S12
Acceptance:
- S15.1 An artifact whose path runs through a directory link or junction that leaves the output directory is
  `artifact {name} path escapes the output directory` in both hosts, and its target is never opened.
- S15.2 .NET `PackageFiles.ReadAsync` and the manifest and extension reads refuse a path whose parent
  directories, once links and junctions are followed, leave the package, with Node's message.
- S15.3 A link inside the output directory or package that stays inside is still followed in both hosts.
Out of scope: a link swapped in after the check (the plugin has exited when its envelope is checked).

## S16 — Uninstall checks every locked plugin
Status: done
Delivers: as a host, I cannot uninstall a plugin that another locked plugin requires, whatever else in the
lock fails to verify.
Touches: `host/lifecycle`, .NET `PluginHost`
Depends on: S13
Acceptance:
- S16.1 With a locked plugin that no longer verifies listed before a dependent, uninstalling the dependency is
  refused with `{dependent} requires {id}` in both hosts.
- S16.2 Uninstalling the plugin that no longer verifies still succeeds; install still fails on the first
  locked plugin that no longer verifies, with the same reason as before.
Out of scope: reading dependencies from a package that no longer verifies.

## S17 — Deep dependency chains
Status: done
Delivers: as a host, I resolve a chain of thousands of plugins without exhausting the stack.
Touches: `host/resolver`, .NET `PluginResolver`
Depends on: S11
Acceptance:
- S17.1 The topological order is computed without recursion in both resolvers and is unchanged for the
  shared resolution vectors.
- S17.2 A chain of 20,000 plugins resolves in both hosts, dependencies first.
Out of scope: other recursion in the hosts.

## S18 — Leap-second timestamps
Status: done
Delivers: as a host, I check an envelope stamped during a leap second instead of failing on it.
Touches: `json` (.NET `ContractJson`), .NET `EnvelopeValidator`
Depends on: S12
Acceptance:
- S18.1 .NET reads a contract timestamp at `23:59:60` UTC as the last tick of `23:59:59`, and no longer throws.
- S18.2 `finishedAt` is compared with `startedAt` on the written text at tick precision in both hosts, so
  both give the same problems for the same envelope, a leap second included.
Out of scope: leap seconds anywhere but `23:59:60` UTC, which the contract's format rejects.

## S19 — Windows reparse points
Status: done
Delivers: as a host, I refuse a package holding a Windows reparse point of any kind, as the .NET host does.
Touches: `host/files`, `host/verifier`, `host/discovery`, `host/invocation`, `host/envelope`, `package`
Depends on: S10, S12, S13
Acceptance:
- S19.1 On Windows the Node verifier returns `link-refused` (`{path} is a link`) for a file or directory in
  the package that is a reparse point other than a link or junction, where it threw `EACCES` or hashed the
  file before.
- S19.2 The Node builder refuses such a file as a link, and discovery, entrypoint resolution,
  `PackageFiles.read` and the envelope's artifact check treat it as they treat a link.
- S19.3 The check reads the parent directory's listing, so it needs no helper call, matches a name however
  Windows would spell it, and is a no-op off Windows.
Out of scope: the plugin-side `ArtifactWriter.register`; the .NET hard-link gap (Open questions).
Evidence: Windows tests make a reparse point with a third-party tag (`test/fixtures/set-reparse-point.ps1`)
and see the verifier, the builder and `PackageFiles.read` refuse it; they skip off Windows.

## S20 — Registered artifacts that are reparse points
Status: done
Delivers: as a plugin author, `register` refuses a file that is a Windows reparse point of any kind, in both
libraries, so a plugin never reports an artifact the host would refuse.
Touches: `artifacts` and a new `reparse` module outside `host/` (Node), `ArtifactWriter` (.NET)
Depends on: S19
Acceptance:
- S20.1 .NET `ArtifactWriter.RegisterAsync` throws `FileNotFoundException` (`artifact {path} is not a regular
  file in the output directory`) for a file with `FileAttributes.ReparsePoint`, not only for a link, and
  records nothing.
- S20.2 Node `ArtifactWriter.register` gives the same refusal, using the parent-listing check from S19,
  which moves out of `host/files` so the package root still loads no host module.
Out of scope: the .NET hard-link gap (Open questions).
Evidence: on Windows both suites give a file a third-party reparse tag and see `register` refuse it; the .NET
test fails without the attribute check. A served placeholder cannot be made in a test, so the Node check is
covered by S19's listing tests.

## S21 — Hard links refused by .NET on POSIX
Status: done
Delivers: as a host owner, the .NET verifier refuses a listed file with a second hard link on Linux and macOS
too, so both hosts refuse the same packages on every platform.
Touches: `PackageVerifier` (`HardLinks`, .NET); the CI build matrix (a macOS leg)
Depends on: S10
Acceptance:
- S21.1 .NET `PackageVerifier` reads the link count from the handle it hashes on every supported platform:
  `GetFileInformationByHandle` on Windows, `statx` on Linux, `fstat` on Apple platforms. A count above one is
  `link-refused` (`{path} is a hard link`), at the same point in the check order as before.
- S21.2 On any other platform, or when the count cannot be read, verification throws instead of assuming one link.
- S21.3 The .NET tests run on Windows, Linux and macOS in CI, and a package whose listed file has a second hard
  link is refused on each.
Out of scope: the Node host, which already counts links everywhere (S10.2).
Evidence: `HardLinkTests` on all three CI legs; a copy of the corpus package `P01-release-valid` verifies,
and the same copy with a second link to `bin/report-tools` is `link-refused`.
