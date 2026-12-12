# Decision log

Append-only. Newest at the top. The rejected alternatives are the point — without them, every future session relitigates the same choice.

Once the entries pass 64 KiB, `node tools/decisions.ts --rotate` moves the oldest word for word into `design/decisions/` and lists every entry in an `## Index` here; `--show "<words>"` prints an archived one.

## Open
<Questions still undecided. A *todo* noticed while building is a GitHub issue, not an entry here.>

### 2026-12-12 — S19: the Node host finds Windows reparse points in the parent's listing
Context: .NET refuses every Windows reparse point in a package. The Node design left this open, because lstat reports only symbolic links, junctions and app execution aliases as links: it reads a reparse point a file system filter serves (a cloud placeholder, a deduplicated file) as a regular file, and throws `EACCES` on one no filter serves, which the Node verifier passed on as a raw error. The design's idea was to ask the job helper per file.
Chosen: libuv takes a listed entry's type from `FILE_ATTRIBUTE_REPARSE_POINT`, so `readdir` with file types marks every reparse point as a link. The verifier walk and the builder judge each entry from the listing before lstat; single-path checks (discovery, entrypoint, `PackageFiles.read`, envelope artifacts) list the parent and look the name up, ignoring case and trailing dots and spaces as Windows does. Off Windows the check is a no-op.
Rejected: a job-helper call per file (a process per file for what the listing already says); lstat alone (lets placeholders through); refusing on `EACCES` alone (a file can be unreadable for other reasons, and a served reparse point never raises it).
Unknown: whether a future libuv stops marking reparse points as links in listings; the Windows tests would fail if it did.

