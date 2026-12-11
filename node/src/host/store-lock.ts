// The store lock (design/10-design.md, "Concurrency and ordering"; design/20-contract.md, `.store.owner`).
// One attempt opens `.store.lock` without sharing (Windows only: that is all a .NET host before the owner
// file took, and Node can open a file without sharing nowhere else), then places `.store.owner` by linking
// a complete, flushed temporary file to it without replacing. An owner on this host whose process is gone
// is broken under `.store.owner.break`, which is placed and judged the same way; a live, remote or
// unreadable owner is never broken. Attempts repeat every 50 ms and end in a StoreBusyError after 10 s.
import { randomBytes } from 'node:crypto';
import { constants, readlinkSync } from 'node:fs';
import { link, open, readFile, rm, unlink, type FileHandle } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { formatTimestamp, tryParseStrictJson } from '../json.js';

/** The file a Windows host holds open without sharing while it takes and holds the store lock. */
export const storeMutexName = '.store.lock';
/** The owner file: it exists exactly while a process holds the store lock. */
export const storeOwnerName = '.store.owner';
/** Appended to a file's name to name the file held while breaking it. */
export const breakSuffix = '.break';

/** The process that holds, or held, a store's lock, as its owner file records it. */
export interface StoreOwner {
  readonly pid: number;
  /** `os.hostname()` lower-cased, then on Linux `+` and the pid namespace's inode number; compared case-insensitively. */
  readonly host: string;
  /** 32 lowercase hex characters, random per acquisition. */
  readonly token: string;
  /** A contract timestamp. */
  readonly acquiredAt: string;
}

/** Another process held the store lock past the retry budget, or holds it and cannot be judged gone. Retryable later. */
export class StoreBusyError extends Error {
  readonly code = 'store-busy' as const;
  /** The owner last read, when it was readable. */
  declare readonly owner?: StoreOwner;

  constructor(root: string, owner?: StoreOwner) {
    super(owner === undefined
      ? `The plugin store ${root} is busy.`
      : `The plugin store ${root} is busy: process ${owner.pid} on ${owner.host} has held it since ${owner.acquiredAt}.`);
    this.name = 'StoreBusyError';
    if (owner !== undefined) {
      this.owner = owner;
    }
  }
}

export interface StoreLockOptions {
  /** How long attempts may go on in all; default 10 000 ms. */
  readonly budgetMs?: number;
  readonly signal?: AbortSignal;
  /** A test seam: runs after a temporary owner or break file is written, before it is linked. */
  readonly beforeLink?: (temporaryPath: string) => void | Promise<void>;
}

/** A held store lock. */
export interface StoreLock {
  readonly owner: StoreOwner;
  /** Deletes the owner file if it still holds this lock's token, then closes `.store.lock`. */
  release(): Promise<void>;
}

const defaultBudgetMs = 10_000;
const retryMs = 50;
// Each level breaks the one below it, and is needed only when a breaker died while breaking.
const maxBreakDepth = 4;
// libuv's UV_FS_O_EXLOCK: on Windows, open with no sharing. Node passes it through but does not export it.
const exclusiveLock = 0x1000_0000;
// The owner file exists, or is being deleted (Windows).
const busyCodes = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);
const tokenPattern = /^[0-9a-f]{32}$/;

// Processes that share a host name need not share a process table: WSL beside Windows, or containers. On
// Linux the pid namespace joins the name, so an owner in another namespace is remote and never judged gone.
const host = (() => {
  const name = hostname().toLowerCase();
  if (process.platform !== 'linux') return name;
  try {
    const namespace = /^pid:\[(\d+)\]$/.exec(readlinkSync('/proc/self/ns/pid'))?.[1];
    return namespace === undefined ? name : `${name}+${namespace}`;
  } catch {
    return name;
  }
})();

/** This host as the owner file records it: the host name, and on Linux the pid namespace. */
export function thisHost(): string {
  return host;
}

/** Whether a process with `pid` is running on this machine. One that exists but may not be signalled is running. */
export function isProcessRunning(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== 'ESRCH';
  }
}

/** Takes the store lock of the store at `root`. */
export async function acquireStoreLock(root: string, options: StoreLockOptions = {}): Promise<StoreLock> {
  const budgetMs = options.budgetMs ?? defaultBudgetMs;
  const started = performance.now();
  const me: StoreOwner = {
    pid: process.pid,
    host: thisHost(),
    token: randomBytes(16).toString('hex'),
    acquiredAt: formatTimestamp(new Date()),
  };
  const ownerPath = join(root, storeOwnerName);
  let seen: StoreOwner | undefined;
  for (;;) {
    options.signal?.throwIfAborted();
    const mutex = await openMutex(root);
    if (mutex !== undefined) {
      let held = false;
      try {
        held = await place(ownerPath, me, options.beforeLink);
        if (!held) {
          const observed = await readRecord(ownerPath);
          if (observed) {
            seen = observed;
            held = isStale(observed) && await breakStale(ownerPath, observed, me, options.beforeLink, 0);
          }
        }
        if (held) return heldLock(ownerPath, mutex, me);
      } finally {
        if (!held) await mutex.close();
      }
    } else {
      // Only to name the holder in a StoreBusyError; an owner is judged only while holding `.store.lock`.
      seen = await readRecord(ownerPath) ?? seen;
    }
    if (performance.now() - started >= budgetMs) throw new StoreBusyError(root, seen);
    await delay(retryMs, undefined, options.signal === undefined ? undefined : { signal: options.signal });
  }
}

