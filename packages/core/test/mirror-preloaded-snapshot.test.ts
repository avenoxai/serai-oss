import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED
} from "../src/skill-closeout-enforcement.js";
import type { HubDataset } from "../src/types.js";
import {
  createEmptyDataset,
  InMemoryHubStore,
  loadMirrorSnapshot,
  MIRROR_SCHEMA_VERSION,
  MirrorSnapshotStore,
  persistMirrorSnapshot,
  type MirrorSnapshotFile,
  type MirrorSnapshotStoreOptions
} from "../src/store.js";

/**
 * `MirrorSnapshotStoreOptions.preloaded` exists so the hook path stops parsing the same
 * `snapshot.json` twice per fire (once to validate the mirror kernel, once inside this
 * constructor). These tests pin the four properties that make the hand-off safe:
 *
 *   1. supplying it performs ZERO reads of snapshot.json (the win itself),
 *   2. omitting it still performs exactly ONE (the pre-existing contract),
 *   3. it is a TAKE-OWNERSHIP hand-off — the store adopts the object by reference and
 *      mutates it in place — while `readSessionCloseoutSignals` keeps its DELIBERATE fresh
 *      disk read, which is exactly why this is an explicit option and not a memo cache
 *      inside `loadMirrorSnapshot` keyed on path+mtime (in-place mutation never bumps mtime),
 *   4. it is re-validated against the SAME header gates the store's own load applies, so
 *      the option is safe by construction and not by caller convention (second describe).
 *
 * Reads are counted by wrapping the real `fs.readFileSync` and delegating to it, so the real
 * parse/validation code still runs end-to-end — nothing here mocks a core internal.
 */

const require = createRequire(import.meta.url);
const SNAPSHOT_SUFFIX = `${join("x", "snapshot.json").slice(1)}`; // path separator + file name

interface FsReadModule {
  readFileSync: (...args: unknown[]) => unknown;
}

