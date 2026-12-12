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
  store root. Owned by the store. Identity: the store root. With no file the generation is 0; the first
  commit writes 1, as in .NET, and each commit after it rises by exactly one. Entries are sorted by plugin
  id, ordinal.
- **Lock entry** (`id`, `version`, `contentDigest`, `mode`, `path`, `runtime?`, `grantedCapabilities`,
  `grantedSecrets`). Identity: `id`; one entry per plugin. `path` is store-relative with `/` for a release
  package and the absolute source directory for a development package. `isDevelopment` is derived from
  `mode`.
- **Stored package**. A release package copied to `packages/<id>/<version>/<contentDigest>/` under the
  store root, its files read-only, never changed after the rename that places it. Removed only by prune,
  and only when no lock entry names it and it is older than the prune grace period (one hour).
- **Store owner** (`pid`, `host`, `token`, `acquiredAt`). New. Persisted as `.store.owner` while one process
  holds the store lock, deleted when it lets go. See *Concurrency and ordering*.
- **Staging directory**. `staging/<host>-<pid>-<token>/` under the store root, one per copy in progress. Its
  name is its owner, so prune removes only one whose process is gone from this host.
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
  argument vector to the job helper and its start report back. Deleted with the run directory's transient
  parts. The plugin can reach them; tampering only changes how its own start is reported.
- **Resolution candidate, outcome and result**; **policy request, decision and grant**. Pure values, in memory.

## Module boundaries

All host modules live under the `host` subpath. The package root never imports them, so an author's plugin
loads no host code. The reparse-point check (`reparse`) sits outside `host/` because the plugin-side
`ArtifactWriter.register` uses it too (S20); `host/files` re-exports it.

| Module | Owns | Depends on |
| --- | --- | --- |
| `host/files` | Confined path resolution (`resolveInside`), confined reads of listed files, the link, reparse-point and hard-link checks | `json`, `reparse` |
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
development package is recorded by its absolute path; a release package is copied file by file into its own
staging directory, verified again there, marked read-only, and renamed into place under the store lock (or,
when another process placed the same digest first, the existing copy is verified, and its modification time
is refreshed under the store lock so prune keeps it while the install commits). On Windows the rename is
retried on `EPERM` and `EBUSY`, which antivirus scanners cause; .NET does not retry it. The host reads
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

- **Windows**: the host starts the job helper with the plugin's environment, a job spec, `windowsHide`, and
  not detached. The helper opens the host's process (its parent, named in the spec) for `SYNCHRONIZE`, creates
  a Job Object that kills its members when its last handle closes, and holds that handle alone, not
  inheritable. It starts the plugin with the job in the process's attribute list
  (`PROC_THREAD_ATTRIBUTE_JOB_LIST`, Windows 10 and later), so the plugin is born inside the job and no
  window exists in which it runs, or waits suspended, outside it. The plugin inherits the helper's standard
  handles; the helper writes nothing to them. It records `started` in the job status and waits for the
  plugin or the host, whichever ends first. When the plugin exits, the helper closes the job, which ends
  anything the plugin left running, and exits with the plugin's exit code. When the host dies, the helper
  closes the job and exits. To stop the plugin, the host terminates the helper; its handle closes and the
  job ends the whole tree.
- **POSIX**: the plugin starts in its own process group (a new session, so a terminal's Ctrl-C reaches the
  host, not the plugin; the host decides). On cancellation the plugin's own process gets SIGINT, as in .NET,
  then five seconds, then SIGKILL to the group. A timeout sends SIGKILL to the group at once. When the plugin
  exits by itself, the group is sent SIGKILL too, so nothing it left running outlives it and holds its pipes
  open; this matches what the job does on Windows, and is stricter than .NET on POSIX, which ends nothing
  after a normal exit. A plugin killed by a signal reports `128 + n` as its exit code, as .NET does; on
  Windows the exit code is read as a signed 32-bit integer, as .NET does.

