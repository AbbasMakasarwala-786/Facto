/**
 * Lightweight, zero-dependency runtime schema validator with Zod-style ergonomics
 * (parse, safeParse, optional, default, nullable, passthrough, discriminatedUnion).
 */

export interface ValidationIssue {
  path: string;
  message: string;
}

export type SafeParseResult<T> =
  | { success: true; data: T }
  | { success: false; issues: ValidationIssue[] };

export class SchemaValidationError extends Error {
  public readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    const summary = issues.map((i) => `${i.path || '<root>'}: ${i.message}`).join('; ');
    super(`Schema validation failed: ${summary}`);
    this.name = 'SchemaValidationError';
    this.issues = issues;
  }
}

export interface Schema<T> {
  _parse(input: unknown, path: string): SafeParseResult<T>;
  parse(input: unknown): T;
  safeParse(input: unknown): SafeParseResult<T>;
  optional(): Schema<T | undefined>;
  nullable(): Schema<T | null>;
  default(value: T | (() => T)): Schema<T>;
}

function makeSchema<T>(fn: (input: unknown, path: string) => SafeParseResult<T>): Schema<T> {
  const schema: Schema<T> = {
    _parse: fn,
    parse(input: unknown): T {
      const res = fn(input, '');
      if (!res.success) throw new SchemaValidationError(res.issues);
      return res.data;
    },
    safeParse(input: unknown): SafeParseResult<T> {
      return fn(input, '');
    },
    optional(): Schema<T | undefined> {
      return makeSchema((input, path) =>
        input === undefined ? { success: true, data: undefined } : fn(input, path),
      );
    },
    nullable(): Schema<T | null> {
      return makeSchema((input, path) =>
        input === null ? { success: true, data: null } : fn(input, path),
      );
    },
    default(value: T | (() => T)): Schema<T> {
      return makeSchema((input, path) => {
        if (input === undefined) {
          const resolved = typeof value === 'function' ? (value as () => T)() : value;
          return { success: true, data: resolved };
        }
        return fn(input, path);
      });
    },
  };
  return schema;
}

function fail(path: string, message: string): SafeParseResult<never> {
  return { success: false, issues: [{ path, message }] };
}

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function setSafeProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (UNSAFE_OBJECT_KEYS.has(key)) return;
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function joinPath(base: string, key: string | number): string {
  if (!base) return String(key);
  return typeof key === 'number' ? `${base}[${key}]` : `${base}.${key}`;
}

export interface ObjectSchema<Shape extends Record<string, Schema<unknown>>>
  extends Schema<{ [K in keyof Shape]: Infer<Shape[K]> }> {
  passthrough(): Schema<{ [K in keyof Shape]: Infer<Shape[K]> } & Record<string, unknown>>;
}

export type Infer<S> = S extends Schema<infer T> ? T : never;

