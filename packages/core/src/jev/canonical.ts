import { createHash } from "node:crypto";
import { isRecord } from "./protocol.js";

/** JSON-only, key-order-independent hashing. Undefined, accessors and exotic values are errors. */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>();
  const visit = (item: unknown): string => {
    if (item === null || typeof item === "boolean" || typeof item === "string") return JSON.stringify(item);
    if (typeof item === "number" && Number.isFinite(item)) return JSON.stringify(item);
    if (typeof item !== "object" || item === null || seen.has(item)) throw new TypeError("Expected finite, acyclic JSON data.");
    seen.add(item);
    let result: string;
    if (Array.isArray(item)) {
      const descriptors = Object.getOwnPropertyDescriptors(item);
      const keys = Object.keys(item);
      // Counts alone allow a named property to stand in for a missing array index.
      if (keys.length !== item.length || keys.some((key, index) => key !== String(index)) || Reflect.ownKeys(item).length !== item.length + 1 || Object.entries(descriptors).some(([key, d]) => key !== "length" && !("value" in d))) throw new TypeError("Sparse, accessor or extended JSON arrays are not supported.");
      result = `[${item.map(visit).join(",")}]`;
    } else {
      if (!isRecord(item)) throw new TypeError("Expected a plain JSON object.");
      const descriptors = Object.getOwnPropertyDescriptors(item);
      if (Reflect.ownKeys(item).length !== Object.keys(item).length || Object.values(descriptors).some((d) => !d.enumerable || !("value" in d))) throw new TypeError("Accessors and hidden JSON properties are not supported.");
      result = `{${Object.keys(item).sort().map((key) => `${JSON.stringify(key)}:${visit(descriptors[key]!.value)}`).join(",")}}`;
    }
    seen.delete(item);
    return result;
  };
  return visit(value);
}
export function scorerHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}
export function canonicalTimestamp(value: string): string {
  // Require an explicit zone; accept Postgres +00:00 and fractional seconds at millisecond precision.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3}0*)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new TypeError("Invalid scorer timestamp.");
  const parts = value.slice(0, 19).split(/[-T:]/).map(Number);
  const [year, month, day, hour, minute, second] = parts as [number, number, number, number, number, number];
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  calendar.setUTCHours(hour, minute, second, 0);
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day || calendar.getUTCHours() !== hour || calendar.getUTCMinutes() !== minute || calendar.getUTCSeconds() !== second) throw new TypeError("Invalid scorer timestamp.");
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new TypeError("Invalid scorer timestamp.");
  return new Date(time).toISOString();
}
export function freezeJson<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}
