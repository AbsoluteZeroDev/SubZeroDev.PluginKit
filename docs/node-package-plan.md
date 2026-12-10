# Plan: `@subzerodev/plugin-kit` for Node

Status: N1 and N2 built (`versioning`, `json`, `schemas`, `app`, `artifacts`); N3 and N4 planned. The .NET packages ship first; this package follows them and must agree with
them byte for byte wherever the contract fixes bytes.

## Scope

Plugin **authors** first. Every host today is .NET, so the Node package starts as the Node counterpart of
`SubZeroDev.PluginKit.Authoring` plus the parts of `Abstractions` an author needs. A Node host surface
waits until a Node host exists.

| Module | Counterpart in .NET | Holds |
| --- | --- | --- |
| `versioning` | `SubZeroDev.PluginKit.Versioning` | SemVer 2.0.0 parsing, precedence, and the contract's range grammar |
| `json` | `StrictJson`, `CanonicalJson`, `ContractJson` | Strict parse (duplicate keys refused), canonical serialization, UTC `Z` timestamps |
| `schemas` | `ContractSchemas` | The contract's schemas, embedded from the pinned submodule at build time, validated with Ajv 2020 in strict mode |
| `app` | `PluginApp`, `CommandContext`, `CommandResult` | `manifest`, `validate`, `--help`, `--version`, the contract's options, one envelope on stdout, JSON-line logs on stderr, exit-code mapping, SIGINT and SIGTERM to 130 |
| `artifacts` | `ArtifactWriter` | Writes confined to the output directory, atomic replace, SHA-256 |
| `package` | `PackageBuilder` | `plugin-package.json`: every file hashed, `/` paths in ordinal order, links refused, LF |

## Shape

- ESM only, TypeScript sources with emitted declarations, Node 22 or later (the oldest active LTS when
  built). One runtime dependency, Ajv; nothing else.
- Lives in this repository under `node/`, so it shares the `contract` submodule pin and the test vectors
  with the .NET packages. One contract pin, one place it moves.
- Same version line as the .NET packages; a tag `v*.*.*` releases both.

## Conformance

1. The contract's corpora run against the Node package exactly as they run against .NET.
2. Shared vectors under `tests/vectors/`: SemVer ranges, canonical JSON, timestamps, descriptor hashes.
   Both test suites read the same files, so the two implementations cannot drift unnoticed.
3. Cross-language: a Node fixture plugin with runtime type `node`, driven by the .NET `PluginHost` through
   install, start, invoke, crash, timeout and cancellation. This is the test that matters most: it is the
   path a real host will take.

## Slices

| Slice | Delivers | Done when |
| --- | --- | --- |
| N1 | `versioning`, `json`, `schemas` | Corpora and shared vectors pass |
| N2 | `app`, `artifacts` | In-process app tests pass, mirroring the .NET authoring tests |
| N3 | `package` | Descriptors match the .NET builder byte for byte on the shared vectors |
| N4 | Node fixture plugin, cross-language tests, npm release job | The .NET host passes every lifecycle test against the Node plugin; CI publishes through npm trusted publishing, with provenance, on a tag |

## Owner decisions before N4

- The `@subzerodev` npm scope must exist and belong to the owner.
- An npm trusted publisher for the package, naming this repository and its release workflow, set up by the
  owner. No npm token is stored.
- The licence, shared with the .NET packages.
