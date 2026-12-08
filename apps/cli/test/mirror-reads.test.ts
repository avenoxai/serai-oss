import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemoryHubStore,
  MirrorSnapshotStore,
  createDemoDataset,
  createEmptyDataset,
  persistMirrorSnapshot,
  type HubAdoptionReadout,
  type HubStore
} from "@serai/core";
import * as core from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_CLI_MIRROR_TTL_MS,
  MIRROR_READ_ALLOWLIST,
  attachMirrorHydrationEnvelope,
  cliMirrorTtlMs,
  mirrorReadCommandKey,
  mirrorSnapshotAgeMs,
  resolveMirrorReadStore
} from "../src/mirror-reads.js";
import {
  attachMirrorReadEnvelope,
  resolveStoreForCommand,
  runtimeStore
} from "../src/runtime-store.js";
import { ensureReceiptAuditTargetLoaded } from "../src/receipts-audit.js";
import { handleMetricsCommand } from "../src/handlers/metrics.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const NOW = new Date("2026-07-11T00:00:00.000Z");
const tempDirs: string[] = [];

function tempMirrorDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "serai-cli-mirror-read-"));
  tempDirs.push(dir);
  return dir;
}

function liveStore(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

function persistFreshMirror(dir = tempMirrorDir()): string {
  persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
  return dir;
}

/**
 * Pass-through spy over the REAL `loadMirrorSnapshot` that deletes `snapshot.json` the moment the
 * resolver's own load returns. The `MirrorSnapshotStore` constructor reloads through a binding
 * local to @serai/core, which no namespace spy can count; with the file gone, such a second read
 * finds nothing and boots the store cold, so what the served store holds shows which parse it
 * adopted.
 */
function removeSnapshotAfterFirstLoad() {
  const realLoad = core.loadMirrorSnapshot;
  return vi.spyOn(core, "loadMirrorSnapshot").mockImplementation((dir, options) => {
    const loaded = realLoad(dir, options);
    rmSync(join(dir, "snapshot.json"), { force: true });
    return loaded;
  });
}

/** The same snapshot in the pre-header layout: no projection version, tuning version or contract hash. */
function rewriteAsLegacyHeader(mirrorDir: string): void {
  const snapshotPath = join(mirrorDir, "snapshot.json");
  const {
    projectionVersion: _projectionVersion,
    tuningVersion: _tuningVersion,
    contractHash: _contractHash,
    ...legacy
  } = JSON.parse(readFileSync(snapshotPath, "utf8")) as Record<string, unknown>;
  writeFileSync(snapshotPath, JSON.stringify(legacy));
  expect(core.readMirrorSnapshotSyncedAt(mirrorDir)).toBeUndefined();
}

beforeEach(() => {
  vi.stubEnv("SERAI_CLI_MIRROR_READS", "1");
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  resolveStoreForCommand({ command: "not-a-command", liveStore: liveStore() });
});

describe("mirror read allowlist", () => {
  it("keeps only the audited read-only commands", () => {
    expect(MIRROR_READ_ALLOWLIST).toMatchObject({
      status: true,
      adoption: true,
      context: true,
      "skill-list": true,
      "task-status": true,
      "task:messages": true,
      receipts: true,
      "memory:list": true
    });
    expect(mirrorReadCommandKey("context-frame")).toBeUndefined();
  });

  it("serves adoption from a fresh mirror instead of hydrating the live store", () => {
    const mirrorDir = persistFreshMirror();
    const live = liveStore();
    const resolution = resolveMirrorReadStore({
      command: "adoption", workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId,
      mirrorDir, liveStore: live, now: () => NOW.getTime()
    });
    expect(resolution.servedFromMirror).toBe(true);
    expect(resolution.store).not.toBe(live);
  });

  it("uses the live store for scratchpad status after another process resolves a note", () => {
    expect(mirrorReadCommandKey("scratchpad", ["scratchpad"])).toBeUndefined();
    expect(mirrorReadCommandKey("scratchpad", ["scratchpad", "list"])).toBeUndefined();
    expect(mirrorReadCommandKey("scratchpad", ["scratchpad", "write"])).toBeUndefined();
    expect(mirrorReadCommandKey("scratchpad", ["scratchpad", "resolve"])).toBeUndefined();
    const live = liveStore();
    expect(resolveMirrorReadStore({
      command: "scratchpad",
      argv: ["scratchpad", "list", "--status", "open"],
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir: persistFreshMirror(),
      liveStore: live
    })).toMatchObject({ store: live, servedFromMirror: false });
  });

  it("routes context calls that set sticky intent through the live store", () => {
    expect(mirrorReadCommandKey("context", ["context", "--task", "review"])).toBe("context");
    expect(mirrorReadCommandKey("context", ["context", "--intent", "security review"])).toBeUndefined();
    expect(mirrorReadCommandKey("context", ["context", "--intent=security review"])).toBeUndefined();
  });
});

describe("mirror freshness configuration", () => {
  it("uses the 90 second default and falls back to it for garbage", () => {
    expect(cliMirrorTtlMs({})).toBe(DEFAULT_CLI_MIRROR_TTL_MS);
    expect(cliMirrorTtlMs({ SERAI_CLI_MIRROR_TTL_MS: "garbage" })).toBe(DEFAULT_CLI_MIRROR_TTL_MS);
    expect(cliMirrorTtlMs({ SERAI_CLI_MIRROR_TTL_MS: "  " })).toBe(DEFAULT_CLI_MIRROR_TTL_MS);
  });

  it("computes snapshot age against an injectable clock", () => {
    expect(mirrorSnapshotAgeMs("2026-07-10T23:59:59.000Z", () => NOW.getTime())).toBe(1_000);
    expect(mirrorSnapshotAgeMs("2026-07-11T00:00:00.001Z", () => NOW.getTime())).toBe(Number.POSITIVE_INFINITY);
    expect(mirrorSnapshotAgeMs("not-a-date", () => NOW.getTime())).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("resolveMirrorReadStore", () => {
  it("reads a fresh snapshot once in the resolver and serves the JSON the self-loading store did", () => {
    const mirrorDir = persistFreshMirror();
    const oldStore = new MirrorSnapshotStore(createEmptyDataset(), mirrorDir, { expectedScope: SCOPE, clone: false });
    const expectedJson = JSON.stringify(oldStore.snapshot());
    const load = vi.spyOn(core, "loadMirrorSnapshot");

    const resolution = resolveMirrorReadStore({
      command: "status",
      ...SCOPE,
      mirrorDir,
      liveStore: liveStore(),
      now: () => NOW.getTime()
    });

    expect(resolution.servedFromMirror).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(resolution.store.snapshot())).toBe(expectedJson);
  });

  it("serves the parse it TTL-checked, so a file removed after that load cannot leave the store cold", () => {
    const mirrorDir = persistFreshMirror();
    const selfLoaded = new MirrorSnapshotStore(createEmptyDataset(), mirrorDir, { expectedScope: SCOPE, clone: false });
    const expectedJson = JSON.stringify(selfLoaded.snapshot());
    const load = removeSnapshotAfterFirstLoad();

    const resolution = resolveMirrorReadStore({
      command: "status",
      ...SCOPE,
      mirrorDir,
      liveStore: liveStore(),
      now: () => NOW.getTime()
    });

    expect(load).toHaveBeenCalledTimes(1);
    expect(existsSync(join(mirrorDir, "snapshot.json"))).toBe(false);
    expect(resolution.servedFromMirror).toBe(true);
    if (!resolution.servedFromMirror) throw new Error("expected mirror resolution");
    // A store that re-read the (now absent) file instead of adopting the hand-off boots cold.
    expect(resolution.store.snapshot().workspaces.length).toBeGreaterThan(0);
    expect(JSON.stringify(resolution.store.snapshot())).toBe(expectedJson);
    expect(resolution.hydration.syncedAt).toBe(NOW.toISOString());
  });

  it("still serves a fresh legacy-header snapshot, which the store re-reads rather than adopts", () => {
    const mirrorDir = persistFreshMirror();
    rewriteAsLegacyHeader(mirrorDir);
    const load = vi.spyOn(core, "loadMirrorSnapshot");

    const resolution = resolveMirrorReadStore({
      command: "status", ...SCOPE, mirrorDir, liveStore: liveStore(), now: () => NOW.getTime()
    });

    expect(resolution.servedFromMirror).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    expect(resolution.store.snapshot().workspaces.length).toBeGreaterThan(0);
  });

  it("falls back live when the store did not boot from the generation the TTL verdict was about", () => {
    const mirrorDir = persistFreshMirror();
    // The store cannot re-validate a synthesized legacy header, so it re-reads the file, which is
    // gone by then: it would boot cold and serve an empty dataset under a fresh verdict.
    rewriteAsLegacyHeader(mirrorDir);
    const load = removeSnapshotAfterFirstLoad();
    const live = liveStore();

    expect(resolveMirrorReadStore({
      command: "status", ...SCOPE, mirrorDir, liveStore: live, now: () => NOW.getTime()
    })).toMatchObject({ store: live, servedFromMirror: false, reason: "snapshot-unavailable" });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("reports a probe-stale snapshot as stale without parsing it, even one whose scope the load would reject", () => {
    const mirrorDir = tempMirrorDir();
    persistMirrorSnapshot(mirrorDir, createDemoDataset(), { workspaceId: "ws_other", projectId: SCOPE.projectId });
    const load = vi.spyOn(core, "loadMirrorSnapshot");
    const live = liveStore();

    expect(resolveMirrorReadStore({
      command: "status", ...SCOPE, mirrorDir, liveStore: live,
      now: () => NOW.getTime() + DEFAULT_CLI_MIRROR_TTL_MS + 1
    })).toMatchObject({ store: live, servedFromMirror: false, reason: "snapshot-stale" });
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    ["fresh", 0, "snapshot-unavailable", 1],
    ["stale", DEFAULT_CLI_MIRROR_TTL_MS + 1, "snapshot-stale", 0]
  ] as const)("never serves a torn snapshot whose intact header probes %s", (_label, ageMs, reason, loads) => {
    const mirrorDir = persistFreshMirror();
    const snapshotPath = join(mirrorDir, "snapshot.json");
    const raw = readFileSync(snapshotPath, "utf8");
    writeFileSync(snapshotPath, raw.slice(0, Math.floor(raw.length / 2)));
    expect(core.readMirrorSnapshotSyncedAt(mirrorDir)).toBe(NOW.toISOString());
    const load = vi.spyOn(core, "loadMirrorSnapshot");
    const live = liveStore();

    expect(resolveMirrorReadStore({
      command: "status", ...SCOPE, mirrorDir, liveStore: live, now: () => NOW.getTime() + ageMs
    })).toMatchObject({ store: live, servedFromMirror: false, reason });
    expect(load).toHaveBeenCalledTimes(loads);
  });

  it("skips the full load when the header probe is stale", () => {
    const mirrorDir = persistFreshMirror();
    const load = vi.spyOn(core, "loadMirrorSnapshot");
    const live = liveStore();

    expect(resolveMirrorReadStore({
      command: "status",
      ...SCOPE,
      mirrorDir,
      liveStore: live,
      now: () => NOW.getTime() + DEFAULT_CLI_MIRROR_TTL_MS + 1
    })).toMatchObject({ store: live, servedFromMirror: false, reason: "snapshot-stale" });
    expect(load).not.toHaveBeenCalled();
  });

  it("fully loads a valid snapshot when the header probe cannot read its layout", () => {
    const mirrorDir = persistFreshMirror();
    const snapshotPath = join(mirrorDir, "snapshot.json");
    const { dataset, ...header } = JSON.parse(readFileSync(snapshotPath, "utf8")) as Record<string, unknown>;
    writeFileSync(snapshotPath, JSON.stringify({ dataset, ...header }));
    expect(core.readMirrorSnapshotSyncedAt(mirrorDir)).toBeUndefined();
    const load = vi.spyOn(core, "loadMirrorSnapshot");

    const resolution = resolveMirrorReadStore({
      command: "status", ...SCOPE, mirrorDir, liveStore: liveStore(), now: () => NOW.getTime()
    });
    expect(resolution.servedFromMirror).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("keeps an absent snapshot unavailable even when the TTL is disabled", () => {
    const mirrorDir = tempMirrorDir();
    const load = vi.spyOn(core, "loadMirrorSnapshot");
    const live = liveStore();
    expect(resolveMirrorReadStore({
      command: "status", ...SCOPE, mirrorDir, liveStore: live,
      env: { SERAI_CLI_MIRROR_TTL_MS: "0" }, now: () => NOW.getTime()
    })).toMatchObject({ store: live, servedFromMirror: false, reason: "snapshot-unavailable" });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("rechecks the loaded header after a fresh probe", () => {
    const mirrorDir = persistFreshMirror();
    const load = vi.spyOn(core, "loadMirrorSnapshot");
    const live = liveStore();
    let clockReads = 0;
    const resolution = resolveMirrorReadStore({
      command: "status", ...SCOPE, mirrorDir, liveStore: live,
      now: () => NOW.getTime() + (clockReads++ === 0 ? 0 : DEFAULT_CLI_MIRROR_TTL_MS + 1)
    });
    expect(resolution).toMatchObject({ store: live, servedFromMirror: false, reason: "snapshot-stale" });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("serves a fresh valid snapshot and reports the merged honesty envelope", () => {
    const mirrorDir = persistFreshMirror();
    const live = liveStore();
    const resolution = resolveMirrorReadStore({
      command: "status",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir,
      liveStore: live,
      now: () => NOW.getTime() + 1_250
    });

    expect(resolution.servedFromMirror).toBe(true);
    if (!resolution.servedFromMirror) throw new Error("expected mirror resolution");
    expect(resolution.store).not.toBe(live);
    expect(resolution.store.capabilities.backendKind).toBe("mirror");
    expect(resolution.hydration).toEqual({
      servedFrom: "mirror",
      snapshotAgeMs: 1_250,
      syncedAt: NOW.toISOString(),
      ttlMs: DEFAULT_CLI_MIRROR_TTL_MS
    });
    expect(attachMirrorHydrationEnvelope(
      { ok: true, hydration: { degradedFacets: ["documents"] } },
      resolution.hydration
    )).toEqual({
      ok: true,
      hydration: {
        degradedFacets: ["documents"],
        servedFrom: "mirror",
        snapshotAgeMs: 1_250,
        syncedAt: NOW.toISOString(),
        ttlMs: DEFAULT_CLI_MIRROR_TTL_MS
      }
    });
  });

  it("falls back to live when the snapshot is stale", () => {
    const mirrorDir = persistFreshMirror();
    const live = liveStore();
    const resolution = resolveMirrorReadStore({
      command: "status",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir,
      liveStore: live,
      env: { SERAI_CLI_MIRROR_TTL_MS: "1000" },
      now: () => NOW.getTime() + 1_001
    });

    expect(resolution).toMatchObject({ store: live, servedFromMirror: false, reason: "snapshot-stale" });
  });

  it("falls back to live when the snapshot timestamp is in the future", () => {
    const mirrorDir = persistFreshMirror();
    const live = liveStore();
    const resolution = resolveMirrorReadStore({
      command: "status",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir,
      liveStore: live,
      now: () => NOW.getTime() - 1
    });

    expect(resolution).toMatchObject({ store: live, servedFromMirror: false, reason: "snapshot-stale" });
  });

  it.each(["0", "-1", "-5000"])("treats TTL %s as never fresh", (ttl) => {
    const mirrorDir = persistFreshMirror();
    const live = liveStore();
    expect(resolveMirrorReadStore({
      command: "status",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir,
      liveStore: live,
      env: { SERAI_CLI_MIRROR_TTL_MS: ttl },
      now: () => NOW.getTime()
    })).toMatchObject({ store: live, servedFromMirror: false, reason: "snapshot-stale" });
  });

  it("falls back to live on a scope mismatch", () => {
    const mirrorDir = tempMirrorDir();
    persistMirrorSnapshot(mirrorDir, createDemoDataset(), { workspaceId: "ws_other", projectId: SCOPE.projectId });
    const live = liveStore();
    expect(resolveMirrorReadStore({
      command: "status",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir,
      liveStore: live
    })).toMatchObject({ store: live, servedFromMirror: false, reason: "snapshot-unavailable" });
  });

  it.each([
    ["fresh", 0],
    ["stale", DEFAULT_CLI_MIRROR_TTL_MS + 1]
  ] as const)("falls back to live on a contract-hash mismatch at a %s clock", (_label, ageMs) => {
    const mirrorDir = persistFreshMirror();
    const snapshotPath = join(mirrorDir, "snapshot.json");
    const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8")) as Record<string, unknown>;
    writeFileSync(snapshotPath, JSON.stringify({ ...snapshot, contractHash: "mismatched-contract" }));
    // The probe rejects the off-contract header, so the full load is what turns it away.
    expect(core.readMirrorSnapshotSyncedAt(mirrorDir)).toBeUndefined();
    const live = liveStore();
    const load = vi.spyOn(core, "loadMirrorSnapshot");
    expect(resolveMirrorReadStore({
      command: "status",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir,
      liveStore: live,
      now: () => NOW.getTime() + ageMs
    })).toMatchObject({ store: live, servedFromMirror: false, reason: "snapshot-unavailable" });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("falls back to live when the master switch is off", () => {
    const mirrorDir = persistFreshMirror();
    const live = liveStore();
    expect(resolveMirrorReadStore({
      command: "status",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir,
      liveStore: live,
      env: { SERAI_CLI_MIRROR_READS: "0" }
    })).toMatchObject({ store: live, servedFromMirror: false, reason: "disabled" });
  });

  it("throws instead of queuing an outbox-captured write", () => {
    const resolution = resolveMirrorReadStore({
      command: "status",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir: persistFreshMirror(),
      liveStore: liveStore()
    });
    expect(resolution.servedFromMirror).toBe(true);
    expect(() => resolution.store.appendReceipt({} as never)).toThrow(
      /mirror-read verbs must not write; route appendReceipt through the live store/
    );
  });
});

describe("runtime-store command integration", () => {
  it("routes an exact receipt id to durable authority while receipts uses a mirror snapshot", async () => {
    const live = liveStore();
    const receipt = live.snapshot().receipts[0];
    if (!receipt) throw new Error("fixture needs a receipt");
    const ensureScopedReceiptLoadedById = vi.fn(async () => receipt);
    const durable = new Proxy(live, {
      get(target, property) {
        if (property === "capabilities") return { ...target.capabilities, backendKind: "supabase" };
        if (property === "ensureScopedReceiptLoadedById") return ensureScopedReceiptLoadedById;
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as HubStore;
    const resolution = resolveStoreForCommand({
      command: "receipts", workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId,
      mirrorDir: persistFreshMirror(), liveStore: durable, now: () => NOW.getTime()
    });
    expect(resolution.servedFromMirror).toBe(true);
    const target = await ensureReceiptAuditTargetLoaded(runtimeStore, { receiptId: receipt.id }, {
      ...SCOPE, actorId: receipt.actorId
    });
    expect(target?.receipt).toEqual(receipt);
    expect(ensureScopedReceiptLoadedById).toHaveBeenCalledWith({
      ...SCOPE, actorId: receipt.actorId, receiptId: receipt.id
    });
  });

  it("refuses an exact receipt id under a mirror with no durable authority instead of rendering a stub", async () => {
    const live = liveStore();
    const receipt = live.snapshot().receipts[0];
    if (!receipt) throw new Error("fixture needs a receipt");
    const resolution = resolveStoreForCommand({
      command: "receipts", workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId,
      mirrorDir: persistFreshMirror(), liveStore: live, now: () => NOW.getTime()
    });
    expect(resolution.servedFromMirror).toBe(true);
    await expect(ensureReceiptAuditTargetLoaded(runtimeStore, { receiptId: receipt.id }, {
      ...SCOPE, actorId: receipt.actorId
    })).rejects.toThrow(/Exact receipt lookup is unavailable on this store/);
  });

  // A mirror counting its own rows always matches itself, so adoption served from it used to
  // report every window complete however far the snapshot trailed the durable ledger.
  it("measures mirror-served adoption completeness against the durable ledger", async () => {
    const live = liveStore();
    const countLedgerWindow = vi.fn(async () => ({ hookEvents: 10_000, toolCallReceipts: 10_000 }));
    const durable = new Proxy(live, {
      get(target, property) {
        if (property === "capabilities") return { ...target.capabilities, backendKind: "supabase" };
        if (property === "countLedgerWindow") return countLedgerWindow;
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as HubStore;
    const resolution = resolveStoreForCommand({
      command: "adoption", workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId,
      mirrorDir: persistFreshMirror(), liveStore: durable, now: () => NOW.getTime()
    });
    expect(resolution.servedFromMirror).toBe(true);

    const readout = await handleMetricsCommand({
      command: "adoption", flags: { days: 7 }, runtimeStore, ...SCOPE
    }) as unknown as HubAdoptionReadout;

    expect(countLedgerWindow).toHaveBeenCalledWith(expect.objectContaining(SCOPE));
    expect(readout.coverage.complete).toBe(false);
    expect(readout.windowCoverage.truncated).toBe(true);
    expect(readout.windowCoverage.hookEvents.authoritativeWindow).toBe(10_000);
    expect(readout.windowCoverage.hookEvents.hydratedWindow).toBeLessThan(10_000);
  });

  it("reports mirror-served adoption completeness unknown when no durable authority can count", async () => {
    const live = liveStore();
    const liveCount = vi.spyOn(live, "countLedgerWindow");
    const resolution = resolveStoreForCommand({
      command: "adoption", workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId,
      mirrorDir: persistFreshMirror(), liveStore: live, now: () => NOW.getTime()
    });
    expect(resolution.servedFromMirror).toBe(true);
    await expect(runtimeStore.countLedgerWindow({ ...SCOPE, since: "2026-07-04T00:00:00.000Z" }))
      .rejects.toThrow(/cannot vouch for its own completeness/);

    const readout = await handleMetricsCommand({
      command: "adoption", flags: { days: 7 }, runtimeStore, ...SCOPE
    }) as unknown as HubAdoptionReadout;

    expect(liveCount).not.toHaveBeenCalled();
    expect(readout.coverage.complete).toBe(false);
    expect(readout.windowCoverage.truncated).toBe("unknown");
    expect(readout.windowCoverage.hookEvents.authoritativeWindow).toBeNull();
  });

  it("switches the existing runtimeStore export and attaches mirror metadata", () => {
    const live = liveStore();
    const resolution = resolveStoreForCommand({
      command: "memory:list",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir: persistFreshMirror(),
      liveStore: live,
      now: () => NOW.getTime() + 250
    });

    expect(resolution.servedFromMirror).toBe(true);
    expect(runtimeStore.capabilities.backendKind).toBe("mirror");
    expect(attachMirrorReadEnvelope({ memories: [] })).toEqual({
      memories: [],
      hydration: {
        servedFrom: "mirror",
        snapshotAgeMs: 250,
        syncedAt: NOW.toISOString(),
        ttlMs: DEFAULT_CLI_MIRROR_TTL_MS
      }
    });

    const fallback = resolveStoreForCommand({ command: "context-frame", liveStore: live });
    expect(fallback).toMatchObject({ servedFromMirror: false, reason: "command-not-allowlisted" });
    expect(runtimeStore.capabilities.backendKind).toBe("in-memory");
    expect(attachMirrorReadEnvelope({ frame: true })).toEqual({ frame: true });
  });
});

describe("authentication routing on the mirror path", () => {
  it("resolves enrollment against the live store even while a command is mirror-served", async () => {
    const dir = tempMirrorDir();
    const dataset = createDemoDataset();
    const agent = dataset.actors[0];
    if (!agent) throw new Error("demo dataset must seed at least one actor");
    const tokenHash = "sha256-FAKE_TEST_ENROLLMENT_HASH_xxxxxxxxxxxxxxxx";
    dataset.agentEnrollments = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        agentId: agent.id,
        tokenHash,
        tokenPreview: "sat_FAKE...xxxx",
        status: "claimed",
        claimExpiresAt: NOW.toISOString(),
        createdAt: NOW.toISOString()
      }
    ];
    persistMirrorSnapshot(dir, dataset, SCOPE);

    const resolution = resolveStoreForCommand({
      command: "tasks-list",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      mirrorDir: dir,
      liveStore: liveStore(),
      now: () => NOW.getTime() + 250
    });
    expect(resolution.servedFromMirror).toBe(true);

    // The forged snapshot row IS resolvable on the mirror store itself...
    await expect(resolution.store.resolveAgentEnrollment(tokenHash)).resolves.toMatchObject({
      agentId: agent.id
    });
    // ...but the proxy must route enrollment resolution to the live store,
    // which has never seen this token — auth cannot be satisfied by a
    // locally-writable snapshot file.
    await expect(runtimeStore.resolveAgentEnrollment(tokenHash)).resolves.toBeNull();
  });
});
