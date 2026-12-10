// Mirrors tests/SubZeroDev.PluginKit.Tests/AuthoringTests.cs, against the same fixture manifest.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { CommandResult, PluginApp, PluginLog, canonicalize, parseStrictJson, validateContract } from '../dist/index.js';
import { repoRoot } from './corpus.mjs';

const manifestJson = readFileSync(join(repoRoot, 'tests', 'SubZeroDev.PluginKit.FixturePlugin', 'plugin.json'), 'utf8');

class Sink {
  text = '';
  write(chunk) {
    this.text += chunk;
    return true;
  }
}

let root;
let stdout;
let stderr;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pluginkit-authoring-'));
  stdout = new Sink();
  stderr = new Sink();
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function app({ echo, env } = {}) {
  const result = new PluginApp(manifestJson, {
    stdout,
    stderr,
    env: env ?? { SUBZERODEV_PLUGIN_OUTPUT: join(root, 'out') },
    cwd: root,
  });
  result.command('echo', echo ?? ((context) => CommandResult.success('Echoed.', context.input)));
  for (const command of result.manifest.commands.filter((c) => c.id !== 'echo')) {
    result.command(command.id, () => CommandResult.success('Stub.'));
  }

  return result;
}

function write(name, content) {
  const path = join(root, name);
  writeFileSync(path, content);
  return path;
}

function assertEnvelope() {
  const text = stdout.text;
  assert.ok(text.endsWith('\n'), 'stdout ends with a newline');
  assert.equal(text.split('\n').filter((l) => l !== '').length, 1, 'stdout holds one line');
  const envelope = parseStrictJson(text);
  const result = validateContract('result-envelope', envelope);
  assert.ok(result.valid, result.errors.join('; '));
  return envelope;
}

describe('the required CLI surface', () => {
  test('manifest prints canonical JSON and needs no configuration', async () => {
    assert.equal(await app().run(['manifest']), 0);
    assert.equal(stdout.text, canonicalize(parseStrictJson(manifestJson)) + '\n');
    assert.equal(stderr.text, '');
  });

  test('manifest --help describes the command', async () => {
    assert.equal(await app().run(['manifest', '--help']), 0);
    assert.equal(stdout.text, 'Usage: manifest\n\nPrints the manifest as JSON.\n');
  });

  for (const flag of ['--version', '-v']) {
    test(`${flag} goes to stdout`, async () => {
      assert.equal(await app().run([flag]), 0);
      assert.equal(stdout.text, '1.0.0\n');
    });
  }

  test('--help goes to stdout and lists the commands in order', async () => {
    assert.equal(await app().run(['--help']), 0);
    assert.ok(stdout.text.startsWith('Fixture Tools 1.0.0\nTest plugin that exercises every host outcome.\n\n'));
    assert.ok(stdout.text.includes('Commands:\n  manifest    Print the manifest as JSON.\n  validate    '));
    const commands = stdout.text.split('Commands:\n')[1].split('\n\n')[0];
    const ids = [...commands.matchAll(/^ {2}([a-z-]+) +\S/gm)].map((m) => m[1]).slice(2);
    assert.deepEqual(ids, ['crash', 'echo', 'fail', 'noisy', 'partial', 'report', 'secret', 'slow']);
    assert.ok(stdout.text.endsWith('  --quiet                     Suppress non-essential stderr output.\n'));
  });

  test('a command --help prints its usage', async () => {
    assert.equal(await app().run(['echo', '--help']), 0);
    assert.ok(stdout.text.startsWith('Usage: echo [--output-format text|json] [--config <path>] --input <path> [--dry-run]\n\n'));
    stdout.text = '';
    assert.equal(await app().run(['validate', '-h']), 0);
    assert.equal(stdout.text,
      'Usage: validate [--output-format text|json] [--config <path>] [--input <path>] [--dry-run]\n\n'
      + 'Check configuration and readiness without doing the work.\n');
  });

  for (const commandLine of ['', 'nope', 'echo --bogus', 'echo --log-level loud', 'echo --log-level 3',
    'echo --log-level INFO', 'echo --output-format xml', 'echo --config', 'echo --input', 'echo']) {
    test(`usage error "${commandLine}" exits 2 in text mode with nothing on stdout`, async () => {
      assert.equal(await app().run(commandLine.split(' ').filter((a) => a !== '')), 2);
      assert.equal(stdout.text, '');
      assert.ok(stderr.text.startsWith('error: '), stderr.text);
    });
  }

  test('usage errors in JSON mode still emit a valid envelope', async () => {
    assert.equal(await app().run(['echo', '--json']), 2);
    const envelope = assertEnvelope();
    assert.equal(envelope.status, 'failed');
    assert.equal(envelope.errors[0].code, 'usage');
    assert.equal(envelope.errors[0].retryable, false);
    assert.equal(envelope.exitCode, 2);
  });

  test('configuration that is not JSON exits 2', async () => {
    const config = write('config.json', '{ nope');
    assert.equal(await app().run(['echo', '--config', config, '--input', write('in.json', '{}')]), 2);
  });

  test('a configuration file that cannot be read exits 2', async () => {
    assert.equal(await app().run(['echo', '--config', join(root, 'missing.json'), '--input', write('in.json', '{}')]), 2);
    assert.ok(stderr.text.startsWith('error: the configuration file cannot be read: '), stderr.text);
  });

  test('input must be a JSON object', async () => {
    assert.equal(await app().run(['echo', '--input', write('in.json', '[1]')]), 2);
    assert.ok(stderr.text.startsWith('error: the input file must hold a JSON object'), stderr.text);
  });

  test('a missing handler is a crash', async () => {
    const bare = new PluginApp(manifestJson, { stdout, stderr });
    assert.equal(await bare.run(['manifest']), 1);
    assert.ok(stderr.text.startsWith('error: no handler is registered for: echo, fail'), stderr.text);
  });

  test('a handler for an undeclared command is refused', () => {
    assert.throws(() => app().command('nope', () => CommandResult.success('x')), /declares no command nope/);
  });

  test('an invalid manifest is refused', () => {
    assert.throws(() => new PluginApp('{"id":"x"}', { stdout, stderr }), /the manifest is invalid: /);
  });
});

