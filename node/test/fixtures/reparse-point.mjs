// Windows reparse points that no file system filter serves, for the tests that a host refuses every reparse
// point as .NET does (slice S19). lstat cannot open one, so `remove` deletes them by name before a test's
// directory is cleaned up.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'set-reparse-point.ps1');
const made = [];

/**
 * Creates an empty file or directory at `path` and makes it a reparse point. Returns why it could not, for
 * `t.skip`, or undefined when it did.
 */
export function makeReparsePoint(path, kind) {
  if (process.platform !== 'win32') return 'reparse points are Windows only';
  if (kind === 'directory') mkdirSync(path); else writeFileSync(path, '');
  made.push({ path, kind });
  let code;
  try {
    code = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Path', path],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).trim();
  } catch (error) {
    return `PowerShell could not set a reparse point: ${error.message}`;
  }
  return code === '0' ? undefined : `setting a reparse point failed with Win32 error ${code}`;
}

/** Deletes every reparse point made so far, so the test's directory can be removed recursively. */
export function removeReparsePoints() {
  for (const { path, kind } of made.splice(0)) {
    try {
      if (kind === 'directory') rmdirSync(path); else unlinkSync(path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}
