// host/invocation and host/envelope: the argv corpus, the shared duration vectors, the entrypoint resolver's
// refusals and the envelope checks (slice S12). No process is started here; invoker.test.mjs starts them.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { SchemaSet } from '../dist/index.js';
import { EnvelopeValidator } from '../dist/host/envelope.js';
import { ArgvBinder, EntrypointResolver, RuntimeTypes } from '../dist/host/invocation.js';
import { readContract, readVectors } from './corpus.mjs';

const windows = process.platform === 'win32';

describe('the invocation corpus binds the same argv as .NET', () => {
  for (const c of readContract('fixtures', 'invocation', 'cases.json').cases) {
    test(c.id, () => {
      const request = {
        entrypoint: c.entrypoint,
        command: c.command,
        ...(c.config === undefined ? {} : { configPath: c.config }),
        ...(c.input === undefined ? {} : { inputPath: c.input }),
        ...(c.dryRun === undefined ? {} : { dryRun: c.dryRun }),
      };
      const argv = ArgvBinder.bind(request);
      if (c.expected === 'refused') assert.equal(argv, undefined);
      else assert.deepEqual(argv, c.expected);
    });
  }
});

describe('the shared duration vectors', () => {
  const vectors = readVectors('durations.json');
  for (const v of vectors.valid) {
    test(`${v.text} is ${v.seconds} s`, () => assert.equal(EnvelopeValidator.tryParseDuration(v.text), v.seconds * 1000));
  }
  for (const text of vectors.max) {
    test(`${text.slice(0, 24)} reads as the longest`, () => assert.equal(EnvelopeValidator.tryParseDuration(text), 922337203685477));
  }
  for (const text of vectors.invalid) {
    test(`${JSON.stringify(text)} is refused`, () => assert.equal(EnvelopeValidator.tryParseDuration(text), undefined));
  }
  test('no text is no duration', () => assert.equal(EnvelopeValidator.tryParseDuration(undefined), undefined));
});

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pluginkit-invocation-'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(relative, text = '') {
  const path = join(root, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
  return path;
}

describe('the entrypoint resolver', () => {
  const runtime = (type, entrypoint, more = {}) => ({ id: 'r', type, entrypoint, ...more });
  const executables = () => ({ [RuntimeTypes.Node]: process.execPath });

  test('builds the interpreter, the confined file and its fixed arguments', () => {
    const file = write('pkg/main.mjs');
    const resolution = EntrypointResolver.resolve(join(root, 'pkg'), runtime('node', ['main.mjs', '--fixed']), executables());
    assert.deepEqual(resolution.argv, [process.execPath, file, '--fixed']);
  });

  test('resolves the entrypoint under the runtime package path', () => {
    const file = write('pkg/node_modules/@scope/kit/main.mjs');
    const resolution = EntrypointResolver.resolve(
      join(root, 'pkg'), runtime('node', ['main.mjs'], { packagePath: 'node_modules/@scope/kit' }), executables());
    assert.deepEqual(resolution.argv, [process.execPath, file]);
  });

  test('adds PowerShell its fixed switches', () => {
    const file = write('pkg/run.ps1');
    const shell = write('pwsh-bin');
    const resolution = EntrypointResolver.resolve(join(root, 'pkg'), runtime('powershell', ['run.ps1']), { powershell: shell });
    assert.deepEqual(resolution.argv, [shell, '-NoLogo', '-NoProfile', '-NonInteractive', '-File', file]);
  });

  const refusals = [
    ['a container runtime', () => runtime('container', ['main.mjs'], { image: 'x' }), 'runtime type container cannot be started as a process'],
    ['an empty entrypoint', () => runtime('node', []), 'the runtime has no entrypoint'],
    ['an empty first element', () => runtime('node', ['']), 'the runtime has no entrypoint'],
    ['a missing file', () => runtime('node', ['absent.mjs']), 'entrypoint absent.mjs is missing or is a link'],
    ['a shell script', () => (write('pkg/run.cmd'), runtime('process', ['run.cmd'])), 'entrypoint run.cmd would run through a shell'],
    ['a batch file in upper case', () => (write('pkg/RUN.BAT'), runtime('process', ['RUN.BAT'])), 'entrypoint RUN.BAT would run through a shell'],
    ['an interpreter it was not given', () => (write('pkg/main.py'), runtime('python', ['main.py'])), 'the host has no absolute executable configured for the python runtime'],
  ];
  for (const [name, make, refusal] of refusals) {
    test(`refuses ${name}`, () => {
      write('pkg/main.mjs');
      assert.equal(EntrypointResolver.resolve(join(root, 'pkg'), make(), executables()).refusal, refusal);
    });
  }

  test('refuses an entrypoint outside the package', () => {
    write('pkg/main.mjs');
    write('outside.mjs');
    const resolution = EntrypointResolver.resolve(join(root, 'pkg'), runtime('node', ['../outside.mjs']), executables());
    assert.ok(resolution.refusal, 'an escaping entrypoint is refused');
    assert.equal(resolution.argv, undefined);
  });

  test('refuses a relative interpreter', () => {
    write('pkg/main.mjs');
    const resolution = EntrypointResolver.resolve(join(root, 'pkg'), runtime('node', ['main.mjs']), { node: 'node' });
    assert.equal(resolution.refusal, 'the host has no absolute executable configured for the node runtime');
  });

  test('refuses an inherited interpreter key', () => {
    write('pkg/main.mjs');
    const executables = Object.create({ node: process.execPath });
    const resolution = EntrypointResolver.resolve(join(root, 'pkg'), runtime('node', ['main.mjs']), executables);
    assert.equal(resolution.refusal, 'the host has no absolute executable configured for the node runtime');
  });

  test('refuses a linked entrypoint', (t) => {
    const target = write('target.mjs');
    mkdirSync(join(root, 'pkg'), { recursive: true });
    try {
      symlinkSync(target, join(root, 'pkg', 'main.mjs'), 'file');
    } catch {
      t.skip('this account cannot create a file link');
      return;
    }
    const resolution = EntrypointResolver.resolve(join(root, 'pkg'), runtime('node', ['main.mjs']), executables());
    assert.equal(resolution.refusal, 'entrypoint main.mjs is missing or is a link');
  });

  if (windows) {
    test('trims the trailing dots and spaces Windows ignores before the shell check', () => {
      write('pkg/run.cmd');
      const resolution = EntrypointResolver.resolve(join(root, 'pkg'), runtime('process', ['run.cmd. .']), executables());
      assert.equal(resolution.refusal, 'entrypoint run.cmd. . would run through a shell');
    });
  }

  test('selects the first runtime that resolves', () => {
    write('pkg/main.mjs');
    const manifest = {
      runtimes: [runtime('python', ['main.py']), runtime('node', ['main.mjs'], { id: 'second' })],
    };
    assert.equal(EntrypointResolver.select(join(root, 'pkg'), manifest, executables())?.id, 'second');
  });
});