describe('running a command', () => {
  test('JSON mode writes one schema-valid envelope and logs to stderr', async () => {
    const echo = app({
      echo: (context) => {
        context.log.info('working');
        context.log.debug('hidden at info');
        return CommandResult.success('Done.', { value: context.input.value * 2 });
      },
    });

    assert.equal(await echo.run(['echo', '--output-format', 'json', '--input', write('in.json', '{"value":21}')]), 0);
    const envelope = assertEnvelope();
    assert.equal(envelope.data.value, 42);
    assert.match(envelope.startedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/);
    assert.ok(envelope.finishedAt >= envelope.startedAt);
    assert.deepEqual(envelope.plugin, { id: 'fixture.tools', version: '1.0.0' });
    assert.deepEqual([envelope.warnings, envelope.errors, envelope.artifacts, envelope.metrics], [[], [], [], {}]);
    const logs = stderr.text.split('\n').filter((l) => l !== '');
    assert.equal(logs.length, 1);
    const record = JSON.parse(logs[0]);
    assert.deepEqual(Object.keys(record), ['time', 'level', 'message']);
    assert.equal(record.level, 'info');
    assert.equal(record.message, 'working');
  });

  test('--log-level debug shows debug records', async () => {
    const echo = app({ echo: (context) => { context.log.debug('detail'); return CommandResult.success('Done.'); } });
    assert.equal(await echo.run(['echo', '--log-level', 'debug', '--input', write('in.json', '{}')]), 0);
    assert.equal(JSON.parse(stderr.text).message, 'detail');
  });

  test('text mode prints status and summary', async () => {
    assert.equal(await app().run(['echo', '--input', write('in.json', '{}')]), 0);
    assert.equal(stdout.text, 'succeeded: Echoed.\n');
  });

  test('--quiet suppresses info logs', async () => {
    const echo = app({ echo: (context) => { context.log.info('chatter'); return CommandResult.success('Done.'); } });
    assert.equal(await echo.run(['echo', '--quiet', '--input', write('in.json', '{}')]), 0);
    assert.equal(stderr.text, '');
  });

  test('cancellation yields a cancelled envelope and exit 130', async () => {
    const cancellation = new AbortController();
    const slow = app({
      echo: async (context) => {
        cancellation.abort();
        await new Promise((_, reject) => {
          context.signal.throwIfAborted();
          context.signal.addEventListener('abort', () => reject(context.signal.reason));
        });
        return CommandResult.success('Unreachable.');
      },
    });

    assert.equal(await slow.run(['echo', '--json', '--input', write('in.json', '{}')], { signal: cancellation.signal }), 130);
    const envelope = assertEnvelope();
    assert.equal(envelope.status, 'cancelled');
    assert.equal(envelope.summary, 'The command was cancelled.');
    assert.equal(envelope.exitCode, 130);
  });

  test('SIGTERM cancels the running command and the listener is removed afterwards', async () => {
    const before = process.listenerCount('SIGTERM');
    const slow = app({
      echo: async (context) => {
        process.emit('SIGTERM', 'SIGTERM');
        context.signal.throwIfAborted();
        return CommandResult.success('Unreachable.');
      },
    });

    assert.equal(await slow.run(['echo', '--json', '--input', write('in.json', '{}')]), 130);
    assert.equal(assertEnvelope().status, 'cancelled');
    assert.equal(JSON.parse(stderr.text.split('\n')[0]).message, 'received SIGTERM; cancelling');
    assert.equal(process.listenerCount('SIGTERM'), before);
  });

  test('a result returned after cancellation is reported as cancelled', async () => {
    const cancellation = new AbortController();
    const late = app({ echo: () => { cancellation.abort(); return CommandResult.success('Finished anyway.'); } });
    assert.equal(await late.run(['echo', '--json', '--input', write('in.json', '{}')], { signal: cancellation.signal }), 130);
    const envelope = assertEnvelope();
    assert.equal(envelope.status, 'cancelled');
    assert.equal(envelope.summary, 'Finished anyway.');
  });

  test('config paths resolve relative to the config file', async () => {
    mkdirSync(join(root, 'conf'));
    const config = write(join('conf', 'config.json'), '{"rules":"rules.json"}');
    let resolved;
    const echo = app({
      echo: (context) => {
        resolved = context.resolveConfigPath(context.configuration.rules);
        return CommandResult.success('Done.');
      },
    });

    assert.equal(await echo.run(['echo', '--config', config, '--input', write('in.json', '{}')]), 0);
    assert.equal(resolved, join(root, 'conf', 'rules.json'));
  });

  test('relative --config and --input resolve against the working directory', async () => {
    write('config.json', '{"a":1}');
    write('in.json', '{"b":2}');
    let seen;
    const echo = app({ echo: (context) => { seen = [context.configPath, context.configuration, context.input]; return CommandResult.success('Done.'); } });
    assert.equal(await echo.run(['echo', '--config', 'config.json', '--input', 'in.json']), 0);
    assert.deepEqual(seen, [join(root, 'config.json'), { a: 1 }, { b: 2 }]);
  });

  test('secrets come only from declared environment variables', async () => {
    let token;
    const secret = app({
      echo: (context) => {
        token = context.getSecret('token');
        assert.throws(() => context.getSecret('undeclared'), RangeError);
        return CommandResult.success('Done.');
      },
      env: { FIXTURE_TOKEN: 'abc' },
    });

    assert.equal(await secret.run(['echo', '--input', write('in.json', '{}')]), 0);
    assert.equal(token, 'abc');
  });

  test('an empty secret reads as absent', async () => {
    let token = 'unset';
    const secret = app({ echo: (context) => { token = context.getSecret('token'); return CommandResult.success('Done.'); }, env: { FIXTURE_TOKEN: '' } });
    assert.equal(await secret.run(['echo', '--input', write('in.json', '{}')]), 0);
    assert.equal(token, undefined);
  });

  for (const path of ['../escape.txt', '/abs.txt', 'a/../../b.txt', 'C:/x.txt', 'a\\..\\..\\b.txt', './x.txt', '']) {
    test(`artifact path "${path}" cannot leave the output directory`, async () => {
      const escape = app({
        echo: async (context) => {
          await context.artifacts.writeText('x', path, 'nope');
          return CommandResult.success('Unreachable.');
        },
      });

      assert.equal(await escape.run(['echo', '--input', write('in.json', '{}')]), 1);
      assert.equal(existsSync(join(root, 'escape.txt')), false);
      assert.equal(stdout.text, '');
    });
  }

  test('--dry-run reaches the handler', async () => {
    let dryRun = false;
    const echo = app({ echo: (context) => { dryRun = context.dryRun; return CommandResult.success('Done.'); } });
    assert.equal(await echo.run(['echo', '--dry-run', '--input', write('in.json', '{}')]), 0);
    assert.equal(dryRun, true);
  });

  test('artifacts written by a command appear in the envelope with the declared media type', async () => {
    const report = new PluginApp(manifestJson, { stdout, stderr, env: { SUBZERODEV_PLUGIN_OUTPUT: join(root, 'out') }, cwd: root });
    for (const command of report.manifest.commands) {
      report.command(command.id, () => CommandResult.success('Stub.'));
    }
    report.command('report', async (context) => {
      await context.artifacts.register('report', 'report.txt').catch(() => undefined);
      writeFileSync(join(context.artifacts.outputDirectory, 'report.txt'), '# Title\nok\n');
      await context.artifacts.register('report', 'report.txt');
      return CommandResult.success('Wrote the report.', { lines: 2 });
    });

    mkdirSync(join(root, 'out'));
    assert.equal(await report.run(['report', '--json', '--input', write('in.json', '{"title":"Title"}')]), 0);
    const envelope = assertEnvelope();
    assert.deepEqual(envelope.artifacts, [{
      name: 'report',
      path: 'report.txt',
      bytes: 11,
      sha256: createHash('sha256').update('# Title\nok\n').digest('hex'),
      mediaType: 'text/plain',
    }]);
  });

  test('the output directory defaults to output under the working directory', async () => {
    let directory;
    const echo = app({ echo: (context) => { directory = context.artifacts.outputDirectory; return CommandResult.success('Done.'); }, env: {} });
    assert.equal(await echo.run(['echo', '--input', write('in.json', '{}')]), 0);
    assert.equal(directory, join(root, 'output'));
  });

  test('the cache directory comes from the environment', async () => {
    let cache = 'unset';
    const echo = app({ echo: (context) => { cache = context.cacheDirectory; return CommandResult.success('Done.'); }, env: { SUBZERODEV_PLUGIN_CACHE: join(root, 'cache') } });
    assert.equal(await echo.run(['echo', '--input', write('in.json', '{}')]), 0);
    assert.equal(cache, join(root, 'cache'));
  });
});

