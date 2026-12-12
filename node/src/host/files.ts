// Confined reads of a package's files (design/10-design.md, `host/files`). Counterpart of the .NET
// PackageFiles: the same refusals with the same messages. A release package's file is hashed again as it is
// read, so a file swapped after verification is never used.
import { createHash } from 'node:crypto';
import { constants, readdirSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { PackageModes, type PackageDescriptor, type PackageFile } from '../package.js';

/** A file a host reads from a package is outside it, is a link, is too large, or is not the file that was verified. */
export class PackageFileError extends Error {
  readonly code = 'package-file' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PackageFileError';
  }
}

// O_NOFOLLOW refuses a link that replaced a checked file between the check and the open. Windows has no
// such flag; there the lstat before the open is the check, as in .NET.
const openNoFollow = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

/**
 * Whether `fullPath`, whose parent directories may be links or junctions, still lies inside `root` once they
 * are followed. A parent that does not exist is not judged here; reading the file then fails as missing.
 */
export async function isReallyInside(root: string, fullPath: string): Promise<boolean> {
  try {
    return isInside(await realpath(root), await realpath(dirname(fullPath)));
  } catch (error) {
    return isMissing(error);
  }
}

/** `isReallyInside`, synchronously. */
export function isReallyInsideSync(root: string, fullPath: string): boolean {
  try {
    return isInside(realpathSync.native(root), realpathSync.native(dirname(fullPath)));
  } catch (error) {
    return isMissing(error);
  }
}

// A parent that does not exist is not judged: reading the file then fails as missing. One that cannot be
// resolved for another reason (a link loop, links nested too deep, no access) is judged outside.
function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Whether the entry at `path` is a Windows reparse point of any kind, as .NET's
 * `FileAttributes.ReparsePoint` judges it. lstat reports only symbolic links, junctions and app execution
 * aliases as links, and a cloud placeholder or a deduplicated or compressed file as a regular file; a
 * directory listing marks every reparse point as a link, because libuv takes the entry type from
 * `FILE_ATTRIBUTE_REPARSE_POINT`. So the parent is listed and the entry looked up by name. Any entry whose
 * name matches ignoring case, and trailing dots and spaces as Windows drops them, counts, so a check cannot be
 * dodged by spelling the name another way. Always false off Windows, where lstat reports every link.
 */
export async function isReparsePoint(path: string): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  const entries = await readdir(dirname(path), { withFileTypes: true }).catch(() => undefined);
  return entries !== undefined && anyLinkNamed(entries, path);
}

/** `isReparsePoint`, synchronously. */
export function isReparsePointSync(path: string): boolean {
  if (process.platform !== 'win32') return false;
  let entries: Dirent[];
  try {
    entries = readdirSync(dirname(path), { withFileTypes: true });
  } catch {
    return false;
  }
  return anyLinkNamed(entries, path);
}

function anyLinkNamed(entries: readonly Dirent[], path: string): boolean {
  const name = windowsName(basename(path));
  return entries.some((entry) => entry.isSymbolicLink() && windowsName(entry.name) === name);
}

function windowsName(name: string): string {
  return name.replace(/[. ]+$/, '').toUpperCase();
}

/** Whether `fullPath` is `root` or under it, as .NET's `PackageVerifier.IsInside` judges it. */
export function isInside(root: string, fullPath: string): boolean {
  const path = relative(root, fullPath);
  return path !== '..' && !path.startsWith('../') && !path.startsWith('..\\') && !isAbsolute(path);
}

/** The number of hard links to the file at `path`, following a symbolic link. */
export function linkCount(path: string): number {
  return statSync(path).nlink;
}

/** Opens `path` for reading without following a final symbolic link (POSIX). */
export function openNoLink(path: string) {
  return open(path, openNoFollow);
}

export const PackageFiles = Object.freeze({
  /**
   * Resolves `relativePath` under `root`, refusing a rooted path, a drive, a traversal segment, or a result
   * outside the root.
   */
  resolveInside(root: string, relativePath: string): string {
    if (relativePath.length === 0) throw new TypeError('relativePath is empty.');
    if (relativePath[0] === '/' || relativePath[0] === '\\'
      || (relativePath.length >= 2 && /^[A-Za-z]$/.test(relativePath[0]!) && relativePath[1] === ':')
      || relativePath.split(/[/\\]/).some((segment) => segment === '..')) {
      throw new PackageFileError(`${relativePath} is not a relative path inside the package`);
    }
    const full = resolve(root, relativePath);
    if (!isInside(resolve(root), full)) {
      throw new PackageFileError(`${relativePath} resolves outside the package`);
    }
    return full;
  },

  /**
   * Reads `relativePath` from `packageDirectory`. The path must stay inside the package, must not be a link,
   * and may not exceed `maxBytes`. In a release package it must be listed, and the bytes read must match its
   * descriptor entry.
   */
  async read(
    packageDirectory: string,
    descriptor: PackageDescriptor,
    relativePath: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (relativePath.length === 0) throw new TypeError('relativePath is empty.');
    const root = resolve(packageDirectory);
    const full = PackageFiles.resolveInside(root, relativePath);

    let entry: PackageFile | undefined;
    if (descriptor.mode === PackageModes.release) {
      const normalized = relativePath.replaceAll('\\', '/');
      entry = descriptor.files.find((file) => file.path === normalized);
      if (entry === undefined) throw new PackageFileError(`${relativePath} is not listed in the package descriptor`);
      if (entry.size > maxBytes) throw new PackageFileError(`${relativePath} is larger than ${maxBytes} bytes`);
    }

    const missingOrLink = () => new PackageFileError(`${relativePath} is missing or is a link`);
    if (!await isReallyInside(root, full)) throw new PackageFileError(`${relativePath} resolves outside the package`);
    const info = await lstat(full).catch(() => undefined);
    if (info === undefined || !info.isFile() || await isReparsePoint(full)) throw missingOrLink();

    const handle = await openNoLink(full).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ELOOP' || error.code === 'EISDIR') throw missingOrLink();
      throw error;
    });
    let bytes: Uint8Array;
    const limit = entry === undefined ? maxBytes : entry.size;
    try {
      const buffer = new Uint8Array(limit + 1);
      let read = 0;
      while (read < buffer.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, read, buffer.length - read, null);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      if (read > limit) {
        throw new PackageFileError(entry === undefined
          ? `${relativePath} is larger than ${maxBytes} bytes`
          : `${relativePath} is larger than its descriptor entry`);
      }
      bytes = buffer.slice(0, read);
    } finally {
      await handle.close();
    }

    if (entry !== undefined) {
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (bytes.length !== entry.size || digest !== entry.sha256) {
        throw new PackageFileError(`${relativePath} no longer matches its descriptor entry`);
      }
    }
    return bytes;
  },
});
