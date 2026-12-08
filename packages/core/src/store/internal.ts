import { canonicalReceiptTimestamps, hashReceipt, stableJson } from "../receipt.js";
import type { HubDataset, ResourceVersionRecord, ToolCallReceipt } from "../types.js";

export function cloneDataset(dataset: HubDataset): HubDataset {
  return JSON.parse(JSON.stringify(dataset)) as HubDataset;
}

export type DatasetRowSerializations = Map<string, readonly string[]>;

export interface SerializedDatasetClone {
  dataset: HubDataset;
  rowSerializations: DatasetRowSerializations;
}

/** Capture JSON identity from an already detached JSON image without copying its rows again. */
export function datasetRowSerializations(dataset: HubDataset): DatasetRowSerializations {
  const rowSerializations: DatasetRowSerializations = new Map();
  for (const [key, value] of Object.entries(dataset)) {
    if (Array.isArray(value)) {
      rowSerializations.set(key, value.map((row) => JSON.stringify(row) ?? "null"));
    }
  }
  return rowSerializations;
}

export function cloneDatasetWithRowSerializations(
  source: HubDataset,
  reusable?: SerializedDatasetClone
): SerializedDatasetClone {
  // Preserve cloneDataset's pre-BEGIN failure behavior for the only root-level JSON hook.
  // Normal HubDataset values do not define one, so this does not add a dataset-wide pass.
  if (typeof (source as unknown as { toJSON?: unknown }).toJSON === "function") {
    JSON.stringify(source);
  }
  // The last committed image is already detached from every live row. Compare the current
  // JSON against that image, because snapshot() deliberately exposes mutable records, but do
  // not parse another copy of unchanged retained rows. A new root and changed arrays/rows keep
  // the image safe to use for rollback even while the live projection is being mutated.
  if (reusable) {
    return cloneDatasetReusingRows(source, reusable.dataset, reusable.rowSerializations);
  }
  const next: Record<string, unknown> = {};
  const rowSerializations: DatasetRowSerializations = new Map();
  for (const [key, value] of Object.entries(source)) {
    if (!Array.isArray(value)) {
      const serialized = JSON.stringify(value);
      if (serialized !== undefined) next[key] = JSON.parse(serialized);
      continue;
    }
    const serializedRows = value.map((row) => JSON.stringify(row) ?? "null");
    rowSerializations.set(key, serializedRows);
    next[key] = serializedRows.map((row) => JSON.parse(row));
  }
  return { dataset: next as unknown as HubDataset, rowSerializations };
}

/**
 * `cloneDataset(source)`, except that a row whose JSON is unchanged from the same position in
 * `reusable` is taken from `reusable` instead of being parsed again. `reusable` is expected to be
 * detached from the live dataset already (it is a rollback image); the result shares rows with it
 * and with nothing else, and neither `source` nor `reusable` is modified.
 *
 * That expectation is not relied on at the two levels this function looks at: a row object, or a
 * row array, that `reusable` and `source` hold in common is copied like a changed one, so the
 * result never holds a row or a row array of `source`. Sharing below a row (two distinct rows
 * with one nested object between them) is not looked for; that remains the caller's precondition.
 *
 * It lives here, beside the rollback copy it pairs with, because this module is not re-exported
 * by the store barrel and is already on every graph that links the SQLite store.
 *
 * The result is what JSON would have produced: a top-level value JSON cannot represent is
 * omitted, exactly as `cloneDataset` omits it, rather than failing the write that asked for
 * the copy.
 */
export function cloneDatasetReusingRows(
  source: HubDataset,
  reusable: HubDataset,
  reusableSerializations: DatasetRowSerializations
): SerializedDatasetClone {
  const next: Record<string, unknown> = {};
  const nextSerializations: DatasetRowSerializations = new Map();
  for (const [key, value] of Object.entries(source)) {
    if (!Array.isArray(value)) {
      const serialized = JSON.stringify(value);
      if (serialized !== undefined) next[key] = JSON.parse(serialized);
      continue;
    }
    const previous = (reusable as unknown as Record<string, unknown>)[key];
    const rows: unknown[] = Array.isArray(previous) ? previous : [];
    const previousSerializations = reusableSerializations.get(key) ?? [];
    let changedSerializations: string[] | undefined;
    let changed: unknown[] | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const row: unknown = value[index];
      const serialized = JSON.stringify(row) ?? "null";
      const sameJson = serialized === previousSerializations[index];
      if (!sameJson) {
        changedSerializations ??= previousSerializations.slice(0, value.length);
        changedSerializations[index] = serialized;
      }
      // Only an object can be shared: an equal primitive is its own copy, and treating it as
      // shared would copy the whole array on every unchanged pass.
      if (!sameJson || (rows[index] === row && typeof row === "object" && row !== null)) {
        changed ??= rows.slice(0, value.length);
        changed[index] = JSON.parse(serialized);
      }
    }
    // Keep the retained text and its array as well as the parsed rows when a collection is
    // unchanged. This avoids retaining another N-entry array and N equal JSON strings on every
    // boundary; a changed collection still gets a separate array before any slot is replaced.
    nextSerializations.set(key, changedSerializations ?? (
      previousSerializations.length === value.length
        ? previousSerializations : previousSerializations.slice(0, value.length)
    ));
    next[key] = changed ?? (rows.length === value.length && rows !== value ? rows : rows.slice(0, value.length));
  }
  return { dataset: next as unknown as HubDataset, rowSerializations: nextSerializations };
}