function installSnapshotReadCounter(): { reads: () => number; restore: () => void } {
  const fs = require("node:fs") as FsReadModule;
  const original = fs.readFileSync;
  let count = 0;
  fs.readFileSync = function patched(this: unknown, ...args: unknown[]) {
    if (typeof args[0] === "string" && args[0].endsWith(SNAPSHOT_SUFFIX)) count += 1;
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  return {
    reads: () => count,
    restore: () => {
      fs.readFileSync = original;
      syncBuiltinESMExports();
    }
  };
}

function countSnapshotReads<T>(run: () => T): { result: T; reads: number } {
  const counter = installSnapshotReadCounter();
  try {
    const result = run();
    return { result, reads: counter.reads() };
  } finally {
    counter.restore();
  }
}

async function countSnapshotReadsAsync<T>(run: () => Promise<T>): Promise<{ result: T; reads: number }> {
  const counter = installSnapshotReadCounter();
  try {
    const result = await run();
    return { result, reads: counter.reads() };
  } finally {
    counter.restore();
  }
}

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
/** A different tenant's mirror: valid on its own terms, hostile to a store scoped to SCOPE. */
const FOREIGN_SCOPE = { workspaceId: "ws_other", projectId: "proj_other" };
const SESSION_ID = "sess_preloaded_mirror";

let dir: string;
let foreignDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-mirror-preloaded-"));
  foreignDir = mkdtempSync(join(tmpdir(), "serai-mirror-preloaded-foreign-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(foreignDir, { recursive: true, force: true });
});

function persistedSnapshot(): MirrorSnapshotFile {
  persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
  const loaded = loadMirrorSnapshot(dir, { expectedScope: SCOPE });
  if (!loaded) throw new Error("expected the persisted snapshot to load");
  return loaded;
}

/**
 * A pre-header ("legacy") snapshot loaded by a PERMISSIVE caller. `loadMirrorSnapshot`
 * synthesizes a complete header for it, so the returned file is byte-indistinguishable
 * from a current-format one — which is exactly why a strict store cannot delegate the
 * `allowLegacyHeader: false` verdict to the handed header alone.
 */
function legacyHeaderSnapshot(): MirrorSnapshotFile {
  writeFileSync(
    join(dir, "snapshot.json"),
    JSON.stringify({
      schemaVersion: MIRROR_SCHEMA_VERSION,
      syncedAt: new Date(1).toISOString(),
      scope: SCOPE,
      dataset: createDemoDataset()
    })
  );
  const loaded = loadMirrorSnapshot(dir, { expectedScope: SCOPE });
  if (!loaded) throw new Error("expected the legacy snapshot to load under the default dual-read");
  return loaded;
}

/**
 * A real, loadable snapshot whose header scope is NOT the one the store expects.
 * `target` picks whether it also occupies the store's own mirror dir (the hostile
 * co-tenant case) or sits somewhere else entirely (a caller reading the wrong mirror).
 */
function foreignScopeSnapshot(target: string): MirrorSnapshotFile {
  persistMirrorSnapshot(target, createDemoDataset(), FOREIGN_SCOPE);
  const loaded = loadMirrorSnapshot(target, { expectedScope: FOREIGN_SCOPE });
  if (!loaded) throw new Error("expected the foreign-scope snapshot to load");
  return loaded;
}

describe("MirrorSnapshotStore preloaded snapshot hand-off", () => {
  it("reads snapshot.json exactly once when no preloaded file is supplied", () => {
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);

    const { result: store, reads } = countSnapshotReads(
      () => new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE })
    );

    expect(reads).toBe(1);
    expect(store.snapshot().workspaces.length).toBeGreaterThan(0);
  });

  it("reads snapshot.json zero times when the caller hands over an already-parsed file", () => {
    const preloaded = persistedSnapshot();

    const { result: store, reads } = countSnapshotReads(
      () => new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded })
    );

    expect(reads).toBe(0);
    expect(store.snapshot().workspaces.map((workspace) => workspace.id)).toContain(SCOPE.workspaceId);
  });

  it("takes ownership of the preloaded dataset instead of cloning it", () => {
    const preloaded = persistedSnapshot();

    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded });

    // clone:false semantics: the store adopts the exact object. This is the contract that
    // makes an mtime-keyed memo cache unsafe, so it is pinned rather than left implicit.
    expect(store.snapshot()).toBe(preloaded.dataset);
  });

  it("carries the header syncedAt from the preloaded file", () => {
    const preloaded = persistedSnapshot();

    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded });

    expect(store.mirrorSyncedAt).toBe(preloaded.syncedAt);
    expect(typeof preloaded.syncedAt).toBe("string");
  });

  it("boots warm from the preloaded file even when snapshot.json no longer exists on disk", () => {
    const preloaded = persistedSnapshot();
    unlinkSync(join(dir, "snapshot.json"));
    expect(existsSync(join(dir, "snapshot.json"))).toBe(false);

    const { result: store, reads } = countSnapshotReads(
      () => new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded })
    );

    expect(reads).toBe(0);
    expect(store.snapshot().workspaces.map((workspace) => workspace.id)).toContain(SCOPE.workspaceId);
  });

  it("falls back to its own load when preloaded is undefined on a cold cache", () => {
    const { result: store, reads } = countSnapshotReads(
      () => new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded: undefined })
    );

    // Cold cache: existsSync short-circuits before any read, and the seed dataset is used.
    expect(reads).toBe(0);
    expect(store.snapshot().workspaces).toHaveLength(0);
    expect(store.mirrorSyncedAt).toBeUndefined();
  });

  it("boots cold WITHOUT reading when preloaded is null (the caller's load found nothing)", () => {
    // A real, loadable snapshot is on disk: only the explicit null verdict keeps the
    // store from reading it, which is what lets a scope-rejected hook probe stay at one read.
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);

    const { result: store, reads } = countSnapshotReads(
      () => new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded: null })
    );

    expect(reads).toBe(0);
    expect(store.snapshot().workspaces).toHaveLength(0);
    expect(store.mirrorSyncedAt).toBeUndefined();
  });

  it("still routes writes to the outbox when it booted cold from a null hand-off", () => {
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded: null });

    expect(store.capabilities.backendKind).toBe("mirror");
    expect(store.hasPendingOutbox()).toBe(false);
  });

  it("still re-reads the CURRENT on-disk snapshot for closeout signals", async () => {
    const preloaded = persistedSnapshot();

    // A peer process persists newer evidence after this process parsed its snapshot.
    const writer = new InMemoryHubStore(createDemoDataset());
    writer.createScratchpadNote({
      dataset: writer.snapshot(),
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      surface: "claude-code",
      sessionId: SESSION_ID,
      kind: "friction",
      area: "closeout",
      body: "A peer hook process logged feedback after this process parsed its snapshot."
    });
    persistMirrorSnapshot(dir, writer.snapshot(), SCOPE);

    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded });
    // The in-process dataset is the older, preloaded one and knows nothing about the note.
    expect(store.snapshot().scratchpadNotes.some((note) => note.sessionId === SESSION_ID)).toBe(false);

    const { result: signals, reads } = await countSnapshotReadsAsync(() =>
      store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID })
    );

    // The deliberate fresh read survives the preloaded hand-off: a lagging cache must never
    // shadow a peer's durable write with this process's own (mutated) copy.
    expect(reads).toBe(1);
    expect(signals.testingStageNotePresent).toBe(true);
    expect(signals.authoritative).toBe(true);
  });
});

