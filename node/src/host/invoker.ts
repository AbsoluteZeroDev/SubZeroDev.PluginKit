// Running one plugin command as a process (design/20-contract.md, Invocation). Counterpart of the .NET
// ProcessPluginInvoker: the same steps in the same order, the same outcomes, details and exit codes. The
// process and everything it starts run in a job (host/job): a Job Object on Windows, a process group elsewhere.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { tryParseStrictJson, type JsonValue } from '../json.js';
import {
  EnvelopeStatus, ExitCodes, PluginEnvironment, type PluginCommand, type PluginManifest, type ResultEnvelope,
} from '../model.js';
import { CommandSchema, EnvelopeValidator } from './envelope.js';
import { ArgvBinder, EntrypointResolver, type PluginRuntime } from './invocation.js';
import { startJob, type JobExit } from './job.js';

/** Everything one invocation needs. */
export interface InvocationContext {
  /** The verified package directory. */
  readonly packageDirectory: string;
  readonly manifest: PluginManifest;
  /** The selected runtime. */
  readonly runtime: PluginRuntime;
  readonly command: PluginCommand;
  /** The command input object, written to the input file. */
  readonly input: JsonValue;
  /** Parent of the fresh per-invocation directory. */
  readonly workRoot: string;
  /** An absolute configuration file path, when the host has one. */
  readonly configPath?: string;
  readonly dryRun?: boolean;
  /** Overrides the command's declared timeout. */
  readonly timeoutMs?: number;
  /** Where artifacts go; default `output` under the invocation directory. */
  readonly outputDirectory?: string;
  /** The plugin's cache; default `cache` under the invocation directory. */
  readonly cacheDirectory?: string;
  /** Granted secret values by secret ID. Only secrets the manifest declares are passed. */
  readonly secrets?: Readonly<Record<string, string>>;
  readonly inputSchema?: CommandSchema;
  readonly outputSchema?: CommandSchema;
  /** Cancels the invocation: SIGINT and a grace period on POSIX, an immediate kill on Windows. */
  readonly signal?: AbortSignal;
}

export const InvocationOutcome = Object.freeze({
  Completed: 'completed',
  Refused: 'refused',
  StartFailed: 'start-failed',
  Crashed: 'crashed',
  EnvelopeMissing: 'envelope-missing',
  EnvelopeInvalid: 'envelope-invalid',
  TimedOut: 'timed-out',
  Cancelled: 'cancelled',
  TerminationUnresolved: 'termination-unresolved',
} as const);

export type InvocationOutcome = (typeof InvocationOutcome)[keyof typeof InvocationOutcome];

/** The record of one invocation. */
export interface InvocationResult {
  readonly outcome: InvocationOutcome;
  /** Completed, with a succeeded or partial envelope. */
  readonly succeeded: boolean;
  /** Signed 32-bit; `128 + n` for a POSIX signal; 124 timed out and 130 cancelled are set by the invoker. */
  readonly exitCode?: number;
  readonly envelope?: ResultEnvelope;
  /** The envelope text as written to stdout. */
  readonly envelopeJson?: string;
  /** One line on why, when the outcome is not `completed`. */
  readonly detail?: string;
  /** Rule violations found in the envelope or input. */
  readonly problems: readonly string[];
  /** Things recorded but not failed, such as undeclared artifacts. */
  readonly notes: readonly string[];
  /** The end of stderr, which carries the plugin's logs. */
  readonly standardErrorTail: string;
  readonly standardOutputTruncated: boolean;
  /** Whether the host had to kill the process. */
  readonly killed: boolean;
  readonly durationMs: number;
  readonly outputDirectory?: string;
}

/** Runs one plugin command. It does not throw for plugin failures. */
export interface PluginInvoker {
  invoke(context: InvocationContext): Promise<InvocationResult>;
}

