# Design — `@subzerodevelopment/plugin-kit` for Node

The .NET packages ship first; the Node package follows them and must agree with them byte for byte wherever
the contract fixes bytes. The build order is in [30-slices.md](30-slices.md).

The package has two audiences:

- **Plugin authors** (S1 to S7, done). The Node counterpart of `SubZeroDev.PluginKit.Authoring`, plus the
  parts of `Abstractions` an author needs. Imported from the package root.
- **Hosts** (S8 on). A TypeScript port of `SubZeroDev.PluginKit.Hosting`, module by module, so a Node
  application can install, verify, resolve, activate and invoke plugins the way the .NET `PluginHost` does.
  Imported from the subpath `@subzerodevelopment/plugin-kit/host`, in the same package and at the same version.

The host is a port, not a reinterpretation. Where the .NET host has a rule, an order of checks, a reason
string or a limit, the Node host has the same one. The places it cannot are named under *Failure modes* and
in the decision log. One change goes the other way: the store lock (see *Concurrency and ordering*) is new
in both languages, so a .NET host and a Node host can share a store at the same time.

## Data model

### Authoring (unchanged)

| Module | Counterpart in .NET | Holds |
| --- | --- | --- |
| `versioning` | `SubZeroDev.PluginKit.Versioning` | SemVer 2.0.0 parsing, precedence, and the contract's range grammar |
| `json` | `StrictJson`, `CanonicalJson`, `ContractJson` | Strict parse (duplicate keys refused), canonical serialization, UTC `Z` timestamps |
| `schemas` | `ContractSchemas`, `JsonSchemaSet` | The contract's schemas, embedded from the pinned submodule at build time, validated with Ajv 2020 in strict mode |
| `app` | `PluginApp`, `CommandContext`, `CommandResult` | `manifest`, `validate`, `--help`, `--version`, the contract's options, one envelope on stdout, JSON-line logs on stderr, exit-code mapping, SIGINT and SIGTERM to 130 |
| `artifacts` | `ArtifactWriter` | Writes confined to the output directory, atomic replace, SHA-256 |
| `package` | `PackageBuilder` | `plugin-package.json`: every file hashed, `/` paths in ordinal order, links refused, LF |

### Host entities

Each has the .NET record's fields, in camelCase, with the types Node uses for them: a `TimeSpan` becomes
milliseconds, a `CancellationToken` an `AbortSignal`, a `JsonElement` a parsed JSON value.

- **Host description** (`hostId`, `hostApi`, `profile`, `allowPrerelease`, `points`). Supplied by the
  application; in memory only.
- **Lock** (`lockVersion` 1, `generation`, `hostId`, `plugins`). Persisted as `plugins.lock.json` in the
  store root. Owned by the store. Identity: the store root. `generation` starts at 0 when no file exists and
  rises by exactly one per commit. Entries are sorted by plugin id, ordinal.
- **Lock entry** (`id`, `version`, `contentDigest`, `mode`, `path`, `runtime?`, `grantedCapabilities`,
  `grantedSecrets`). Identity: `id`; one entry per plugin. `path` is store-relative with `/` for a release
  package and the absolute source directory for a development package. `isDevelopment` is derived from
  `mode`.
- **Stored package**. A release package copied to `packages/<id>/<version>/<contentDigest>/` under the
  store root, its files read-only, never changed after the rename that places it. Removed only by prune,
  and only when no lock entry names it.
- **Store owner** (`pid`, `host`, `token`, `acquiredAt`). New. Persisted as `.store.owner` while one process
  holds the store lock, deleted when it lets go. See *Concurrency and ordering*.
- **Package verification** (`outcome`, `detail?`, `contentDigest?`, `descriptor?`, `manifest?`,
  `extension?`, `skippedChecks`). Derived from a package directory on every read; never persisted.
  `contentDigest` is the canonical-JSON SHA-256 of the package descriptor.
