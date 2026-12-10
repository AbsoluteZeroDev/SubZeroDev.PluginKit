# Decision log

Append-only. Newest at the top. The rejected alternatives are the point — without them, every future session relitigates the same choice.

Once the entries pass 64 KiB, `node tools/decisions.ts --rotate` moves the oldest word for word into `design/decisions/` and lists every entry in an `## Index` here; `--show "<words>"` prints an archived one.

## Open
<Questions still undecided. A *todo* noticed while building is a GitHub issue, not an entry here.>

### 2026-12-11 — S3: Node writes `+` as `\u002B`, as the .NET kit does
Context: S3.2 asks for byte-for-byte descriptors, and System.Text.Json's default encoder escapes `+`, which a valid descriptor can hold in a path or in a version's build metadata. JSON.stringify writes it literally.
Chosen: the Node builder escapes `+` after JSON.stringify. A schema-valid descriptor holds no other character either serializer escapes differently, and the descriptor is validated before it is written. The shared vector `package-descriptors.json` has a case for it.
Rejected: changing the .NET builder to a relaxed encoder, because 0.1.0 is released and its output would change; leaving the bytes to differ, because the signature covers canonical JSON but S3.2 asks for identical files.

### 2026-12-11 — S3: the two builders may differ only on directories and manifests a package must not have
Context: S3.2 asks for identical descriptors. An independent review found inputs where the builders disagree, all outside what a valid package holds: a pipe, socket or device (.NET lists it and blocks reading it); a link to an empty directory (.NET sees no file through it and writes a descriptor); a Windows reparse point that is not a link, such as a cloud placeholder (.NET refuses it, Node's lstat reports a file); and a manifest the contract's schema rejects, which .NET binds case-insensitively into its model while Node checks only the six required string members.
Chosen: Node refuses every link, empty or not, and every entry that is not a file or directory, naming the path; it requires string schemaVersion, id, name, version, description and license. The shared vectors cover only valid packages and the refusals both builders share. The host validates the manifest and the package at install.
Rejected: mirroring System.Text.Json's binding rules in Node, which is large and would only agree on manifests the host refuses anyway; changing the released .NET 0.1.0 builder in a Node slice.