Stdout is read up to 4 MiB and stderr's last 64 KiB are kept. The result is interpreted in the .NET order:
timed out, cancelled and killed, truncated, blank, not one strict JSON document, then the envelope checks.
The exit codes 124 (timed out) and 130 (cancelled) are the result's, set by the invoker, not read from the
process. Work and temporary directories are removed in a `finally` that begins when the run directory is
made, so a refusal after that point removes them too. .NET makes the run directory before its `try` and
leaves it behind on such a refusal; S12 fixes the .NET invoker to match.

**Deactivate and dispose**. Deactivation targets one plugin and every Active plugin that requires it (or all
of them), in reverse activation order, aborts their in-flight invocations and waits for them to drain.
Dispose deactivates everything and closes the gate, as .NET's `DisposeAsync` does; any later call, a second
dispose included, throws, as .NET's disposed semaphore does. `start` runs the four phases in order, each of
which is also public (`discover`, `validate`, `resolve`, `activate`), as in .NET; `discover` refuses while any
plugin is Active.

## Distribution

- **Channel**: npm, as today. The host ships inside `@subzerodevelopment/plugin-kit` under the export
  `./host`, released by the same `v*.*.*` tag and the same `release.yml` job as the .NET packages, through
  npm trusted publishing with provenance. No new package, no new owner setup.
- **First use**: `npm install @subzerodevelopment/plugin-kit`, then import from the `host` subpath. Node 22
  or later, ESM only, Ajv the only runtime dependency. Nothing is compiled or downloaded on install.
- **The job helper**: prebuilt executables in the tarball under `dist/host/bin/win-<arch>/`. win-x64 always
  ships. win-arm64 ships if the x64 Windows runner can cross-compile it with NativeAOT (S8 finds out);
  otherwise the host on Windows arm64 runs the x64 helper, which Windows 11 on arm64 runs under emulation
  with Job Objects intact. The release job builds them on a Windows runner before packing; CI builds them on
  Windows for the tests. The host finds the one for `process.arch` beside its own modules, falling back to
  x64; an application may point at another copy. On POSIX nothing native ships or runs.
- **Upgrade**: a new kit version. The lock file format does not change (`lockVersion` 1), so a store written
  by an older host of either language is read as is. A host older than this design does not take the new
  `.store.owner` lock; running one beside a newer host on the same store is unsupported, and the README says so.
- **The .NET side**: `SubZeroDev.PluginKit.Hosting` gains the new lock in the same release; its public
  surface does not change.

## Failure modes

