// The PluginContract schemas, embedded from the pinned contract submodule at build time, validated with
// Ajv's JSON Schema 2020-12 dialect in strict mode. The counterpart of ContractSchemas in SubZeroDev.PluginKit.Schema.
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv';
import { embeddedSchemas } from './embedded.js';

export const contractSchemaNames = [
  'plugin-manifest',
  'result-envelope',
  'app-profile-manifest',
  'extension-descriptor',
  'package-descriptor',
] as const;

export type ContractSchemaName = (typeof contractSchemaNames)[number];

export interface SchemaValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

/**
 * The schema's `$id`, e.g. https://schemas.subzerodev.com/package-descriptor/1.1.0/package-descriptor.schema.json.
 * Each schema keeps its own version, so the `$id` is read from the embedded document rather than assumed.
 */
export function contractSchemaId(name: ContractSchemaName): string {
  if (!contractSchemaNames.includes(name)) {
    throw new RangeError(`'${String(name)}' is not a contract schema.`);
  }
  const id = (embeddedSchemas[name] as { $id?: unknown })['$id'];
  if (typeof id !== 'string') {
    throw new Error(`The embedded schema '${name}' has no $id.`);
  }
  return id;
}

/** The embedded schema document, as the pinned contract holds it. Each call returns a fresh copy. */
export function contractSchema(name: ContractSchemaName): Record<string, unknown> {
  contractSchemaId(name);
  return structuredClone(embeddedSchemas[name]) as Record<string, unknown>;
}

/**
 * A set of JSON Schema 2020-12 schemas, resolved against one another by `$id`. Strict: an unknown keyword or
 * format, a malformed keyword value or an unresolvable reference is refused when the schema is added or first
 * used. The one format supported is `date-time`, with the same RFC 3339 rules as the .NET validator.
 */
export class SchemaSet {
  private readonly ajv = new Ajv2020({ strict: true, allErrors: true, formats: { 'date-time': isDateTime } });
  private readonly compiled = new Map<string, ValidateFunction>();

  /** Adds a schema, which must carry an absolute `$id`. Throws when the schema is not usable. */
  add(schema: Record<string, unknown>): this {
    const id = schema['$id'];
    if (typeof id !== 'string' || id === '') {
      throw new TypeError('A schema added to a set must carry an $id.');
    }
    this.ajv.addSchema(schema);
    return this;
  }

  has(id: string): boolean {
    return this.ajv.getSchema(id) !== undefined || this.ajv.schemas[id] !== undefined;
  }

  /** Validates an instance against the schema with the given `$id`. */
  validate(id: string, instance: unknown): SchemaValidationResult {
    let validator = this.compiled.get(id);
    if (validator === undefined) {
      validator = this.ajv.getSchema(id);
      if (validator === undefined) {
        throw new RangeError(`No schema with $id '${id}' is in the set.`);
      }
      this.compiled.set(id, validator);
    }

    if (validator(instance)) {
      return { valid: true, errors: [] };
    }
    return { valid: false, errors: (validator.errors ?? []).map(describe) };
  }
}

function describe(error: ErrorObject): string {
  return `${error.instancePath === '' ? '/' : error.instancePath}: ${error.message ?? error.keyword}`;
}

/**
 * A schema set preloaded with the contract schemas, for validating a plugin's own command schemas alongside
 * them. Each call returns a new set.
 */
export function createContractSchemaSet(): SchemaSet {
  const set = new SchemaSet();
  for (const name of contractSchemaNames) {
    set.add(contractSchema(name));
  }
  return set;
}

let shared: SchemaSet | undefined;

/** Validates an instance against one of the contract's schemas. */
export function validateContract(name: ContractSchemaName, instance: unknown): SchemaValidationResult {
  shared ??= createContractSchemaSet();
  return shared.validate(contractSchemaId(name), instance);
}

const RFC3339 =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt]([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]+)?(?:[Zz]|([+-])([0-9]{2}):([0-9]{2}))$/;

/** RFC 3339 `date-time`, as JSON Schema's `format` defines it. */
export function isDateTime(text: string): boolean {
  const match = RFC3339.exec(text);
  if (match === null) {
    return false;
  }

  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((g) => Number(match[g]));
  if (month! < 1 || month! > 12 || day! < 1 || day! > daysInMonth(Math.max(year!, 1), month!)) {
    return false;
  }
  if (hour! > 23 || minute! > 59 || second! > 60) {
    return false;
  }

  let offsetMinutes = 0;
  if (match[8] !== undefined) {
    const offsetHour = Number(match[9]);
    const offsetMinute = Number(match[10]);
    if (offsetHour > 23 || offsetMinute > 59) {
      return false;
    }
    offsetMinutes = offsetHour * 60 + offsetMinute;
    if (match[8] === '+') {
      offsetMinutes = -offsetMinutes;
    }
  }

  if (second === 60) {
    // A leap second is only ever inserted at 23:59:60 UTC.
    const utcMinutes = (((hour! * 60 + minute! + offsetMinutes) % 1440) + 1440) % 1440;
    return utcMinutes === 23 * 60 + 59;
  }
  return true;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}
