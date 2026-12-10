# Decision log

Append-only. Newest at the top. The rejected alternatives are the point — without them, every future session relitigates the same choice.

Once the entries pass 64 KiB, `node tools/decisions.ts --rotate` moves the oldest word for word into `design/decisions/` and lists every entry in an `## Index` here; `--show "<words>"` prints an archived one.

## Open
<Questions still undecided. A *todo* noticed while building is a GitHub issue, not an entry here.>

### 2026-12-11 — S3: Node writes `+` as `\u002B`, as the .NET kit does
Context: S3.2 asks for byte-for-byte descriptors, and System.Text.Json's default encoder escapes `+`, which a valid descriptor can hold in a path or in a version's build metadata. JSON.stringify writes it literally.
Chosen: the Node builder escapes `+` after JSON.stringify. A schema-valid descriptor holds no other character either serializer escapes differently, and the descriptor is validated before it is written. The shared vector `package-descriptors.json` has a case for it.
Rejected: changing the .NET builder to a relaxed encoder, because 0.1.0 is released and its output would change; leaving the bytes to differ, because the signature covers canonical JSON but S3.2 asks for identical files.

### 2026-12-11 — S3: the Node builder refuses a directory entry that is neither a file, a directory nor a link
Context: the .NET builder lists every entry `EnumerateFiles` returns and would block reading a named pipe; the design says only that links are refused.
Chosen: Node refuses sockets, pipes and devices with an error naming the path.
Rejected: hashing them as .NET would, which can hang; skipping them, which would publish a descriptor that does not list everything in the directory.
