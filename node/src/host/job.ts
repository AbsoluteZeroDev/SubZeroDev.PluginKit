// Starting a plugin process and ending it with everything it started (design/10-design.md, "Process
// containment"). On Windows the plugin runs inside a kill-on-close Job Object held by the job helper,
// subzerodev-plugin-job.exe; on POSIX it runs in its own process group, which is killed when it ends.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

/** The job helper's file name, under `dist/host/bin/win-<arch>/`. */
export const jobHelperName = 'subzerodev-plugin-job.exe';

/** The run directory's job spec and job status files (Windows). */
export const jobSpecName = 'job-spec.json';
export const jobStatusName = 'job-status.json';

export interface JobOptions {
  /** `argv[0]` is the absolute path of the executable. */
  readonly argv: readonly string[];
  readonly cwd: string;
  /** The plugin's whole environment; nothing is inherited beside it. */
  readonly env: Readonly<Record<string, string>>;
  /** Where the job spec and status are written on Windows. */
  readonly runDirectory: string;
  /** Windows: the helper to run; default the bundled one for `process.arch`, else x64. */
  readonly helperPath?: string;
}

/** Where a start failed: the helper itself, or one of the helper's stages. */
export type JobStage = 'helper' | 'spec' | 'host' | 'job' | 'spawn';

export type JobExit =
  | { readonly started: true; readonly pid: number; readonly exitCode: number }
  | { readonly started: false; readonly stage: JobStage; readonly error: number; readonly detail: string };

export interface Job {
  /** The process Node started: the helper on Windows, the plugin on POSIX. */
  readonly pid: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /**
   * Settles once the plugin has exited and its job or process group has been ended. Exit codes are signed
   * 32-bit; a POSIX signal death is `128 + n`.
   */
  readonly exit: Promise<JobExit>;
  /** Sends SIGINT to the plugin (POSIX). Windows has no interrupt a host can send without a shared console. */
  interrupt(): boolean;
  /** Ends the plugin and everything in its job or process group. Safe to call more than once. */
  kill(): void;
  /**
   * Interrupts, waits up to `graceMs` for the plugin to exit, then kills. On Windows it kills at once.
   * Resolves `true` when it had to kill.
   */
  cancel(graceMs: number): Promise<boolean>;
}

/** The bundled helper for `arch`, falling back to the x64 one, which Windows on arm64 runs under emulation. */
export function defaultJobHelperPath(arch: string = process.arch): string | undefined {
  const bin = fileURLToPath(new URL('./bin/', import.meta.url));
  for (const candidate of [arch, 'x64']) {
    const path = join(bin, `win-${candidate}`, jobHelperName);
    if (existsSync(path)) return path;
  }
  return undefined;
}

export function startJob(options: JobOptions): Job {
  return process.platform === 'win32' ? startWindows(options) : startPosix(options);
}

