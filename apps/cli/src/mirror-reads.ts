import {
  MirrorSnapshotStore,
  OUTBOX_WRITE_METHODS,
  createEmptyDataset,
  loadMirrorSnapshot,
  readMirrorSnapshotSyncedAt
} from "@serai/core";
import type { HubStore, MirrorScope } from "@serai/core";

export const DEFAULT_CLI_MIRROR_TTL_MS = 90_000;

/**
 * Conservative v0 command set. `context-frame` is intentionally absent: its
 * handler persists retrieval receipts and skill-usage artifacts while building
 * the frame, so it is not a read-only mirror consumer.
 */
export const MIRROR_READ_ALLOWLIST = {
  status: true,
  adoption: true,
  context: true,
  "skill-list": true,
  "tasks-list": true,
  "tasks:list": true,
  "task-status": true,
  "task:messages": true,
  receipts: true,
  "memory:list": true
} as const;

export type MirrorReadAllowlistKey = keyof typeof MIRROR_READ_ALLOWLIST;

export interface MirrorReadHydrationEnvelope {
  servedFrom: "mirror";
  snapshotAgeMs: number;
  syncedAt: string;
  ttlMs: number;
}

export type MirrorReadFallbackReason =
  | "command-not-allowlisted"
  | "disabled"
  | "scope-unresolved"
  | "mirror-dir-unavailable"
  | "snapshot-unavailable"
  | "snapshot-stale";

export type MirrorReadStoreResolution =
  | {
      store: HubStore;
      servedFromMirror: false;
      reason: MirrorReadFallbackReason;
    }
  | {
      store: HubStore;
      servedFromMirror: true;
      command: MirrorReadAllowlistKey;
      hydration: MirrorReadHydrationEnvelope;
    };

export interface ResolveMirrorReadStoreInput {
  command: string;
  argv?: readonly string[];
  workspaceId?: string;
  projectId?: string;
  mirrorDir?: string;
  liveStore: HubStore;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

const GUARDED_MIRROR_WRITE_METHODS = new Set<string>(OUTBOX_WRITE_METHODS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function mirrorReadCommandKey(
  command: string,
  argv: readonly string[] = []
): MirrorReadAllowlistKey | undefined {
  if (command === "context" && argv.some((token) => token === "--intent" || token.startsWith("--intent="))) {
    // An explicit intent updates the actor-scope sticky lens while context is built.
    // Keep that mutation on the live store instead of treating it as a mirror-only read.
    return undefined;
  }
  if (command === "scratchpad") {
    // A resolve/reopen can complete in another CLI process while the mirror remains warm.
    // Scratchpad status reads therefore require the live store.
    return undefined;
  }
  return Object.prototype.hasOwnProperty.call(MIRROR_READ_ALLOWLIST, command)
    ? command as MirrorReadAllowlistKey
    : undefined;
}

export function cliMirrorReadsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SERAI_CLI_MIRROR_READS?.trim() !== "0";
}

export function cliMirrorTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_CLI_MIRROR_TTL_MS?.trim();
  if (!raw) return DEFAULT_CLI_MIRROR_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.floor(parsed) : DEFAULT_CLI_MIRROR_TTL_MS;
}

export function mirrorSnapshotAgeMs(syncedAt: string, now: () => number = Date.now): number {
  const syncedAtMs = Date.parse(syncedAt);
  const ageMs = now() - syncedAtMs;
  return Number.isFinite(syncedAtMs) && Number.isFinite(ageMs) && ageMs >= 0
    ? ageMs
    : Number.POSITIVE_INFINITY;
}

/**
 * Mirror-backed CLI reads must never enqueue an outbox record. Bind methods to
 * the proxy (rather than the target) so nested calls to guarded write methods
 * are intercepted too.
 */
export function guardMirrorReadStore(store: HubStore): HubStore {
  let guarded: HubStore;
  guarded = new Proxy(store, {
    get(target, property, receiver) {
      if (typeof property === "string" && GUARDED_MIRROR_WRITE_METHODS.has(property)) {
        return () => {
          throw new Error(`mirror-read verbs must not write; route ${property} through the live store`);
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(guarded) : value;
    }
  });
  return guarded;
}

export function resolveMirrorReadStore(input: ResolveMirrorReadStoreInput): MirrorReadStoreResolution {
  const command = mirrorReadCommandKey(input.command, input.argv);
  if (!command) {
    return { store: input.liveStore, servedFromMirror: false, reason: "command-not-allowlisted" };
  }
  const env = input.env ?? process.env;
  if (!cliMirrorReadsEnabled(env)) {
    return { store: input.liveStore, servedFromMirror: false, reason: "disabled" };
  }
  if (!input.workspaceId) {
    return { store: input.liveStore, servedFromMirror: false, reason: "scope-unresolved" };
  }
  if (!input.mirrorDir) {
    return { store: input.liveStore, servedFromMirror: false, reason: "mirror-dir-unavailable" };
  }

  const scope: MirrorScope = { workspaceId: input.workspaceId, projectId: input.projectId };
  const ttlMs = cliMirrorTtlMs(env);
  // The fixed-size header probe can only ever REJECT here, never admit: a stale verdict skips the
  // multi-MB parse, while a fresh or undecidable one (undefined: legacy or rejected header) still
  // goes through the full load and the TTL recheck below on the header that load returns.
  const probedSyncedAt = readMirrorSnapshotSyncedAt(input.mirrorDir);
  if (probedSyncedAt !== undefined && (ttlMs <= 0 || mirrorSnapshotAgeMs(probedSyncedAt, input.now) > ttlMs)) {
    return { store: input.liveStore, servedFromMirror: false, reason: "snapshot-stale" };
  }
  const snapshot = loadMirrorSnapshot(input.mirrorDir, { expectedScope: scope });
  if (!snapshot) {
    return { store: input.liveStore, servedFromMirror: false, reason: "snapshot-unavailable" };
  }

  const snapshotAgeMs = mirrorSnapshotAgeMs(snapshot.syncedAt, input.now);
  if (ttlMs <= 0 || snapshotAgeMs > ttlMs) {
    return { store: input.liveStore, servedFromMirror: false, reason: "snapshot-stale" };
  }

  const mirrorStore = new MirrorSnapshotStore(createEmptyDataset(), input.mirrorDir, {
    expectedScope: scope,
    contractHash: snapshot.contractHash,
    clone: false,
    preloaded: snapshot
  });
  // The TTL verdict above is about `snapshot`. The store re-validates that hand-off and reads the
  // file again when it rejects it (a legacy header does), so serve only a store that booted from
  // the generation the verdict was about, never one a replaced or vanished file left cold.
  if (mirrorStore.mirrorSyncedAt !== snapshot.syncedAt) {
    return { store: input.liveStore, servedFromMirror: false, reason: "snapshot-unavailable" };
  }
  return {
    store: guardMirrorReadStore(mirrorStore),
    servedFromMirror: true,
    command,
    hydration: {
      servedFrom: "mirror",
      snapshotAgeMs,
      syncedAt: snapshot.syncedAt,
      ttlMs
    }
  };
}

export function attachMirrorHydrationEnvelope(
  payload: unknown,
  hydration: MirrorReadHydrationEnvelope | undefined
): unknown {
  if (!hydration) return payload;
  if (!isPlainRecord(payload)) return { result: payload, hydration };
  return {
    ...payload,
    hydration: isPlainRecord(payload.hydration)
      ? { ...payload.hydration, ...hydration }
      : hydration
  };
}
