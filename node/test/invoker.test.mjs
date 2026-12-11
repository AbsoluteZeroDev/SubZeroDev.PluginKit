// host/invoker: the same commands with the same outcomes, exit codes, problems and notes as the .NET
// HostLifecycleTests, against the Node fixture plugin and the .NET one (slice S12). The .NET fixture needs
// npm run build:fixture and the .NET SDK; on Windows every run needs the job helper (npm run build:helper).
// Every invocation here is followed by a check that work, tmp and input.json are gone.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SchemaSet, parseStrictJson } from '../dist/index.js';
import { InvocationOutcome, ProcessPluginInvoker } from '../dist/host/invoker.js';
import { defaultJobHelperPath } from '../dist/host/job.js';
import { repoRoot } from './corpus.mjs';

const windows = process.platform === 'win32';
const nodePackage = join(repoRoot, 'node');
const nodeFixtureSource = join(repoRoot, 'tests', 'SubZeroDev.PluginKit.NodeFixturePlugin');
const dotnetFixtureSource = join(repoRoot, 'tests', 'SubZeroDev.PluginKit.FixturePlugin');
const dotnetFixtureBuild = fileURLToPath(new URL('./bin/fixture-plugin/', import.meta.url));
const helperMissing = windows && defaultJobHelperPath() === undefined;
const dotnet = findOnPath(windows ? 'dotnet.exe' : 'dotnet');

function findOnPath(name) {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (directory !== '' && existsSync(join(directory, name))) return join(directory, name);
  }
  return undefined;
}

let shared;

before(() => {
  shared = mkdtempSync(join(tmpdir(), 'pluginkit-invoker-fixtures-'));
});

after(() => rmSync(shared, { recursive: true, force: true }));

let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pluginkit-invoker-'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

if (windows) {
  test('the job helper is built', () => assert.ok(!helperMissing, 'run npm run build:helper first'));
}

// The Node fixture, laid out as a package: the plugin, the .NET fixture's schemas and data, and the kit with
// its runtime dependencies where npm installs them.
function assembleNodeFixture() {
  const target = join(shared, 'node-fixture');
  if (existsSync(target)) return target;
  cpSync(nodeFixtureSource, target, { recursive: true });
  cpSync(join(dotnetFixtureSource, 'extension.json'), join(target, 'extension.json'));
  for (const folder of ['schemas', 'data']) cpSync(join(dotnetFixtureSource, folder), join(target, folder), { recursive: true });
  const modules = join(target, 'node_modules');
  const kit = join(modules, '@subzerodevelopment', 'plugin-kit');
  mkdirSync(kit, { recursive: true });
  cpSync(join(nodePackage, 'package.json'), join(kit, 'package.json'));
  cpSync(join(nodePackage, 'dist'), join(kit, 'dist'), { recursive: true });
  const pending = dependencies(join(nodePackage, 'package.json'));
  const copied = new Set();
  while (pending.length > 0) {
    const name = pending.shift();
    if (copied.has(name)) continue;
    copied.add(name);
    const from = join(nodePackage, 'node_modules', name);
    cpSync(from, join(modules, name), { recursive: true });
    pending.push(...dependencies(join(from, 'package.json')));
  }
  return target;
}

function dependencies(packageJson) {
  return Object.keys(JSON.parse(readFileSync(packageJson, 'utf8')).dependencies ?? {});
}

const fixtures = [
  {
    name: 'the Node fixture',
    skip: helperMissing && 'the job helper is not built',
    load: () => ({ directory: assembleNodeFixture(), executables: { node: process.execPath } }),
  },
  {
    name: 'the .NET fixture',
    skip: helperMissing ? 'the job helper is not built'
      : !existsSync(join(dotnetFixtureBuild, 'plugin.json')) ? 'run npm run build:fixture first'
        : dotnet === undefined ? 'dotnet is not on PATH' : false,
    load: () => ({ directory: dotnetFixtureBuild, executables: { dotnet } }),
  },
];