- **Plugin slot** (in memory, one per lock entry, keyed by plugin id): `state`, `reason?`, the entry, the
  verification, the policy decision, the selected runtime, disabled contributions, compiled command schemas,
  loaded data contributions, an abort controller for stopping, and an in-flight invocation count. Its states
  are the .NET ones: Discovered, Validated, Rejected, NotSelected, Resolved, Enabled, Active, Stopping,
  Stopped, Faulted.
- **Host inspection**, **plugin status**, **install result**: snapshots built from the slots and the lock.
- **Invocation context** and **invocation result**: one invocation's input and outcome. The outcome is one
  of Completed, Refused, StartFailed, Crashed, EnvelopeMissing, EnvelopeInvalid, TimedOut, Cancelled,
  TerminationUnresolved. `succeeded` is derived: Completed with an envelope status of `succeeded` or `partial`.
- **Run directory**. `<workRoot>/<32 hex>/` with `work`, `tmp`, `output`, `cache` and `input.json`, made for
  one invocation. `work`, `tmp` and `input.json` are deleted after it; `output` and `cache` are kept, as in .NET.
- **Job spec and job status** (Windows only, new). Two small JSON files in the run directory that carry the
  argument vector to the job helper and its start report back. Deleted with the run directory's transient parts.
- **Resolution candidate, outcome and result**; **policy request, decision and grant**. Pure values, in memory.

## Module boundaries

All host modules live under the `host` subpath. The package root never imports them, so an author's plugin
loads no host code.

| Module | Owns | Depends on |
| --- | --- | --- |
| `host/files` | Confined path resolution (`resolveInside`), confined reads of listed files, the link and hard-link checks | `json` |
| `host/verifier` | The package verifier: the descriptor, file and identity checks in the .NET order, the signature hook | `host/files`, `json`, `schemas`, `package` (types) |
| `host/store-lock` | The store lock: `.store.lock` on Windows, `.store.owner` everywhere, staleness, retry and timeout | nothing in the kit |
| `host/store` | The store layout, the lock file read and commit, copying a package in, prune | `host/store-lock`, `host/verifier`, `host/files`, `json` |
| `host/resolver` | The resolver: candidate checks, selection, dependencies, cycles, activation order | `versioning` |
| `host/policy` | Deny-all and grant policies, capability names | none in the kit but its model types |
| `host/job` | Starting a process and ending it: the job helper on Windows, a process group on POSIX | nothing in the kit |
| `host/invoker` | Argument binding, entrypoint resolution, the process invoker, envelope validation, ISO 8601 durations | `host/job`, `host/files`, `json`, `schemas`, `model` |
| `host/lifecycle` | `PluginHost`: slots, the phases, install, uninstall, invoke, data, deactivate, dispose | every module above |
| `host` (index) | Re-exports the public surface of the modules above | the modules above |

The direction is from `host/lifecycle` down to the leaf modules and from every host module down to the
authoring modules; no authoring module imports a host module, and no leaf imports `host/lifecycle`. The
graph is acyclic.

Outside `node/`, two parts change:

- **The job helper**, a C# program compiled ahead of time (NativeAOT) for win-x64 and win-arm64, built in
  this repository and shipped inside the npm package. It owns one thing: running one process tree inside a
  Windows Job Object. It is not a NuGet package.
- **The .NET `PluginStore`** takes the same store lock as the Node store, so the two can share a store.

### Conformance

1. The contract's corpora run against the Node package exactly as they run against .NET: package
   verification (P01 to P18), argument vectors (I01 to I09) and resolution (R01 to R22) now included.
2. Shared vectors under `tests/vectors/`: SemVer ranges, canonical JSON, timestamps, descriptor hashes,
   ISO 8601 durations. Both test suites read the same files.
3. Lifecycle: the .NET lifecycle suite (`HostLifecycleTests`) gets a Node mirror, run by the Node host against
   both fixture plugins, the .NET one and the Node one.
4. Cross-host: a store written by one host is read, verified and invoked by the other, and the two contend for
   the store lock from separate processes.

## Control flow

