import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { ArtifactWriter } from './artifacts.js';
import { canonicalize, formatTimestamp, parseStrictJson, tryParseStrictJson } from './json.js';
import type { JsonValue } from './json.js';
import { EnvelopeStatus, ExitCodes, PluginEnvironment } from './model.js';
import type { ArtifactReference, Diagnostic, PlanReference, PluginCommand, PluginManifest } from './model.js';
import { validateContract } from './schemas/index.js';

/** A JSON object. */
export type JsonObject = { [member: string]: JsonValue };

/** Somewhere text is written: a Node stream, or anything else with a `write` method. */
export interface TextSink {
  write(text: string): unknown;
}

/** Log levels, most severe first. */
export const pluginLogLevels = Object.freeze(['error', 'warn', 'info', 'debug', 'trace'] as const);

/** A log level. */
export type PluginLogLevel = (typeof pluginLogLevels)[number];

/** A structured logger that writes JSON lines to stderr and never to stdout. */
export class PluginLog {
  readonly #sink: TextSink;

  /** The most verbose level written. */
  readonly level: PluginLogLevel;

  /** Whether non-essential output (below warn) is suppressed. */
  readonly quiet: boolean;

  constructor(sink: TextSink, level: PluginLogLevel = 'info', quiet = false) {
    if (!pluginLogLevels.includes(level)) throw new RangeError(`unknown log level ${String(level)}`);
    this.#sink = sink;
    this.level = level;
    this.quiet = quiet;
  }

  /** Logs an error. */
  error(message: string): void { this.write('error', message); }

  /** Logs a warning. */
  warn(message: string): void { this.write('warn', message); }

  /** Logs once-per-operation information. */
  info(message: string): void { this.write('info', message); }

  /** Logs per-item detail. */
  debug(message: string): void { this.write('debug', message); }

  /** Logs everything else. */
  trace(message: string): void { this.write('trace', message); }

  /** Writes one record when `level` is enabled. Never pass a secret. */
  write(level: PluginLogLevel, message: string): void {
    const rank = pluginLogLevels.indexOf(level);
    if (rank < 0 || rank > pluginLogLevels.indexOf(this.level) || (this.quiet && rank > 1)) {
      return;
    }

    this.#sink.write(JSON.stringify({ time: formatTimestamp(new Date()), level, message: String(message) }) + '\n');
  }
}

/** What a command handler returns. The app turns it into the result envelope. */
export interface CommandResult {
  /** The envelope status; `succeeded` when omitted. */
  readonly status?: EnvelopeStatus;
  /** One human-readable sentence; the status when blank. */
  readonly summary: string;
  /** A JSON object summarizing the result; `{}` when omitted. Capped at 256 KiB serialized. */
  readonly data?: unknown;
  readonly warnings?: readonly Diagnostic[];
  /** Errors. A failed or partial result needs at least one. */
  readonly errors?: readonly Diagnostic[];
  /** Numeric counters. */
  readonly metrics?: { readonly [name: string]: number };
  /** Set on the read-only half of a plan-apply pair. */
  readonly plan?: PlanReference;
  /**
   * The exit code for a failure: 2, 3, 5, 6, or a plugin-defined code the manifest declares; 3 when
   * omitted. Ignored for other statuses, whose codes are fixed.
   */
  readonly exitCode?: number;
}

/** Factories for the common results. */
export const CommandResult = Object.freeze({
  /** A success carrying `data`. */
  success(summary: string, data?: unknown): CommandResult {
    return { status: EnvelopeStatus.succeeded, summary, ...(data === undefined ? {} : { data }) };
  },

  /** A partial result: some work done, `errors` describing what was not. */
  partial(summary: string, errors: readonly Diagnostic[], data?: unknown): CommandResult {
    return { status: EnvelopeStatus.partial, summary, errors, ...(data === undefined ? {} : { data }) };
  },

  /** A failure with one error. */
  failure(code: string, message: string, exitCode: number = ExitCodes.operational): CommandResult {
    return { status: EnvelopeStatus.failed, summary: message, errors: [{ code, message }], exitCode };
  },
});

/** A command handler. */
export type CommandHandler = (context: CommandContext) => CommandResult | Promise<CommandResult>;

/** Everything a command handler receives. */
export class CommandContext {
  readonly #manifest: PluginManifest;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #cwd: string;

