// The plugin store and its lock (design/10-design.md, `host/store`). Counterpart of the .NET PluginStore and
// PluginLock: the same layout, the same lock bytes, and the same store lock, so .NET and Node hosts can share
// one store at once.
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { chmod, mkdir, open, readdir, rename, rm, rmdir, stat, utimes } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseStrictJson, type JsonValue } from '../json.js';
import { PackageBuilder, PackageModes, type PackageDescriptor } from '../package.js';
import { isInside, PackageFileError, PackageFiles } from './files.js';
import { isProcessRunning, thisHost, withStoreLock } from './store-lock.js';
import { PackageOutcomes, PackageVerifier, type PackagePolicy, type PackageVerification } from './verifier.js';

export type PackageMode = (typeof PackageModes)[keyof typeof PackageModes];

/** The active plugin set of a store: what `plugins.lock.json` holds. */
export interface PluginLock {
  /** The format of the file; always 1. */
  readonly lockVersion: 1;
  /** Increases by one on every commit, so two writers cannot both replace the same lock. */
  readonly generation: number;
  /** The host the set was resolved for. */
  readonly hostId: string;
  /** One entry per plugin ID, sorted by ID. */
  readonly plugins: readonly LockEntry[];
}

/** One locked plugin. */
export interface LockEntry {
  readonly id: string;
  readonly version: string;
  /** SHA-256 of the package descriptor's canonical JSON. */
  readonly contentDigest: string;
  readonly mode: PackageMode;
  /** Store-relative for a release; absolute for a development package. */
  readonly path: string;
  /** The runtime ID selected from the manifest. */
  readonly runtime?: string;
  readonly grantedCapabilities: readonly string[];
  /** Secret IDs granted when the entry was committed. Values are never stored. */
  readonly grantedSecrets: readonly string[];
}

/** The result of storing a package: its verification and, when accepted, where it now lives. */
export interface StoredPackage {
  /** The verification of the stored copy, or of the source when it was refused. */
  readonly verification: PackageVerification;
  /** The absolute directory of the stored package; absent when refused. */
  readonly directory?: string;
  /** The path a lock entry records: store-relative for a release, absolute for development. */
  readonly lockPath?: string;
}

/** A lock commit lost a race with another writer; the lock is unchanged. */
export class LockConflictError extends Error {
  readonly code = 'lock-conflict' as const;

  constructor(message: string) {
    super(message);
    this.name = 'LockConflictError';
  }
}

const lockFileName = 'plugins.lock.json';
const pruneGraceMs = 60 * 60 * 1000;
const retryMs = 50;
const retryBudgetMs = 10_000;
// Windows: a reader without delete sharing, an indexer or a scanner holds the file for a moment.
const transientCodes = new Set(['EPERM', 'EACCES', 'EBUSY']);
const lowerHexToken = /^[0-9a-f]{32}$/;
const digitsOnly = /^[0-9]+$/;

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

// System.Text.Json's default encoder: printable ASCII except "&'+<>` and backslash passes through; the
// rest is escaped, with short forms for \b \t \n \f \r and upper-case \uXXXX per UTF-16 unit otherwise.
function jsonString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    switch (unit) {
      case 0x08: out += '\\b'; continue;
      case 0x09: out += '\\t'; continue;
      case 0x0a: out += '\\n'; continue;
      case 0x0c: out += '\\f'; continue;
      case 0x0d: out += '\\r'; continue;
      case 0x5c: out += '\\\\'; continue;
    }
    const escaped = unit < 0x20 || unit > 0x7e
      || unit === 0x22 || unit === 0x26 || unit === 0x27 || unit === 0x2b
      || unit === 0x3c || unit === 0x3e || unit === 0x60;
    out += escaped ? `\\u${unit.toString(16).toUpperCase().padStart(4, '0')}` : value[i];
  }
  return `${out}"`;
}

const stringArray = (values: readonly string[]) => `[${values.map(jsonString).join(',')}]`;

function invalid(message: string): never {
  throw new SyntaxError(`plugins.lock.json: ${message}`);
}

type JsonObject = { readonly [member: string]: JsonValue };

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(object: JsonObject, name: string, where: string): string {
  const value = object[name];
  if (typeof value !== 'string') invalid(`${where}${name} is required and must be a string`);
  return value;
}

function stringList(object: JsonObject, name: string, where: string): string[] {
  const value = object[name];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    invalid(`${where}${name} must be an array of strings`);
  }
  return value as string[];
}

function integer(object: JsonObject, name: string, fallback: number): number {
  const value = object[name];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(`${name} must be an integer`);
  return value;
}