**Install** (`install(sourceDirectory)`). The store verifies the source with the package policy. A
development package is recorded by its absolute path; a release package is copied file by file into a
staging directory, verified again there, marked read-only, and renamed into place under the store lock (or,
when another process placed the same digest first, the existing copy is verified and used). The host reads
the committed lock, refuses one written for another host, verifies every other locked plugin, resolves the
others plus the newcomer with the others pinned, evaluates policy, selects a runtime, and commits a lock one
generation higher under the store lock. The running host's slots do not change.

**Start** (`start()`). Discover reads the lock and makes one slot per entry, all rejected when the lock is
for another host. Validate verifies each package and compares it with its entry (outcome, identity, digest,
mode). Resolve runs the resolver over the validated slots, pinned to the locked versions, and records the
activation order. Activate walks that order: a plugin whose required dependency is not Active is rejected;
policy is evaluated; the package is verified again; a runtime is selected; command schemas are compiled and
data contributions validated against their point's schema. The host returns an inspection.

**Invoke** (`invoke(pluginId, contributionId, input, options)`). Under the host's gate, the slot must be
Active and the contribution an enabled command. Outside the gate the invoker validates the input, collects
granted secrets, resolves the entrypoint, picks the timeout, makes the run directory, binds the argument
vector and builds an environment from the allowlist. It then starts the process:

- **Windows**: the job helper starts with the plugin's environment and a job spec. It creates a Job Object
  that kills its members when its last handle closes, starts the plugin suspended with the helper's standard
  handles, assigns it to the job, records `started` in the job status, resumes it and waits. When the plugin
  exits, the helper closes the job, which ends anything the plugin left running, and exits with the plugin's
  exit code. To stop the plugin, the host terminates the helper, and the closing job ends the whole tree.
- **POSIX**: the plugin starts in its own process group. On cancellation it gets SIGINT, then five seconds,
  then SIGKILL to the group. A timeout sends SIGKILL to the group at once.

Stdout is read up to 4 MiB and stderr's last 64 KiB are kept. The result is interpreted in the .NET order:
timed out, cancelled and killed, truncated, blank, not one strict JSON document, then the envelope checks.
Work and temporary directories are removed; output and cache are kept.

**Deactivate and dispose**. Deactivation targets one plugin and every Active plugin that requires it (or all
of them), in reverse activation order, aborts their in-flight invocations and waits for them to drain.
Dispose deactivates everything and releases the gate, as .NET's `DisposeAsync` does.

## Distribution

- **Channel**: npm, as today. The host ships inside `@subzerodevelopment/plugin-kit` under the export
  `./host`, released by the same `v*.*.*` tag and the same `release.yml` job as the .NET packages, through
  npm trusted publishing with provenance. No new package, no new owner setup.
- **First use**: `npm install @subzerodevelopment/plugin-kit`, then import from the `host` subpath. Node 22
  or later, ESM only, Ajv the only runtime dependency. Nothing is compiled or downloaded on install.
- **The job helper**: two prebuilt executables in the tarball, one per Windows architecture. The release
  job builds them on a Windows runner before packing; CI builds them on Windows for the tests. The host finds
  the one for `process.arch` beside its own modules; an application may point at another copy. On POSIX
  nothing native ships or runs.
- **Upgrade**: a new kit version. The lock file format does not change (`lockVersion` 1), so a store written
  by an older host of either language is read as is. A host older than this design does not take the new
  `.store.owner` lock; running one beside a newer host on the same store is unsupported, and the README says so.
- **The .NET side**: `SubZeroDev.PluginKit.Hosting` gains the new lock in the same release; its public
  surface does not change.

## Failure modes