function load(fixture) {
  const { directory, executables } = fixture.load();
  const manifest = parseStrictJson(readFileSync(join(directory, 'plugin.json')));
  return { directory, executables, manifest };
}

function commandSchema(fixture, relative) {
  const schema = parseStrictJson(readFileSync(join(fixture.directory, relative)));
  const id = `urn:subzerodev-plugin:${fixture.manifest.id}:${fixture.manifest.version}:${relative}`;
  return { set: new SchemaSet().add({ ...schema, $id: id }), id };
}

function context(fixture, commandId, input, more = {}) {
  const command = fixture.manifest.commands.find((c) => c.id === commandId);
  return {
    packageDirectory: fixture.directory,
    manifest: fixture.manifest,
    runtime: fixture.manifest.runtimes[0],
    command,
    input,
    workRoot: join(root, 'work'),
    inputSchema: commandSchema(fixture, command.inputSchema),
    outputSchema: commandSchema(fixture, command.outputSchema),
    ...more,
  };
}

// Runs one invocation, then checks that it left no work, tmp or input.json behind.
async function invoke(fixture, commandId, input, more = {}, options = {}) {
  const invoker = new ProcessPluginInvoker({ runtimeExecutables: fixture.executables, ...options });
  const result = await invoker.invoke(context(fixture, commandId, input, more));
  assertCleaned();
  return result;
}

function assertCleaned() {
  const work = join(root, 'work');
  if (!existsSync(work)) return;
  for (const run of readdirSync(work)) {
    for (const name of ['work', 'tmp', 'input.json']) {
      assert.ok(!existsSync(join(work, run, name)), `${name} is left in ${run}`);
    }
  }
}

