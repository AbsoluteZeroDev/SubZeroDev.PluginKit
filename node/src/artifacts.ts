import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { canonicalize } from './json.js';
import type { ArtifactReference, PluginCommand } from './model.js';
import { isReparsePoint } from './reparse.js';

/** Options for one artifact write. */
export interface ArtifactWriteOptions {
  /** The media type; defaults to the manifest's declaration for the artifact's name. */
  readonly mediaType?: string;
  /** Aborts the write. */
  readonly signal?: AbortSignal;
}

/**
 * Writes artifacts into the output directory and records them for the envelope. Paths are relative,
 * confined to the output directory, and each file is replaced by one atomic rename.
 */
export class ArtifactWriter {
  readonly #root: string;
  readonly #command: PluginCommand | undefined;
  readonly #written = new Map<string, ArtifactReference>();

  constructor(outputDirectory: string, command?: PluginCommand) {
    this.#root = resolve(outputDirectory);
    this.#command = command;
  }

  /** The absolute output directory. */
  get outputDirectory(): string {
    return this.#root;
  }

  /** Everything recorded so far, in name order. */
  get written(): readonly ArtifactReference[] {
    return Object.freeze([...this.#written.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)));
  }

  /** Writes `content` to `relativePath` and records it as `name`. */
  async write(name: string, relativePath: string, content: Uint8Array, options: ArtifactWriteOptions = {}): Promise<ArtifactReference> {
    checkName(name);
    const full = this.#resolve(relativePath);
    await mkdir(dirname(full), { recursive: true });
    const temporary = `${full}.${randomUUID().replaceAll('-', '')}.tmp`;
    try {
      await writeFile(temporary, content, { flag: 'wx', ...(options.signal ? { signal: options.signal } : {}) });
      await rename(temporary, full);
    } finally {
      await rm(temporary, { force: true });
    }

    return this.#record(name, full, content.byteLength, createHash('sha256').update(content).digest('hex'), options.mediaType);
  }

  /** Writes UTF-8 text, normalized to LF with one trailing newline. The media type defaults to `text/plain`. */
  writeText(name: string, relativePath: string, text: string, options: ArtifactWriteOptions = {}): Promise<ArtifactReference> {
    if (typeof text !== 'string') throw new TypeError('text must be a string');
    const normalized = text.replaceAll('\r\n', '\n').replace(/\n+$/, '') + '\n';
    return this.write(name, relativePath, new TextEncoder().encode(normalized), { ...options, mediaType: options.mediaType ?? 'text/plain' });
  }

  /** Writes `value` as canonical JSON with one trailing newline. The media type defaults to `application/json`. */
  writeJson(name: string, relativePath: string, value: unknown, options: ArtifactWriteOptions = {}): Promise<ArtifactReference> {
    const bytes = new TextEncoder().encode(canonicalize(value === undefined ? null : value) + '\n');
    return this.write(name, relativePath, bytes, { ...options, mediaType: options.mediaType ?? 'application/json' });
  }

  /**
   * Records a file the plugin already wrote under the output directory. Links and other Windows reparse points,
   * such as cloud placeholders, are refused: a host refuses them as artifacts too.
   */
  async register(name: string, relativePath: string, options: ArtifactWriteOptions = {}): Promise<ArtifactReference> {
    checkName(name);
    const full = this.#resolve(relativePath);
    const info = await lstat(full).catch(() => undefined);
    if (!info?.isFile() || await isReparsePoint(full)) {
      throw new Error(`artifact ${relativePath} is not a regular file in the output directory`);
    }

    const hash = createHash('sha256');
    await pipeline(createReadStream(full, options.signal ? { signal: options.signal } : {}), hash);
    return this.#record(name, full, info.size, hash.digest('hex'), options.mediaType);
  }

  #record(name: string, full: string, bytes: number, sha256: string, mediaType: string | undefined): ArtifactReference {
    const declared = this.#command?.artifacts?.find((a) => a.name === name);
    const type = mediaType ?? declared?.mediaType;
    const reference: ArtifactReference = Object.freeze({
      name,
      path: relative(this.#root, full).replaceAll('\\', '/'),
      bytes,
      sha256,
      ...(type === undefined ? {} : { mediaType: type }),
    });
    this.#written.set(name, reference);
    return reference;
  }

  #resolve(relativePath: string): string {
    if (typeof relativePath !== 'string' || relativePath.trim() === '') {
      throw new RangeError('an artifact path is required');
    }

    if (isAbsolute(relativePath) || /^[\\/]/.test(relativePath) || relativePath.includes(':')
      || relativePath.split(/[\\/]/).some((s) => s === '..' || s === '.')) {
      throw new RangeError(`artifact path ${relativePath} must be relative and stay inside the output directory`);
    }

    const full = resolve(this.#root, relativePath);
    const prefix = this.#root.endsWith(sep) ? this.#root : this.#root + sep;
    const inside = process.platform === 'win32'
      ? full.toLowerCase().startsWith(prefix.toLowerCase())
      : full.startsWith(prefix);
    if (!inside) {
      throw new RangeError(`artifact path ${relativePath} leaves the output directory`);
    }

    return full;
  }
}

function checkName(name: string): void {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new RangeError('an artifact name is required');
  }
}
