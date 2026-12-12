// Writes plugin-package.json for a plugin directory. Counterpart of the .NET PackageBuilder: the same
// file list, order, hashes and bytes, so a package built by either kit verifies the same way.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseStrictJson } from './json.js';
import { validateContract } from './schemas/index.js';

/** The package modes. A mode is stated, never inferred. */
export const PackageModes = Object.freeze({
  release: 'release',
  development: 'development',
} as const);

/** A package mode. */
export type PackageMode = (typeof PackageModes)[keyof typeof PackageModes];

/** One file a package carries. */
export interface PackageFile {
  /** Relative, with `/` separators. */
  readonly path: string;
  readonly size: number;
  /** Lowercase hex. */
  readonly sha256: string;
}

/** `plugin-package.json`: what a package contains. It states content, never trust. */
export interface PackageDescriptor {
  readonly schemaVersion: string;
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly mode: PackageMode;
  readonly manifest: string;
  readonly extension?: string;
  readonly files: readonly PackageFile[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Options for {@link PackageBuilder.writeDescriptor}. */
export interface PackageDescriptorOptions {
  /** Defaults to `release`. */
  readonly mode?: PackageMode;
  /** The manifest, relative to the directory. Defaults to `plugin.json`. */
  readonly manifestPath?: string;
  /** The extension descriptor, relative to the directory. Defaults to `extension.json`; `null` omits it. */
  readonly extensionPath?: string | null;
  /** Aborts hashing. */
  readonly signal?: AbortSignal;
}

/** Writes the package descriptor for a plugin directory. */
export const PackageBuilder = Object.freeze({
  /** The descriptor's file name. */
  fileName: 'plugin-package.json',
  /** The signature's file name, written by the publishing pipeline. */
  signatureFileName: 'plugin-package.sigstore.json',

  /**
   * Lists every file under `directory` (except the descriptor and its signature) with its size and
   * SHA-256, reads the plugin ID and version from the manifest, and writes `plugin-package.json`. Links
   * are refused, because a host refuses them too. A release package still needs a signature from the
   * publishing pipeline.
   */
  async writeDescriptor(directory: string, options: PackageDescriptorOptions = {}): Promise<PackageDescriptor> {
    const root = resolve(directory);
    const mode = options.mode ?? PackageModes.release;
    const manifestPath = options.manifestPath ?? 'plugin.json';
    const extensionPath = options.extensionPath === undefined ? 'extension.json' : options.extensionPath;

    const manifest = parseStrictJson(await readFile(join(root, manifestPath), options.signal ? { signal: options.signal } : {}));
    if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
      throw new TypeError(`${manifestPath} is not a JSON object`);
    }
    // The string members the .NET kit's manifest model requires. A manifest the contract's schema rejects
    // for other reasons is the host's to refuse at install; the two builders need not agree on it.
    const members = manifest as Record<string, unknown>;
    const missing = ['schemaVersion', 'id', 'name', 'version', 'description', 'license'].filter((m) => typeof members[m] !== 'string');
    if (missing.length > 0) {
      throw new TypeError(`${manifestPath} needs string members: ${missing.join(', ')}`);
    }
    const id = members['id'] as string;
    const version = members['version'] as string;

    const files: PackageFile[] = [];
    for (const relativePath of await listFiles(root, '')) {
      if (relativePath === PackageBuilder.fileName || relativePath === PackageBuilder.signatureFileName) {
        continue;
      }

      const full = join(root, ...relativePath.split('/'));
      const info = await lstat(full);
      const hash = createHash('sha256');
      await pipeline(createReadStream(full, options.signal ? { signal: options.signal } : {}), hash);
      files.push({ path: relativePath, size: info.size, sha256: hash.digest('hex') });
    }
    files.sort((a, b) => ordinal(a.path, b.path));

    const manifestEntry = manifestPath.replaceAll('\\', '/');
    const extensionEntry = extensionPath === null ? null : extensionPath.replaceAll('\\', '/');
    const descriptor: PackageDescriptor = {
      schemaVersion: schemaVersionFor(files, manifestEntry, extensionEntry),
      pluginId: id,
      pluginVersion: version,
      mode,
      manifest: manifestEntry,
      ...(extensionEntry === null ? {} : { extension: extensionEntry }),
      files,
    };

    const result = validateContract('package-descriptor', descriptor);
    if (!result.valid) {
      throw new Error(`the package descriptor is invalid: ${result.errors.join('; ')}`);
    }

    const target = join(root, PackageBuilder.fileName);
    const temporary = `${target}.${randomUUID().replaceAll('-', '')}.tmp`;
    try {
      await writeFile(temporary, formatDescriptor(descriptor), { flag: 'wx' });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }

    return deepFreeze(descriptor);
  },
});

/**
 * The descriptor as the .NET kit writes it: two-space indentation, LF, one trailing newline, and `+`
 * escaped as `+` the way System.Text.Json's default encoder does. A valid descriptor holds no other
 * character that encoder escapes: its strings are restricted to ASCII letters, digits and `.-_+/`.
 */
function formatDescriptor(descriptor: PackageDescriptor): string {
  return JSON.stringify(descriptor, null, 2).replaceAll('+', '\\u002B') + '\n';
}

/**
 * Every regular file under `directory`, as `/`-separated paths relative to the root. Refuses any link or
 * Windows reparse point, as the .NET builder does: the listing marks every reparse point as a link, which
 * lstat does not.
 */
async function listFiles(root: string, prefix: string): Promise<string[]> {
  const found: string[] = [];
  const directory = prefix === '' ? root : join(root, ...prefix.split('/'));
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = entry.name;
    const relativePath = prefix === '' ? name : `${prefix}/${name}`;
    if (entry.isSymbolicLink()) {
      throw new Error(`${relativePath} is a link; packages cannot contain links`);
    }
    const info = await lstat(join(directory, name));
    if (info.isSymbolicLink()) {
      throw new Error(`${relativePath} is a link; packages cannot contain links`);
    }
    if (info.isDirectory()) {
      found.push(...(await listFiles(root, relativePath)));
    } else if (info.isFile()) {
      found.push(relativePath);
    } else {
      throw new Error(`${relativePath} is not a regular file; packages hold only files and directories`);
    }
  }

  return found;
}

/**
 * The lowest descriptor schema version that admits every path: 1.1.0 added `@` to the path alphabet, for scoped
 * npm packages under `node_modules/@scope/name`. Anything else stays 1.0.0, which hosts that predate 1.1 still accept.
 */
function schemaVersionFor(files: readonly PackageFile[], manifest: string, extension: string | null): string {
  const hasAt = (path: string): boolean => path.includes('@');
  return hasAt(manifest) || (extension !== null && hasAt(extension)) || files.some((f) => hasAt(f.path)) ? '1.1.0' : '1.0.0';
}

/** Ordinal order: UTF-16 code units, which for the descriptor's ASCII paths is UTF-8 byte order. */
function ordinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const member of Object.values(value)) deepFreeze(member);
    Object.freeze(value);
  }
  return value;
}
