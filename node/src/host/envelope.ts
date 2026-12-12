// Checking a plugin's result envelope (design/20-contract.md, Invocation). Counterpart of the .NET
// EnvelopeValidator and CommandSchema: the same layers in the same order, with the same messages. The shared
// duration vectors hold the two duration parsers to the same answers.
import { createHash } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseStrictJson, type JsonValue } from '../json.js';
import { EnvelopeStatus, type PluginCommand, type ResultEnvelope } from '../model.js';
import { validateContract, type SchemaSet } from '../schemas/index.js';
import { isReallyInsideSync, isReparsePointSync, PackageFileError, PackageFiles } from './files.js';

/** A command's input or output schema: a set that holds it, and its `$id` there. */
export interface CommandSchema {
  readonly set: SchemaSet;
  readonly id: string;
}

export const CommandSchema = Object.freeze({
  /**
   * Validates `instance`. A schema the set cannot use is reported as one error, not thrown, so a broken
   * plugin schema fails the plugin rather than the host.
   */
  validate(schema: CommandSchema, instance: unknown): { readonly valid: boolean; readonly errors: readonly string[] } {
    try {
      return schema.set.validate(schema.id, instance);
    } catch (error) {
      return { valid: false, errors: [`/: schema unusable: ${error instanceof Error ? error.message : String(error)}`] };
    }
  },
});

/** What the host knows the envelope must agree with. */
export interface EnvelopeExpectation {
  readonly plugin: { readonly id: string; readonly version: string };
  readonly command: PluginCommand;
  /** The process exit code. */
  readonly exitCode: number;
  readonly outputDirectory: string;
  readonly outputSchema?: CommandSchema;
}

/** The outcome of a check: the envelope when it met the schema, what it broke, and what was only recorded. */
export interface EnvelopeCheck {
  readonly valid: boolean;
  readonly envelope?: ResultEnvelope;
  readonly problems: readonly string[];
  readonly notes: readonly string[];
}

const maxDataBytes = 256 * 1024;
const durationPattern =
  /^P(?:([0-9]+)Y)?(?:([0-9]+)M)?(?:([0-9]+)W)?(?:([0-9]+)D)?(?:T(?:([0-9]+)H)?(?:([0-9]+)M)?(?:([0-9]+)S)?)?$/;
const durationUnits = [365 * 86400, 30 * 86400, 7 * 86400, 86400, 3600, 60, 1];
// TimeSpan.MaxValue: .NET clamps a longer duration to it, and so does this.
const maxTimeSpanSeconds = 922337203685.4775807;
const maxTimeSpanMs = 922337203685477;

export const EnvelopeValidator = Object.freeze({
  /** The cap on the serialized `data` member. */
  maxDataBytes,

  /**
   * Checks `envelope` against the contract schema, then against what the host knows: the data cap, the
   * timestamp order, the plugin, the command, the exit code, each artifact on disk, and the output schema.
   * Given text, the data cap counts the `data` member as written; given a value, as `JSON.stringify` writes it.
   */
  check(envelope: string | JsonValue, expectation: EnvelopeExpectation): EnvelopeCheck {
    const text = typeof envelope === 'string' ? envelope : undefined;
    const value = text === undefined ? envelope : parseStrictJson(text);
    const schema = validateContract('result-envelope', value);
    if (!schema.valid) {
      return freeze({ valid: false, problems: schema.errors.slice(0, 10).map((e) => `schema: ${e}`), notes: [] });
    }

    const parsed = value as unknown as ResultEnvelope;
    const problems: string[] = [];
    const notes: string[] = [];

    const data = text === undefined ? JSON.stringify(parsed.data) : memberText(text, 'data') ?? '';
    const dataBytes = Buffer.byteLength(data, 'utf8');
    if (dataBytes > maxDataBytes) problems.push(`data is ${dataBytes} bytes; the cap is ${maxDataBytes}`);

    if (timestampKey(parsed.finishedAt) < timestampKey(parsed.startedAt)) problems.push('finishedAt is before startedAt');

    const plugin = expectation.plugin;
    if (parsed.plugin.id !== plugin.id || parsed.plugin.version !== plugin.version) {
      problems.push(`envelope names ${parsed.plugin.id}@${parsed.plugin.version}, not ${plugin.id}@${plugin.version}`);
    }
    if (parsed.command !== expectation.command.id) {
      problems.push(`envelope names command ${parsed.command}, not ${expectation.command.id}`);
    }
    if (parsed.exitCode !== expectation.exitCode) {
      problems.push(`envelope exitCode ${parsed.exitCode} differs from the process exit code ${expectation.exitCode}`);
    }

    checkArtifacts(parsed, expectation, problems, notes);

    if (expectation.outputSchema !== undefined && producedResult(parsed)) {
      const output = CommandSchema.validate(expectation.outputSchema, parsed.data);
      problems.push(...output.errors.slice(0, 10).map((e) => `data: ${e}`));
    }

    return freeze({ valid: problems.length === 0, envelope: parsed, problems, notes });
  },

  /**
   * An ISO 8601 duration of whole units, in milliseconds: a year is 365 days and a month 30. `undefined`
   * when `text` is not one. Longer than .NET's TimeSpan.MaxValue reads as that value.
   */
  tryParseDuration(text: string | undefined): number | undefined {
    if (text === undefined) return undefined;
    const match = durationPattern.exec(text);
    if (match === null || text === 'P' || text.endsWith('T')) return undefined;
    let seconds = 0;
    for (let i = 0; i < durationUnits.length; i++) {
      const part = match[i + 1];
      if (part !== undefined) seconds += Number(part) * durationUnits[i]!;
    }
    return seconds >= maxTimeSpanSeconds ? maxTimeSpanMs : seconds * 1000;
  },
});