  /** The command ID being run. */
  readonly command: string;
  /** The parsed `--input` object; `{}` for `validate` without input. */
  readonly input: JsonObject;
  /** The parsed `--config` document, when one was given. */
  readonly configuration: JsonValue | undefined;
  /** The absolute configuration path. Paths inside the file resolve relative to it. */
  readonly configPath: string | undefined;
  /** Whether to read and validate everything but write nothing. */
  readonly dryRun: boolean;
  /** Writes and records artifacts. */
  readonly artifacts: ArtifactWriter;
  /** The cache directory the host provided, if any. */
  readonly cacheDirectory: string | undefined;
  /** Logs to stderr. */
  readonly log: PluginLog;
  /** Aborted when the host cancels; return promptly and the app exits 130. */
  readonly signal: AbortSignal;

  /** @internal Created by PluginApp. */
  constructor(init: {
    manifest: PluginManifest;
    env: Readonly<Record<string, string | undefined>>;
    cwd: string;
    command: string;
    input: JsonObject;
    configuration: JsonValue | undefined;
    configPath: string | undefined;
    dryRun: boolean;
    artifacts: ArtifactWriter;
    cacheDirectory: string | undefined;
    log: PluginLog;
    signal: AbortSignal;
  }) {
    this.#manifest = init.manifest;
    this.#env = init.env;
    this.#cwd = init.cwd;
    this.command = init.command;
    this.input = init.input;
    this.configuration = init.configuration;
    this.configPath = init.configPath;
    this.dryRun = init.dryRun;
    this.artifacts = init.artifacts;
    this.cacheDirectory = init.cacheDirectory;
    this.log = init.log;
    this.signal = init.signal;
  }