describe('the envelope checks', () => {
  const command = {
    id: 'report',
    description: 'Write a report.',
    idempotency: 'idempotent',
    artifacts: [{ name: 'report', path: 'report.txt', mediaType: 'text/plain', required: true }],
  };
  const expectation = (more = {}) => ({
    plugin: { id: 'fixture.tools', version: '1.0.0' },
    command,
    exitCode: 0,
    outputDirectory: join(root, 'out'),
    ...more,
  });
  const envelope = (more = {}) => ({
    schemaVersion: '1.0.0',
    plugin: { id: 'fixture.tools', version: '1.0.0' },
    command: 'report',
    status: 'succeeded',
    summary: 'Wrote the report.',
    startedAt: '2026-12-12T00:00:00.1234567Z',
    finishedAt: '2026-12-12T00:00:01Z',
    data: {},
    warnings: [],
    errors: [],
    artifacts: [],
    metrics: {},
    exitCode: 0,
    ...more,
  });
  const artifact = (name, path, text) => {
    write(join('out', path), text);
    return { name, path, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
  };

  test('accepts an envelope that agrees with the host', () => {
    const check = EnvelopeValidator.check(JSON.stringify(envelope({ artifacts: [artifact('report', 'report.txt', 'ok\n')] })), expectation());
    assert.deepEqual(check.problems, []);
    assert.deepEqual(check.notes, []);
    assert.equal(check.valid, true);
    assert.equal(check.envelope.summary, 'Wrote the report.');
  });

  test('reports schema errors first and nothing else', () => {
    const check = EnvelopeValidator.check(envelope({ summary: '', exitCode: 3 }), expectation());
    assert.equal(check.valid, false);
    assert.equal(check.envelope, undefined);
    assert.ok(check.problems.length > 0 && check.problems.every((p) => p.startsWith('schema: ')), check.problems.join('\n'));
  });

  test('refuses text that is not strict JSON', () => {
    assert.throws(() => EnvelopeValidator.check('{"a":1,"a":2}', expectation()));
  });

  test('names each disagreement', () => {
    const check = EnvelopeValidator.check(envelope({
      plugin: { id: 'other.tools', version: '2.0.0' },
      command: 'echo',
      startedAt: '2026-12-12T00:00:02Z',
    }), expectation({ exitCode: 4 }));
    assert.deepEqual(check.problems, [
      'finishedAt is before startedAt',
      'envelope names other.tools@2.0.0, not fixture.tools@1.0.0',
      'envelope names command echo, not report',
      'envelope exitCode 0 differs from the process exit code 4',
      'required artifact report is absent',
    ]);
  });

  for (const c of readVectors('envelope-timestamps.json').cases) {
    test(`orders ${c.startedAt} and ${c.finishedAt} as written`, () => {
      const check = EnvelopeValidator.check(envelope({ startedAt: c.startedAt, finishedAt: c.finishedAt, artifacts: [] }), expectation({ command: { ...command, artifacts: [] } }));
      assert.deepEqual(check.problems, c.before ? ['finishedAt is before startedAt'] : []);
    });
  }

  test('compares timestamps at tick precision', () => {
    const check = EnvelopeValidator.check(envelope({
      startedAt: '2026-12-12T00:00:00.12345678Z',
      finishedAt: '2026-12-12T00:00:00.12345671Z',
      artifacts: [artifact('report', 'report.txt', 'ok\n')],
    }), expectation());
    assert.deepEqual(check.problems, []);
  });

  test('caps data at 256 KiB as written', () => {
    const big = { text: 'x'.repeat(EnvelopeValidator.maxDataBytes) };
    const check = EnvelopeValidator.check(JSON.stringify(envelope({ data: big, artifacts: [artifact('report', 'report.txt', 'ok\n')] })), expectation());
    assert.deepEqual(check.problems, [`data is ${EnvelopeValidator.maxDataBytes + 11} bytes; the cap is ${EnvelopeValidator.maxDataBytes}`]);
  });

  test('counts the data member as the plugin wrote it', () => {
    const padded = JSON.stringify(envelope({ artifacts: [artifact('report', 'report.txt', 'ok\n')] }))
      .replace('"data":{}', `"data":{${' '.repeat(EnvelopeValidator.maxDataBytes)}}`);
    const check = EnvelopeValidator.check(padded, expectation());
    assert.deepEqual(check.problems, [`data is ${EnvelopeValidator.maxDataBytes + 2} bytes; the cap is ${EnvelopeValidator.maxDataBytes}`]);
  });

  test('checks each artifact on disk', () => {
    const good = artifact('report', 'report.txt', 'ok\n');
    const resized = { ...artifact('sized', 'sized.txt', 'abc'), bytes: 4 };
    const altered = { ...artifact('altered', 'altered.txt', 'abc'), sha256: '0'.repeat(64) };
    const missing = { name: 'missing', path: 'missing.txt', bytes: 0, sha256: '0'.repeat(64) };
    const check = EnvelopeValidator.check(envelope({ artifacts: [good, resized, altered, missing] }), expectation());
    assert.deepEqual(check.problems, [
      'artifact sized size differs from the envelope',
      'artifact altered digest differs from the envelope',
      'artifact missing is missing or is a link',
    ]);
    assert.deepEqual(check.notes, [
      'artifact sized is not declared in the manifest',
      'artifact altered is not declared in the manifest',
      'artifact missing is not declared in the manifest',
    ]);
  });

  test('refuses an artifact linked out of the output directory', (t) => {
    const outside = write('secret.txt', 'ok\n');
    mkdirSync(join(root, 'out'), { recursive: true });
    try {
      symlinkSync(outside, join(root, 'out', 'report.txt'), 'file');
    } catch {
      t.skip('this account cannot create a file link');
      return;
    }
    const sha256 = createHash('sha256').update('ok\n').digest('hex');
    const check = EnvelopeValidator.check(envelope({ artifacts: [{ name: 'report', path: 'report.txt', bytes: 3, sha256 }] }), expectation());
    assert.deepEqual(check.problems, ['artifact report is missing or is a link']);
  });

  test('refuses an artifact under a directory linked out of the output directory', (t) => {
    const outside = join(root, 'outside');
    write(join('outside', 'secret.txt'), 'ok\n');
    mkdirSync(join(root, 'out'), { recursive: true });
    try {
      symlinkSync(outside, join(root, 'out', 'linked'), 'junction');
    } catch {
      t.skip('this account cannot create a directory link');
      return;
    }
    const sha256 = createHash('sha256').update('ok\n').digest('hex');
    const check = EnvelopeValidator.check(envelope({ artifacts: [{ name: 'report', path: 'linked/secret.txt', bytes: 3, sha256 }] }), expectation());
    assert.deepEqual(check.problems, ['artifact report path escapes the output directory']);
  });

  test('follows a directory link that stays inside the output directory', (t) => {
    const good = artifact('report', 'real/report.txt', 'ok\n');
    try {
      symlinkSync(join(root, 'out', 'real'), join(root, 'out', 'alias'), 'junction');
    } catch {
      t.skip('this account cannot create a directory link');
      return;
    }
    const check = EnvelopeValidator.check(envelope({ artifacts: [{ ...good, path: 'alias/report.txt' }] }), expectation());
    assert.deepEqual(check.problems, []);
  });

  // Relative directory symbolic links: Windows lets only an elevated account or developer mode make them.
  const relativeLink = (t, target, link) => {
    try {
      symlinkSync(target, link, 'dir');
      return true;
    } catch {
      t.skip('this account cannot create a symbolic link');
      return false;
    }
  };

  test('resolves a .. in a link target as the operating system resolves it', (t) => {
    // out/hop -> ../outside/deep, and out/up -> hop/.. : on Linux and macOS out/up is really outside,
    // while Windows takes the .. as text and reads out/up as out, where there is no secret.txt.
    write(join('outside', 'secret.txt'), 'ok\n');
    mkdirSync(join(root, 'outside', 'deep'), { recursive: true });
    mkdirSync(join(root, 'out'), { recursive: true });
    if (!relativeLink(t, join('..', 'outside', 'deep'), join(root, 'out', 'hop'))) return;
    if (!relativeLink(t, 'hop/..', join(root, 'out', 'up'))) return;
    const sha256 = createHash('sha256').update('ok\n').digest('hex');
    const check = EnvelopeValidator.check(envelope({ artifacts: [{ name: 'report', path: 'up/secret.txt', bytes: 3, sha256 }] }), expectation());
    assert.deepEqual(check.problems, [process.platform === 'win32'
      ? 'artifact report is missing or is a link'
      : 'artifact report path escapes the output directory']);
  });

  test('follows a relative link that stays inside the output directory', (t) => {
    const good = artifact('report', 'real/report.txt', 'ok\n');
    if (!relativeLink(t, 'real', join(root, 'out', 'alias'))) return;
    const check = EnvelopeValidator.check(envelope({ artifacts: [{ ...good, path: 'alias/report.txt' }] }), expectation());
    assert.deepEqual(check.problems, []);
  });

  test('judges a link loop in a parent directory outside the output directory', (t) => {
    mkdirSync(join(root, 'out'), { recursive: true });
    if (!relativeLink(t, 'loop', join(root, 'out', 'loop'))) return;
    const sha256 = createHash('sha256').update('ok\n').digest('hex');
    const check = EnvelopeValidator.check(envelope({ artifacts: [{ name: 'report', path: 'loop/report.txt', bytes: 3, sha256 }] }), expectation());
    assert.deepEqual(check.problems, ['artifact report path escapes the output directory']);
  });

  test('does not ask a failed run for its required artifacts or its output schema', () => {
    const set = new SchemaSet().add({ $id: 'urn:test:out', type: 'object', required: ['lines'], properties: { lines: { type: 'integer' } } });
    const failed = envelope({ status: 'failed', exitCode: 3, errors: [{ code: 'broke', message: 'It broke.', retryable: false }] });
    const check = EnvelopeValidator.check(failed, expectation({ exitCode: 3, outputSchema: { set, id: 'urn:test:out' } }));
    assert.deepEqual(check.problems, []);
  });

  test('holds produced data to the output schema', () => {
    const set = new SchemaSet().add({ $id: 'urn:test:out', type: 'object', required: ['lines'], properties: { lines: { type: 'integer' } } });
    const check = EnvelopeValidator.check(
      envelope({ artifacts: [artifact('report', 'report.txt', 'ok\n')] }),
      expectation({ outputSchema: { set, id: 'urn:test:out' } }));
    assert.deepEqual(check.problems, ["data: /: must have required property 'lines'"]);
  });

  test('reports an unusable output schema as a problem', () => {
    const set = new SchemaSet();
    const check = EnvelopeValidator.check(
      envelope({ artifacts: [artifact('report', 'report.txt', 'ok\n')] }),
      expectation({ outputSchema: { set, id: 'urn:test:absent' } }));
    assert.equal(check.problems.length, 1);
    assert.match(check.problems[0], /^data: \/: schema unusable: /);
  });
});