describe('results and exit codes', () => {
  const cases = [
    ['failure', CommandResult.failure('fixture_failed', 'The fixture failed on purpose.'), 3, 'failed'],
    ['failure with a plugin code', CommandResult.failure('quota_spent', 'Spent.', 7), 7, 'failed'],
    ['partial', CommandResult.partial('Half done.', [{ code: 'half_missing', message: 'One half is missing.' }]), 4, 'partial'],
    ['timed out', { status: 'timedOut', summary: 'Too slow.' }, 124, 'timedOut'],
    ['cancelled by the handler', { status: 'cancelled', summary: 'Stopped.' }, 130, 'cancelled'],
  ];

  for (const [name, result, code, status] of cases) {
    test(`${name} exits ${code}`, async () => {
      const run = app({ echo: () => result });
      assert.equal(await run.run(['echo', '--json', '--input', write('in.json', '{}')]), code);
      const envelope = assertEnvelope();
      assert.equal(envelope.status, status);
      assert.equal(envelope.exitCode, code);
    });
  }

  test('errors and warnings are logged to stderr', async () => {
    const run = app({
      echo: () => ({
        status: 'partial',
        summary: 'Half.',
        warnings: [{ code: 'slow_source', message: 'The source was slow.', subject: 'repository:1' }],
        errors: [{ code: 'half_missing', message: 'One half is missing.', retryable: true }],
        metrics: { requests: 3 },
      }),
    });
    assert.equal(await run.run(['echo', '--json', '--input', write('in.json', '{}')]), 4);
    const envelope = assertEnvelope();
    assert.deepEqual(envelope.warnings, [{ code: 'slow_source', message: 'The source was slow.', subject: 'repository:1', retryable: false }]);
    assert.deepEqual(envelope.errors, [{ code: 'half_missing', message: 'One half is missing.', retryable: true }]);
    assert.deepEqual(envelope.metrics, { requests: 3 });
    const logs = stderr.text.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
    assert.deepEqual(logs.map((l) => [l.level, l.message]), [
      ['warn', 'slow_source: The source was slow.'],
      ['error', 'half_missing: One half is missing.'],
    ]);
  });

  test('a blank summary falls back to the status', async () => {
    const run = app({ echo: () => ({ summary: ' ' }) });
    assert.equal(await run.run(['echo', '--input', write('in.json', '{}')]), 0);
    assert.equal(stdout.text, 'succeeded: succeeded\n');
  });

  test('a plan is written top-level', async () => {
    const plan = { planId: 'p'.repeat(16), expiresAt: new Date(Date.UTC(2030, 0, 1)), fingerprint: 'a'.repeat(64), rendering: '+ one' };
    const run = app({ echo: () => ({ summary: 'Planned.', plan }) });
    assert.equal(await run.run(['echo', '--json', '--input', write('in.json', '{}')]), 0);
    assert.deepEqual(assertEnvelope().plan, { ...plan, expiresAt: '2030-01-01T00:00:00.0000000Z' });
  });

  test('an unhandled exception exits 1 with no envelope', async () => {
    const run = app({ echo: () => { throw new Error('the fixture crashed on purpose'); } });
    assert.equal(await run.run(['echo', '--json', '--input', write('in.json', '{}')]), 1);
    assert.equal(stdout.text, '');
    assert.equal(JSON.parse(stderr.text.split('\n')[0]).message, 'unhandled Error: the fixture crashed on purpose');
  });

  test('an abort error without cancellation is a crash', async () => {
    const run = app({ echo: () => { throw new DOMException('stray', 'AbortError'); } });
    assert.equal(await run.run(['echo', '--json', '--input', write('in.json', '{}')]), 1);
    assert.equal(stdout.text, '');
  });

  const invalid = [
    ['data that is not an object', { summary: 'Bad.', data: [1] }],
    ['a failure without errors', { status: 'failed', summary: 'Bad.', exitCode: 3 }],
    ['the reserved exit code 1', CommandResult.failure('bad', 'Bad.', 1)],
    ['an unknown status', { status: 'done', summary: 'Bad.' }],
    ['a non-finite metric', { summary: 'Bad.', metrics: { n: Number.NaN } }],
    ['data over 256 KiB', { summary: 'Big.', data: { text: 'x'.repeat(256 * 1024) } }],
  ];

  for (const [name, result] of invalid) {
    test(`${name} is an invalid envelope and exits 1`, async () => {
      const run = app({ echo: () => result });
      assert.equal(await run.run(['echo', '--json', '--input', write('in.json', '{}')]), 1);
      assert.equal(stdout.text, '');
      assert.match(JSON.parse(stderr.text).message, /^the plugin produced an invalid envelope: /);
    });
  }
});