  /**
   * The value of a secret the manifest declares, read from its environment variable. Secrets come only
   * from the environment, never from configuration or input.
   */
  getSecret(secretId: string): string | undefined {
    const declaration = (this.#manifest.secrets ?? []).find((s) => s.id === secretId);
    if (!declaration) throw new RangeError(`the manifest declares no secret ${secretId}`);
    const value = this.#env[declaration.environmentVariable];
    return value ? value : undefined;
  }

  /** Resolves a path from the configuration file relative to that file. */
  resolveConfigPath(path: string): string {
    if (typeof path !== 'string' || path.trim() === '') throw new RangeError('a path is required');
    return resolve(this.configPath === undefined ? this.#cwd : dirname(this.configPath), path);
  }
}

/** Where a plugin app reads and writes. Each defaults to the process's own. */
export interface PluginAppOptions {
  /** Where machine output goes. */
  readonly stdout?: TextSink;
  /** Where logs and diagnostics go. */
  readonly stderr?: TextSink;
  /** The environment variables. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The directory relative paths resolve against. */
  readonly cwd?: string;
  /** Whether SIGINT and SIGTERM cancel a running command. True by default. */
  readonly handleSignals?: boolean;
}

/** Options for one run. */
export interface RunOptions {
  /** Cancels the running command, as SIGINT would. */
  readonly signal?: AbortSignal;
}

interface CliOptions {
  help: boolean;
  json: boolean;
  dryRun: boolean;
  quiet: boolean;
  configPath: string | undefined;
  inputPath: string | undefined;
  logLevel: PluginLogLevel;
}

const commandIdPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const maxDataBytes = 256 * 1024;

/**
 * The required plugin CLI surface. `manifest` prints the manifest and needs no configuration, secrets or
 * network; `validate` checks configuration; `--help` and `--version` are for people; every work command
 * takes `--output-format`, `--config`, `--input` and `--dry-run`, writes exactly one envelope to stdout
 * in JSON mode, logs only to stderr, and exits with the contract's codes, 130 on cancellation.
 *
 * Set `process.exitCode` to what {@link PluginApp.run} returns rather than calling `process.exit`, so
 * stdout drains before the process ends.
 */
export class PluginApp {
  /** The built-in `validate` command ID. */
  static readonly validateCommand = 'validate';

  readonly #document: JsonValue;
  readonly #handlers = new Map<string, CommandHandler>();
  #validator: CommandHandler | undefined;
  readonly #stdout: TextSink;
  readonly #stderr: TextSink;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #cwd: string;
  readonly #handleSignals: boolean;

  /** The manifest. */
  readonly manifest: PluginManifest;

  /** Creates an app from the manifest, as JSON text or an object, which must satisfy the manifest schema. */
  constructor(manifest: string | object, options: PluginAppOptions = {}) {
    const document = typeof manifest === 'string' ? parseStrictJson(manifest) : parseStrictJson(canonicalize(manifest));
    const result = validateContract('plugin-manifest', document);
    if (!result.valid) {
      throw new RangeError(`the manifest is invalid: ${result.errors.join('; ')}`);
    }

    this.#document = document;
    this.manifest = document as unknown as PluginManifest;
    this.#stdout = options.stdout ?? process.stdout;
    this.#stderr = options.stderr ?? process.stderr;
    this.#env = options.env ?? process.env;
    this.#cwd = resolve(options.cwd ?? process.cwd());
    this.#handleSignals = options.handleSignals ?? true;
  }

  /** Loads the manifest from a file, by default `plugin.json` beside the entry script. */
  static fromManifestFile(path?: string, options: PluginAppOptions = {}): PluginApp {
    const file = path ?? join(dirname(resolve(process.argv[1] ?? '.')), 'plugin.json');
    return new PluginApp(readFileSync(file, 'utf8'), options);
  }

  /** Registers the handler for a command the manifest declares. */
  command(commandId: string, handler: CommandHandler): this {
    if (typeof handler !== 'function') throw new TypeError('handler must be a function');
    if (!this.#findCommand(commandId)) throw new RangeError(`the manifest declares no command ${commandId}`);
    this.#handlers.set(commandId, handler);
    return this;
  }

  /** Adds checks to `validate`, which by default only parses the configuration. The handler must not do the work. */
  onValidate(handler: CommandHandler): this {
    if (typeof handler !== 'function') throw new TypeError('handler must be a function');
    this.#validator = handler;
    return this;
  }

  /** Runs the CLI and resolves to the exit code. */
  async run(args: readonly string[], options: RunOptions = {}): Promise<number> {
    const missing = this.manifest.commands.map((c) => c.id).filter((id) => !this.#handlers.has(id));
    if (missing.length > 0) {
      return this.#usage(`no handler is registered for: ${missing.join(', ')}`, ExitCodes.crash);
    }

    const first = args[0];
    if (first === undefined) {
      return this.#usage('a command is required', ExitCodes.usage);
    }

    switch (first) {
      case '--help':
      case '-h':
        this.#stdout.write(this.#helpText());
        return ExitCodes.succeeded;
      case '--version':
      case '-v':
        this.#stdout.write(this.manifest.version + '\n');
        return ExitCodes.succeeded;
      case 'manifest':
        if (args[1] === '--help' || args[1] === '-h') {
          this.#stdout.write('Usage: manifest\n\nPrints the manifest as JSON.\n');
          return ExitCodes.succeeded;
        }

        this.#stdout.write(canonicalize(this.#document) + '\n');
        return ExitCodes.succeeded;
    }

    const command = this.#findCommand(first);
    if (!command && first !== PluginApp.validateCommand) {
      return this.#usage(`unknown command ${first}`, ExitCodes.usage);
    }

    const parsed = parseOptions(args.slice(1));
    if (typeof parsed.problem === 'string') {
      return this.#failUsage(first, parsed.options, parsed.problem);
    }

    if (parsed.options.help) {
      this.#stdout.write(commandHelp(first, command));
      return ExitCodes.succeeded;
    }

    return this.#runCommand(first, command, parsed.options, options.signal);
  }

  #findCommand(id: string): PluginCommand | undefined {
    return this.manifest.commands.find((c) => c.id === id);
  }

  async #runCommand(commandId: string, command: PluginCommand | undefined, options: CliOptions, outer: AbortSignal | undefined): Promise<number> {
    const startedAt = new Date();
    const log = new PluginLog(this.#stderr, options.logLevel, options.quiet);
    if (options.inputPath === undefined && command) {
      return this.#failUsage(commandId, options, '--input is required');
    }

    let configuration: JsonValue | undefined;
    let configPath: string | undefined;
    if (options.configPath !== undefined) {
      configPath = resolve(this.#cwd, options.configPath);
      const read = await readJsonFile(configPath, 'configuration', false);
      if ('problem' in read) return this.#failUsage(commandId, options, read.problem);
      configuration = read.value;
    }

    let input: JsonObject = {};
    if (options.inputPath !== undefined) {
      const read = await readJsonFile(resolve(this.#cwd, options.inputPath), 'input', true);
      if ('problem' in read) return this.#failUsage(commandId, options, read.problem);
      input = read.value as JsonObject;
    }

    const output = this.#env[PluginEnvironment.outputVariable];
    const outputDirectory = output ? resolve(this.#cwd, output) : join(this.#cwd, 'output');
    const cache = this.#env[PluginEnvironment.cacheVariable];
    const artifacts = new ArtifactWriter(outputDirectory, command);

    const cancellation = new AbortController();
    const onOuterAbort = (): void => cancellation.abort(outer?.reason);
    if (outer?.aborted) onOuterAbort();
    else outer?.addEventListener('abort', onOuterAbort, { once: true });
    const onSignal = (signal: NodeJS.Signals): void => {
      log.warn(`received ${signal}; cancelling`);
      cancellation.abort();
    };
    if (this.#handleSignals) {
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
    }

    let result: CommandResult;
    try {
      const context = new CommandContext({
        manifest: this.manifest,
        env: this.#env,
        cwd: this.#cwd,
        command: commandId,
        input,
        configuration,
        configPath,
        dryRun: options.dryRun,
        artifacts,
        cacheDirectory: cache ? resolve(this.#cwd, cache) : undefined,
        log,
        signal: cancellation.signal,
      });
      const handler = command
        ? this.#handlers.get(commandId)!
        : this.#validator ?? ((): CommandResult => CommandResult.success('The configuration is valid.'));
      result = await handler(context);
      if (typeof result !== 'object' || result === null) {
        throw new TypeError(`the ${commandId} handler returned no result`);
      }
    } catch (error) {
      if (cancellation.signal.aborted && isCancellation(error, cancellation.signal)) {
        result = { status: EnvelopeStatus.cancelled, summary: 'The command was cancelled.' };
      } else {
        const name = error instanceof Error ? error.name : typeof error;
        const message = error instanceof Error ? error.message : String(error);
        log.error(`unhandled ${name}: ${message}`);
        log.debug(error instanceof Error && error.stack ? error.stack : String(error));
        return ExitCodes.crash;
      }
    } finally {
      outer?.removeEventListener('abort', onOuterAbort);
      if (this.#handleSignals) {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
      }
    }

    if (cancellation.signal.aborted && result.status !== EnvelopeStatus.cancelled) {
      result = { ...result, status: EnvelopeStatus.cancelled };
    }

    return this.#emit(commandId, options, result, artifacts.written, startedAt, log);
  }

  #emit(commandId: string, options: CliOptions, result: CommandResult, artifacts: readonly ArtifactReference[], startedAt: Date, log: PluginLog): number {
    const status = result.status ?? EnvelopeStatus.succeeded;
    const exitCode = status === EnvelopeStatus.succeeded ? ExitCodes.succeeded
      : status === EnvelopeStatus.partial ? ExitCodes.partial
        : status === EnvelopeStatus.cancelled ? ExitCodes.cancelled
          : status === EnvelopeStatus.timedOut ? ExitCodes.timedOut
            : result.exitCode ?? ExitCodes.operational;
    const now = new Date();
    const finishedAt = now < startedAt ? startedAt : now;
    const warnings = result.warnings ?? [];
    const errors = result.errors ?? [];

    let json: string;
    let problem: string | undefined;
    try {
      const data: unknown = result.data === undefined || result.data === null ? {} : JSON.parse(JSON.stringify(result.data));
      const envelope = {
        schemaVersion: '1.0.0',
        plugin: { id: this.manifest.id, version: this.manifest.version },
        command: commandId,
        status,
        summary: typeof result.summary === 'string' && result.summary.trim() !== '' ? result.summary : status,
        startedAt: formatTimestamp(startedAt),
        finishedAt: formatTimestamp(finishedAt),
        data,
        warnings: warnings.map(toDiagnostic),
        errors: errors.map(toDiagnostic),
        artifacts,
        metrics: { ...(result.metrics ?? {}) },
        exitCode,
        ...(result.plan ? { plan: toPlan(result.plan) } : {}),
      };
      json = canonicalize(envelope);
      const validation = validateContract('result-envelope', parseStrictJson(json));
      if (!validation.valid) problem = validation.errors.join('; ');
      else if (new TextEncoder().encode(canonicalize(data)).byteLength > maxDataBytes) problem = 'data exceeds 256 KiB';
    } catch (error) {
      json = '';
      problem = error instanceof Error ? error.message : String(error);
    }

    if (problem !== undefined) {
      log.error(`the plugin produced an invalid envelope: ${problem}`);
      return ExitCodes.crash;
    }

    for (const warning of warnings) log.warn(`${warning.code}: ${warning.message}`);
    for (const error of errors) log.error(`${error.code}: ${error.message}`);

    const summary = typeof result.summary === 'string' && result.summary.trim() !== '' ? result.summary : status;
    this.#stdout.write(options.json ? json + '\n' : `${status}: ${summary}\n`);
    return exitCode;
  }

  #failUsage(commandId: string, options: CliOptions, problem: string): number {
    if (!options.json || !commandIdPattern.test(commandId)) {
      return this.#usage(problem, ExitCodes.usage);
    }

    const log = new PluginLog(this.#stderr, options.logLevel, options.quiet);
    return this.#emit(commandId, options, CommandResult.failure('usage', problem, ExitCodes.usage), [], new Date(), log);
  }

  #usage(problem: string, exitCode: number): number {
    this.#stderr.write(`error: ${problem}\n\n${this.#helpText()}`);
    return exitCode;
  }

  #helpText(): string {
    const commands = [...this.manifest.commands].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return `${this.manifest.name} ${this.manifest.version}\n`
      + `${this.manifest.description}\n\n`
      + 'Usage: <command> [--output-format text|json] [--config <path>] --input <path> [--dry-run]\n\n'
      + 'Commands:\n'
      + '  manifest    Print the manifest as JSON.\n'
      + '  validate    Check configuration and readiness without doing the work.\n'
      + commands.map((c) => `  ${c.id.padEnd(11)} ${c.description}\n`).join('')
      + '\nOptions:\n'
      + '  -h, --help                  Show help.\n'
      + '  -v, --version               Show the plugin version.\n'
      + '  --output-format text|json   Output channel contract; --json is short for json.\n'
      + '  --config <path>             Configuration file.\n'
      + '  --input <path>              JSON file holding the command input.\n'
      + '  --dry-run                   Read and validate, write nothing.\n'
      + '  --log-level <level>         error, warn, info, debug or trace.\n'
      + '  --quiet                     Suppress non-essential stderr output.\n';
  }
}

function commandHelp(commandId: string, command: PluginCommand | undefined): string {
  return `Usage: ${commandId} [--output-format text|json] [--config <path>] ${command ? '--input <path>' : '[--input <path>]'} [--dry-run]\n\n`
    + (command?.description ?? 'Check configuration and readiness without doing the work.') + '\n';
}

function parseOptions(args: readonly string[]): { options: CliOptions; problem?: string } {
  const options: CliOptions = {
    help: false, json: false, dryRun: false, quiet: false, configPath: undefined, inputPath: undefined, logLevel: 'info',
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    switch (arg) {
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--quiet':
        options.quiet = true;
        break;
      case '--output-format': {
        const format = args[++i];
        if (format !== 'json' && format !== 'text') return { options, problem: '--output-format takes text or json' };
        options.json = format === 'json';
        break;
      }
      case '--config':
        options.configPath = args[++i];
        if (options.configPath === undefined) return { options, problem: '--config takes a path' };
        break;
      case '--input':
        options.inputPath = args[++i];
        if (options.inputPath === undefined) return { options, problem: '--input takes a path' };
        break;
      case '--log-level': {
        const level = args[++i];
        if (!(pluginLogLevels as readonly (string | undefined)[]).includes(level)) {
          return { options, problem: '--log-level takes error, warn, info, debug or trace' };
        }
        options.logLevel = level as PluginLogLevel;
        break;
      }
      default:
        return { options, problem: `unknown option ${arg}` };
    }
  }

  return { options };
}

async function readJsonFile(path: string, what: string, requireObject: boolean): Promise<{ value: JsonValue } | { problem: string }> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(path);
  } catch (error) {
    return { problem: `the ${what} file cannot be read: ${error instanceof Error ? error.message : String(error)}` };
  }

  const value = tryParseStrictJson(bytes);
  if (value === undefined) return { problem: `the ${what} file is not strict JSON` };
  if (requireObject && (typeof value !== 'object' || value === null || Array.isArray(value))) {
    return { problem: `the ${what} file must hold a JSON object` };
  }

  return { value };
}

function toDiagnostic(diagnostic: Diagnostic): Diagnostic {
  return {
    code: diagnostic.code,
    message: diagnostic.message,
    ...(diagnostic.subject === undefined ? {} : { subject: diagnostic.subject }),
    retryable: diagnostic.retryable ?? false,
  };
}

function toPlan(plan: PlanReference): { planId: string; expiresAt: string; fingerprint: string; rendering: string } {
  return {
    planId: plan.planId,
    expiresAt: plan.expiresAt instanceof Date ? formatTimestamp(plan.expiresAt) : plan.expiresAt,
    fingerprint: plan.fingerprint,
    rendering: plan.rendering,
  };
}

function isCancellation(error: unknown, signal: AbortSignal): boolean {
  return error === signal.reason || (error instanceof Error && error.name === 'AbortError');
}