| Boundary | What fails | Detected by | What the host does | What the caller sees |
| --- | --- | --- | --- | --- |
| Package directory | Missing, malformed, tampered, linked, unlisted or oversized files | The verifier's checks, in the .NET order | Refuses the package; nothing is copied or committed | The verifier outcome and detail, as the reason on the slot or install result |
| Hard links | A listed file with more than one link | `nlink` from `lstat`, on every platform | `link-refused` | Stricter than .NET on POSIX, where .NET counts no links; recorded as a decision |
| Reparse points | A Windows reparse point that is neither a symbolic link nor a junction (a cloud placeholder, say) | Not detectable from Node without native code | Treated as a regular file and hashed; a placeholder that cannot be read fails as `digest-mismatch` | Weaker than .NET, which refuses every reparse point; listed under Open questions |
| Store copy | The source changes during the copy; the process dies mid-copy | Re-verifying the staged copy; an orphan staging directory | Deletes the staging copy; prune removes orphans | `digest-mismatch: the package changed while it was being copied` |
| Store lock | Another process holds it | `.store.lock` refused (Windows) or `.store.owner` exists | Retries every 50 ms, 200 times | `StoreBusyError`, retryable, naming the owner it read |
| Store lock | The owner died without letting go | `.store.owner` names this machine and a process that is not running | Breaks the stale lock under a break lock, then retries | Nothing, unless the break itself times out |
| Store lock | The owner is on another machine, or its pid was reused | Its host name differs, or the pid is alive | Never breaks it; fails closed | `StoreBusyError`; the owner file must be removed by hand |
| Lock commit | Another process committed first | Generation is not committed + 1 | Writes nothing | `LockConflictError`; the caller reads again and retries |
| Lock commit | The process dies mid-write | The temp file, which is never the lock | The old lock stands; prune leaves the temp file (as in .NET) | Nothing |
| Lock commit | The rename meets a reader holding the lock file without delete sharing (.NET reads with read sharing only) | `EPERM`, `EACCES` or `EBUSY` from the rename | Retries the rename within the lock's retry budget | `StoreBusyError` once that runs out |
| Lock file | Malformed JSON or a schema the reader does not know | Strict parse | Propagates, as .NET does | A `SyntaxError` from `start` or `install` |
| Job helper | Missing for this architecture, or not executable | Path check before spawn; the spawn error | Never runs the plugin uncontained | `StartFailed`, detail naming the helper |
| Job helper | Cannot create the job, start the plugin or assign it | The job status records the stage and the Windows error | The helper ends the plugin and exits | `StartFailed`, as .NET's `the process could not be placed in a job object` |
| Job helper | Ends without writing a status, unasked | No status file | Treats the plugin as never started | `StartFailed: the job helper ended without reporting` |
| Job helper | Blocked or quarantined by endpoint protection | The spawn error or no status | As above | `StartFailed`; the README names the helper and how to allow it |
| Plugin process | Ignores SIGINT; survives SIGKILL; leaves descendants | The grace timer; no exit 10 s after the kill | Kills the group (POSIX) or the job (Windows) | `Cancelled` with exit 130 when killed; `TerminationUnresolved` when it outlives the kill |
| Plugin output | Too much stdout; noise; a broken envelope | The cap; strict parse; the envelope checks | Never trusts it | `EnvelopeInvalid` with problems, as .NET |
| Policy | No grant, a development package, a wrong digest, an ungranted capability or secret | The grant policy, in the .NET order | Rejects at activation; refuses at install | The .NET reason strings |

A failed install leaves the stored copy (prune removes it), the old lock, and an unchanged running host. A
failed invocation leaves its output and cache directories.

## Concurrency and ordering

- **Inside one host.** One asynchronous gate serializes every operation, as .NET's semaphore does. The
  invoker runs outside the gate, so invocations run concurrently with each other; each holds an in-flight
  count that deactivation waits on. `getData` is synchronous: it reads a slot whose data was assigned before
  the slot became Active, in the same turn of the event loop, so it never sees a half-activated plugin.