function lockFromJson(value: JsonValue): PluginLock {
  if (!isObject(value)) invalid('the lock is not a JSON object');
  const lockVersion = integer(value, 'lockVersion', 1);
  if (lockVersion !== 1) invalid(`lockVersion ${lockVersion} is not supported`);
  const plugins = value.plugins ?? [];
  if (!Array.isArray(plugins)) invalid('plugins must be an array');
  return {
    lockVersion: 1,
    generation: integer(value, 'generation', 0),
    hostId: requiredString(value, 'hostId', ''),
    plugins: plugins.map((item, index) => {
      if (!isObject(item)) invalid(`plugins[${index}] is not a JSON object`);
      const where = `plugins[${index}].`;
      const runtime = item.runtime;
      if (runtime !== undefined && runtime !== null && typeof runtime !== 'string') invalid(`${where}runtime must be a string`);
      return {
        id: requiredString(item, 'id', where),
        version: requiredString(item, 'version', where),
        contentDigest: requiredString(item, 'contentDigest', where),
        mode: requiredString(item, 'mode', where) as PackageMode,
        path: requiredString(item, 'path', where),
        ...(typeof runtime === 'string' ? { runtime } : {}),
        grantedCapabilities: stringList(item, 'grantedCapabilities', where),
        grantedSecrets: stringList(item, 'grantedSecrets', where),
      };
    }),
  };
}

const byId = (a: LockEntry, b: LockEntry) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const PluginLocks = Object.freeze({
  /** The lock's file name under a store root. */
  fileName: lockFileName,

  /** The entry for `pluginId`, if any. */
  find(lock: PluginLock, pluginId: string): LockEntry | undefined {
    return lock.plugins.find((entry) => entry.id === pluginId);
  },

  /** A copy with `entry` in place of any entry with the same ID, sorted by ID (ordinal). */
  with(lock: PluginLock, entry: LockEntry): PluginLock {
    return { ...lock, plugins: [...lock.plugins.filter((p) => p.id !== entry.id), entry].sort(byId) };
  },

  /** A copy without the entry for `pluginId`. */
  without(lock: PluginLock, pluginId: string): PluginLock {
    return { ...lock, plugins: lock.plugins.filter((p) => p.id !== pluginId) };
  },

  /**
   * The text of `plugins.lock.json` for `lock`, byte for byte what the .NET host writes: compact JSON in its
   * member order and escaping, with the computed `isDevelopment`, and a final newline.
   */
  serialize(lock: PluginLock): string {
    const entries = lock.plugins.map((entry) => '{'
      + `"id":${jsonString(entry.id)},"version":${jsonString(entry.version)}`
      + `,"contentDigest":${jsonString(entry.contentDigest)},"mode":${jsonString(entry.mode)}`
      + `,"path":${jsonString(entry.path)}`
      + (entry.runtime === undefined || entry.runtime === null ? '' : `,"runtime":${jsonString(entry.runtime)}`)
      + `,"grantedCapabilities":${stringArray(entry.grantedCapabilities)}`
      + `,"grantedSecrets":${stringArray(entry.grantedSecrets)}`
      + `,"isDevelopment":${entry.mode === PackageModes.development}}`);
    return `{"lockVersion":${lock.lockVersion},"generation":${lock.generation},"hostId":${jsonString(lock.hostId)}`
      + `,"plugins":[${entries.join(',')}]}\n`;
  },

  /** Parses the text of `plugins.lock.json`. Throws `SyntaxError` when it is not a valid lock. */
  parse(text: string): PluginLock {
    return lockFromJson(parseStrictJson(text));
  },
});

// Retries an operation a moment's sharing conflict on Windows can fail, as .NET's StoreLock.Retry does. On
// POSIX those codes mean a real permission error, so it is not retried there.
async function retry<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const started = performance.now();
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (process.platform !== 'win32' || !transientCodes.has(errorCode(error) ?? '')
        || performance.now() - started >= retryBudgetMs) {
        throw error;
      }
    }
    signal?.throwIfAborted();
    await delay(retryMs);
  }
}

async function directories(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => join(path, entry.name));
}

async function files(path: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(path, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) found.push(join(entry.parentPath, entry.name));
  }
  return found;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then((info) => info.isDirectory(), () => false);
}

async function touch(directory: string): Promise<void> {
  const info = await stat(directory);
  await utimes(directory, info.atime, new Date());
}

async function markReadOnly(directory: string): Promise<void> {
  for (const file of await files(directory)) {
    const info = await stat(file);
    await chmod(file, info.mode & 0o7555);
  }
}

async function deleteTree(directory: string): Promise<void> {
  if (!await exists(directory)) return;
  for (const file of await files(directory)) {
    await chmod(file, 0o666);
  }
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: retryMs });
}

