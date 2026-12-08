import { isProxy } from "node:util/types";

export type OwnedDataMode = "snapshot" | "canonical-json";

const SET_VALUES = Set.prototype.values;
const SET_ITERATOR_NEXT = Object.getPrototypeOf(SET_VALUES.call(new Set())).next as (
  this: Iterator<unknown>
) => IteratorResult<unknown>;

class OwnedDataFailure extends Error {}

function fail(): never {
  throw new OwnedDataFailure();
}

function dataDescriptor(target: object, key: PropertyKey): PropertyDescriptor {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (!descriptor || !("value" in descriptor)) fail();
  return descriptor;
}

function defineOwned(target: object, key: PropertyKey, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true
  });
}

function captureInner(value: unknown, mode: OwnedDataMode, ancestors: WeakSet<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (mode === "canonical-json" && !Number.isFinite(value)) fail();
    return value;
  }
  if (mode === "snapshot" && (value === undefined || typeof value === "bigint")) return value;
  if (typeof value !== "object") fail();
  if (isProxy(value)) fail();
  if (ancestors.has(value)) fail();

  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) fail();

  ancestors.add(value);
  try {
    const keys = Reflect.ownKeys(value);
    if (array) {
      if (keys.some((key) => typeof key !== "string")) fail();
      const lengthDescriptor = dataDescriptor(value, "length");
      if (lengthDescriptor.enumerable
        || !Number.isSafeInteger(lengthDescriptor.value)
        || (lengthDescriptor.value as number) < 0) fail();
      const length = lengthDescriptor.value as number;
      if (keys.length !== length + 1) fail();
      const output = new Array<unknown>(length);
      for (let index = 0; index < length; index += 1) {
        const descriptor = dataDescriptor(value, String(index));
        if (!descriptor.enumerable) fail();
        defineOwned(output, String(index), captureInner(descriptor.value, mode, ancestors));
      }
      return Object.freeze(output);
    }

    const output = Object.create(prototype) as Record<PropertyKey, unknown>;
    for (const key of keys) {
      if (typeof key !== "string") fail();
      const descriptor = dataDescriptor(value, key);
      if (!descriptor.enumerable) fail();
      defineOwned(output, key, captureInner(descriptor.value, mode, ancestors));
    }
    return Object.freeze(output);
  } finally {
    ancestors.delete(value);
  }
}

function fixedError(message: string): never {
  throw new TypeError(message);
}

/** Capture exact data without resolving any caller-owned property or method. */
export function captureOwnedData(value: unknown, mode: OwnedDataMode, errorMessage: string): unknown {
  try {
    return captureInner(value, mode, new WeakSet<object>());
  } catch {
    fixedError(errorMessage);
  }
}

/** Capture only an allowlisted top-level record shell; nested values remain unobserved. */
export function captureOwnedRecord(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
  errorMessage: string
): Readonly<Record<string, unknown>> {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || isProxy(value)) fail();
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) fail();
    const output = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || !allowedKeys.has(key)) fail();
      const descriptor = dataDescriptor(value, key);
      if (!descriptor.enumerable) fail();
      defineOwned(output, key, descriptor.value);
    }
    return Object.freeze(output);
  } catch {
    fixedError(errorMessage);
  }
}

/** Capture an exact ordinary Set without consulting its iterator property. */
export function captureOwnedStringSet(value: unknown, errorMessage: string): readonly string[] {
  try {
    if (!value || typeof value !== "object" || isProxy(value)) fail();
    if (Object.getPrototypeOf(value) !== Set.prototype || Reflect.ownKeys(value).length !== 0) fail();
    const iterator = SET_VALUES.call(value as Set<unknown>);
    const output: string[] = [];
    for (;;) {
      const step = SET_ITERATOR_NEXT.call(iterator);
      if (step.done) break;
      if (typeof step.value !== "string") fail();
      output.push(step.value);
    }
    return Object.freeze(output);
  } catch {
    fixedError(errorMessage);
  }
}

function encodeOwned(value: unknown, ancestors: WeakSet<object>): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (!value || typeof value !== "object" || ancestors.has(value)) fail();
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const length = dataDescriptor(value, "length").value;
      if (!Number.isSafeInteger(length)) fail();
      const parts: string[] = [];
      for (let index = 0; index < (length as number); index += 1) {
        const descriptor = dataDescriptor(value, String(index));
        if (!descriptor.enumerable) fail();
        parts.push(encodeOwned(descriptor.value, ancestors));
      }
      return `[${parts.join(",")}]`;
    }
    const parts: Array<[string, string]> = [];
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") fail();
      const descriptor = dataDescriptor(value, key);
      if (!descriptor.enumerable) fail();
      parts.push([key, encodeOwned(descriptor.value, ancestors)]);
    }
    parts.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${parts.map(([key, encoded]) => `${JSON.stringify(key)}:${encoded}`).join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

/** Canonical JSON encodes only a strict, newly owned clone. */
export function canonicalJsonFromOwnedData(value: unknown, errorMessage: string): string {
  try {
    const owned = captureInner(value, "canonical-json", new WeakSet<object>());
    return encodeOwned(owned, new WeakSet<object>());
  } catch {
    fixedError(errorMessage);
  }
}
