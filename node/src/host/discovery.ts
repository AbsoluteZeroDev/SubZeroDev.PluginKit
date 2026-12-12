// Passive discovery (design/20-contract.md, Packages). Counterpart of the .NET PackageDiscovery: it lists
// candidate package directories without reading, loading or running anything in them. A candidate becomes
// usable only by verification and install; activation reads the lock, never a scanned directory.
import { lstatSync, readdirSync, type Dirent } from 'node:fs';
import { join, resolve } from 'node:path';
import { PackageBuilder } from '../package.js';
import { isReparsePointSync } from './files.js';

export const PackageDiscovery = Object.freeze({
  /**
   * The immediate subdirectories of `directory` that contain a package descriptor, as full paths in ordinal
   * order. Links, junctions and other Windows reparse points are skipped, and so is a descriptor that is one,
   * so a scan cannot be pointed elsewhere. A directory that does not exist gives an empty list.
   */
  scan(directory: string): readonly { readonly directory: string }[] {
    const root = resolve(directory);
    let entries: Dirent[];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return Object.freeze([]);
      throw error;
    }
    // The listing marks every Windows reparse point as a link, which lstat does not (see isReparsePoint).
    const found = entries
      .filter((entry) => !entry.isSymbolicLink())
      .map((entry) => join(root, entry.name))
      .filter((candidate) => plain(candidate, 'directory') && plain(join(candidate, PackageBuilder.fileName), 'file'))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.freeze(found.map((path) => Object.freeze({ directory: path })));
  },
});

// A directory or file that is not itself a link, junction or other reparse point (lstat follows none of them).
function plain(path: string, kind: 'directory' | 'file'): boolean {
  try {
    const info = lstatSync(path);
    return !info.isSymbolicLink() && (kind === 'directory' ? info.isDirectory() : info.isFile())
      && (kind === 'directory' || !isReparsePointSync(path));
  } catch {
    return false;
  }
}
