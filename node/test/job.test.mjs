// host/job: containment, start and status reporting, exit codes and the argument vector (slice S8).
// On Windows these need the job helper and the argv echo fixture: npm run build:helper -- --argv-echo.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultJobHelperPath, jobStatusName, startJob } from '../dist/host/job.js';

const windows = process.platform === 'win32';
const posix = !windows;
const jobModule = pathToFileURL(fileURLToPath(new URL('../dist/host/job.js', import.meta.url))).href;
const argvEcho = fileURLToPath(new URL('./bin/argv-echo/argv-echo.exe', import.meta.url));

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pluginkit-job-'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

if (windows) {
  test('the job helper and the argv echo fixture are built', () => {
    assert.ok(defaultJobHelperPath(), 'run npm run build:helper -- --argv-echo first');
    assert.ok(existsSync(argvEcho), 'run npm run build:helper -- --argv-echo first');
  });
}

function write(name, text) {
  const path = join(root, name);
  writeFileSync(path, text);
  return path;
}

// A plugin that starts a child, which starts a grandchild, and (where asked) a child that detaches itself,
// prints every pid as one JSON line, then waits or exits.
const treePlugin = `
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const [mode, detach] = process.argv.slice(2);
const forever = ['-e', 'setInterval(() => {}, 1000)'];
const child = spawn(process.execPath, ['-e', \`
  const g = require('node:child_process').spawn(process.execPath, \${JSON.stringify(forever)}, { stdio: 'ignore' });
  console.log(g.pid);
  setInterval(() => {}, 1000);\`], { stdio: ['ignore', 'pipe', 'ignore'] });
const grandchild = await new Promise((resolve) => createInterface({ input: child.stdout }).once('line', (line) => resolve(Number(line))));
const pids = [process.pid, child.pid, grandchild];
if (detach === 'detach') {
  const detached = spawn(process.execPath, forever, { stdio: 'ignore', detached: true });
  detached.unref();
  pids.push(detached.pid);
}
console.log(JSON.stringify(pids));
child.stdout.destroy();
child.unref();
if (mode === 'exit') process.exit(0);
setInterval(() => {}, 1000);
`;

const env = () => Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));

function start(argv, extra = {}) {
  return startJob({ argv, cwd: root, env: env(), runDirectory: root, ...extra });
}

