// Building a plugin's argument vector (design/20-contract.md, Invocation). Counterpart of the .NET ArgvBinder,
// RuntimeTypes and EntrypointResolver: the same vectors, the same refusals, the same messages. The shared
// invocation corpus holds the two binders to the same answers.
import { lstatSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { PluginManifest } from '../model.js';
import { isInside, isReparsePointSync, PackageFileError, PackageFiles } from './files.js';

/** One runtime a manifest offers. Members carry the wire names. */
export interface PluginRuntime {
  readonly id: string;
  readonly type: string;
  readonly image?: string;
  readonly digest?: string;
  readonly entrypoint: readonly string[];
  readonly packagePath?: string;
  readonly development?: boolean;
}

/** What one command line is built from. */
export interface InvocationRequest {
  /** The resolved entrypoint vector: the executable, then its fixed arguments. */
  readonly entrypoint: readonly string[];
  readonly command: string;
  /** The absolute input file path. The binder refuses a request without one. */
  readonly inputPath?: string;
  /** An absolute configuration file path. */
  readonly configPath?: string;
  readonly dryRun?: boolean;
}

const absolutePath = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

export const ArgvBinder = Object.freeze({
  /**
   * The exact argument vector for `request`, or `undefined` when the entrypoint is empty, the input path is
   * missing, or a path is not absolute or holds a NUL.
   */
  bind(request: InvocationRequest): readonly string[] | undefined {
    if (request.entrypoint.length === 0 || request.inputPath === undefined) return undefined;
    for (const path of [request.configPath, request.inputPath]) {
      if (path !== undefined && (!ArgvBinder.isAbsolute(path) || path.includes('\0'))) return undefined;
    }

    const argv = [...request.entrypoint, request.command, '--output-format', 'json'];
    if (request.configPath !== undefined) argv.push('--config', request.configPath);
    argv.push('--input', request.inputPath);
    if (request.dryRun === true) argv.push('--dry-run');
    return Object.freeze(argv);
  },

  /** Whether `path` is rooted the way both hosts accept: `/`, a drive and separator, or a UNC prefix. */
  isAbsolute(path: string): boolean {
    return absolutePath.test(path);
  },
});

/** The runtime types a host can start as a process. */
export const RuntimeTypes = Object.freeze({
  Process: 'process',
  Dotnet: 'dotnet',
  Node: 'node',
  Python: 'python',
  PowerShell: 'powershell',
} as const);

const processBased: ReadonlySet<string> = new Set(Object.values(RuntimeTypes));
const refusedExtensions: ReadonlySet<string> = new Set(['.cmd', '.bat', '.com', '.lnk', '.url', '.scr', '.pif']);

export interface EntrypointResolution {
  readonly argv?: readonly string[];
  readonly refusal?: string;
}

export const EntrypointResolver = Object.freeze({
  isProcessBased(type: string): boolean {
    return processBased.has(type);
  },

  /**
   * The entrypoint vector for `runtime`: the interpreter (and PowerShell's fixed switches) for an interpreted
   * type, then the entrypoint file confined to the package, then its fixed arguments. Never looks up `PATH`.
   */
  resolve(
    packageDirectory: string,
    runtime: PluginRuntime,
    runtimeExecutables: Readonly<Record<string, string>>,
  ): EntrypointResolution {
    if (!EntrypointResolver.isProcessBased(runtime.type)) {
      return refuse(`runtime type ${runtime.type} cannot be started as a process`);
    }
    const first = runtime.entrypoint[0];
    if (first === undefined || first.length === 0) return refuse('the runtime has no entrypoint');

    let file: string;
    try {
      const root = resolve(packageDirectory);
      const base = runtime.packagePath === undefined || runtime.packagePath.length === 0
        ? root
        : PackageFiles.resolveInside(root, runtime.packagePath);
      file = trimWindowsName(PackageFiles.resolveInside(base, first));
      if (!isInside(root, file)) return refuse('the entrypoint resolves outside the package');
    } catch (error) {
      if (error instanceof PackageFileError) return refuse(error.message);
      throw error;
    }

    if (!isPlainFile(file)) return refuse(`entrypoint ${first} is missing or is a link`);
    if (refusedExtensions.has(extname(file).toLowerCase())) {
      return refuse(`entrypoint ${first} would run through a shell`);
    }

    const argv: string[] = [];
    if (runtime.type !== RuntimeTypes.Process) {
      const interpreter = Object.hasOwn(runtimeExecutables, runtime.type) ? runtimeExecutables[runtime.type] : undefined;
      if (interpreter === undefined || !ArgvBinder.isAbsolute(interpreter) || !isFile(interpreter)) {
        return refuse(`the host has no absolute executable configured for the ${runtime.type} runtime`);
      }
      argv.push(interpreter);
      if (runtime.type === RuntimeTypes.PowerShell) argv.push('-NoLogo', '-NoProfile', '-NonInteractive', '-File');
    }
    argv.push(file, ...runtime.entrypoint.slice(1));
    return Object.freeze({ argv: Object.freeze(argv) });
  },

  /** The first runtime in `manifest` that resolves, in manifest order. */
  select(
    packageDirectory: string,
    manifest: PluginManifest,
    runtimeExecutables: Readonly<Record<string, string>>,
  ): PluginRuntime | undefined {
    const runtimes = (manifest['runtimes'] as readonly PluginRuntime[] | undefined) ?? [];
    return runtimes.find((runtime) => EntrypointResolver.resolve(packageDirectory, runtime, runtimeExecutables).argv !== undefined);
  },
});

function refuse(refusal: string): EntrypointResolution {
  return Object.freeze({ refusal });
}

// Windows drops trailing dots and spaces from a file name, as .NET's GetFullPath does, so `run.cmd.` is
// `run.cmd`: judge, and start, the name Windows will open.
function trimWindowsName(path: string): string {
  if (process.platform !== 'win32') return path;
  const name = basename(path).replace(/[. ]+$/, '');
  return name.length === 0 ? path : join(dirname(path), name);
}

// A regular file that is not itself a link or reparse point, as .NET's FileInfo judges it (Exists, no
// LinkTarget, no ReparsePoint attribute).
function isPlainFile(path: string): boolean {
  try {
    const info = lstatSync(path);
    return info.isFile() && !info.isSymbolicLink() && !isReparsePointSync(path);
  } catch {
    return false;
  }
}

// File.Exists: a file, following links.
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