export const s = {
  string(opts?: { min?: number; nonEmpty?: boolean }): Schema<string> {
    return makeSchema((input, path) => {
      if (typeof input !== 'string') return fail(path, `expected string, got ${typeof input}`);
      const min = opts?.nonEmpty ? Math.max(1, opts.min ?? 1) : opts?.min;
      if (min !== undefined && input.length < min) {
        return fail(path, `expected string length >= ${min}`);
      }
      return { success: true, data: input };
    });
  },

  number(opts?: { min?: number; max?: number; int?: boolean }): Schema<number> {
    return makeSchema((input, path) => {
      if (typeof input !== 'number' || Number.isNaN(input) || !Number.isFinite(input)) {
        return fail(path, `expected finite number, got ${typeof input}`);
      }
      if (opts?.int && !Number.isInteger(input)) return fail(path, 'expected integer');
      if (opts?.min !== undefined && input < opts.min) return fail(path, `expected >= ${opts.min}`);
      if (opts?.max !== undefined && input > opts.max) return fail(path, `expected <= ${opts.max}`);
      return { success: true, data: input };
    });
  },

  boolean(): Schema<boolean> {
    return makeSchema((input, path) =>
      typeof input === 'boolean'
        ? { success: true, data: input }
        : fail(path, `expected boolean, got ${typeof input}`),
    );
  },

  unknown(): Schema<unknown> {
    return makeSchema((input) => ({ success: true, data: input }));
  },

  literal<const V extends string | number | boolean>(expected: V): Schema<V> {
    return makeSchema((input, path) =>
      input === expected
        ? { success: true, data: expected }
        : fail(path, `expected literal ${JSON.stringify(expected)}, got ${JSON.stringify(input)}`),
    );
  },

  enumOf<const Values extends readonly string[]>(values: Values): Schema<Values[number]> {
    const allowed = new Set<string>(values);
    return makeSchema((input, path) =>
      typeof input === 'string' && allowed.has(input)
        ? { success: true, data: input as Values[number] }
        : fail(path, `expected one of [${values.join(', ')}], got ${JSON.stringify(input)}`),
    );
  },

  array<T>(itemSchema: Schema<T>, opts?: { min?: number; max?: number }): Schema<T[]> {
    return makeSchema((input, path) => {
      if (!Array.isArray(input)) return fail(path, 'expected array');
      if (opts?.min !== undefined && input.length < opts.min) {
        return fail(path, `expected array length >= ${opts.min}`);
      }
      if (opts?.max !== undefined && input.length > opts.max) {
        return fail(path, `expected array length <= ${opts.max}`);
      }
      const out: T[] = [];
      const issues: ValidationIssue[] = [];
      for (let i = 0; i < input.length; i++) {
        const res = itemSchema._parse(input[i], joinPath(path, i));
        if (res.success) out.push(res.data);
        else issues.push(...res.issues);
      }
      return issues.length > 0 ? { success: false, issues } : { success: true, data: out };
    });
  },

  record<V>(valueSchema: Schema<V>): Schema<Record<string, V>> {
    return makeSchema((input, path) => {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return fail(path, 'expected plain object record');
      }
      const out: Record<string, V> = {};
      const issues: ValidationIssue[] = [];
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
        if (UNSAFE_OBJECT_KEYS.has(k)) continue;
        const res = valueSchema._parse(v, joinPath(path, k));
        if (res.success) setSafeProp(out, k, res.data);
        else issues.push(...res.issues);
      }
      return issues.length > 0 ? { success: false, issues } : { success: true, data: out };
    });
  },

  object<Shape extends Record<string, Schema<unknown>>>(shape: Shape): ObjectSchema<Shape> {
    const parseObj = (
      input: unknown,
      path: string,
      allowExtra: boolean,
    ): SafeParseResult<Record<string, unknown>> => {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return fail(path, 'expected object');
      }
      const src = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      if (allowExtra) {
        for (const [k, v] of Object.entries(src)) {
          setSafeProp(out, k, v);
        }
      }
      const issues: ValidationIssue[] = [];
      for (const [key, fieldSchema] of Object.entries(shape)) {
        if (UNSAFE_OBJECT_KEYS.has(key)) continue;
        const rawVal = Object.hasOwn(src, key) ? src[key] : undefined;
        const res = fieldSchema._parse(rawVal, joinPath(path, key));
        if (res.success) {
          if (res.data !== undefined) setSafeProp(out, key, res.data);
        } else {
          issues.push(...res.issues);
        }
      }
      return issues.length > 0 ? { success: false, issues } : { success: true, data: out };
    };

    const base = makeSchema((input, path) =>
      parseObj(input, path, false) as SafeParseResult<{ [K in keyof Shape]: Infer<Shape[K]> }>,
    );

    return {
      ...base,
      passthrough() {
        return makeSchema((input, path) =>
          parseObj(input, path, true) as SafeParseResult<
            { [K in keyof Shape]: Infer<Shape[K]> } & Record<string, unknown>
          >,
        );
      },
    };
  },

  discriminatedUnion<
    Key extends string,
    Variants extends readonly Schema<Record<string, unknown>>[],
  >(key: Key, map: Record<string, Variants[number]>): Schema<Infer<Variants[number]>> {
    return makeSchema((input, path) => {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return fail(path, 'expected object for discriminated union');
      }
      const src = input as Record<string, unknown>;
      const tag = Object.hasOwn(src, key) ? src[key] : undefined;
      if (typeof tag !== 'string' || !Object.hasOwn(map, tag)) {
        return fail(
          joinPath(path, key),
          `unknown discriminator "${String(tag)}", expected one of [${Object.keys(map).join(', ')}]`,
        );
      }
      const variant = map[tag];
      if (!variant) return fail(joinPath(path, key), `missing variant for "${tag}"`);
      return variant._parse(input, path) as SafeParseResult<Infer<Variants[number]>>;
    });
  },
};
