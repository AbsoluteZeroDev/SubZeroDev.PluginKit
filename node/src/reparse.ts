// Finds Windows reparse points of every kind. Shared by the host and the plugin-side ArtifactWriter, so it lives
// outside host/: the package root must not load host modules.
import { readdirSync, type Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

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