### 2026-12-11 — Node host: .NET and Node hosts share a store through an owner file
Context: the owner wants .NET and Node hosts to use one store at the same time. The .NET store serializes writers with `.store.lock` opened without sharing, which excludes only on Windows (on POSIX .NET's lock is advisory and Node takes none), and Node can neither open a file without sharing nor take `flock`.
Chosen: both languages take `.store.lock` (Windows only, for hosts that predate this change) and then place `.store.owner` by linking a complete temporary file into place without replacing, holding pid, host name, a random token and the time. A same-host owner whose pid is dead is broken under `.store.owner.break`, which is placed and judged the same way; any other owner is never broken, and the store is busy (fail closed). One 10 s budget covers all attempts, and `.store.lock` is released between them. Readers share read, write and delete. Prune keeps young unreferenced packages and live owners' staging directories. The lock file format and generations do not change.
Rejected: `.store.lock` alone (no exclusion between Node hosts); a lock directory (no place for the owner, so no stale detection); an exclusive create then a write (a crash between them leaves an empty owner that is never stale); age-based breaking of the owner or the break file (a slow prune loses its lock; two breakers delete each other's break files); one host per store (the owner asked for concurrent hosts).
Unknown: whether a host name and pid identify a process well enough on network shares and in containers that share a host name; the design fails closed there.

### 2026-12-11 — Node host: a NativeAOT job helper contains plugins on Windows
Context: the owner requires the Node host to end a plugin's whole process tree on Windows as the .NET host does, with a Job Object. Node has no Job Object API, and the owner chose not to add a native npm dependency or node-gyp.
Chosen: a small C# program, built with NativeAOT in this repository and shipped in the npm tarball, creates a kill-on-close job whose handle only it holds, creates the plugin inside it (`PROC_THREAD_ATTRIBUTE_JOB_LIST`), waits on the plugin and on the host process, closes the job when either ends, and exits with the plugin's code. The host reads the argument vector from a spec file and a start report from a status file, and ends the tree by terminating the helper. win-x64 always ships; win-arm64 ships if the x64 runner can cross-compile it, else arm64 runs the x64 helper under emulation. On POSIX the plugin gets its own process group, which is killed when the plugin ends.
Rejected: `taskkill /T` (walks parent ids, misses orphans and races children being started); an N-API addon or FFI (prebuilt binaries per Node version or a compiler on install, plus a dependency); weaker containment than .NET (the owner ruled it out); a suspended start then assign, as .NET does (a helper that dies between them leaves a suspended process outside any job); passing the argument vector on the helper's command line (two quoting rules between Node and the plugin); exit codes for helper failures (they collide with the plugin's).
Unknown: whether the Windows x64 runner can cross-compile the win-arm64 helper; S8 finds out, and the x64 fallback covers either answer.

### 2026-12-11 — Node host: a TypeScript port, shipped as the `host` subpath
Context: the Node package covered authoring only. The owner asked for a Node host surface that mirrors the .NET `PluginHost`.
Chosen: port `SubZeroDev.PluginKit.Hosting` module by module to TypeScript, with the .NET check order, reason strings and limits, and ship it as `@subzerodevelopment/plugin-kit/host` in the same package and version. Ajv stays the only runtime dependency. The contract's corpora and a Node mirror of the .NET lifecycle suite hold the two hosts together.
Rejected: a sidecar that drives the .NET host (every Node host would need .NET); a fresh Node design (the hosts would drift); a separate npm package (a second publisher and version line, and shared modules duplicated or split out).
Unknown: none.

### 2026-12-11 — S7: a package path may hold `@`; the builders write the lowest descriptor version that fits
Context: the S4 entry below shipped the kit under an npm alias because the contract's path alphabet refused `@`, and it rejected widening the alphabet as the contract's decision. The contract made it: PluginContract ADR-006 adds `@` in package descriptor schema 1.1.0 (profile 1.1.0), and refuses `@` in a descriptor that declares 1.0.x. This supersedes the S4 alias entry and the alias half of the npm-scope entry. Separately, the repository went public on 2026-12-11, so the S5 entry's private-repository context no longer holds: npm now adds provenance with no workflow change, as S5 planned.
Chosen: the contract submodule moves to that commit. Schema `$id`s are read from the embedded schemas, in both languages, instead of being built from a fixed 1.0.0, since the schemas now version apart. Both builders write `schemaVersion` 1.1.0 when the manifest, the extension or any file path holds `@`, and 1.0.0 otherwise. The Node fixture ships the kit at `node_modules/@subzerodevelopment/plugin-kit` and imports it by its own name; the README drops the alias.
Rejected: always writing 1.1.0 (a host on PluginKit 0.2.0 or earlier would refuse every new package, not only the ones that need `@`); a per-schema version table in code (one more place to change at each contract bump, and it can disagree with the embedded file).
Unknown: none.

### 2026-12-11 — S6: the release checks npm by exchanging its OIDC token before the NuGet push
Context: the S5 review left two gaps. CI ran `npm pack --dry-run` but checked nothing in its output, and the release job learned whether npm would take the release only after NuGet had it, so a gap in the npm setup left NuGet ahead.
Chosen: `npm run check:pack` lists what `npm pack` would ship and fails on any file but package.json, the licence, a README and `dist/**/*.js` with matching `.d.ts`, or on a missing export target; CI and the release job run it. Before the NuGet push the release job runs `check-npm-release.mjs`, which fails if the version is already on npm, then exchanges the run's GitHub OIDC token for an npm token at the endpoint `npm publish` uses, and discards the token. The npm upgrade moved before the NuGet push as well.
Rejected: `npm publish --dry-run` (it does not authenticate, so it proves nothing about the trusted publisher); publishing to npm first (npm cannot take a version back, NuGet's push already skips duplicates); a list of every expected file (it would change with each new module, where the rule does not).
Unknown: whether the exchange fails when the trusted publisher allows only `npm stage publish`; if it succeeds, that setting still fails at the publish step, after NuGet.

### 2026-12-11 — S5: npm publishes the tarball CI packed, after NuGet, without `--provenance`
Context: the repository is private, and npm generates no provenance statement for a private repository; npm's docs say provenance is not supported for private repositories. The owner has not decided whether the repository goes public. npm trusted publishing needs npm 11.5.1 or later.
Chosen: the release job packs the Node package after the tests, uploads the tarball with the .NET packages, and publishes that file after the NuGet push. It passes no `--provenance`: under trusted publishing npm adds provenance on its own when the repository is public, so making it public later needs no workflow change. S5.2 now reads "with provenance once the repository is public". The job upgrades npm only if the runner's is older than 11.5.1. A pre-release version is published under the dist-tag `next`, since npm refuses one without a dist-tag and `latest` should stay a release.
Rejected: `--provenance` (fails while private); publishing before NuGet (a NuGet failure would leave npm ahead, and npm refuses to republish a version, while NuGet's push already skips duplicates on a re-run); a second workflow for npm (the trusted publisher names one workflow file, and one tag should release both).

### 2026-12-11 — The npm package is `@subzerodevelopment/plugin-kit`
Context: the owner created the npm organization `subzerodevelopment`, so the scope is `@subzerodevelopment`, not the `@subzerodev` the design assumed.
Chosen: rename the package to `@subzerodevelopment/plugin-kit` before its first publish. The import alias the README recommends stays `subzerodev-plugin-kit`, since an alias is the plugin's own name for the kit.
Rejected: keeping `@subzerodev` (the owner does not hold that scope); renaming the alias too (it would change the fixture and every plugin's import for no gain).

### 2026-12-11 — S4: the Node fixture ships the kit under the npm alias `subzerodev-plugin-kit`
Context: the contract's `packagePath` admits only letters, digits and `. _ + -`, on purpose, so host languages agree on case and normalization. npm installs a scoped package at `node_modules/@subzerodevelopment/plugin-kit`, which a package descriptor therefore cannot list; the first Node fixture build was refused for exactly that.
Chosen: the fixture imports `subzerodev-plugin-kit`, the name `npm install subzerodev-plugin-kit@npm:@subzerodevelopment/plugin-kit` installs the kit under, and the README tells plugin authors to do the same, once the kit is on npm (S5), or bundle. The tests assemble that layout from `node/` (package.json, dist, and the runtime dependencies npm installed there) with no network access.
Rejected: widening the contract's path alphabet, which is the contract's decision and not this kit's; renaming the npm package to an unscoped name before its first release, which the design does not ask for; requiring a bundler, which adds a build step and a download to every plugin.

### 2026-12-11 — S4: one lifecycle suite, run once per fixture runtime
Context: S4.2 asks the .NET PluginHost to pass every lifecycle test against the Node fixture.
Chosen: HostLifecycleTests is abstract and takes the runtime; DotNetHostLifecycleTests and NodeHostLifecycleTests run the same 17 tests. The Node fixture has its own plugin.json and main.mjs and shares the .NET fixture's extension, schemas and data, read from its source directory; a test asserts the two manifests differ only in their runtimes.
Rejected: a separate Node test class, which would drift from the .NET one; copies of the shared files, which could drift as well.

### 2026-12-11 — S3: Node writes `+` as `\u002B`, as the .NET kit does
Context: S3.2 asks for byte-for-byte descriptors, and System.Text.Json's default encoder escapes `+`, which a valid descriptor can hold in a path or in a version's build metadata. JSON.stringify writes it literally.
Chosen: the Node builder escapes `+` after JSON.stringify. A schema-valid descriptor holds no other character either serializer escapes differently, and the descriptor is validated before it is written. The shared vector `package-descriptors.json` has a case for it.
Rejected: changing the .NET builder to a relaxed encoder, because 0.1.0 is released and its output would change; leaving the bytes to differ, because the signature covers canonical JSON but S3.2 asks for identical files.

### 2026-12-11 — S3: the two builders may differ only on directories and manifests a package must not have
Context: S3.2 asks for identical descriptors. An independent review found inputs where the builders disagree, all outside what a valid package holds: a pipe, socket or device (.NET lists it and blocks reading it); a link to an empty directory (.NET sees no file through it and writes a descriptor); a Windows reparse point that is not a link, such as a cloud placeholder (.NET refuses it, Node's lstat reports a file); and a manifest the contract's schema rejects, which .NET binds case-insensitively into its model while Node checks only the six required string members.
Chosen: Node refuses every link, empty or not, and every entry that is not a file or directory, naming the path; it requires string schemaVersion, id, name, version, description and license. The shared vectors cover only valid packages and the refusals both builders share. The host validates the manifest and the package at install.
Rejected: mirroring System.Text.Json's binding rules in Node, which is large and would only agree on manifests the host refuses anyway; changing the released .NET 0.1.0 builder in a Node slice.