for (const definition of fixtures) {
  describe(definition.name, { skip: definition.skip }, () => {
    let fixture;
    before(() => {
      fixture = load(definition);
    });

    test('echo returns a valid succeeded envelope', async () => {
      const result = await invoke(fixture, 'echo', { a: 1 });
      assert.equal(result.outcome, InvocationOutcome.Completed, result.detail);
      assert.equal(result.succeeded, true);
      assert.equal(result.envelope.status, 'succeeded');
      assert.equal(result.envelope.data.a, 1);
      assert.equal(result.exitCode, 0);
      assert.deepEqual(result.problems, []);
      assert.deepEqual(result.notes, []);
      assert.equal(result.killed, false);
      assert.equal(result.standardOutputTruncated, false);
    });

    test('report writes a hashed artifact into the output directory', async () => {
      const output = join(root, 'out-report');
      const result = await invoke(fixture, 'report', { title: 'Q1' }, { outputDirectory: output });
      assert.equal(result.outcome, InvocationOutcome.Completed, `${result.detail} ${result.problems}`);
      assert.equal(result.outputDirectory, output);
      assert.equal(result.envelope.artifacts.length, 1);
      assert.equal(result.envelope.artifacts[0].path, 'report.txt');
      assert.equal(readFileSync(join(output, 'report.txt'), 'utf8'), '# Q1\nok\n');
      assert.equal(result.envelope.data.lines, 2);
      assert.deepEqual(result.notes, []);
      assert.match(result.standardErrorTail, /wrote report Q1/);
    });

    test('a dry run writes no artifact and is still checked', async () => {
      const result = await invoke(fixture, 'report', { title: 'Q1' }, { dryRun: true });
      assert.equal(result.outcome, InvocationOutcome.EnvelopeInvalid);
      assert.deepEqual(result.problems, ['required artifact report is absent']);
      assert.equal(result.detail, 'the envelope broke the contract');
    });

    test('input that breaks the input schema is refused before the plugin runs', async () => {
      const result = await invoke(fixture, 'report', { title: '' });
      assert.equal(result.outcome, InvocationOutcome.Refused);
      assert.equal(result.detail, "the input does not satisfy the command's inputSchema");
      assert.notEqual(result.problems.length, 0);
      assert.ok(!existsSync(join(root, 'work')), 'no invocation directory is made');
    });

    test('failure keeps the plugin exit code', async () => {
      const result = await invoke(fixture, 'fail', {});
      assert.equal(result.outcome, InvocationOutcome.Completed);
      assert.equal(result.succeeded, false);
      assert.equal(result.envelope.status, 'failed');
      assert.equal(result.exitCode, 3);
      assert.deepEqual(result.envelope.errors.map((e) => e.code), ['fixture_failed']);
    });

    test('partial maps to exit four', async () => {
      const result = await invoke(fixture, 'partial', {});
      assert.equal(result.outcome, InvocationOutcome.Completed);
      assert.equal(result.succeeded, true);
      assert.equal(result.envelope.status, 'partial');
      assert.equal(result.exitCode, 4);
    });

    test('a crash is reported without an envelope', async () => {
      const result = await invoke(fixture, 'crash', {});
      assert.equal(result.outcome, InvocationOutcome.Crashed);
      assert.equal(result.envelope, undefined);
      assert.equal(result.exitCode, 1);
      assert.equal(result.detail, 'the plugin wrote no envelope to stdout');
      assert.match(result.standardErrorTail, /crashed on purpose/);
    });

    test('stdout noise invalidates the envelope', async () => {
      const result = await invoke(fixture, 'noisy', {});
      assert.equal(result.outcome, InvocationOutcome.EnvelopeInvalid);
      assert.equal(result.envelope, undefined);
      assert.equal(result.detail, 'stdout is not one strict JSON document; logs belong on stderr');
    });

    test('a command past its timeout is killed', async () => {
      const result = await invoke(fixture, 'slow', {}, { timeoutMs: 2000 });
      assert.equal(result.outcome, InvocationOutcome.TimedOut);
      assert.equal(result.exitCode, 124);
      assert.equal(result.killed, true);
      assert.equal(result.detail, 'the command exceeded its timeout and was killed');
    });

    test('cancellation stops the command', async () => {
      const result = await invoke(fixture, 'slow', {}, { signal: AbortSignal.timeout(2000) });
      assert.equal(result.outcome, InvocationOutcome.Cancelled, `${result.detail} ${result.problems}`);
      assert.equal(result.exitCode, 130);
      // Windows has no interrupt to send, so the plugin is killed; on POSIX it hears SIGINT and reports.
      assert.equal(result.killed, windows);
    });

    test('granted secrets reach the plugin only through the environment', async () => {
      const granted = await invoke(fixture, 'secret', {}, { secrets: { token: 's3cret' } });
      assert.equal(granted.envelope.data.present, true);
      assert.ok(!granted.envelopeJson.includes('s3cret'));

      const withheld = await invoke(fixture, 'secret', {});
      assert.equal(withheld.envelope.data.present, false);
    });

    test('a required secret that was not granted is refused', async () => {
      const manifest = {
        ...fixture.manifest,
        secrets: fixture.manifest.secrets.map((s) => ({ ...s, required: true })),
      };
      const result = await invoke(fixture, 'secret', {}, { manifest });
      assert.equal(result.outcome, InvocationOutcome.Refused);
      assert.equal(result.detail, 'required secret token was not granted');
    });

    test('a refusal after the invocation directory is made leaves nothing behind', async () => {
      const result = await invoke(fixture, 'echo', {}, { configPath: 'relative.json' });
      assert.equal(result.outcome, InvocationOutcome.Refused);
      assert.equal(result.detail, 'the argument vector could not be bound; the config path must be absolute');
      assert.equal(readdirSync(join(root, 'work')).length, 1);
    });

    test('a cancellation before the input is written throws and leaves nothing behind', async () => {
      const invoker = new ProcessPluginInvoker({ runtimeExecutables: fixture.executables });
      await assert.rejects(
        invoker.invoke(context(fixture, 'echo', {}, { signal: AbortSignal.abort() })),
        { name: 'AbortError' });
      assertCleaned();
      assert.equal(readdirSync(join(root, 'work')).length, 1);
    });

    test('a declared timeout past the cap is clamped to it', async () => {
      const command = { ...fixture.manifest.commands.find((c) => c.id === 'slow'), timeout: 'PT1H' };
      const started = performance.now();
      const result = await invoke(fixture, 'slow', {}, { command }, { maxTimeoutMs: 1500 });
      assert.equal(result.outcome, InvocationOutcome.TimedOut);
      assert.ok(performance.now() - started < 60_000);
    });

    test('a timeout of zero is clamped to the cap', async () => {
      const result = await invoke(fixture, 'slow', {}, { timeoutMs: 0 }, { maxTimeoutMs: 1500 });
      assert.equal(result.outcome, InvocationOutcome.TimedOut);
    });

    test('an entrypoint the host cannot resolve is refused', async () => {
      const result = await invoke(fixture, 'echo', {}, {}, { runtimeExecutables: {} });
      assert.equal(result.outcome, InvocationOutcome.Refused);
      assert.match(result.detail, /^the host has no absolute executable configured for the (node|dotnet) runtime$/);
    });
  });
}