export function receiptLedgerKey(receipt: Pick<ToolCallReceipt, "workspaceId" | "projectId" | "actorId" | "sessionId">): string {
  // JSON's array framing and string escaping make this tuple unambiguous even when an id contains
  // the old `:` delimiter. Keep absent values distinct from authored fallback-looking ids too.
  return JSON.stringify([
    receipt.workspaceId,
    receipt.projectId ?? null,
    receipt.actorId,
    receipt.sessionId ?? null
  ]);
}

/**
 * True when a JSON text round trip leaves `value` meaning the same thing to the canonical hash:
 * nothing in it but primitives, arrays and plain records, and nothing with a `toJSON`. A durable
 * store keeps JSON text, so anything else (a `Date`, a boxed primitive, a class instance) is one
 * value in memory and another once stored. Deliberately conservative: any non-plain object answers
 * false, even one whose JSON form happens to hash the same. An accessor member answers false
 * without being invoked: the stored text and the hash would each read it, and nothing makes two
 * reads agree. One pass, reading each member's descriptor and then its value.
 */
export function hasJsonStableShape(value: unknown): boolean {
  if (value === null || typeof value !== "object") {
    // `JSON.stringify` consults `toJSON` on a function and on a BigInt as well as on an object,
    // and the canonical hash renders what the hook returns without sorting its members, so such
    // a value is not in its stored form either. Every other primitive is.
    if (typeof value !== "function" && typeof value !== "bigint") return true;
    return typeof (value as { toJSON?: unknown }).toJSON !== "function";
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") return false;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      // Reading an accessor here and then again while hashing can observe two different values.
      // Force one JSON snapshot instead, which invokes it exactly once and becomes both the
      // signed and stored value.
      if (propertyIsAccessor(value, String(index))) return false;
      if (!hasJsonStableShape(value[index])) return false;
    }
    return true;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) return false;
  const record = value as Record<string, unknown>;
  // `for in` rather than `Object.keys`: no key array is allocated per record on the append path.
  // Past the prototype check above it can only add enumerable members someone put on
  // `Object.prototype` itself, and walking those too errs on the side of a round trip.
  for (const key in record) {
    if (propertyIsAccessor(record, key)) return false;
    if (!hasJsonStableShape(record[key])) return false;
  }
  return true;
}

function propertyIsAccessor(value: object, key: string): boolean {
  let owner: object | null = value;
  while (owner !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    if (descriptor !== undefined) return descriptor.get !== undefined || descriptor.set !== undefined;
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  return false;
}

/**
 * The form of `value` a durable store keeps: `value` itself when a JSON text round trip would not
 * change what the canonical hash sees (the ordinary case, at no cost beyond one walk), otherwise
 * its JSON round trip.
 */
export function jsonStoredForm<T>(value: T): T {
  return hasJsonStableShape(value) ? value : JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Re-sequence and re-sign a receipt. Every store's write path funnels through here, so this is
 * where a non-canonical caller-supplied timestamp is normalised: the STORED receipt must carry the
 * same spelling the hash was taken over (see {@link canonicalReceiptTimestamps}).
 */
export function recomputeReceiptHash(receipt: ToolCallReceipt): ToolCallReceipt {
  const canonical = canonicalReceiptTimestamps(receipt);
  const { receiptHash: _previousHash, ...hashable } = canonical;
  return {
    ...canonical,
    receiptHash: hashReceipt(hashable)
  };
}

/**
 * True when `incoming` is the receipt `held` already records: the caller's original (no chain
 * position assigned yet) or the stored row handed back. Chain position is the only thing a store
 * adds, so the comparison re-signs `incoming` at `held`'s position and requires the same hash.
 * A different payload under the same id is not a replay, and neither is a row that already
 * carries another chain position (a second journal row under one id).
 */
export function isReceiptReplayOf(held: ToolCallReceipt, incoming: ToolCallReceipt): boolean {
  if (held.id !== incoming.id) return false;
  if (incoming.sequence !== undefined && incoming.sequence !== held.sequence) return false;
  if (incoming.previousReceiptHash !== undefined && incoming.previousReceiptHash !== held.previousReceiptHash) return false;
  return recomputeReceiptHash({
    ...incoming,
    previousReceiptHash: held.previousReceiptHash,
    sequence: held.sequence
  }).receiptHash === held.receiptHash;
}

export function assertAppendOnlyResourceVersion(existing: ResourceVersionRecord, incoming: ResourceVersionRecord): ResourceVersionRecord {
  if (stableJson(existing) === stableJson(incoming)) return existing;
  throw new Error(`resource version ${incoming.id} is append-only; same id cannot change an existing row`);
}
