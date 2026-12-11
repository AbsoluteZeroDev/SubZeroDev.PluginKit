// host/store-lock: the store lock .NET and Node hosts share (slice S9).
// The cross-language cases need the .NET store driver: npm run build:store-driver. They skip without it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { constants, existsSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acquireStoreLock,
  isProcessRunning,
  StoreBusyError,
  storeMutexName,
  storeOwnerName,
  thisHost,
  withStoreLock,
} from '../dist/host/store-lock.js';

const windows = process.platform === 'win32';
const child = fileURLToPath(new URL('./fixtures/store-lock-child.mjs', import.meta.url));
const driver = fileURLToPath(new URL('./bin/store-driver/SubZeroDev.PluginKit.StoreDriver.dll', import.meta.url));
const noDriver = !existsSync(driver) && 'the .NET store driver is not built (npm run build:store-driver)';
const ownerPattern = /^\{"ownerVersion":1,"pid":\d+,"host":"[^"]+","token":"[0-9a-f]{32}","acquiredAt":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z"\}\n$/;

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pluginkit-store-lock-'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const ownerPath = () => join(root, storeOwnerName);
const record = (fields) => `${JSON.stringify({ ownerVersion: 1, host: thisHost(), token: 'a'.repeat(32), acquiredAt: '2026-12-11T00:00:00.0000000Z', ...fields })}\n`;

// The pid of a process that has exited and been reaped.
function deadPid() {
  const result = spawnSync(process.execPath, ['-e', '']);
  assert.equal(isProcessRunning(result.pid), false);
  return result.pid;
}

async function assertBusy(promise, owner) {
  const error = await promise.then(() => assert.fail('the store lock was taken'), (e) => e);
  assert.ok(error instanceof StoreBusyError, String(error));
  assert.equal(error.code, 'store-busy');
  assert.equal(error.name, 'StoreBusyError');
  if (owner === undefined) assert.equal(error.owner, undefined);
  else assert.deepEqual(error.owner, owner);
  return error;
}

// A process whose stdout is read line by line; once stdout ends, every further line is null.
function start(command, args) {
  const process_ = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: process_.stdout });
  const queue = [];
  const waiters = [];
  let closed = false;
  lines.on('line', (line) => (waiters.length > 0 ? waiters.shift()(line) : queue.push(line)));
  lines.on('close', () => {
    closed = true;
    while (waiters.length > 0) waiters.shift()(null);
  });
  const exited = new Promise((resolve) => process_.on('exit', (code, signal) => resolve({ code, signal })));
  return {
    process: process_,
    exited,
    line: () => (queue.length > 0 ? Promise.resolve(queue.shift())
      : closed ? Promise.resolve(null) : new Promise((resolve) => waiters.push(resolve))),
  };
}

const node = (...args) => start(process.execPath, [child, ...args]);
const dotnet = (...args) => start('dotnet', [driver, ...args]);