| Boundary | What fails | Detected by | What the host does | What the caller sees |
| --- | --- | --- | --- | --- |
| Package directory | Missing, malformed, tampered, linked, unlisted or oversized files | The verifier's checks, in the .NET order | Refuses the package; nothing is copied or committed | The verifier outcome and detail, as the reason on the slot or install result |
| Hard links | A listed file with more than one link | `nlink` from `fstat` on the file as opened for hashing, in the digest phase, on every platform, so the check and the read are one file | `link-refused`, at the point in the check order where .NET reports it | The same as .NET, which counts links on every platform since S21 (`statx` on Linux, `fstat` on Apple platforms) |
| Reparse points | A Windows reparse point that is neither a symbolic link nor a junction (a cloud placeholder, say) | The parent directory's listing, where libuv marks every entry with `FILE_ATTRIBUTE_REPARSE_POINT` as a link; lstat reads a served one as a regular file and cannot open an unserved one | Refused as a link: `link-refused` from the verifier walk, an error from the builder, and the refusals discovery, entrypoint resolution, `PackageFiles.read` and the envelope's artifact check give a link; the plugin-side `ArtifactWriter.register` refuses it as an artifact | The same refusals as .NET, which refuses every reparse point (S19, S20) |
| Store copy | The source changes during the copy; the process dies mid-copy | Re-verifying the staged copy; a staging directory whose owner process is gone | Deletes the staging copy; prune removes a dead owner's staging directory, never a live one's | `digest-mismatch: the package changed while it was being copied` |
| Store prune | Another host has placed a package and not yet committed the lock that names it | The package directory is younger than the grace period | Prune leaves it | Nothing |
| Store lock | Another process holds it | `.store.lock` refused (Windows), or `.store.owner` exists or is being deleted (`EEXIST`, `EPERM`, `EACCES`, `EBUSY`) | Retries every 50 ms for at most 10 s in all, releasing `.store.lock` between attempts | `StoreBusyError`, retryable, naming the owner it read |
| Store lock | The owner died without letting go | `.store.owner` names this machine and a process that is not running | Breaks the stale lock under a break lock, then retries | Nothing, unless the break itself times out |
| Store lock | The owner is on another machine, or its pid was reused by a live process | Its host name differs, or the pid is alive | Never breaks it; fails closed | `StoreBusyError`; the owner file must be removed by hand |
| Lock commit | Another process committed first | Generation is not committed + 1 | Writes nothing | `LockConflictError`; the caller reads again and retries |
| Lock commit | The process dies mid-write | The temp file, which is never the lock | The old lock stands; prune leaves the temp file (as in .NET) | Nothing |
| Lock commit | The rename meets a reader holding the lock file without delete sharing (a .NET host before S9, which reads with read sharing only) | `EPERM`, `EACCES` or `EBUSY` from the rename (Node), `UnauthorizedAccessException` or `IOException` (.NET) | Both hosts retry the rename within the lock's retry budget; from S9 every reader of the lock and owner files opens them with read, write and delete sharing | `StoreBusyError` once that runs out |
| Lock file | Malformed JSON or a schema the reader does not know | Strict parse | Propagates, as .NET does | A `SyntaxError` from `start` or `install` |
| Job helper | Missing for this architecture, or not executable | Path check before spawn; the spawn error | Never runs the plugin uncontained | `StartFailed`, detail naming the helper |
| Job helper | Cannot read the spec, open the host process, create the job or start the plugin | The job status records the stage and the Windows error | The helper ends the job, if any, and exits | `StartFailed`, as .NET's `the process could not be placed in a job object` |
| Job helper | Ends without writing a status, unasked, or cannot write it | No status file | The helper, when it cannot write the status, ends the job first; the host treats the plugin as never started | `StartFailed: the job helper ended without reporting` |
| Host process | Killed or crashes while a plugin runs | The helper's wait on the host process (Windows); on POSIX nothing | The helper closes the job, ending the tree (Windows). On POSIX the plugin's group outlives a host killed with SIGKILL, as with .NET | Nothing; there is no caller |
| Job helper | Blocked or quarantined by endpoint protection | The spawn error or no status | As above | `StartFailed`; the README names the helper and how to allow it |
| Plugin process | Ignores SIGINT; survives SIGKILL; leaves descendants | The grace timer; no exit 10 s after the kill | Kills the group (POSIX) or the job (Windows) | `Cancelled` with exit 130 when killed; `TerminationUnresolved` when it outlives the kill |
| Plugin output | Too much stdout; noise; a broken envelope | The cap; strict parse; the envelope checks | Never trusts it | `EnvelopeInvalid` with problems, as .NET |
| Policy | No grant, a development package, a wrong digest, an ungranted capability or secret | The grant policy, in the .NET order | Rejects at activation; refuses at install | The .NET reason strings |

A failed install leaves the stored copy (prune removes it after the grace period), the old lock, and an
unchanged running host. A failed invocation leaves its output and cache directories.

## Concurrency and ordering

- **Inside one host.** One asynchronous gate serializes every operation, as .NET's semaphore does. The
  invoker runs outside the gate, so invocations run concurrently with each other; each holds an in-flight
  count that deactivation waits on. `getData` is synchronous where .NET's waits on the gate: it reads a slot
  whose data was assigned before the slot became Active, in the same turn of the event loop, so it never sees
  a half-activated plugin. It is a deliberate difference.
