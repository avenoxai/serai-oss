/**
 * Read-tracing instrumentation for mirror snapshot projections (gptpro-0916 W-36-11..13).
 *
 * The mirror snapshot is a PROJECTION of the hub dataset, so any collection or row field it
 * drops must be provably unread by every mirror-reachable path. Inspection is not proof: the
 * mirror store inherits the whole `InMemoryHubStore` read surface, so a reader can sit far away
 * from `store/mirror.ts`. This wraps a real `HubDataset` in a recording `Proxy` and records
 * every collection access and every row-field access that happens while tracing is enabled.
 *
 * Deliberate properties:
 *  - Nothing is mocked. The proxy delegates every operation to the real object, so the real
 *    projection/bundle/hook code runs end to end and only the accounting is added.
 *  - Array methods are returned UNBOUND so `proxy.find(...)` / `[...proxy]` invoke them with the
 *    proxy as receiver; element reads therefore still flow through the trap.
 *  - Row/nested plain-object and array proxies are memoized per object and path so object identity is stable across repeated reads.
 *  - The recorder is a CONSERVATIVE SUPERSET: a pass-through spread (`{ ...row }`) enumerates and
 *    therefore reads every own key even when the copy is discarded downstream. A field in the
 *    inventory is "touched", not necessarily "load-bearing" — which is why the projection tests
 *    pair this trace with differential byte-equality assertions over the real outputs.
 */
export interface DatasetReadTrace {
  /** Collection names whose array object was accessed while enabled. */
  readonly collections: Set<string>;
  /** collection -> row field names read while enabled. */
  readonly fields: Map<string, Set<string>>;
  enable(): void;
  disable(): void;
  reset(): void;
  fieldsFor(collection: string): string[];
  readCount(collection: string): number;
  /** Plain snapshot for assertions/diffing. */
  inventory(): Record<string, string[]>;
}

const ARRAY_INDEX = /^(0|[1-9][0-9]*)$/;

export function traceDatasetReads<T extends object>(
  dataset: T,
  tracedCollections: readonly string[]
): { dataset: T; trace: DatasetReadTrace } {
  const traced = new Set(tracedCollections);
  const collections = new Set<string>();
  const fields = new Map<string, Set<string>>();
  const counts = new Map<string, number>();
  let enabled = false;

  const recordField = (collection: string, field: string): void => {
    let bucket = fields.get(collection);
    if (!bucket) {
      bucket = new Set<string>();
      fields.set(collection, bucket);
    }
    bucket.add(field);
  };

  const rowProxies = new WeakMap<object, Map<string, object>>();
  const rowProxy = (collection: string, row: object): object => {
    const cached = rowProxies.get(row)?.get(collection);
    if (cached) return cached;
    const proxy = new Proxy(row, {
      get(target, property, receiver) {
        if (enabled && typeof property === "string") recordField(collection, property);
        const value = Reflect.get(target, property, receiver);
        if (typeof property === "string" && value && typeof value === "object"
          && (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
          return rowProxy(`${collection}.${property}`, value);
        }
        return value;
      }
    });
    const byPath = rowProxies.get(row) ?? new Map<string, object>();
    byPath.set(collection, proxy);
    rowProxies.set(row, byPath);
    return proxy;
  };

  const arrayProxies = new Map<string, unknown>();
  const arrayProxy = (collection: string, rows: unknown[]): unknown => {
    const cached = arrayProxies.get(collection);
    if (cached) return cached;
    const proxy = new Proxy(rows, {
      get(target, property, receiver) {
        // Array methods must stay UNBOUND: `proxy.find(fn)` then runs the generic algorithm with
        // `this === proxy`, so every element read is still trapped here.
        const value = Reflect.get(target, property, receiver);
        if (typeof property === "string" && ARRAY_INDEX.test(property) && value && typeof value === "object") {
          if (enabled) counts.set(collection, (counts.get(collection) ?? 0) + 1);
          return rowProxy(collection, value as object);
        }
        return value;
      }
    });
    arrayProxies.set(collection, proxy);
    return proxy;
  };

  const proxied = new Proxy(dataset, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof property !== "string" || !traced.has(property)) return value;
      if (enabled) collections.add(property);
      return Array.isArray(value) ? arrayProxy(property, value) : value;
    },
    set(target, property, value, receiver) {
      // A fresh array replaces its proxy; otherwise a later read would trace the stale target.
      if (typeof property === "string") arrayProxies.delete(property);
      return Reflect.set(target, property, value, receiver);
    }
  }) as T;

  const trace: DatasetReadTrace = {
    collections,
    fields,
    enable: () => {
      enabled = true;
    },
    disable: () => {
      enabled = false;
    },
    reset: () => {
      collections.clear();
      fields.clear();
      counts.clear();
    },
    fieldsFor: (collection: string) => [...(fields.get(collection) ?? [])].sort(),
    readCount: (collection: string) => counts.get(collection) ?? 0,
    inventory: () =>
      Object.fromEntries([...fields.entries()].map(([collection, bucket]) => [collection, [...bucket].sort()]))
  };

  return { dataset: proxied, trace };
}