/** Limits and environment for a {@link ProcessPluginInvoker}. */
export interface ProcessInvokerOptions {
  /** Absolute interpreter paths by runtime type (dotnet, node, python, powershell). */
  readonly runtimeExecutables?: Readonly<Record<string, string>>;
  /** Environment variable names copied from the host. Nothing else is inherited. */
  readonly inheritedEnvironment?: readonly string[];
  /** Used when neither the context nor the command declares a timeout. Default 10 minutes. */
  readonly defaultTimeoutMs?: number;
  /** No invocation runs longer than this, whatever the command declares. Default 6 hours. */
  readonly maxTimeoutMs?: number;
  /** The most stdout kept; beyond it the envelope is invalid. Default 4 MiB. */
  readonly maxStandardOutputBytes?: number;
  /** How much of the end of stderr is kept. Default 64 KiB. */
  readonly standardErrorTailBytes?: number;
  /** How long a cancelled plugin has to exit after the interrupt before it is killed (POSIX). Default 5000. */
  readonly terminationGraceMs?: number;
  /** Windows: the job helper; default the bundled one for `process.arch`, else x64. */
  readonly jobHelperPath?: string;
}

const defaultInherited = Object.freeze([
  'SystemRoot', 'windir', 'SystemDrive', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'LANG', 'LC_ALL', 'TZ',
]);
const drainMs = 10_000;
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });
// .NET's char.IsWhiteSpace: U+0085 is white space, U+FEFF is not (unlike a JavaScript `\s`).
const whiteSpaceOnly = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/;

/**
 * Starts a plugin command as a process under the app-extension profile: exact argv, no shell, stdin closed,
 * a fresh working directory, an allowlisted environment, capped stdout, and every descendant ended when the
 * run ends. On POSIX a cancel sends SIGINT and waits the grace period; Windows has no interrupt a host can
 * send to a child without a shared console, so a cancel there kills at once.
 */
export class ProcessPluginInvoker implements PluginInvoker {
  /** The cache directory environment variable. */
  static readonly cacheVariable = PluginEnvironment.cacheVariable;
  /** The output directory environment variable. */
  static readonly outputVariable = PluginEnvironment.outputVariable;

  readonly #runtimeExecutables: Readonly<Record<string, string>>;
  readonly #inherited: readonly string[];
  readonly #defaultTimeoutMs: number;
  readonly #maxTimeoutMs: number;
  readonly #maxStandardOutputBytes: number;
  readonly #standardErrorTailBytes: number;
  readonly #terminationGraceMs: number;
  readonly #jobHelperPath: string | undefined;

  constructor(options: ProcessInvokerOptions = {}) {
    this.#runtimeExecutables = Object.freeze({ ...options.runtimeExecutables });
    this.#inherited = Object.freeze([...(options.inheritedEnvironment ?? defaultInherited)]);
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 10 * 60_000;
    this.#maxTimeoutMs = options.maxTimeoutMs ?? 6 * 3_600_000;
    this.#maxStandardOutputBytes = options.maxStandardOutputBytes ?? 4 * 1024 * 1024;
    this.#standardErrorTailBytes = options.standardErrorTailBytes ?? 64 * 1024;
    this.#terminationGraceMs = options.terminationGraceMs ?? 5000;
    this.#jobHelperPath = options.jobHelperPath;
  }