async function deleteIfEmpty(directory: string): Promise<void> {
  if (await exists(directory) && (await readdir(directory)).length === 0) {
    await rmdir(directory);
  }
}

// A staging directory is <host>-<pid>-<token>; it is abandoned when it names this host and a process that is
// gone. One named otherwise (a host before the store lock named it by a GUID) is abandoned once it is older
// than the grace period.
function isAbandoned(name: string, ageMs: number, graceMs: number): boolean {
  const tokenAt = name.lastIndexOf('-');
  const pidAt = tokenAt > 0 ? name.lastIndexOf('-', tokenAt - 1) : -1;
  const pidText = pidAt > 0 ? name.slice(pidAt + 1, tokenAt) : '';
  const pid = digitsOnly.test(pidText) ? Number(pidText) : 0;
  if (pidAt <= 0 || !lowerHexToken.test(name.slice(tokenAt + 1)) || pid <= 0 || pid > 0x7fff_ffff) {
    return ageMs > graceMs;
  }
  return name.slice(0, pidAt).toLowerCase() === thisHost().toLowerCase() && !isProcessRunning(pid);
}

/**
 * Immutable, versioned package storage plus the lock that names the active set. Layout under `root`:
 * `packages/<id>/<version>/<digest>/` for installed releases, `staging/<host>-<pid>-<token>/` for copies in
 * progress, and `plugins.lock.json`. A package directory is written once, by an atomic rename of a verified
 * staging copy, and never changed; the active set changes only when the lock is atomically replaced. Every
 * write that names a shared path takes the store lock, which .NET and Node hosts share.
 */
export class PluginStore {
  readonly root: string;
  readonly packagesDirectory: string;
  readonly lockPath: string;
  readonly #stagingDirectory: string;

  /** Creates a store rooted at `root`, creating the directory if needed. */
  constructor(root: string) {
    if (root.length === 0) throw new TypeError('root is empty.');
    this.root = resolve(root);
    mkdirSync(this.root, { recursive: true });
    this.packagesDirectory = join(this.root, 'packages');
    this.lockPath = join(this.root, lockFileName);
    this.#stagingDirectory = join(this.root, 'staging');
  }