- **Between processes, on one store.** Any number of .NET and Node hosts, in any mix, may share a store.
  Three things keep them apart:
  1. The **store lock** serializes every write that names a shared path: the lock commit, the final rename
     of a stored package, and prune. To take it, a process:
     - on Windows only, opens `.store.lock` and holds it open. A .NET host opens it without sharing, so
       either side's open fails while the other holds it. This is what keeps out .NET hosts that predate
       the owner file, on Windows;
     - then creates `.store.owner` exclusively, writing its pid, host name, a random token and the time.
       Node cannot hold an exclusive file lock, and .NET's lock is only advisory on POSIX, so an exclusive
       create is the one primitive both runtimes share on every platform.

     Both are retried every 50 ms, 200 times, always in that order, so two takers never hold one each.
     Releasing deletes the owner file only when it still holds this process's token, then closes
     `.store.lock`.
  2. **Stale owners** are broken by exclusively creating `.store.owner.break`, reading the owner file again,
     and deleting it only if it is still the one judged stale. A break file older than 30 seconds is itself
     stale and is removed.
  3. **Lock generations** turn a lost race into a `LockConflictError`, never a lost write: a commit checks,
     under the store lock, that it is exactly one generation past what is on disk.
- **Readers** take no lock: the lock file is only ever replaced by an atomic rename, so a reader sees the old
  file or the new one.
- **Stored packages** are written only into a fresh staging directory and appear only by rename under the
  store lock; once placed, nothing writes to them.

## Alternatives considered

| Choice | Chosen | Rejected, and why |
| --- | --- | --- |
| How Node hosts plugins | A TypeScript port of `Hosting`, module by module | A Node wrapper over the .NET host run as a sidecar: every Node host would need the .NET runtime, and a second process would sit between the application and its plugins. A fresh Node design: the two hosts would drift in reason strings, check order and limits, which the corpora and the lifecycle suite exist to prevent |
| Where it ships | The `host` subpath of `@subzerodevelopment/plugin-kit` | A separate npm package: a second trusted publisher, a second version to keep in step, and the shared `json`, `schemas` and `versioning` modules either duplicated or split into a third package |
| Windows process containment | A NativeAOT job helper in the tarball | Killing the tree with `taskkill /T`: it walks parent ids, misses a process that has broken away or been orphaned, and races a plugin that is still starting children. A native Node addon (N-API) or an FFI library: prebuilt binaries per Node version or architecture, or a compiler on install, and a second runtime dependency. Accepting weaker containment than .NET: the owner ruled it out |
| How the helper takes its arguments | A job spec file in the run directory; the environment by inheritance | The helper's own command line: Node quotes for the C runtime and .NET parses its arguments by its own rules, and an argument that does not survive both changes what the plugin receives. Secrets in the spec: they would rest on disk |
| Sharing a store | A new owner file, taken by both languages, beside the legacy `.store.lock` | Keeping `.store.lock` alone: Node can neither open a file without sharing nor take an advisory `flock`, so two Node hosts would not exclude each other. A lock directory made with `mkdir`: the same exclusive create with nowhere to record the owner for stale detection. One host per store: the owner asked for concurrent hosts |
| Stale owner files | Break only a same-machine owner whose process is gone, under a break lock | Breaking by age: a long prune or a slow disk would lose its lock. Never breaking: one crash would leave the store unusable until someone deletes a file by hand, every time |
| Ending a POSIX plugin | SIGINT to the plugin, then SIGKILL to its process group | Walking the process table by parent id, as .NET's tree kill does: Linux and macOS read it differently, and it misses orphans reparented to init, which the group still holds |
| Hard links | Refused on every platform | Counting them on Windows only, as .NET does: Node reads the link count everywhere at no cost, and a hard link into a stored package is how its bytes change after verification |

## Open questions

1. **Cross-compiling the arm64 helper.** Whether the GitHub Windows x64 runner can build the win-arm64
   NativeAOT helper (it needs the ARM64 build tools). S8 settles it; if it cannot, the release needs an
   arm64 runner, or Windows on arm64 waits.
2. **Reparse points.** Whether a host needs to refuse Windows reparse points other than symbolic links and
   junctions, which Node reports as regular files. If it does, the job helper could answer that too, at the
   cost of a helper call per package file.
3. **The .NET hard-link gap.** Whether the .NET verifier should count links on POSIX too, so both hosts refuse
   the same packages there. It is a .NET change outside this plan.