/**
 * The hand-off is a performance shortcut, never a trust shortcut.
 *
 * `preloaded` is on the PUBLIC option bag (and reachable through
 * `createRuntimeStore({ mirrorSnapshot })`), so "the caller used equivalent read options"
 * cannot be an assumption: a `MirrorSnapshotFile` from a foreign tenant, off a stale
 * contract, or with a non-object dataset would otherwise walk straight past the gates
 * `loadMirrorSnapshot` applies to the very same bytes. The store re-checks the header it
 * was handed — a comparison, not a read — and on a mismatch loads for itself.
 */
interface RejectedHandoffCase {
  name: string;
  /** The gate the store is constructed with; the hand-off has to satisfy it. */
  storeOptions: () => MirrorSnapshotStoreOptions;
  /** Built inside the test, after the fixture directories exist. */
  handOff: () => MirrorSnapshotFile;
}

const REJECTED_HANDOFFS: RejectedHandoffCase[] = [
  {
    name: "a header scope the store did not expect",
    storeOptions: () => ({ expectedScope: SCOPE }),
    handOff: () => foreignScopeSnapshot(dir)
  },
  {
    name: "a contract hash the store did not expect",
    storeOptions: () => ({ expectedScope: SCOPE, contractHash: "sha256:deliberately-not-the-real-contract-hash" }),
    handOff: persistedSnapshot
  },
  {
    name: "a projection version the store did not expect",
    storeOptions: () => ({ expectedScope: SCOPE, projectionVersion: 999_999 }),
    handOff: persistedSnapshot
  },
  {
    name: "a tuning version the store did not expect",
    storeOptions: () => ({ expectedScope: SCOPE, tuningVersion: "tuning-version-that-does-not-exist" }),
    handOff: persistedSnapshot
  },
  {
    // The one gate the handed header CANNOT express: `normalizeMirrorSnapshotHeader`
    // synthesizes a complete header for a pre-header file, so a re-check of the hand-off
    // sees a valid current-format header and a strict store would adopt what its own
    // load rejects. Only re-loading can produce the strict verdict.
    name: "a legacy header a store that refuses legacy headers would reject",
    storeOptions: () => ({ expectedScope: SCOPE, allowLegacyHeader: false }),
    handOff: legacyHeaderSnapshot
  }
];

