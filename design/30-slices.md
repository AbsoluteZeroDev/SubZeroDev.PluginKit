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
Status: todo
Depends on: S4
Blocked by: the owner's confirmation that the `@subzerodevelopment` npm scope exists and belongs to them, and that an npm trusted publisher names this repository and its release workflow. No npm token is stored.
Acceptance:
- S5.1 A tag `v*.*.*` releases the Node package alongside the .NET packages, at the same version.
- S5.2 CI publishes through npm trusted publishing, with provenance.
Out of scope: a Node host surface.