// A plugin written for one test: a manifest of one command and a Node entrypoint.
function scriptPlugin(name, script, secretVariable = 'SCRIPT_TOKEN') {
  const command = { id: 'run', description: 'Run.', idempotency: 'idempotent' };
  const directory = join(root, 'pkg');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${name}.mjs`), script);
  const manifest = {
    schemaVersion: '1.0.0', id: 'script.tools', name: 'Script', version: '1.0.0', description: 'A test plugin.', license: 'MIT',
    commands: [command],
    runtimes: [{ id: 'node', type: 'node', entrypoint: [`${name}.mjs`] }],
    secrets: [{ id: 'token', required: false, environmentVariable: secretVariable }],
  };
  return {
    directory, manifest, executables: { node: process.execPath },
    context: (more = {}) => ({
      packageDirectory: directory, manifest, runtime: manifest.runtimes[0], command, input: {}, workRoot: join(root, 'work'), ...more,
    }),
  };
}

const writeEnvelope = `
const now = new Date().toISOString();
const envelope = (data, artifacts = []) => JSON.stringify({
  schemaVersion: '1.0.0', plugin: { id: 'script.tools', version: '1.0.0' }, command: 'run', status: 'succeeded',
  summary: 'Ran.', startedAt: now, finishedAt: now, data, warnings: [], errors: [], artifacts, metrics: {}, exitCode: 0,
});
`;

describe('a plugin written for the test', { skip: helperMissing && 'the job helper is not built' }, () => {
  test('stdout past 4 MiB is an invalid envelope', async () => {
    const plugin = scriptPlugin('flood', `process.stdout.write('x'.repeat(4 * 1024 * 1024 + 1));\n`);
    const result = await new ProcessPluginInvoker({ runtimeExecutables: plugin.executables }).invoke(plugin.context());
    assertCleaned();
    assert.equal(result.outcome, InvocationOutcome.EnvelopeInvalid);
    assert.equal(result.standardOutputTruncated, true);
    assert.equal(result.detail, 'stdout exceeded the cap');
  });

  test('the environment holds only the allowlist, the run directories and granted secrets', async () => {
    process.env.PLUGINKIT_TEST_LEAK = 'leaked';
    try {
      const plugin = scriptPlugin('env', `${writeEnvelope}
process.stdout.write(envelope({ env: { ...process.env }, cwd: process.cwd() }));
`);
      const result = await new ProcessPluginInvoker({ runtimeExecutables: plugin.executables })
        .invoke(plugin.context({ secrets: { token: 'abc', undeclared: 'nope' } }));
      assertCleaned();
      assert.equal(result.outcome, InvocationOutcome.Completed, `${result.detail} ${result.problems}`);
      const { env, cwd } = result.envelope.data;
      const allowed = new Set([
        'SystemRoot', 'windir', 'SystemDrive', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'LANG', 'LC_ALL', 'TZ',
        'TEMP', 'TMP', 'TMPDIR', ProcessPluginInvoker.cacheVariable, ProcessPluginInvoker.outputVariable, 'SCRIPT_TOKEN',
      ].map((n) => (windows ? n.toUpperCase() : n)));
      const unexpected = Object.keys(env).filter((n) => !allowed.has(windows ? n.toUpperCase() : n));
      assert.deepEqual(unexpected, []);
      assert.equal(env.SCRIPT_TOKEN, 'abc');
      assert.equal(env.PLUGINKIT_TEST_LEAK, undefined);
      assert.equal(env.TEMP, env.TMP);
      assert.ok(env.TEMP.startsWith(join(root, 'work')), env.TEMP);
      assert.equal(env[ProcessPluginInvoker.outputVariable], result.outputDirectory);
      assert.ok(cwd.startsWith(join(root, 'work')) && cwd.endsWith('work'), cwd);
    } finally {
      delete process.env.PLUGINKIT_TEST_LEAK;
    }
  });

  test('a granted secret replaces an inherited variable whatever its case', { skip: !windows && 'Windows only' }, async () => {
    const plugin = scriptPlugin('override', `${writeEnvelope}
process.stdout.write(envelope({ names: Object.keys(process.env).filter((n) => n.toUpperCase() === 'WINDIR'), value: process.env.WINDIR }));
`, 'WINDIR');
    const result = await new ProcessPluginInvoker({ runtimeExecutables: plugin.executables })
      .invoke(plugin.context({ secrets: { token: 'granted' } }));
    assertCleaned();
    assert.equal(result.outcome, InvocationOutcome.Completed, `${result.detail} ${result.problems}`);
    assert.deepEqual(result.envelope.data, { names: ['WINDIR'], value: 'granted' });
  });

  test('a secret the process cannot carry fails to start instead of throwing', async () => {
    const plugin = scriptPlugin('nul', `process.stdout.write('{}');\n`);
    const result = await new ProcessPluginInvoker({ runtimeExecutables: plugin.executables })
      .invoke(plugin.context({ secrets: { token: 'a\0b' } }));
    assertCleaned();
    assert.equal(result.outcome, InvocationOutcome.StartFailed);
    assert.match(result.detail, /could not be started: ERR_INVALID_ARG_VALUE$/);
    for (const run of readdirSync(join(root, 'work'))) assert.deepEqual(readdirSync(join(root, 'work', run)).filter((n) => n.startsWith('job-')), []);
  });

  test('files written to the output directory but not reported are noted', async () => {
    const plugin = scriptPlugin('extra', `${writeEnvelope}
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const output = process.env.${'SUBZERODEV_PLUGIN_OUTPUT'};
mkdirSync(join(output, 'sub'), { recursive: true });
writeFileSync(join(output, 'sub', 'b.txt'), 'b');
writeFileSync(join(output, 'a.txt'), 'a');
process.stdout.write(envelope({}));
`);
    const result = await new ProcessPluginInvoker({ runtimeExecutables: plugin.executables }).invoke(plugin.context());
    assertCleaned();
    assert.equal(result.outcome, InvocationOutcome.Completed, `${result.detail} ${result.problems}`);
    assert.deepEqual(result.notes, [
      'file a.txt was written but not reported as an artifact',
      'file sub/b.txt was written but not reported as an artifact',
    ]);
  });

  test('a plugin that writes nothing and exits zero has no envelope', async () => {
    const plugin = scriptPlugin('quiet', `process.stdout.write(' \\n');\n`);
    const result = await new ProcessPluginInvoker({ runtimeExecutables: plugin.executables }).invoke(plugin.context());
    assertCleaned();
    assert.equal(result.outcome, InvocationOutcome.EnvelopeMissing);
    assert.equal(result.exitCode, 0);
  });

  test('the default timeout applies when nothing declares one', async () => {
    const plugin = scriptPlugin('hang', `setInterval(() => {}, 1000);\n`);
    const result = await new ProcessPluginInvoker({ runtimeExecutables: plugin.executables, defaultTimeoutMs: 1000 })
      .invoke(plugin.context());
    assertCleaned();
    assert.equal(result.outcome, InvocationOutcome.TimedOut);
    assert.equal(result.exitCode, 124);
  });
});