describe('validate', () => {
  test('without input or a handler it reports a valid configuration', async () => {
    assert.equal(await app().run(['validate', '--json']), 0);
    const envelope = assertEnvelope();
    assert.equal(envelope.command, 'validate');
    assert.equal(envelope.summary, 'The configuration is valid.');
  });

  test('runs the registered validator with the configuration', async () => {
    const run = app();
    let seen;
    run.onValidate((context) => {
      seen = [context.command, context.configuration, context.input];
      return CommandResult.failure('missing_rules', 'No rules are configured.');
    });
    assert.equal(await run.run(['validate', '--config', write('config.json', '[]')]), 3);
    assert.deepEqual(seen, ['validate', [], {}]);
    assert.equal(stdout.text, 'failed: No rules are configured.\n');
  });
});

describe('PluginLog', () => {
  test('writes only enabled levels as JSON lines', () => {
    const sink = new Sink();
    const log = new PluginLog(sink, 'warn');
    log.error('e');
    log.warn('w');
    log.info('i');
    assert.deepEqual(sink.text.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l).level), ['error', 'warn']);
  });

  test('quiet keeps errors and warnings even at trace', () => {
    const sink = new Sink();
    const log = new PluginLog(sink, 'trace', true);
    log.trace('t');
    log.info('i');
    log.warn('w');
    assert.equal(JSON.parse(sink.text).message, 'w');
  });
});