- **Between processes, on one store.** Any number of .NET and Node hosts, in any mix, may share a store.
  Three things keep them apart:
  1. The **store lock** serializes every write that names a shared path: the lock commit, the final rename
     of a stored package, the refresh of a reused one, and prune. One attempt to take it:
     - on Windows only, opens `.store.lock` without sharing. A .NET host opens it the same way, so either
       side's open fails while the other holds it. This is what keeps out .NET hosts that predate the owner
       file, on Windows;
     - then places `.store.owner`: it writes its pid, host name, a random token and the time to a temporary
       file of its own, flushes it, and links it to `.store.owner` without replacing (a hard link in Node,
       `File.Move` without overwrite in .NET, which is a hard link on POSIX and a no-replace move on
       Windows), then deletes the temporary file. The owner file is therefore complete whenever it exists.
       Node cannot hold an exclusive file lock, and .NET's lock is only advisory on POSIX, so a no-replace
       link is the one primitive both runtimes share on every platform. A store must be on a file system with
       hard links (NTFS, ext4, APFS and the like).

     If the owner file is there, or is being deleted (`EPERM`, `EACCES` or `EBUSY` on Windows), the attempt
     closes `.store.lock` and waits 50 ms. Attempts stop after 10 seconds in all, so a waiter never holds
     `.store.lock` while it waits on the owner file, and two takers never hold one each. Releasing deletes
     the owner file only when it still holds this process's token (retrying a delete that a reader blocks),
     then closes `.store.lock`. Every reader of the owner and lock files opens them with read, write and
     delete sharing, so a reader never blocks a release or a commit.
  2. **Stale owners**: an owner is stale only when it names this host and a process id that is not running.
     The host name is `gethostname()` in both languages (`os.hostname()` in Node, `Dns.GetHostName()` in .NET),
     compared case-insensitively. To break one, a process places `.store.owner.break` the same way it places
     an owner file, with its own pid, host and token; reads the owner file again; deletes it only if it is
     still the one judged stale; places its own owner file while it still holds the break file; then deletes
     the break file if it still holds its token. A break file is itself stale only by the same rule (this
     host, a process that is gone) and is broken the same way; there is no age rule, so two breakers never
     both judge a live break file stale. A pid reused by a live process keeps an owner alive: the store fails
     closed and an operator removes the file.
  3. **Lock generations** turn a lost race into a `LockConflictError`, never a lost write: a commit checks,
     under the store lock, that it is exactly one generation past what is on disk, the generation of no file
     being 0.
  4. **Prune** removes a package directory only when no committed lock entry names it and it is older than
     the grace period, and a staging directory only when its owner process is gone from this host. Another
     host's package that is placed but not yet committed, or a copy still in progress, survives it. The .NET
     prune changes the same way in S9; today it deletes all of `staging/`.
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
| Stale owner files | Break only a same-machine owner whose process is gone, under a break lock judged by the same rule | Breaking by age, of the owner or of the break file: a long prune or a slow disk would lose its lock, and two breakers could each judge the other's fresh break file stale. Never breaking: one crash would leave the store unusable until someone deletes a file by hand, every time |
| Placing the owner file | Write a temporary file, then link it into place without replacing | An exclusive create followed by a write: a crash between them leaves an empty owner file that is never stale, and the store is busy for good |
| The job helper's start | The plugin is created inside the job (`PROC_THREAD_ATTRIBUTE_JOB_LIST`) | Start suspended, assign, resume, as .NET does: a helper that dies between start and assign leaves a suspended process outside any job |
| Ending a POSIX plugin | SIGINT to the plugin, then SIGKILL to its process group | Walking the process table by parent id, as .NET's tree kill does: Linux and macOS read it differently, and it misses orphans reparented to init, which the group still holds |
| Reparse points | Refused from the parent directory's listing, which marks every one as a link | Trusting lstat: it reads a cloud placeholder or a deduplicated file as a regular file, and throws `EACCES` on a reparse point no filter serves. Asking the job helper per file, the design's first idea: a process per file, for an answer the listing already gives |
| Hard links | Refused on every platform, by both hosts (S21) | Counting them on Windows only, as .NET did before S21: Node reads the link count everywhere at no cost, and a hard link into a stored package is how its bytes change after verification. .NET on a platform other than Windows, Linux or Apple's throws rather than assume one link |

## Open questions

None. The .NET hard-link gap was closed by S21: the .NET verifier counts links on POSIX too.