describe('in one process', () => {
  test('places a complete owner file and removes it on release', async () => {
    const lock = await acquireStoreLock(root);
    const text = readFileSync(ownerPath(), 'utf8');
    assert.match(text, ownerPattern);
    assert.deepEqual(JSON.parse(text), { ownerVersion: 1, ...lock.owner });
    assert.equal(lock.owner.pid, process.pid);
    assert.equal(lock.owner.host, thisHost());
    assert.deepEqual(readdirSync(root).filter((name) => name.endsWith('.tmp')), []);
    await lock.release();
    await lock.release();
    assert.deepEqual(readdirSync(root), windows ? [storeMutexName] : []);
  });

  test('a second taker is busy for its budget, naming the owner', async () => {
    const lock = await acquireStoreLock(root);
    const started = performance.now();
    await assertBusy(acquireStoreLock(root, { budgetMs: 300 }), lock.owner);
    assert.ok(performance.now() - started >= 290);
    await lock.release();
  });

  test('a second taker waits until the lock is released', async () => {
    const first = await acquireStoreLock(root);
    const waiting = acquireStoreLock(root);
    setTimeout(() => first.release(), 200);
    const second = await waiting;
    assert.notEqual(second.owner.token, first.owner.token);
    await second.release();
  });

  test('breaks an owner on this host whose process is gone', async () => {
    writeFileSync(ownerPath(), record({ pid: deadPid() }));
    const lock = await acquireStoreLock(root, { budgetMs: 1000 });
    assert.deepEqual(JSON.parse(readFileSync(ownerPath(), 'utf8')), { ownerVersion: 1, ...lock.owner });
    assert.equal(existsSync(`${ownerPath()}.break`), false);
    await lock.release();
  });

  for (const [name, text] of [
    ['a remote owner', () => record({ pid: deadPid(), host: 'elsewhere.example' })],
    ['a live owner', () => record({ pid: process.ppid })],
    ['an owner of another version', () => record({ pid: deadPid(), ownerVersion: 2 })],
    ['an owner with a malformed token', () => record({ pid: deadPid(), token: 'A'.repeat(32) })],
    ['an owner that is not JSON', () => '{"ownerVersion":1,'],
  ]) {
    test(`never breaks ${name}`, async () => {
      const bytes = text();
      writeFileSync(ownerPath(), bytes);
      const parsed = (() => { try { return JSON.parse(bytes); } catch { return undefined; } })();
      const readable = parsed?.ownerVersion === 1 && /^[0-9a-f]{32}$/.test(parsed.token);
      await assertBusy(acquireStoreLock(root, { budgetMs: 200 }),
        readable ? { pid: parsed.pid, host: parsed.host, token: parsed.token, acquiredAt: parsed.acquiredAt } : undefined);
      assert.equal(readFileSync(ownerPath(), 'utf8'), bytes);
    });
  }

  test('breaks a stale break file, then the stale owner', async () => {
    writeFileSync(ownerPath(), record({ pid: deadPid() }));
    writeFileSync(`${ownerPath()}.break`, record({ pid: deadPid(), token: 'b'.repeat(32) }));
    const lock = await acquireStoreLock(root, { budgetMs: 1000 });
    assert.equal(JSON.parse(readFileSync(ownerPath(), 'utf8')).token, lock.owner.token);
    assert.deepEqual(readdirSync(root).filter((name) => name.includes('.break') || name.endsWith('.tmp')), []);
    await lock.release();
  });

  test('a live break file keeps a stale owner', async () => {
    const owner = record({ pid: deadPid() });
    const breaker = record({ pid: process.ppid, token: 'b'.repeat(32) });
    writeFileSync(ownerPath(), owner);
    writeFileSync(`${ownerPath()}.break`, breaker);
    await assertBusy(acquireStoreLock(root, { budgetMs: 200 }), JSON.parse(owner, (key, value) => (key === 'ownerVersion' ? undefined : value)));
    assert.equal(readFileSync(ownerPath(), 'utf8'), owner);
    assert.equal(readFileSync(`${ownerPath()}.break`, 'utf8'), breaker);
  });

  test('release leaves an owner file that is not its own', async () => {
    const lock = await acquireStoreLock(root);
    const other = record({ pid: process.ppid, token: 'c'.repeat(32) });
    writeFileSync(ownerPath(), other);
    await lock.release();
    assert.equal(readFileSync(ownerPath(), 'utf8'), other);
  });

  test('withStoreLock releases when the action throws', async () => {
    await assert.rejects(withStoreLock(root, () => { throw new Error('boom'); }), /boom/);
    assert.equal(existsSync(ownerPath()), false);
    assert.equal(await withStoreLock(root, (owner) => owner.pid), process.pid);
  });

  test('an aborted wait stops', async () => {
    const lock = await acquireStoreLock(root);
    await assert.rejects(acquireStoreLock(root, { signal: AbortSignal.timeout(150) }), (e) => e.name === 'TimeoutError' || e.name === 'AbortError');
    await lock.release();
  });

  test('thisHost names the pid namespace on Linux', () => {
    const name = hostname().toLowerCase();
    if (process.platform === 'linux' && existsSync('/proc/self/ns/pid')) {
      assert.ok(thisHost().startsWith(`${name}+`), thisHost());
      assert.match(thisHost(), /\+\d+$/);
    } else {
      assert.equal(thisHost(), name);
    }
  });

  test('isProcessRunning', () => {
    assert.equal(isProcessRunning(process.pid), true);
    assert.equal(isProcessRunning(process.ppid), true);
    assert.equal(isProcessRunning(deadPid()), false);
  });

  test('.store.lock held without sharing keeps the lock (Windows)', { skip: !windows && 'Windows only' }, async () => {
    const handle = openSync(join(root, storeMutexName), constants.O_RDWR | constants.O_CREAT | 0x1000_0000);
    try {
      await assertBusy(acquireStoreLock(root, { budgetMs: 200 }));
      assert.equal(existsSync(ownerPath()), false);
    } finally {
      closeSync(handle);
    }
  });
});