describe("MirrorSnapshotStore re-validates a preloaded snapshot", () => {
  it.each(REJECTED_HANDOFFS)("never adopts a hand-off carrying $name", ({ storeOptions, handOff }) => {
    const preloaded = handOff();

    const { result: store, reads } = countSnapshotReads(
      () => new MirrorSnapshotStore(createEmptyDataset(), dir, { ...storeOptions(), preloaded })
    );

    // The rejected hand-off costs the store one read (its own load) — never an adoption.
    expect(reads).toBe(1);
    expect(store.snapshot()).not.toBe(preloaded.dataset);
    // Nothing from the rejected file reaches the store: its own load rejects the same
    // gate on the on-disk bytes, so the store boots cold from the seed.
    expect(store.snapshot().workspaces).toHaveLength(0);
    expect(store.mirrorSyncedAt).toBeUndefined();
  });

  it("falls back to its own load rather than losing a mirror the store's options accept", () => {
    // Valid under the store's options and sitting on disk; only the HAND-OFF is foreign.
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
    const preloaded = foreignScopeSnapshot(foreignDir);

    const { result: store, reads } = countSnapshotReads(
      () => new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded })
    );

    // A caller mismatch degrades to the pre-hand-off cost (one read), not to a cold boot.
    expect(reads).toBe(1);
    expect(store.snapshot()).not.toBe(preloaded.dataset);
    expect(store.snapshot().workspaces.map((workspace) => workspace.id)).toContain(SCOPE.workspaceId);
    expect(store.mirrorSyncedAt).toBe(loadMirrorSnapshot(dir, { expectedScope: SCOPE })?.syncedAt);
  });

  it("degrades to a cold cache instead of throwing when the hand-off dataset is not an object", () => {
    const malformed = {
      ...persistedSnapshot(),
      dataset: "not-a-dataset" as unknown as MirrorSnapshotFile["dataset"]
    };
    rmSync(join(dir, "snapshot.json"), { force: true });

    // Adopting the string reached `InMemoryHubStore` and threw
    // "Cannot create property 'workspaces' on string" — a malformed shape must degrade.
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded: malformed });

    expect(store.snapshot().workspaces).toHaveLength(0);
    expect(store.mirrorSyncedAt).toBeUndefined();
    expect(store.capabilities.backendKind).toBe("mirror");
  });

  it("still adopts a hand-off whose header satisfies the store's own read options", () => {
    // The guard above must not cost the win: the hook path's file passes every gate.
    const preloaded = persistedSnapshot();

    const { result: store, reads } = countSnapshotReads(
      () => new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded })
    );

    expect(reads).toBe(0);
    expect(store.snapshot()).toBe(preloaded.dataset);
    expect(store.mirrorSyncedAt).toBe(preloaded.syncedAt);
  });
});

/**
 * C-OPT-publish-parse-reuse. persistMirrorSnapshot parses the OUTGOING snapshot under the
 * publication lock only to checkpoint its closeout positives and protect its session rows. A caller
 * that already holds a parse of that exact generation (the sync daemon's carry-forward) hands it over
 * as `currentParse`; the publish must use it only while it is provably the file on disk, and must
 * leave every sidecar exactly as the re-parse would.
 */