  /** Reads the lock, or returns undefined when none has been committed. */
  readLock(): PluginLock | undefined {
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(this.lockPath);
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return undefined;
      throw error;
    }
    return lockFromJson(parseStrictJson(bytes));
  }

  /** The absolute directory of a locked package. */
  directoryOf(entry: LockEntry): string {
    if (entry.mode === PackageModes.development) return resolve(entry.path);
    const full = PackageFiles.resolveInside(this.root, entry.path);
    if (!isInside(this.packagesDirectory, full)) {
      throw new PackageFileError(`${entry.id}: locked path is outside the package store`);
    }
    return full;
  }

  /**
   * Verifies `sourceDirectory` and, for a release, copies it into the store. The copy is verified again
   * before the rename that makes it visible, so what is stored is exactly what was verified. A development
   * package is not copied: it is recorded by absolute path. The lock is not touched.
   */
  async store(sourceDirectory: string, policy: PackagePolicy, signal?: AbortSignal): Promise<StoredPackage> {
    const source = resolve(sourceDirectory);
    const verification = await PackageVerifier.verify(source, policy, signal);
    if (!verification.isAccepted) return { verification };

    const descriptor = verification.descriptor!;
    if (descriptor.mode === PackageModes.development) {
      return { verification, directory: source, lockPath: source };
    }

    const digest = verification.contentDigest!;
    const lockPath = ['packages', descriptor.pluginId, descriptor.pluginVersion, digest].join('/');
    const target = join(this.root, 'packages', descriptor.pluginId, descriptor.pluginVersion, digest);

    if (await this.#refresh(target)) return this.#existing(target, lockPath, digest, policy, signal);

    const staging = join(this.#stagingDirectory, `${thisHost()}-${process.pid}-${randomBytes(16).toString('hex')}`);
    try {
      await copyPackage(source, staging, descriptor, signal);
      const staged = await PackageVerifier.verify(staging, policy, signal);
      if (!staged.isAccepted || staged.contentDigest !== digest) {
        return {
          verification: staged.isAccepted
            ? failure(PackageOutcomes.DigestMismatch, 'the package changed while it was being copied')
            : staged,
        };
      }

      await markReadOnly(staging);
      const moved = await withStoreLock(this.root, async () => {
        // Under the lock: a prune removes empty version and id directories.
        await mkdir(dirname(target), { recursive: true });
        if (!await exists(target)) {
          await retry(() => rename(staging, target), signal);
          return true;
        }
        await touch(target);
        return false;
      }, signal === undefined ? {} : { signal });
      if (moved) return { verification: staged, directory: target, lockPath };
      return await this.#existing(target, lockPath, digest, policy, signal);
    } finally {
      await deleteTree(staging);
    }
  }

  /**
   * Atomically replaces the lock with `next`. Its generation must be one more than the committed lock's (or 1
   * when none exists); otherwise another writer got there first and `LockConflictError` is thrown with the
   * lock unchanged.
   */
  async commitLock(next: PluginLock): Promise<void> {
    await withStoreLock(this.root, async () => {
      const expected = (this.readLock()?.generation ?? 0) + 1;
      if (next.generation !== expected) {
        throw new LockConflictError(`lock generation ${next.generation} does not follow the committed generation ${expected - 1}`);
      }

      const temporary = join(this.root, `.${lockFileName}.${randomBytes(16).toString('hex')}.tmp`);
      try {
        const handle = await open(temporary, 'wx');
        try {
          await handle.writeFile(PluginLocks.serialize(next), 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        // A reader without delete sharing (a host before the store lock) blocks the rename; retry it.
        await retry(() => rename(temporary, this.lockPath));
      } finally {
        await rm(temporary, { force: true });
      }
    });
  }

  /**
   * Deletes installed package directories that the committed lock does not name and that are older than an
   * hour (younger ones may belong to an install another host has not committed yet), and staging copies whose
   * process on this machine is gone. Returns how many package directories were removed.
   */
  prune(): Promise<number> {
    return this.#pruneOlderThan(pruneGraceMs);
  }

  async #pruneOlderThan(graceMs: number): Promise<number> {
    return withStoreLock(this.root, async () => {
      const now = Date.now();
      const fold = process.platform === 'win32' ? (path: string) => path.toLowerCase() : (path: string) => path;
      const keep = new Set((this.readLock()?.plugins ?? [])
        .filter((entry) => entry.mode !== PackageModes.development)
        .map((entry) => fold(resolve(this.root, entry.path))));

      let removed = 0;
      if (await exists(this.packagesDirectory)) {
        for (const idDirectory of await directories(this.packagesDirectory)) {
          for (const versionDirectory of await directories(idDirectory)) {
            for (const digestDirectory of await directories(versionDirectory)) {
              if (!keep.has(fold(resolve(digestDirectory)))
                && now - (await stat(digestDirectory)).mtimeMs > graceMs) {
                await deleteTree(digestDirectory);
                removed++;
              }
            }
            await deleteIfEmpty(versionDirectory);
          }
          await deleteIfEmpty(idDirectory);
        }
      }

      if (await exists(this.#stagingDirectory)) {
        for (const staging of await directories(this.#stagingDirectory)) {
          const age = now - (await stat(staging)).mtimeMs;
          if (isAbandoned(staging.slice(this.#stagingDirectory.length + 1), age, graceMs)) {
            await deleteTree(staging);
          }
        }
      }
      return removed;
    });
  }

  // Under the store lock, refreshes an existing package directory's modification time, so a prune by another
  // host keeps it while this install commits. False when it does not exist.
  async #refresh(target: string): Promise<boolean> {
    if (!await exists(target)) return false;
    return withStoreLock(this.root, async () => {
      if (!await exists(target)) return false;
      await touch(target);
      return true;
    });
  }

  async #existing(target: string, lockPath: string, digest: string, policy: PackagePolicy, signal?: AbortSignal): Promise<StoredPackage> {
    const existing = await PackageVerifier.verify(target, policy, signal);
    if (existing.isAccepted && existing.contentDigest === digest) {
      return { verification: existing, directory: target, lockPath };
    }
    return {
      verification: existing.isAccepted
        ? failure(PackageOutcomes.DigestMismatch, 'the stored copy does not match its directory name')
        : existing,
    };
  }
}

function failure(outcome: string, detail: string): PackageVerification {
  return Object.freeze({ outcome, detail, skippedChecks: [], isAccepted: false });
}

async function copyPackage(source: string, staging: string, descriptor: PackageDescriptor, signal?: AbortSignal): Promise<void> {
  await mkdir(staging, { recursive: true });
  const names = [...descriptor.files.map((file) => file.path), PackageBuilder.fileName];
  if (existsSync(join(source, PackageBuilder.signatureFileName))) names.push(PackageBuilder.signatureFileName);
  for (const name of names) {
    const from = PackageFiles.resolveInside(source, name);
    const to = PackageFiles.resolveInside(staging, name);
    await mkdir(dirname(to), { recursive: true });
    await pipeline(createReadStream(from), createWriteStream(to, { flags: 'wx' }), signal === undefined ? {} : { signal });
  }
}