describe('across processes', () => {
  async function contend(processes) {
    const probe = join(root, 'probe');
    const children = processes.map((make) => make(probe));
    const results = await Promise.all(children.map(async (c) => [await c.line(), await c.exited]));
    for (const [line, exit] of results) {
      assert.equal(line, 'done 0');
      assert.equal(exit.code, 0);
    }
    assert.equal(existsSync(ownerPath()), false);
  }

  test('Node hosts never overlap', { timeout: 120_000 }, () =>
    contend([1, 2, 3].map(() => (probe) => node('contend', root, '40', probe))));

  test('hosts racing to break one stale owner never overlap', { timeout: 120_000 }, async () => {
    writeFileSync(ownerPath(), record({ pid: deadPid() }));
    writeFileSync(`${ownerPath()}.break`, record({ pid: deadPid(), token: 'b'.repeat(32) }));
    const nodes = [1, 2, 3].map(() => (probe) => node('contend', root, '5', probe));
    const dotnets = noDriver ? [] : [1, 2].map(() => (probe) => dotnet('contend', root, '5', probe));
    await contend([...nodes, ...dotnets]);
    assert.deepEqual(readdirSync(root).filter((name) => name.includes('.break') || name.endsWith('.tmp')), []);
  });

  test('Node and .NET hosts never overlap', { skip: noDriver, timeout: 120_000 }, () =>
    contend([
      (probe) => node('contend', root, '40', probe),
      (probe) => dotnet('contend', root, '40', probe),
      (probe) => node('contend', root, '40', probe),
      (probe) => dotnet('contend', root, '40', probe),
    ]));

  for (const [language, make, skip] of [['Node', node, false], ['.NET', dotnet, noDriver]]) {
    test(`a ${language} host killed while holding leaves a usable store`, { skip, timeout: 60_000 }, async () => {
      const holder = make('hold', root);
      const [, pid] = (await holder.line()).split(' ');
      assert.equal(JSON.parse(readFileSync(ownerPath(), 'utf8')).pid, Number(pid));
      holder.process.kill('SIGKILL');
      await holder.exited;
      const lock = await acquireStoreLock(root, { budgetMs: 5000 });
      await lock.release();
    });

    test(`a ${language} host killed before linking leaves a usable store`, { skip, timeout: 60_000 }, async () => {
      const dying = make('die-before-link', root);
      const exit = await dying.exited;
      assert.notEqual(exit.code, 0);
      assert.equal(existsSync(ownerPath()), false);
      assert.equal(readdirSync(root).filter((name) => name.startsWith(`${storeOwnerName}.`) && name.endsWith('.tmp')).length, 1);
      const lock = await acquireStoreLock(root, { budgetMs: 5000 });
      await lock.release();
    });
  }

  test('a held Node lock keeps a .NET host out', { skip: noDriver, timeout: 60_000 }, async () => {
    const lock = await acquireStoreLock(root);
    const busy = dotnet('try', root, '300');
    assert.match(await busy.line(), new RegExp(`^busy .*process ${process.pid} on `));
    assert.equal((await busy.exited).code, 3);
    await lock.release();
    const held = dotnet('try', root, '5000');
    assert.equal(await held.line(), 'held');
    assert.equal((await held.exited).code, 0);
  });

  test('a held .NET lock keeps a Node host out', { skip: noDriver, timeout: 60_000 }, async () => {
    const holder = dotnet('hold', root);
    const [, pid, token] = (await holder.line()).split(' ');
    const error = await assertBusy(acquireStoreLock(root, { budgetMs: 300 }), JSON.parse(readFileSync(ownerPath(), 'utf8'), (key, value) => (key === 'ownerVersion' ? undefined : value)));
    assert.equal(error.owner.pid, Number(pid));
    assert.equal(error.owner.token, token);
    holder.process.stdin.end('release\n');
    assert.equal(await holder.line(), 'released');
    await holder.exited;
    const lock = await acquireStoreLock(root, { budgetMs: 5000 });
    await lock.release();
  });

  test('a .NET host before the owner file keeps a Node host out (Windows)', { skip: (!windows && 'Windows only') || noDriver, timeout: 60_000 }, async () => {
    const legacy = dotnet('legacy', root);
    assert.equal(await legacy.line(), 'held');
    await assertBusy(acquireStoreLock(root, { budgetMs: 300 }));
    assert.equal(existsSync(ownerPath()), false);
    legacy.process.stdin.end('release\n');
    await legacy.exited;
    const lock = await acquireStoreLock(root, { budgetMs: 5000 });
    await lock.release();
  });

  test('a .NET commit takes the shared lock', { skip: noDriver, timeout: 60_000 }, async () => {
    const lock = await acquireStoreLock(root);
    const commit = dotnet('commit', root, '1', 'node-test');
    let released = false;
    // Long enough for the driver to start and reach the lock, so a commit that skipped it would come first.
    setTimeout(() => { released = true; lock.release(); }, 2000);
    assert.equal(await commit.line(), 'committed');
    assert.ok(released, 'the commit finished while Node held the store lock');
    assert.equal((await commit.exited).code, 0);
    const committed = JSON.parse(readFileSync(join(root, 'plugins.lock.json'), 'utf8'));
    assert.equal(committed.generation, 1);
    assert.equal(committed.hostId, 'node-test');
    assert.equal(existsSync(ownerPath()), false);
    const conflict = dotnet('commit', root, '1', 'node-test');
    assert.equal(await conflict.line(), 'conflict');
    await conflict.exited;
  });
});