function producedResult(envelope: ResultEnvelope): boolean {
  return envelope.status === EnvelopeStatus.succeeded || envelope.status === EnvelopeStatus.partial;
}

function checkArtifacts(envelope: ResultEnvelope, expectation: EnvelopeExpectation, problems: string[], notes: string[]): void {
  const output = resolve(expectation.outputDirectory);
  const declarations = expectation.command.artifacts ?? [];
  const declared = new Set(declarations.map((a) => a.name));
  const reported = new Set<string>();
  for (const artifact of envelope.artifacts) {
    reported.add(artifact.name);
    if (!declared.has(artifact.name)) notes.push(`artifact ${artifact.name} is not declared in the manifest`);

    let full: string;
    try {
      full = PackageFiles.resolveInside(output, artifact.path);
    } catch (error) {
      if (!(error instanceof PackageFileError)) throw error;
      problems.push(`artifact ${artifact.name} path escapes the output directory`);
      continue;
    }
    // A parent directory that is a link or junction can lead out of the output directory even though the
    // path is lexically inside it; lstat and O_NOFOLLOW guard only the last component.
    if (!isReallyInsideSync(output, full)) {
      problems.push(`artifact ${artifact.name} path escapes the output directory`);
      continue;
    }

    let size: number;
    try {
      const info = lstatSync(full);
      if (!info.isFile() || isReparsePointSync(full)) throw new Error('not a file');
      size = info.size;
    } catch {
      problems.push(`artifact ${artifact.name} is missing or is a link`);
      continue;
    }

    if (size !== artifact.bytes) {
      problems.push(`artifact ${artifact.name} size differs from the envelope`);
      continue;
    }

    const digest = sha256Of(full);
    if (digest !== stripPrefix(artifact.sha256)) problems.push(`artifact ${artifact.name} digest differs from the envelope`);
  }

  if (producedResult(envelope)) {
    for (const required of declarations) {
      if (required.required === true && !reported.has(required.name)) problems.push(`required artifact ${required.name} is absent`);
    }
  }
}

// O_NOFOLLOW (POSIX) refuses a link swapped in after the lstat; Windows has no such flag.
const openNoFollow = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

function sha256Of(path: string): string {
  const hash = createHash('sha256');
  let fd: number;
  try {
    fd = openSync(path, openNoFollow);
  } catch {
    return '';
  }
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let read: number;
    while ((read = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function stripPrefix(sha256: string): string {
  return sha256.startsWith('sha256:') ? sha256.slice('sha256:'.length) : sha256;
}

// A sortable key for a contract timestamp (UTC, Z, up to nine fraction digits), at .NET's tick precision: the
// fraction is cut or padded to seven digits, as .NET reads it. It works on the text, so a leap second (23:59:60)
// sorts after all of 23:59:59, as it does in the .NET host.
function timestampKey(timestamp: string): string {
  const fraction = timestamp.length > 20 ? timestamp.slice(20, -1) : '';
  return timestamp.slice(0, 19) + (fraction + '0000000').slice(0, 7);
}

/**
 * The text of a top-level member of the JSON object `text`, as written: what .NET's `GetRawText` returns for
 * it. `text` must already have parsed as strict JSON.
 */
function memberText(text: string, name: string): string | undefined {
  let i = skipSpace(text, 0) + 1;
  for (;;) {
    i = skipSpace(text, i);
    if (text[i] !== '"') return undefined;
    const keyEnd = skipString(text, i);
    const key = JSON.parse(text.slice(i, keyEnd)) as string;
    i = skipSpace(text, skipSpace(text, keyEnd) + 1);
    const valueEnd = skipValue(text, i);
    if (key === name) return text.slice(i, valueEnd);
    i = skipSpace(text, valueEnd);
    if (text[i] !== ',') return undefined;
    i++;
  }
}

function skipSpace(text: string, i: number): number {
  while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
  return i;
}

function skipString(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
  return j + 1;
}

function skipValue(text: string, i: number): number {
  const first = text[i];
  if (first === '"') return skipString(text, i);
  if (first === '{' || first === '[') {
    let depth = 0;
    let j = i;
    while (j < text.length) {
      const c = text[j];
      if (c === '"') {
        j = skipString(text, j);
        continue;
      }
      if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) return j + 1;
      }
      j++;
    }
    return j;
  }
  let j = i;
  while (j < text.length && !',}] \t\n\r'.includes(text[j]!)) j++;
  return j;
}

function freeze(check: { valid: boolean; envelope?: ResultEnvelope; problems: string[]; notes: string[] }): EnvelopeCheck {
  return Object.freeze({ ...check, problems: Object.freeze(check.problems), notes: Object.freeze(check.notes) });
}
