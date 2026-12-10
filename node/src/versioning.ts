// SemVer 2.0.0 and the contract's version-range grammar (05-app-extension-profile.md). The counterpart
// of SubZeroDev.PluginKit.Versioning: both read the same corpus and must agree on every case.

// ASCII digit classes and no multiline flag, so `$` is the end of the text: "1.0.0\n" is refused.
const SEMVER =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const RELEASE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const COMPARATOR = /^(>=|<=|>|<|=)?((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))$/;
const NUMERIC = /^[0-9]+$/;

/** A SemVer 2.0.0 version. Equality and ordering follow precedence, so build metadata is ignored. */
export class PluginVersion {
  readonly text: string;
  readonly major: bigint;
  readonly minor: bigint;
  readonly patch: bigint;
  readonly prerelease: readonly string[];
  readonly build: string | undefined;

  private constructor(text: string, match: RegExpExecArray) {
    this.text = text;
    this.major = BigInt(match[1]!);
    this.minor = BigInt(match[2]!);
    this.patch = BigInt(match[3]!);
    this.prerelease = Object.freeze(match[4] === undefined ? [] : match[4].split('.'));
    this.build = match[5];
    Object.freeze(this);
  }

  get isPrerelease(): boolean {
    return this.prerelease.length > 0;
  }

  /** Parses a version, throwing a SyntaxError when the text is not SemVer 2.0.0. */
  static parse(text: string): PluginVersion {
    const version = PluginVersion.tryParse(text);
    if (version === undefined) {
      throw new SyntaxError(`'${String(text)}' is not a SemVer 2.0.0 version.`);
    }
    return version;
  }

  static tryParse(text: unknown): PluginVersion | undefined {
    if (typeof text !== 'string') {
      return undefined;
    }
    const match = SEMVER.exec(text);
    return match === null ? undefined : new PluginVersion(text, match);
  }

  /** True for MAJOR.MINOR.PATCH with no prerelease and no build metadata. */
  static isReleaseVersion(text: unknown): boolean {
    return typeof text === 'string' && RELEASE.test(text);
  }

  /** -1, 0 or 1 by SemVer precedence. */
  compareTo(other: PluginVersion): -1 | 0 | 1 {
    return compareVersions(this, other);
  }

  /** Equal precedence; build metadata does not count. */
  equals(other: PluginVersion): boolean {
    return compareVersions(this, other) === 0;
  }

  toString(): string {
    return this.text;
  }
}

/** -1, 0 or 1 by SemVer 2.0.0 precedence. */
export function compareVersions(a: PluginVersion, b: PluginVersion): -1 | 0 | 1 {
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (a[key] !== b[key]) {
      return a[key] < b[key] ? -1 : 1;
    }
  }

  // A version without a prerelease has the higher precedence.
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  }

  const length = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    const x = a.prerelease[i]!;
    const y = b.prerelease[i]!;
    const xNumeric = NUMERIC.test(x);
    const yNumeric = NUMERIC.test(y);
    if (xNumeric && yNumeric) {
      const dx = BigInt(x);
      const dy = BigInt(y);
      if (dx !== dy) {
        return dx < dy ? -1 : 1;
      }
    } else if (xNumeric !== yNumeric) {
      // A numeric identifier is lower than an alphanumeric one.
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      // Ordinal: JavaScript compares strings by UTF-16 code unit, and identifiers are ASCII.
      return x < y ? -1 : 1;
    }
  }

  // A shorter prerelease set is lower when every identifier before it is equal.
  return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length < b.prerelease.length ? -1 : 1;
}

export type RangeOperator = '>=' | '<=' | '>' | '<' | '=';

export interface RangeComparator {
  readonly operator: RangeOperator;
  readonly version: PluginVersion;
}

/**
 * The contract's range grammar: comparators separated by single spaces, all of which must hold. Each is an
 * optional operator (`>=`, `<=`, `>`, `<`, `=`) and a release version. No `||`, no `^`, no `~`, no wildcards.
 */
export class VersionRange {
  readonly text: string;
  readonly comparators: readonly RangeComparator[];

  private constructor(text: string, comparators: RangeComparator[]) {
    this.text = text;
    this.comparators = Object.freeze(comparators);
    Object.freeze(this);
  }

  /** Parses a range, throwing a SyntaxError when the grammar refuses it. */
  static parse(text: string): VersionRange {
    const range = VersionRange.tryParse(text);
    if (range === undefined) {
      throw new SyntaxError(`'${String(text)}' is not a valid version range.`);
    }
    return range;
  }

  static tryParse(text: unknown): VersionRange | undefined {
    if (typeof text !== 'string' || text === '') {
      return undefined;
    }

    const comparators: RangeComparator[] = [];
    for (const part of text.split(' ')) {
      const match = COMPARATOR.exec(part);
      if (match === null) {
        return undefined;
      }
      comparators.push(Object.freeze({
        operator: (match[1] ?? '=') as RangeOperator,
        version: PluginVersion.parse(match[2]!),
      }));
    }
    return new VersionRange(text, comparators);
  }

  /**
   * Whether the version satisfies every comparator. A prerelease version satisfies nothing unless
   * `allowPrerelease` is set; then it is compared by plain precedence.
   */
  isSatisfiedBy(version: PluginVersion, allowPrerelease = false): boolean {
    if (version.isPrerelease && !allowPrerelease) {
      return false;
    }

    return this.comparators.every(({ operator, version: bound }) => {
      const c = compareVersions(version, bound);
      switch (operator) {
        case '>=':
          return c >= 0;
        case '<=':
          return c <= 0;
        case '>':
          return c > 0;
        case '<':
          return c < 0;
        case '=':
          return c === 0;
      }
    });
  }

  toString(): string {
    return this.text;
  }
}
