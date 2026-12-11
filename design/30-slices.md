# Slices — `@subzerodevelopment/plugin-kit` for Node

The Node package's build order. Scope, shape and conformance are in [10-design.md](10-design.md). S1 to S4
were N1 to N4 in the original plan; N4's release job is S5 here, so the fixture and cross-language tests,
which need no owner action, are not held behind the npm setup.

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