const firstLine = (stream) => new Promise((resolve, reject) => {
  createInterface({ input: stream }).once('line', resolve);
  stream.once('error', reject);
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

async function assertAllEnd(pids) {
  const deadline = Date.now() + 10_000;
  let living = pids;
  while (living.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    living = living.filter(alive);
  }
  for (const pid of living) process.kill(pid, 'SIGKILL');
  assert.deepEqual(living, [], 'every process of the plugin ended');
}

const detach = windows ? 'detach' : 'stay';

describe('containment', () => {
  test('kill ends the plugin, its child, its grandchild and a child that detached itself', async () => {
    const plugin = write('tree.mjs', treePlugin);
    const job = start([process.execPath, plugin, 'wait', detach]);
    const pids = JSON.parse(await firstLine(job.stdout));
    assert.deepEqual(pids.filter((pid) => !alive(pid)), [], 'every process was running before the kill');
    job.kill();
    const exit = await job.exit;
    assert.equal(exit.started, true);
    await assertAllEnd(pids);
  });

  test('the plugin exiting by itself ends everything it left running', async () => {
    const plugin = write('tree.mjs', treePlugin);
    const job = start([process.execPath, plugin, 'exit', detach]);
    const pids = JSON.parse(await firstLine(job.stdout));
    const exit = await job.exit;
    assert.deepEqual(exit, { started: true, pid: pids[0], exitCode: 0 });
    await assertAllEnd(pids);
  });

  test('killing the Node process that started the job ends the plugin tree', { skip: posix && 'POSIX: a group outlives a host killed with SIGKILL, as with .NET' }, async () => {
    const plugin = write('tree.mjs', treePlugin);
    const host = write('host.mjs', `
      import { startJob } from ${JSON.stringify(jobModule)};
      const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined));
      const job = startJob({ argv: [process.execPath, ${JSON.stringify(plugin)}, 'wait', 'detach'], cwd: ${JSON.stringify(root)}, env, runDirectory: ${JSON.stringify(root)} });
      job.stdout.once('data', (data) => console.log(JSON.stringify({ helper: job.pid, pids: JSON.parse(String(data)) })));
    `);
    const child = spawn(process.execPath, [host], { stdio: ['ignore', 'pipe', 'inherit'] });
    const { helper, pids } = JSON.parse(await firstLine(child.stdout));
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    await assertAllEnd([helper, ...pids]);
  });
});

describe('start and exit', () => {
  for (const code of [0, 2, 3]) {
    test(`a plugin that exits ${code} reports it as its own exit`, async () => {
      const job = start([process.execPath, '-e', `console.log(process.pid); process.exit(${code})`]);
      const pid = Number(await firstLine(job.stdout));
      assert.deepEqual(await job.exit, { started: true, pid, exitCode: code });
    });
  }

  test('exit codes are signed 32-bit', { skip: posix && 'POSIX exit codes are 0-255' }, async () => {
    const job = start([process.execPath, '-e', 'process.exit(-1073741819)']);
    const exit = await job.exit;
    assert.equal(exit.started, true);
    assert.equal(exit.exitCode, -1073741819);
  });

  test('a missing executable fails at stage spawn', async () => {
    const job = start([join(root, windows ? 'missing.exe' : 'missing')]);
    const exit = await job.exit;
    assert.equal(exit.started, false);
    assert.equal(exit.stage, 'spawn');
    assert.equal(exit.error, 2, exit.detail);   // ERROR_FILE_NOT_FOUND; ENOENT
  });

  test('the job spec and status are removed after the exit', { skip: posix && 'Windows only' }, async () => {
    const job = start([process.execPath, '-e', '']);
    await job.exit;
    assert.ok(!existsSync(join(root, jobStatusName)));
    assert.ok(!existsSync(join(root, 'job-spec.json')));
  });
});

describe('the job helper protocol', { skip: posix && 'Windows only' }, () => {
  const runHelper = (spec) => new Promise((resolve) => {
    const specPath = write('spec.json', spec);
    execFile(defaultJobHelperPath(), [specPath], { windowsHide: true }, (error, stdout, stderr) => {
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  });
  const status = () => JSON.parse(readFileSync(join(root, 'status.json'), 'utf8'));

  test('a malformed spec fails at stage spec, and the helper writes nothing to its stdio', async () => {
    const statusPath = join(root, 'status.json');
    const { stdout, stderr } = await runHelper(JSON.stringify({ specVersion: 1, hostPid: process.pid, argv: 'not an array', cwd: root, env: [], status: statusPath }));
    assert.deepEqual(status(), { statusVersion: 1, stage: 'spec', error: 0 });
    assert.equal(stdout, '');
    assert.equal(stderr, '');
  });

  test('an unknown spec version fails at stage spec', async () => {
    await runHelper(JSON.stringify({ specVersion: 2, hostPid: process.pid, argv: [process.execPath], cwd: root, env: [], status: join(root, 'status.json') }));
    assert.deepEqual(status(), { statusVersion: 1, stage: 'spec', error: 0 });
  });

  test('an argument holding NUL fails at stage spec', async () => {
    const exit = await start([process.execPath, '-e', '', 'a\0b']).exit;
    assert.deepEqual(exit, { started: false, stage: 'spec', error: 0, detail: 'the job helper failed at stage spec with Windows error 0' });
  });

  test('a spec without the environment names fails at stage spec', async () => {
    await runHelper(JSON.stringify({ specVersion: 1, hostPid: process.pid, argv: [process.execPath], cwd: root, status: join(root, 'status.json') }));
    assert.deepEqual(status(), { statusVersion: 1, stage: 'spec', error: 0 });
  });

  test('an environment name holding = fails at stage spec', async () => {
    await runHelper(JSON.stringify({ specVersion: 1, hostPid: process.pid, argv: [process.execPath], cwd: root, env: ['A=B'], status: join(root, 'status.json') }));
    assert.deepEqual(status(), { statusVersion: 1, stage: 'spec', error: 0 });
  });

  test('the plugin gets only the variables the host gave, not those the C runtime adds', async () => {
    const script = "process.stdout.write(JSON.stringify(Object.keys(process.env).sort()))";
    const job = start([process.execPath, '-e', script], { env: { SystemRoot: process.env.SystemRoot, KEPT: '1' } });
    const [exit, stdout] = await Promise.all([job.exit, firstLine(job.stdout)]);
    assert.equal(exit.started, true);
    assert.deepEqual(JSON.parse(stdout).map((n) => n.toUpperCase()), ['KEPT', 'SYSTEMROOT']);
  });

  test('a host process that cannot be opened fails at stage host', async () => {
    await runHelper(JSON.stringify({ specVersion: 1, hostPid: 4_294_967_292, argv: [process.execPath], cwd: root, env: [], status: join(root, 'status.json') }));
    assert.equal(status().stage, 'host');
    assert.notEqual(status().error, 0);
  });

  test('a missing helper fails at stage helper without running anything', async () => {
    const exit = await start([process.execPath, '-e', ''], { helperPath: join(root, 'missing.exe') }).exit;
    assert.equal(exit.started, false);
    assert.equal(exit.stage, 'helper');
  });
});

// Spaces, quotes, trailing backslashes, empty strings and non-ASCII text.
const awkward = [
  'plain', 'with space', '', ' ', 'quote"inside', '"', '\\"', 'trailing\\', 'trailing space \\', 'a\\\\"b',
  '\\\\server\\share\\', 'tab\there', 'new\nline', '%PATH%', '^&|<>', 'ünïcødé', '日本語', '😀', '"quoted"',
];
const hex = (text) => [...text].flatMap((character) => [...Array(character.length).keys()].map((index) => character.charCodeAt(index)))
  .map((unit) => unit.toString(16).padStart(4, '0')).join(' ');

test('awkward arguments reach the plugin exactly through both Windows parsers', { skip: posix && 'Windows only' }, async () => {
  const job = start([argvEcho, ...awkward]);
  let output = '';
  job.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
  const exit = await job.exit;
  assert.equal(exit.started && exit.exitCode, 0, JSON.stringify(exit));
  await new Promise((resolve) => (job.stdout.readableEnded ? resolve() : job.stdout.once('end', resolve)));
  const echoed = JSON.parse(output);
  assert.deepEqual(echoed.crt, awkward.map(hex), 'the C runtime parser');
  assert.deepEqual(echoed.shell32, awkward.map(hex), 'CommandLineToArgvW');
});

async function echo(argv) {
  const job = start(argv);
  let output = '';
  job.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
  const exit = await job.exit;
  assert.equal(exit.started && exit.exitCode, 0, JSON.stringify(exit));
  await new Promise((resolve) => (job.stdout.readableEnded ? resolve() : job.stdout.once('end', resolve)));
  return JSON.parse(output);
}

test('a program path with a space is quoted for both Windows parsers', { skip: posix && 'Windows only' }, async () => {
  const directory = join(root, 'with space');
  cpSync(join(argvEcho, '..'), directory, { recursive: true });
  const echoed = await echo([join(directory, 'argv-echo.exe'), 'one', 'two words']);
  assert.deepEqual(echoed.crt, ['one', 'two words'].map(hex));
  assert.deepEqual(echoed.shell32, ['one', 'two words'].map(hex));
});

test('a lone surrogate reaches the plugin as the UTF-16 unit it is', { skip: posix && 'Windows only' }, async () => {
  // The C runtime column is .NET's args, which replaces a lone surrogate, so CommandLineToArgvW is the check.
  const echoed = await echo([argvEcho, 'x\ud800y']);
  assert.deepEqual(echoed.shell32, ['0078 d800 0079']);
});

test('a job spec that cannot be written fails at stage helper without throwing', { skip: posix && 'Windows only' }, async () => {
  const exit = await start([process.execPath, '-e', ''], { runDirectory: join(root, 'missing') }).exit;
  assert.equal(exit.started, false);
  assert.equal(exit.stage, 'helper');
});

test('a plugin that exits without reading its input does not crash the host', async () => {
  const job = start([process.execPath, '-e', 'setTimeout(() => process.exit(0), 200)']);
  job.stdin.write(Buffer.alloc(4 * 1024 * 1024));
  job.stdin.end();
  const exit = await job.exit;
  assert.equal(exit.started && exit.exitCode, 0);
});

test('awkward arguments reach the plugin exactly on POSIX', { skip: windows && 'covered by both Windows parsers' }, async () => {
  const job = start([process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...awkward]);
  assert.deepEqual(JSON.parse(await firstLine(job.stdout)), awkward);
  await job.exit;
});

describe('POSIX signals', { skip: windows && 'POSIX only' }, () => {
  test('cancel sends SIGINT, and a plugin that handles it exits within the grace', async () => {
    const job = start([process.execPath, '-e', `process.on('SIGINT', () => process.exit(7)); console.log('ready'); setInterval(() => {}, 1000)`]);
    await firstLine(job.stdout);
    assert.equal(await job.cancel(5000), false);
    assert.equal((await job.exit).exitCode, 7);
  });

  test('cancel kills the group when the plugin ignores SIGINT past the grace', async () => {
    const plugin = write('tree.mjs', treePlugin);
    const ignoring = write('ignore.mjs', `process.on('SIGINT', () => {}); await import(${JSON.stringify(pathToFileURL(plugin).href)});`);
    const job = start([process.execPath, ignoring, 'wait', 'stay']);
    const pids = JSON.parse(await firstLine(job.stdout));
    const started = performance.now();
    assert.equal(await job.cancel(300), true);
    assert.ok(performance.now() - started >= 290, 'the grace was waited');
    assert.equal((await job.exit).exitCode, 128 + 9);
    await assertAllEnd(pids);
  });

  test('kill ends the group at once, as a timeout does', async () => {
    const plugin = write('tree.mjs', treePlugin);
    const job = start([process.execPath, plugin, 'wait', 'stay']);
    const pids = JSON.parse(await firstLine(job.stdout));
    job.kill();
    assert.equal((await job.exit).exitCode, 137);
    await assertAllEnd(pids);
  });

  test('a signal death reports 128 + n', async () => {
    const job = start([process.execPath, '-e', `process.kill(process.pid, 'SIGTERM')`]);
    assert.equal((await job.exit).exitCode, 128 + 15);
  });
});