/** Runs `action` while holding the store lock of the store at `root`, and releases it however `action` ends. */
export async function withStoreLock<T>(
  root: string,
  action: (owner: StoreOwner) => T | Promise<T>,
  options: StoreLockOptions = {},
): Promise<T> {
  const lock = await acquireStoreLock(root, options);
  let result: T;
  try {
    result = await action(lock.owner);
  } catch (error) {
    // The action's failure is the one to report; a release that also fails must not replace it.
    await lock.release().catch(() => {});
    throw error;
  }
  await lock.release();
  return result;
}

/** The bytes of an owner or break file for `owner`. */
export function serializeOwner(owner: StoreOwner): string {
  return `${JSON.stringify({ ownerVersion: 1, pid: owner.pid, host: owner.host, token: owner.token, acquiredAt: owner.acquiredAt })}\n`;
}

/**
 * Reads an owner or break file: `undefined` when it is missing, `null` when it is unreadable, not JSON, or
 * of another version (such a file is never stale), else its owner.
 */
export async function readRecord(path: string): Promise<StoreOwner | null | undefined> {
  let bytes: Buffer;
  try {
    // libuv opens with read, write and delete sharing, so this never blocks a release.
    bytes = await readFile(path);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    return null;
  }
  return parseOwner(bytes);
}

function parseOwner(bytes: Uint8Array): StoreOwner | null {
  const value = tryParseStrictJson(bytes);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { ownerVersion, pid, host, token, acquiredAt } = value;
  if (ownerVersion !== 1
    || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fff_ffff
    || typeof host !== 'string'
    || typeof token !== 'string' || !tokenPattern.test(token)
    || typeof acquiredAt !== 'string') {
    return null;
  }
  return { pid, host, token, acquiredAt };
}

function isStale(owner: StoreOwner): boolean {
  return owner.host.toLowerCase() === thisHost() && !isProcessRunning(owner.pid);
}

interface Mutex {
  close(): Promise<void>;
}

const noMutex: Mutex = { close: async () => {} };

// Windows: `.store.lock` opened without sharing, or undefined while another host holds it. POSIX: nothing to hold.
async function openMutex(root: string): Promise<Mutex | undefined> {
  if (process.platform !== 'win32') return noMutex;
  let handle: FileHandle;
  try {
    handle = await open(join(root, storeMutexName), constants.O_RDWR | constants.O_CREAT | exclusiveLock);
  } catch (error) {
    if (busyCodes.has(errorCode(error) ?? '')) return undefined;
    throw error;
  }
  return { close: () => handle.close() };
}

// Writes and flushes a temporary file, then links it to `path` without replacing. False when `path`
// exists or is being deleted.
async function place(path: string, owner: StoreOwner, beforeLink: StoreLockOptions['beforeLink']): Promise<boolean> {
  const temporary = `${path}.${owner.token}.tmp`;
  try {
    const handle = await open(temporary, 'wx');
    try {
      await handle.writeFile(serializeOwner(owner));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await beforeLink?.(temporary);
    try {
      await link(temporary, path);
      return true;
    } catch (error) {
      if (busyCodes.has(errorCode(error) ?? '')) return false;
      throw error;
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

// Breaks `target`, judged stale as `observed`, while holding its break file; then places this process's
// record at `target` while it still holds the break file. True when the record was placed.
async function breakStale(
  target: string,
  observed: StoreOwner,
  me: StoreOwner,
  beforeLink: StoreLockOptions['beforeLink'],
  depth: number,
): Promise<boolean> {
  if (depth >= maxBreakDepth) return false;
  const breakPath = target + breakSuffix;
  if (!await place(breakPath, me, beforeLink)) {
    const breaker = await readRecord(breakPath);
    if (!breaker || !isStale(breaker) || !await breakStale(breakPath, breaker, me, beforeLink, depth + 1)) {
      return false;
    }
  }
  try {
    const current = await readRecord(target);
    if (current && current.token === observed.token) {
      try {
        await unlink(target);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') return false;
      }
    } else if (current !== undefined) {
      // Replaced, or released and taken again, since it was judged: not ours to break.
      return false;
    }
    return await place(target, me, beforeLink);
  } finally {
    // A break file left behind names this live process, so it is stale once this process ends and is
    // broken a level up. Failing here would leave a placed owner file held by nobody.
    await deleteIfMine(breakPath, me.token, defaultBudgetMs).catch(() => {});
  }
}

function heldLock(ownerPath: string, mutex: Mutex, owner: StoreOwner): StoreLock {
  let released: Promise<void> | undefined;
  return {
    owner,
    release() {
      released ??= (async () => {
        try {
          await deleteIfMine(ownerPath, owner.token, defaultBudgetMs);
        } finally {
          await mutex.close();
        }
      })();
      return released;
    },
  };
}

// Deletes `path` only while it still holds `token`, retrying a delete a reader blocks within the budget.
async function deleteIfMine(path: string, token: string, budgetMs: number): Promise<void> {
  const started = performance.now();
  for (;;) {
    const current = await readRecord(path);
    if (current === undefined || (current !== null && current.token !== token)) return;
    if (current !== null) {
      try {
        await unlink(path);
        return;
      } catch (error) {
        const code = errorCode(error);
        if (code === 'ENOENT') return;
        if (!busyCodes.has(code ?? '') || performance.now() - started >= budgetMs) throw error;
      }
    } else if (performance.now() - started >= budgetMs) {
      throw new Error(`The store lock could not be released: ${path} stayed unreadable.`);
    }
    await delay(retryMs);
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}