describe("persistMirrorSnapshot currentParse reuse", () => {
  const STALE_SESSION = "sess_parse_reuse";

  function hookEvent(
    id: string,
    createdAt: string,
    eventName: HubDataset["hookEvents"][number]["eventName"],
    metadata?: Record<string, unknown>
  ): HubDataset["hookEvents"][number] {
    return {
      id,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      scope: "project",
      actorId: "agent_codex",
      surface: "claude-code",
      sessionId: STALE_SESSION,
      eventName,
      decision: "allow",
      reason: "parse reuse fixture",
      createdAt,
      ...(metadata ? { metadata } : {})
    };
  }

  /** The outgoing snapshot: a session-row PostToolUse and a paid closeout after its oldest row. */
  function outgoingDataset(): HubDataset {
    const dataset = createDemoDataset();
    dataset.hookEvents = [
      hookEvent("hook_reuse_old", "2026-09-25T10:00:00.000Z", "PostToolUse"),
      hookEvent("hook_reuse_work", "2026-09-25T10:03:00.000Z", "PostToolUse"),
      hookEvent("hook_reuse_paid", "2026-09-25T10:05:00.000Z", "Stop", {
        [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_SATISFIED
      })
    ];
    return dataset;
  }

  /** A stale candidate: it lacks the later rows although they sit inside its own window. */
  function staleCandidate(): HubDataset {
    const dataset = createDemoDataset();
    dataset.hookEvents = [hookEvent("hook_reuse_old", "2026-09-25T10:00:00.000Z", "PostToolUse")];
    return dataset;
  }

  it("parses snapshot.json zero times while the handed parse is the generation on disk", () => {
    persistMirrorSnapshot(dir, outgoingDataset(), SCOPE);
    const currentParse = loadMirrorSnapshot(dir, { expectedScope: SCOPE, allowLegacyHeader: false })!;

    const reused = countSnapshotReads(() => persistMirrorSnapshot(dir, staleCandidate(), SCOPE, { currentParse }));
    const reparsed = countSnapshotReads(() => persistMirrorSnapshot(dir, staleCandidate(), SCOPE));

    expect(reused.reads).toBe(0);
    expect(reparsed.reads).toBe(1);
  });

  it("parses once when a peer published after the handed parse was taken", () => {
    persistMirrorSnapshot(dir, outgoingDataset(), SCOPE);
    const currentParse = loadMirrorSnapshot(dir, { expectedScope: SCOPE })!;
    persistMirrorSnapshot(dir, outgoingDataset(), SCOPE);

    expect(countSnapshotReads(() => persistMirrorSnapshot(dir, staleCandidate(), SCOPE, { currentParse })).reads).toBe(1);
  });

  it("parses once for a caller-built copy that carries no generation proof", () => {
    persistMirrorSnapshot(dir, outgoingDataset(), SCOPE);
    const loaded = loadMirrorSnapshot(dir, { expectedScope: SCOPE })!;
    const currentParse = JSON.parse(JSON.stringify(loaded)) as MirrorSnapshotFile;

    expect(countSnapshotReads(() => persistMirrorSnapshot(dir, staleCandidate(), SCOPE, { currentParse })).reads).toBe(1);
  });

  it("leaves the closeout evidence and session-row sidecars exactly as the re-parse does", () => {
    const sessionRowsHeader = { schemaVersion: 1, coveredOnceSyncedAt: "2026-09-25T09:00:00.000Z", carriedThroughSeq: 4, entries: [] };
    const publish = (target: string, reuse: boolean) => {
      persistMirrorSnapshot(target, outgoingDataset(), SCOPE);
      writeFileSync(join(target, "closeout-session-rows.json"), JSON.stringify(sessionRowsHeader));
      const currentParse = loadMirrorSnapshot(target, { expectedScope: SCOPE })!;
      persistMirrorSnapshot(target, staleCandidate(), SCOPE, reuse ? { currentParse } : {});
    };
    publish(dir, true);
    publish(foreignDir, false);

    const read = (target: string, name: string) => readFileSync(join(target, name), "utf8");
    for (const name of ["closeout-evidence.json", "closeout-evidence.backup.json", "closeout-evidence.required"]) {
      expect(read(dir, name), name).toBe(read(foreignDir, name));
    }
    // Not vacuous: the stale candidate dropped the paid Stop and a work row; both publishes kept them.
    expect(JSON.parse(read(dir, "closeout-evidence.json"))).toEqual({
      schemaVersion: 1,
      entries: [expect.objectContaining({ sessionId: STALE_SESSION, satisfiedMarkerPresent: true })]
    });
    const rows = (target: string) => {
      const file = JSON.parse(read(target, "closeout-session-rows.json")) as { entries: Array<Record<string, unknown>> };
      return { ...file, entries: file.entries.map(({ drainedAt: _drainedAt, ...entry }) => entry) };
    };
    expect(rows(dir)).toEqual(rows(foreignDir));
    expect(rows(dir).entries.map((entry) => (entry.row as { id: string }).id)).toEqual(["hook_reuse_work"]);
  });
});