function startWindows(options: JobOptions): Job {
  const helper = options.helperPath ?? defaultJobHelperPath();
  if (helper === undefined || !existsSync(helper)) {
    return failed('helper', 0, `the job helper is missing: ${helper ?? `win-${process.arch}/${jobHelperName}`}`);
  }

  const specPath = join(options.runDirectory, jobSpecName);
  const statusPath = join(options.runDirectory, jobStatusName);
  try {
    rmSync(statusPath, { force: true });
    writeFileSync(specPath, JSON.stringify({
      specVersion: 1, hostPid: process.pid, argv: options.argv, cwd: options.cwd, env: Object.keys(options.env), status: statusPath,
    }));
  } catch (error) {
    const { errno, code, message } = error as NodeJS.ErrnoException;
    return failed('helper', Math.abs(errno ?? 0), `the job spec could not be written: ${code ?? message}`);
  }

  let child: ChildProcess;
  try {
    child = spawn(helper, [specPath], {
      cwd: options.runDirectory, env: { ...options.env }, stdio: 'pipe', windowsHide: true,
    });
  } catch (error) {
    // spawn throws at once on an argument it refuses, such as a value holding NUL.
    rmSync(specPath, { force: true });
    return failed('helper', 0, `the job helper could not be started: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
  const exit = settle(child, (code) => {
    const status = readStatus(statusPath);
    rmSync(specPath, { force: true });
    rmSync(statusPath, { force: true });
    if (status === undefined) return failure('helper', 0, 'the job helper ended without reporting');
    if (status.stage === 'started') return { started: true, pid: status.pid, exitCode: (code ?? 1) | 0 };
    return failure(status.stage, status.error, `the job helper failed at stage ${status.stage} with Windows error ${status.error}`);
  }, (error) => {
    rmSync(specPath, { force: true });
    return failure('helper', Math.abs(error.errno ?? 0), `the job helper could not be started: ${error.code ?? error.message}`);
  });

  const kill = () => {
    // The helper holds the only handle to the job: terminating it closes the job, which ends the tree.
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  return job(child, exit, () => false, kill);
}

function startPosix(options: JobOptions): Job {
  const [file, ...args] = options.argv;
  if (file === undefined) return failed('spawn', 0, 'the argument vector is empty');
  // detached: a new session and process group, so the group can be killed whole and a terminal's Ctrl-C
  // reaches the host, not the plugin.
  let child: ChildProcess;
  try {
    child = spawn(file, args, { cwd: options.cwd, env: { ...options.env }, stdio: 'pipe', detached: true });
  } catch (error) {
    // spawn throws at once on an argument it refuses, such as one holding NUL.
    return failed('spawn', 0, `the plugin could not be started: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
  const pid = child.pid;
  const killGroup = () => {
    if (pid === undefined) return;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // ESRCH: the group is already empty.
    }
  };
  const exit = settle(child, (code, signal) => {
    // Nothing the plugin left in its group outlives it or holds its pipes open.
    killGroup();
    const exitCode = signal !== null ? 128 + (constants.signals[signal] ?? 0) : (code ?? 0) | 0;
    return { started: true, pid: pid ?? 0, exitCode };
  }, (error) => failure('spawn', Math.abs(error.errno ?? 0), `the plugin could not be started: ${error.code ?? error.message}`));

  const interrupt = () => {
    if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return false;
    try {
      process.kill(pid, 'SIGINT');
      return true;
    } catch {
      return false;
    }
  };
  return job(child, exit, interrupt, killGroup);
}

function job(child: ChildProcess, exit: Promise<JobExit>, interrupt: () => boolean, kill: () => void): Job {
  // A plugin that exits without reading its input breaks the pipe (EPIPE, or EOF on Windows); that is the
  // plugin's exit to report, not an error to crash the host with.
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.on('error', () => undefined);
  let exited = false;
  void exit.then(() => {
    exited = true;
  });
  return {
    pid: child.pid,
    stdin: child.stdin!,
    stdout: child.stdout!,
    stderr: child.stderr!,
    exit,
    interrupt,
    kill,
    async cancel(graceMs: number) {
      if (exited) return false;
      if (interrupt()) {
        let timer: NodeJS.Timeout | undefined;
        const graceful = await Promise.race([
          exit.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), graceMs);
          }),
        ]);
        clearTimeout(timer);
        if (graceful) return false;
      }
      kill();
      return true;
    },
  };
}

/** Settles once: on the process's exit, or on a spawn error when no process was started. */
function settle(
  child: ChildProcess,
  onExit: (code: number | null, signal: NodeJS.Signals | null) => JobExit,
  onSpawnError: (error: NodeJS.ErrnoException) => JobExit,
): Promise<JobExit> {
  return new Promise((resolve) => {
    let done = false;
    child.once('exit', (code, signal) => {
      if (done) return;
      done = true;
      resolve(onExit(code, signal));
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (done || child.pid !== undefined) return;
      done = true;
      resolve(onSpawnError(error));
    });
  });
}

function failure(stage: JobStage, error: number, detail: string): JobExit {
  return { started: false, stage, error, detail };
}

/** A job that never started: empty streams and a settled exit. */
function failed(stage: JobStage, error: number, detail: string): Job {
  const ended = () => {
    const stream = new PassThrough();
    stream.end();
    return stream;
  };
  const exit = Promise.resolve(failure(stage, error, detail));
  return {
    pid: undefined, stdin: ended(), stdout: ended(), stderr: ended(), exit,
    interrupt: () => false, kill: () => undefined, cancel: () => Promise.resolve(false),
  };
}

type Status =
  | { readonly stage: 'started'; readonly pid: number }
  | { readonly stage: 'spec' | 'host' | 'job' | 'spawn'; readonly error: number };

function readStatus(path: string): Status | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const status = value as Record<string, unknown>;
  if (status['statusVersion'] !== 1) return undefined;
  const stage = status['stage'];
  if (stage === 'started' && Number.isInteger(status['pid'])) return { stage, pid: status['pid'] as number };
  if ((stage === 'spec' || stage === 'host' || stage === 'job' || stage === 'spawn') && Number.isInteger(status['error'])) {
    return { stage, error: status['error'] as number };
  }
  return undefined;
}
