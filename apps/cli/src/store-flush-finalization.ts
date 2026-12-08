// Store-flush finalization marks, hoisted out of handlers/scratchpad.ts so the CLI entry can run
// its generic post-dispatch flush without linking the scratchpad handler (C-CLI-lazy-handler-modules).
// The symbol and the WeakSet are the single shared authority: handlers mark a result whose
// persistence outcome is already reported, and the entry's flush skips it.

const STORE_FLUSH_FINALIZED = Symbol("serai.store-flush-finalized");
const FINALIZED_STORE_FLUSH_VALUES = new WeakSet<object>();

export function markStoreFlushFinalized<T extends object>(value: T): T {
  FINALIZED_STORE_FLUSH_VALUES.add(value);
  try {
    if (Object.isExtensible(value)) {
      Object.defineProperty(value, STORE_FLUSH_FINALIZED, {
        configurable: false,
        enumerable: false,
        value: true,
        writable: false
      });
    }
  } catch {
    // WeakSet membership is the non-mutating authority for frozen objects and exotic proxies.
  }
  return value;
}

/** Prevents the CLI's generic final flush from changing an already-reported persistence outcome. */
export function storeFlushAlreadyFinalized(value: unknown): boolean {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return false;
  if (FINALIZED_STORE_FLUSH_VALUES.has(value)) return true;
  try {
    return (value as Record<symbol, unknown>)[STORE_FLUSH_FINALIZED] === true;
  } catch {
    return false;
  }
}

export async function flushStoreUnlessFinalized(value: unknown, flushRuntimeStore: () => Promise<void>): Promise<void> {
  if (!storeFlushAlreadyFinalized(value)) await flushRuntimeStore();
}

export function markThrownStoreFlushFinalized(value: unknown): object {
  if (value && (typeof value === "object" || typeof value === "function")) {
    return markStoreFlushFinalized(value);
  }
  return markStoreFlushFinalized(new Error(String(value)));
}
