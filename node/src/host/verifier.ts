// Package verification as the app-extension profile orders it (design/20-contract.md, invariants 7 and 8).
// Counterpart of the .NET PackageVerifier: the checks run in its order, and the outcome and detail are its
// strings. Release packages are checked file by file without following links; a listed file with more than
// one hard link is refused on every platform (the .NET verifier counts links on Windows only).
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { canonicalSha256Hex, tryParseStrictJson, type JsonValue } from '../json.js';
import type { PluginManifest } from '../model.js';
import { PackageBuilder, PackageModes, type PackageDescriptor, type PackageFile } from '../package.js';
import { validateContract, type ContractSchemaName } from '../schemas/index.js';
import { isInside, isReallyInside, linkCount, openNoLink } from './files.js';

/** Verification outcomes, in the order the profile checks them. */
export const PackageOutcomes = Object.freeze({
  Verified: 'verified',
  Development: 'development',
  SchemaInvalid: 'schema-invalid',
  DevelopmentRefused: 'development-refused',
  DescriptorInvalid: 'descriptor-invalid',
  PathCollision: 'path-collision',
  SignatureMissing: 'signature-missing',
  LinkRefused: 'link-refused',
  FileMissing: 'file-missing',
  UnlistedFile: 'unlisted-file',
  DigestMismatch: 'digest-mismatch',
  IdentityMismatch: 'identity-mismatch',
  SignatureInvalid: 'signature-invalid',
} as const);

/** Verifies a release package's Sigstore bundle against the host's trust policy. */
export interface PackageSignatureVerifier {
  /**
   * `descriptorBytes` are the exact bytes of `plugin-package.json` the bundle signs; `bundlePath` is the
   * absolute path of `plugin-package.sigstore.json`. True only when the signature is valid and its identity
   * is trusted.
   */
  verify(descriptorBytes: Uint8Array, bundlePath: string, signal?: AbortSignal): Promise<boolean>;
}

export interface PackagePolicy {
  /** Whether development packages (unsigned, unlisted, loaded in place) are accepted. */
  readonly allowDevelopment?: boolean;
  /** Skip the signature and stop at structural verification. For conformance corpora; a host never sets this. */
  readonly skipSignature?: boolean;
  /** Without one, every release package fails closed with `signature-invalid`. */
  readonly signatureVerifier?: PackageSignatureVerifier;
}

/** The extension descriptor's members a host reads. The schema allows more. */
export interface ExtensionDescriptor {
  readonly schemaVersion?: string;
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly requires: { readonly hostId: string; readonly hostApi: string; readonly pluginContractProfile: string };
  readonly dependencies?: readonly { readonly id: string; readonly range: string; readonly optional?: boolean }[];
  readonly contributions?: readonly {
    readonly id: string; readonly point: string; readonly pointApi: string; readonly kind: string;
    readonly command?: string; readonly data?: string; readonly dependsOn?: readonly string[];
  }[];
  readonly metadata?: JsonValue;
}

export interface PackageVerification {
  readonly outcome: string;
  readonly detail?: string;
  /** SHA-256 of the descriptor's RFC 8785 canonical form; the value the lock pins. */
  readonly contentDigest?: string;
  readonly descriptor?: PackageDescriptor;
  readonly manifest?: PluginManifest;
  readonly extension?: ExtensionDescriptor;
  /** Checks not run: development mode skips files and signature; a corpus run skips the signature. */
  readonly skippedChecks: readonly string[];
  /** The outcome is `verified` or `development`. */
  readonly isAccepted: boolean;
}

class LinkRefused extends Error {}

const maxDocumentBytes = 1024 * 1024;