  async invoke(context: InvocationContext): Promise<InvocationResult> {
    const started = performance.now();
    const elapsed = () => performance.now() - started;
    const refuse = (detail: string, problems: readonly string[] = []) =>
      result({ outcome: InvocationOutcome.Refused, detail, problems, durationMs: elapsed() });

    if (context.inputSchema !== undefined) {
      const input = CommandSchema.validate(context.inputSchema, context.input);
      if (!input.valid) return refuse("the input does not satisfy the command's inputSchema", input.errors.slice(0, 10));
    }

    const granted = context.secrets ?? {};
    const secretEnvironment: Record<string, string> = {};
    for (const secret of context.manifest.secrets ?? []) {
      if (Object.hasOwn(granted, secret.id)) secretEnvironment[secret.environmentVariable] = granted[secret.id]!;
      else if (secret.required) return refuse(`required secret ${secret.id} was not granted`);
    }

    const resolution = EntrypointResolver.resolve(context.packageDirectory, context.runtime, this.#runtimeExecutables);
    if (resolution.argv === undefined) return refuse(resolution.refusal!);

    const declared = context.command['timeout'];
    let timeoutMs = context.timeoutMs
      ?? EnvelopeValidator.tryParseDuration(typeof declared === 'string' ? declared : undefined)
      ?? this.#defaultTimeoutMs;
    if (!(timeoutMs > 0) || timeoutMs > this.#maxTimeoutMs) timeoutMs = this.#maxTimeoutMs;

    const invocationDirectory = join(resolve(context.workRoot), randomUUID().replaceAll('-', ''));
    const work = join(invocationDirectory, 'work');
    const temp = join(invocationDirectory, 'tmp');
    const output = resolve(context.outputDirectory ?? join(invocationDirectory, 'output'));
    const cache = resolve(context.cacheDirectory ?? join(invocationDirectory, 'cache'));
    const inputPath = join(invocationDirectory, 'input.json');
    for (const directory of [work, temp, output, cache]) mkdirSync(directory, { recursive: true });

    try {
      context.signal?.throwIfAborted();
      writeFileSync(inputPath, JSON.stringify(context.input));

      const argv = ArgvBinder.bind({
        entrypoint: resolution.argv,
        command: context.command.id,
        inputPath,
        ...(context.configPath !== undefined ? { configPath: context.configPath } : {}),
        dryRun: context.dryRun === true,
      });
      if (argv === undefined) return refuse('the argument vector could not be bound; the config path must be absolute');

      const env: Record<string, string> = {};
      for (const name of this.#inherited) {
        const value = process.env[name];
        if (value !== undefined) setVariable(env, name, value);
      }
      setVariable(env, 'TEMP', temp);
      setVariable(env, 'TMP', temp);
      setVariable(env, 'TMPDIR', temp);
      setVariable(env, PluginEnvironment.cacheVariable, cache);
      setVariable(env, PluginEnvironment.outputVariable, output);
      for (const [name, value] of Object.entries(secretEnvironment)) setVariable(env, name, value);

      const job = startJob({
        argv, cwd: work, env, runDirectory: invocationDirectory,
        ...(this.#jobHelperPath !== undefined ? { helperPath: this.#jobHelperPath } : {}),
      });
      let exit: JobExit | undefined;
      void job.exit.then((value) => {
        exit = value;
      });

      job.stdin.end();
      const stdoutTask = readCapped(job.stdout, this.#maxStandardOutputBytes);
      const stderrTask = readTail(job.stderr, this.#standardErrorTailBytes);

      let timedOut = false;
      let cancelled = false;
      let killed = false;
      const waited = await waitForExit(job.exit, timeoutMs, context.signal);
      if (waited !== 'exited') {
        cancelled = context.signal?.aborted === true;
        timedOut = !cancelled;
        if (cancelled) {
          killed = await job.cancel(this.#terminationGraceMs);
        } else if (exit === undefined) {
          killed = true;
          job.kill();
        }
      }

      if (exit === undefined && await waitForExit(job.exit, drainMs, undefined) !== 'exited') {
        return result({
          outcome: InvocationOutcome.TerminationUnresolved,
          detail: 'the process did not exit after it was killed',
          killed: true, durationMs: elapsed(), outputDirectory: output,
        });
      }
      const ended = exit ?? await job.exit;
      if (!ended.started) {
        // A timeout or cancel that lands while the Windows helper is still starting ends the helper before
        // it reports: that is the timeout or the cancel, not a failure to start.
        if (timedOut || cancelled) {
          return result({
            ...interpret(context, output, Buffer.alloc(0), false, 0, timedOut, cancelled, true),
            killed: true, durationMs: elapsed(), outputDirectory: output,
          });
        }
        return result({ outcome: InvocationOutcome.StartFailed, detail: ended.detail, durationMs: elapsed() });
      }

      // Descendants that outlived the plugin hold the pipes open; end them before draining.
      job.kill();
      const stdout = await within(stdoutTask, drainMs, { bytes: Buffer.alloc(0), truncated: true }, job.stdout);
      const stderr = await within(stderrTask, drainMs, '', job.stderr);

      const interpreted = interpret(context, output, stdout.bytes, stdout.truncated, ended.exitCode, timedOut, cancelled, killed);
      return result({
        ...interpreted,
        standardErrorTail: stderr,
        standardOutputTruncated: stdout.truncated,
        killed,
        durationMs: elapsed(),
        outputDirectory: output,
      });
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 3 });
      rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
      rmSync(inputPath, { force: true, maxRetries: 3 });
    }
  }
}

type Interpreted = Pick<InvocationResult, 'outcome'> & Partial<Pick<InvocationResult,
  'exitCode' | 'envelope' | 'envelopeJson' | 'detail' | 'problems' | 'notes'>>;

/**
 * Sets a variable the way the plugin will see it. Windows variable names do not regard case, so a later
 * name replaces an earlier one spelled differently, as .NET's case-insensitive environment does.
 */
function setVariable(env: Record<string, string>, name: string, value: string): void {
  if (process.platform === 'win32') {
    const upper = name.toUpperCase();
    for (const key of Object.keys(env)) {
      if (key !== name && key.toUpperCase() === upper) delete env[key];
    }
  }
  env[name] = value;
}

function interpret(
  context: InvocationContext, output: string, stdout: Buffer, truncated: boolean, exitCode: number,
  timedOut: boolean, cancelled: boolean, killed: boolean,
): Interpreted {
  if (timedOut) {
    return { outcome: InvocationOutcome.TimedOut, exitCode: ExitCodes.timedOut, detail: 'the command exceeded its timeout and was killed' };
  }
  if (cancelled && killed) {
    return { outcome: InvocationOutcome.Cancelled, exitCode: ExitCodes.cancelled, detail: 'the plugin ignored cancellation and was killed' };
  }
  if (truncated) return { outcome: InvocationOutcome.EnvelopeInvalid, exitCode, detail: 'stdout exceeded the cap' };

  const text = utf8.decode(stdout);
  if (whiteSpaceOnly.test(text)) {
    return {
      outcome: cancelled ? InvocationOutcome.Cancelled : exitCode === 0 ? InvocationOutcome.EnvelopeMissing : InvocationOutcome.Crashed,
      exitCode,
      detail: 'the plugin wrote no envelope to stdout',
    };
  }
  if (tryParseStrictJson(stdout) === undefined) {
    return {
      outcome: InvocationOutcome.EnvelopeInvalid, exitCode, envelopeJson: text,
      detail: 'stdout is not one strict JSON document; logs belong on stderr',
    };
  }

  const check = EnvelopeValidator.check(text, {
    plugin: { id: context.manifest.id, version: context.manifest.version },
    command: context.command,
    exitCode,
    outputDirectory: output,
    ...(context.outputSchema !== undefined ? { outputSchema: context.outputSchema } : {}),
  });
  return {
    outcome: !check.valid ? InvocationOutcome.EnvelopeInvalid : cancelled ? InvocationOutcome.Cancelled : InvocationOutcome.Completed,
    ...(check.envelope !== undefined ? { envelope: check.envelope } : {}),
    envelopeJson: text,
    exitCode,
    problems: check.problems,
    notes: [...check.notes, ...unreportedFiles(output, check.envelope)],
    ...(check.valid ? {} : { detail: 'the envelope broke the contract' }),
  };
}

function unreportedFiles(output: string, envelope: ResultEnvelope | undefined): string[] {
  if (envelope === undefined || !existsSync(output)) return [];
  const key = process.platform === 'win32' ? (path: string) => path.toUpperCase() : (path: string) => path;
  const reported = new Set(envelope.artifacts.map((a) => key(resolve(output, a.path))));
  const files: string[] = [];
  for (const entry of readdirSync(output, { recursive: true, withFileTypes: true })) {
    const full = join(entry.parentPath, entry.name);
    if (entry.isFile() || (entry.isSymbolicLink() && !isDirectory(full))) files.push(full);
  }
  files.sort();
  return files
    .filter((file) => !reported.has(key(resolve(file))))
    .map((file) => `file ${relative(output, file).replaceAll('\\', '/')} was written but not reported as an artifact`);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function result(fields: Partial<InvocationResult> & Pick<InvocationResult, 'outcome' | 'durationMs'>): InvocationResult {
  const succeeded = fields.outcome === InvocationOutcome.Completed
    && (fields.envelope?.status === EnvelopeStatus.succeeded || fields.envelope?.status === EnvelopeStatus.partial);
  const record: { -readonly [K in keyof InvocationResult]: InvocationResult[K] } = {
    outcome: fields.outcome,
    succeeded,
    problems: Object.freeze([...(fields.problems ?? [])]),
    notes: Object.freeze([...(fields.notes ?? [])]),
    standardErrorTail: fields.standardErrorTail ?? '',
    standardOutputTruncated: fields.standardOutputTruncated ?? false,
    killed: fields.killed ?? false,
    durationMs: fields.durationMs,
  };
  if (fields.exitCode !== undefined) record.exitCode = fields.exitCode;
  if (fields.envelope !== undefined) record.envelope = fields.envelope;
  if (fields.envelopeJson !== undefined) record.envelopeJson = fields.envelopeJson;
  if (fields.detail !== undefined) record.detail = fields.detail;
  if (fields.outputDirectory !== undefined) record.outputDirectory = fields.outputDirectory;
  return Object.freeze(record);
}

// setTimeout holds at most 2^31 - 1 ms; a longer wait re-arms until the whole of it has passed.
const maxTimer = 2 ** 31 - 1;

/** Resolves `exited` when `exit` settles, `timeout` after `ms`, or `aborted` when `signal` aborts. */
function waitForExit(exit: Promise<unknown>, ms: number, signal: AbortSignal | undefined): Promise<'exited' | 'timeout' | 'aborted'> {
  return new Promise((done) => {
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (how: 'exited' | 'timeout' | 'aborted') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      done(how);
    };
    const onAbort = () => finish('aborted');
    const deadline = performance.now() + ms;
    const arm = () => {
      const left = deadline - performance.now();
      if (left <= 0) return finish('timeout');
      timer = setTimeout(arm, Math.min(left, maxTimer));
    };
    void exit.then(() => finish('exited'));
    if (signal?.aborted === true) return finish('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    arm();
  });
}

async function within<T>(task: Promise<T>, ms: number, fallback: T, stream: Readable): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((done) => {
    timer = setTimeout(() => done('late'), ms);
  });
  const first = await Promise.race([task, late]);
  clearTimeout(timer);
  if (first !== 'late') return first;
  stream.destroy();
  return fallback;
}

function readCapped(stream: Readable, cap: number): Promise<{ bytes: Buffer; truncated: boolean }> {
  return new Promise((done) => {
    const kept: Buffer[] = [];
    let length = 0;
    let truncated = false;
    stream.on('data', (chunk: Buffer) => {
      const room = cap - length;
      if (room > 0) {
        const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
        kept.push(part);
        length += part.length;
      }
      if (chunk.length > room) truncated = true;
    });
    const end = () => done({ bytes: Buffer.concat(kept, length), truncated });
    stream.once('end', end);
    stream.once('close', end);
    stream.once('error', end);
  });
}

function readTail(stream: Readable, tail: number): Promise<string> {
  return new Promise((done) => {
    let kept = Buffer.alloc(0);
    stream.on('data', (chunk: Buffer) => {
      kept = Buffer.concat([kept, chunk]);
      if (kept.length > tail) kept = kept.subarray(kept.length - tail);
    });
    const end = () => done(utf8.decode(kept));
    stream.once('end', end);
    stream.once('close', end);
    stream.once('error', end);
  });
}