function fail(outcome: string, detail?: string): PackageVerification {
  return Object.freeze({ outcome, ...(detail === undefined ? {} : { detail }), skippedChecks: [], isAccepted: false });
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export const PackageVerifier = Object.freeze({
  /** The most bytes read from a descriptor, manifest or extension document. */
  maxDocumentBytes,

  /** The number of hard links to the file at `path`. */
  linkCount,

  async verify(packageDirectory: string, policy: PackagePolicy, signal?: AbortSignal): Promise<PackageVerification> {
    signal?.throwIfAborted();
    const root = resolve(packageDirectory);

    // 1. The descriptor parses and is schema-valid.
    const descriptorBytes = await readDocument(join(root, PackageBuilder.fileName), signal);
    const descriptorValue = descriptorBytes === undefined ? undefined : tryParseStrictJson(descriptorBytes);
    if (descriptorBytes === undefined || descriptorValue === undefined) {
      return fail(PackageOutcomes.SchemaInvalid, 'the package descriptor is missing or is not JSON');
    }
    const descriptorSchema = validateContract('package-descriptor', descriptorValue);
    if (!descriptorSchema.valid) {
      return fail(PackageOutcomes.SchemaInvalid, `package descriptor: ${descriptorSchema.errors[0]}`);
    }
    const descriptor = descriptorValue as unknown as PackageDescriptor;
    const release = descriptor.mode === PackageModes.release;

    // 2. Development mode needs the host's opt-in.
    if (!release && policy.allowDevelopment !== true) return fail(PackageOutcomes.DevelopmentRefused);

    // 3. The app-extension profile needs an extension descriptor.
    if (descriptor.extension == null) return fail(PackageOutcomes.DescriptorInvalid, 'no extension descriptor is named');

    const skipped: string[] = [];
    if (release) {
      const failure = await verifyReleaseFiles(root, descriptor, signal);
      if (failure !== undefined) return failure;
    } else {
      skipped.push('files', 'signature');
    }

    // 10. Manifest and extension parse and are schema-valid.
    const manifestValue = await readJsonInside(root, descriptor.manifest, signal);
    const extensionValue = await readJsonInside(root, descriptor.extension, signal);
    if (manifestValue === undefined || extensionValue === undefined) {
      return fail(PackageOutcomes.SchemaInvalid, 'the manifest or extension descriptor is missing or is not JSON');
    }
    const schemaFailure = checkSchema('app-profile-manifest', manifestValue, 'manifest')
      ?? checkSchema('extension-descriptor', extensionValue, 'extension descriptor');
    if (schemaFailure !== undefined) return schemaFailure;
    const manifest = manifestValue as unknown as PluginManifest;
    const extension = extensionValue as unknown as ExtensionDescriptor;

    // 11. One identity across the three documents, compared as text.
    if (descriptor.pluginId !== manifest.id || descriptor.pluginId !== extension.pluginId
      || descriptor.pluginVersion !== manifest.version || descriptor.pluginVersion !== extension.pluginVersion) {
      return fail(PackageOutcomes.IdentityMismatch);
    }

    // 12. The signature, against the host's trust policy.
    if (release) {
      if (policy.skipSignature === true) {
        skipped.push('signature');
      } else if (policy.signatureVerifier === undefined) {
        return fail(PackageOutcomes.SignatureInvalid, 'no signature verifier is configured');
      } else if (!await policy.signatureVerifier.verify(descriptorBytes, join(root, PackageBuilder.signatureFileName), signal)) {
        return fail(PackageOutcomes.SignatureInvalid);
      }
    }

    return Object.freeze({
      outcome: release ? PackageOutcomes.Verified : PackageOutcomes.Development,
      contentDigest: canonicalSha256Hex(descriptorValue),
      descriptor,
      manifest,
      extension,
      skippedChecks: Object.freeze(skipped),
      isAccepted: true,
    });
  },
});

function checkSchema(name: ContractSchemaName, value: JsonValue, label: string): PackageVerification | undefined {
  const result = validateContract(name, value);
  return result.valid ? undefined : fail(PackageOutcomes.SchemaInvalid, `${label}: ${result.errors[0]}`);
}

async function verifyReleaseFiles(root: string, descriptor: PackageDescriptor, signal?: AbortSignal): Promise<PackageVerification | undefined> {
  const paths = descriptor.files.map((file) => file.path);
  for (let i = 1; i < paths.length; i++) {
    // UTF-16 code-unit order, as String.CompareOrdinal.
    if (paths[i - 1]! >= paths[i]!) {
      return fail(PackageOutcomes.DescriptorInvalid, 'files are not in strictly ascending ordinal order');
    }
  }

  if (!paths.includes(descriptor.manifest) || !paths.includes(descriptor.extension!)) {
    return fail(PackageOutcomes.DescriptorInvalid, 'the manifest or extension descriptor is not listed');
  }

  // 4. Paths are ASCII, so ASCII lowercase folding is exact.
  if (new Set(paths.map(asciiLower)).size !== paths.length) return fail(PackageOutcomes.PathCollision);

  // 5. A release package carries its signature bundle.
  if (!await isFile(join(root, PackageBuilder.signatureFileName))) return fail(PackageOutcomes.SignatureMissing);

  // 6. Walk without following links.
  let present: string[];
  try {
    present = (await walk(root)).filter((path) => path !== PackageBuilder.fileName && path !== PackageBuilder.signatureFileName);
  } catch (error) {
    if (error instanceof LinkRefused) return fail(PackageOutcomes.LinkRefused, error.message);
    throw error;
  }

  // 7, 8. Every listed file is present, and nothing else is.
  const presentSet = new Set(present);
  const listedSet = new Set(paths);
  const missing = paths.find((path) => !presentSet.has(path));
  if (missing !== undefined) return fail(PackageOutcomes.FileMissing, missing);
  const unlisted = present.find((path) => !listedSet.has(path));
  if (unlisted !== undefined) return fail(PackageOutcomes.UnlistedFile, unlisted);

  // 9. Links, then size, then the digest, never reading past the listed size.
  for (const file of descriptor.files) {
    signal?.throwIfAborted();
    const result = await checkFile(join(root, file.path), file, signal);
    if (result !== undefined) return result;
  }
  return undefined;
}

async function checkFile(path: string, file: PackageFile, signal?: AbortSignal): Promise<PackageVerification | undefined> {
  const handle = await openNoLink(path).catch((error: unknown) => {
    // A link put in place since the walk (POSIX only; Windows has no O_NOFOLLOW).
    if (errorCode(error) === 'ELOOP') return undefined;
    throw error;
  });
  if (handle === undefined) return fail(PackageOutcomes.LinkRefused, `${file.path} is a link`);
  try {
    const info = await handle.stat();
    if (info.nlink > 1) return fail(PackageOutcomes.LinkRefused, `${file.path} is a hard link`);
    if (info.size !== file.size) return fail(PackageOutcomes.DigestMismatch, `${file.path}: size differs`);

    const hash = createHash('sha256');
    const buffer = new Uint8Array(81920);
    let offset = 0;
    while (offset < file.size) {
      signal?.throwIfAborted();
      const want = Math.min(buffer.length, file.size - offset);
      const { bytesRead } = await handle.read(buffer, 0, want, offset);
      if (bytesRead === 0) return fail(PackageOutcomes.DigestMismatch, `${file.path}: shorter than listed`);
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return hash.digest('hex') === file.sha256 ? undefined : fail(PackageOutcomes.DigestMismatch, `${file.path}: digest differs`);
  } finally {
    await handle.close();
  }
}

// Relative paths, with forward slashes, of every non-directory entry under `root`, in the .NET walk's order: a
// stack of directories, each listed in the order the file system returns. Throws LinkRefused on any symbolic
// link or junction. Other Windows reparse points are read as what they appear to be (design/10-design.md).
async function walk(root: string): Promise<string[]> {
  if ((await lstat(root)).isSymbolicLink()) throw new LinkRefused('the package directory is itself a link');
  const result: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const name of await readdir(directory)) {
      const full = join(directory, name);
      const path = relative(root, full).replaceAll('\\', '/');
      const info = await lstat(full);
      if (info.isSymbolicLink()) throw new LinkRefused(`${path} is a link`);
      if (!isInside(root, full)) throw new LinkRefused(`${path} resolves outside the package`);
      if (info.isDirectory()) {
        pending.push(full);
      } else {
        result.push(path);
      }
    }
  }
  return result;
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function readDocument(path: string, signal?: AbortSignal): Promise<Uint8Array | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxDocumentBytes) return undefined;
    return await readFile(path, signal === undefined ? {} : { signal });
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

async function readJsonInside(root: string, relativePath: string, signal?: AbortSignal): Promise<JsonValue | undefined> {
  const full = resolve(root, relativePath);
  // Lexically inside, and inside once a linked parent directory is followed.
  if (!isInside(root, full) || !await isReallyInside(root, full)) return undefined;
  const bytes = await readDocument(full, signal);
  return bytes === undefined ? undefined : tryParseStrictJson(bytes);
}
