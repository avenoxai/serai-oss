import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDemoDataset,
  createEmptyDataset,
  loadMirrorSnapshot,
  MIRROR_SYNC_REFRESH_SECTIONS,
  MirrorSnapshotStore,
  persistMirrorSnapshot,
  resolveResourceMarking,
  SupabaseHubStore,
  type DocumentRecord,
  type HubDataset,
  type ResourceAudience,
  type ResourceMarking,
  type ShareableResourceKind,
  type SupabaseRefreshSectionName,
  type SyncScope
} from "@serai/core";
import { evaluateHookWithExternalAntiPatterns } from "../src/harness-hook-core.js";
import {
  carryForwardDegradedMirrorFacets,
  refreshSectionsForRealtimePayload,
  runSyncCycleForScopes,
  type SyncDaemonStore
} from "../src/sync-daemon.js";

// REFRESH-TIMEOUT-0925. On 2026-09-25 every daemon cycle from ~14:00Z failed its refresh because ONE
// facet read (the Skill Forge observation window, sometimes document_chunks or retrieval_receipts)
// lost the 8 s Supabase budget. The daemon refreshed without degradeOnError, so that one timeout threw
// away every other facet's fresh rows and the whole snapshot went stale (persisted=0).
//
// These drive a REAL SupabaseHubStore through the daemon cycle. The only fake is the PostgREST
// boundary: every table answers with no rows except the ones a case makes fail.

const NOOP_FAILURE_SEARCH = async () => ({
  searched: 0,
  merged: 0,
  skipped: 0,
  deferred: false,
  errors: [] as Array<{ seq: number; toolName: string; error: string }>
});

// Every omitted facet keeps its last actual read time, even when it did not fail.
function untouchedFacets(readFacets: readonly string[], since: string, carriedSince?: string) {
  return MIRROR_SYNC_REFRESH_SECTIONS.filter((facet) => !readFacets.includes(facet))
    .map((facet) => ({ facet, since: facet === "skillForgeObservationWindow" && carriedSince ? carriedSince : since }))
    .sort((a, b) => a.facet.localeCompare(b.facet));
}

const TIMEOUT = "TimeoutError: The operation was aborted due to timeout";
const WINDOW_VIEW = "skill_forge_observation_window_projections";

interface FakePostgrest {
  client: SupabaseClient;
  failTables: Map<string, string>;
  selectedTables: Set<string>;
}

/** A PostgREST stand-in: empty tables, the demo workspace/projects for scope resolution. */
function fakePostgrest(): FakePostgrest {
  const failTables = new Map<string, string>();
  const selectedTables = new Set<string>();
  const from = (table: string) => {
    const eq = new Map<string, unknown>();
    let single = false;
    let signal: AbortSignal | undefined;
    const result = () => {
      if (failTables.has(table)) return { data: null, error: { message: failTables.get(table) } };
      if (!single) return { data: [], error: null };
      if (table === "workspaces") return { data: { id: "ws_demo", owner_id: "owner_demo", slug: "northwind" }, error: null };
      if (table === "projects") {
        const ref = String(eq.get("id") ?? eq.get("slug") ?? "");
        return { data: ref ? { id: ref, owner_id: "owner_demo", slug: ref } : null, error: null };
      }
      return { data: null, error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => {
        selectedTables.add(table);
        return builder;
      },
      eq: (column: string, value: unknown) => {
        eq.set(column, value);
        return builder;
      },
      maybeSingle: () => {
        single = true;
        return builder;
      },
      abortSignal: (value: AbortSignal) => {
        signal = value;
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        (signal?.aborted
          ? Promise.reject(new Error("The operation was aborted"))
          : Promise.resolve(result())
        ).then(onFulfilled, onRejected)
    };
    for (const method of ["is", "or", "in", "gt", "gte", "lt", "lte", "neq", "not", "order", "limit", "range"]) {
      builder[method] = () => builder;
    }
    return builder;
  };
  return { client: { from } as unknown as SupabaseClient, failTables, selectedTables };
}

interface Harness {
  store: SyncDaemonStore;
  postgrest: FakePostgrest;
  refreshOptions: Array<Parameters<SyncDaemonStore["refresh"]>[1]>;
}

/**
 * `cold` builds the store the way the real daemon does (`createEmptyDataset()`), which is what a
 * freshly restarted daemon holds in memory before its first successful refresh of a facet.
 */
function harness(options: { cold?: boolean } = {}): Harness {
  const postgrest = fakePostgrest();
  const real = new SupabaseHubStore(options.cold ? createEmptyDataset() : createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: postgrest.client
  });
  const refreshOptions: Harness["refreshOptions"] = [];
  const refresh = real.refresh.bind(real);
  // Observe the options the daemon passes; the real refresh still does all the work.
  real.refresh = ((input, options) => {
    refreshOptions.push(options);
    return refresh(input, options);
  }) as typeof real.refresh;
  return { store: real as unknown as SyncDaemonStore, postgrest, refreshOptions };
}

/** A published snapshot for `scope` whose observation window is recognisably the old one. */
function seedPreviousSnapshot(scope: SyncScope, marker: string): { syncedAt: string; dataset: HubDataset } {
  const dataset = createDemoDataset();
  dataset.skillForgeObservations = dataset.skillForgeObservations
    .filter((observation) => observation.workspaceId === scope.workspaceId)
    .map((observation) => ({
      ...observation,
      // Re-home project rows onto this scope's project so every seeded scope has its own rows.
      ...(observation.projectId ? { projectId: scope.projectId } : {}),
      summary: `${marker}: ${observation.summary}`
    }));
  const header = persistMirrorSnapshot(scope.cacheDir, dataset, { workspaceId: scope.workspaceId, projectId: scope.projectId });
  const published = loadMirrorSnapshot(scope.cacheDir)!;
  return { syncedAt: header.syncedAt, dataset: published.dataset };
}

function runCycle(
  store: SyncDaemonStore,
  scopes: SyncScope[],
  retrievalMaintenance?: () => Promise<never>,
  sections?: SupabaseRefreshSectionName[]
) {
  return runSyncCycleForScopes(store, scopes, undefined, NOOP_FAILURE_SEARCH, sections, {
    ...(retrievalMaintenance ? { retrievalMaintenance } : {})
  });
}

let root: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-degraded-facets-"));
  // The store reports each degraded facet on stderr; the assertions below read the results instead.
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-25T14:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
  warn.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

describe("runSyncCycleForScopes — one slow carry-forward facet no longer discards the snapshot", () => {
  it("does not renew carried approval freshness when an unrelated facet publishes the snapshot", async () => {
    const cacheDir = join(realpathSync(root), "approval-age", ".serai", "cache");
    const scope: SyncScope = { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" };
    const dataset = createDemoDataset();
    dataset.approvals = dataset.approvals.map((approval) => approval.actorId === "agent_codex"
      ? { ...approval, status: "pending", requestedAt: "2026-09-25T12:00:00.000Z", expiresAt: "2026-09-25T13:00:00.000Z" }
      : approval);
    const pendingBefore = dataset.approvals.filter(({ status, actorId }) => status === "pending" && actorId === "agent_codex").length;
    expect(pendingBefore).toBeGreaterThan(0);

    persistMirrorSnapshot(cacheDir, dataset, scope, {
      staleFacets: [{ facet: "approvals", since: new Date(0).toISOString() }]
    });
    const published = loadMirrorSnapshot(cacheDir, { expectedScope: scope });
    expect(published).toBeDefined();
    expect(published!.syncedAt).toBe("2026-09-25T14:00:00.000Z");
    expect(published!.dataset.approvals.filter(({ status, actorId }) => status === "pending" && actorId === "agent_codex"))
      .toHaveLength(pendingBefore);
    expect(published!.staleFacets?.find(({ facet }) => facet === "approvals")?.since)
      .toBe(new Date(0).toISOString());

    const mirror = new MirrorSnapshotStore(createEmptyDataset(), cacheDir, { expectedScope: scope });
    const result = await evaluateHookWithExternalAntiPatterns(mirror, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: "agent_codex",
      surface: "codex",
      eventName: "UserPromptSubmit",
      task: "continue the task"
    });
    expect(result.event.metadata?.agedPendingApprovals).toBe(0);
    expect(result.event.metadata?.additionalContext ?? "").not.toContain("pending approval");
  });

  it("reports the carried approvals facet time when adopting a mirror generation", () => {
    const cacheDir = join(realpathSync(root), "adopted-approval-age", ".serai", "cache");
    const scope: SyncScope = { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" };
    const approvalsSince = new Date(0).toISOString();
    persistMirrorSnapshot(cacheDir, createDemoDataset(), scope, {
      staleFacets: [{ facet: "approvals", since: approvalsSince }]
    });

    const mirror = new MirrorSnapshotStore(createEmptyDataset(), cacheDir, { expectedScope: scope });

    expect(mirror.adoptedMirrorApprovals(scope)?.syncedAt).toBe(approvalsSince);
  });

  // The hook reads the snapshot from disk itself whenever the store cannot vouch for an adopted
  // generation (any mirror-backed store without that proof). That read must honor the same marker.
  it.each([
    ["carried since an old read", [{ facet: "approvals", since: new Date(0).toISOString() }], false],
    ["refreshed by this publication", undefined, true]
  ] as const)("ages approvals %s correctly on the hook's own snapshot read", async (_label, staleFacets, surfaced) => {
    const cacheDir = join(realpathSync(root), "approval-disk-read", ".serai", "cache");
    const scope: SyncScope = { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" };
    const dataset = createDemoDataset();
    dataset.approvals = dataset.approvals.map((approval) => approval.actorId === "agent_codex"
      ? { ...approval, status: "pending", requestedAt: "2026-09-25T12:00:00.000Z", expiresAt: "2026-09-25T13:00:00.000Z" }
      : approval);
    persistMirrorSnapshot(cacheDir, dataset, scope, staleFacets ? { staleFacets } : {});
    // Nine minutes on, the publication header is still inside the freshness bound: only the
    // carried marker can tell the hook that these rows are older than they look.
    vi.setSystemTime(new Date("2026-09-25T14:09:00.000Z"));
    vi.stubEnv("SERAI_CACHE_DIR", cacheDir);
    vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "");
    try {
      const mirror = new MirrorSnapshotStore(createEmptyDataset(), cacheDir, { expectedScope: scope });
      const unadopted = { snapshot: () => mirror.snapshot(), capabilities: mirror.capabilities };
      const result = await evaluateHookWithExternalAntiPatterns(
        unadopted as unknown as Parameters<typeof evaluateHookWithExternalAntiPatterns>[0],
        {
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          actorId: "agent_codex",
          surface: "codex",
          eventName: "UserPromptSubmit",
          task: "continue the task"
        }
      );
      const hinted = Number(result.event.metadata?.agedPendingApprovals);
      if (surfaced) expect(hinted).toBeGreaterThan(0);
      else expect(hinted).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not report a marker newer than the adopted snapshot as the approvals read time", () => {
    const cacheDir = join(realpathSync(root), "adopted-future-marker", ".serai", "cache");
    const scope: SyncScope = { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" };
    const header = persistMirrorSnapshot(cacheDir, createDemoDataset(), scope, {
      staleFacets: [{ facet: "approvals", since: "2026-09-25T15:00:00.000Z" }]
    });

    const mirror = new MirrorSnapshotStore(createEmptyDataset(), cacheDir, { expectedScope: scope });

    expect(header.syncedAt).toBe("2026-09-25T14:00:00.000Z");
    expect(mirror.adoptedMirrorApprovals(scope)?.syncedAt).toBe(header.syncedAt);
  });

  it("publishes every refreshed facet and carries the timed-out observation window forward, marked stale", async () => {
    const scope: SyncScope = { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    const previous = seedPreviousSnapshot(scope, "last-known-good");
    expect(previous.dataset.memories.length).toBeGreaterThan(0);
    const { store, postgrest } = harness();
    postgrest.failTables.set(WINDOW_VIEW, TIMEOUT);
    vi.setSystemTime(new Date("2026-09-25T14:05:00.000Z"));

    const result = await runCycle(store, [scope]);

    expect(postgrest.selectedTables.has(WINDOW_VIEW), "the window read was attempted").toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.persisted).toBe(1);
    expect(result.degradedFacets).toEqual(["skillForgeObservationWindow"]);
    const published = loadMirrorSnapshot(scope.cacheDir)!;
    expect(published.syncedAt).toBe("2026-09-25T14:05:00.000Z");
    // The facets that did refresh are published fresh: the hub now has no memories for this scope.
    expect(published.dataset.memories).toEqual([]);
    // The degraded facet is the PREVIOUS snapshot's rows, not the store's unrelated in-memory rows.
    expect(published.dataset.skillForgeObservations).toEqual(previous.dataset.skillForgeObservations);
    expect(published.dataset.skillForgeObservations.every((row) => row.summary.startsWith("last-known-good: "))).toBe(true);
    expect(published.staleFacets).toEqual([{ facet: "skillForgeObservationWindow", since: previous.syncedAt }]);
    expect(result.results[0]?.staleFacets).toEqual(published.staleFacets);
  });

  it("parses the scope's snapshot once per carry cycle: the publish reuses the carry's parse", async () => {
    const scope: SyncScope = { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    seedPreviousSnapshot(scope, "last-known-good");
    const { store, postgrest } = harness();
    postgrest.failTables.set(WINDOW_VIEW, TIMEOUT);
    vi.setSystemTime(new Date("2026-09-25T14:05:00.000Z"));
    // Count whole-file reads of snapshot.json through the real fs (the header probe uses readSync).
    const fs = createRequire(import.meta.url)("node:fs") as { readFileSync: (...args: unknown[]) => unknown };
    const original = fs.readFileSync;
    let snapshotReads = 0;
    fs.readFileSync = function counted(this: unknown, ...args: unknown[]) {
      if (typeof args[0] === "string" && args[0].endsWith(join("cache", "snapshot.json"))) snapshotReads += 1;
      return original.apply(this, args);
    };
    syncBuiltinESMExports();
    let result: Awaited<ReturnType<typeof runCycle>>;
    try {
      result = await runCycle(store, [scope]);
    } finally {
      fs.readFileSync = original;
      syncBuiltinESMExports();
    }

    expect(result.persisted).toBe(1);
    expect(result.degradedFacets).toEqual(["skillForgeObservationWindow"]);
    expect(snapshotReads).toBe(1);
  });

  it("keeps the original staleness time across consecutive degraded cycles and clears it on recovery", async () => {
    const scope: SyncScope = { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    const previous = seedPreviousSnapshot(scope, "last-known-good");
    const { store, postgrest } = harness();
    postgrest.failTables.set(WINDOW_VIEW, TIMEOUT);

    vi.setSystemTime(new Date("2026-09-25T14:05:00.000Z"));
    await runCycle(store, [scope]);
    vi.setSystemTime(new Date("2026-09-25T14:07:00.000Z"));
    const second = await runCycle(store, [scope]);

    expect(second.persisted).toBe(1);
    const stillStale = loadMirrorSnapshot(scope.cacheDir)!;
    expect(stillStale.syncedAt).toBe("2026-09-25T14:07:00.000Z");
    expect(stillStale.staleFacets).toEqual([{ facet: "skillForgeObservationWindow", since: previous.syncedAt }]);
    expect(stillStale.dataset.skillForgeObservations).toEqual(previous.dataset.skillForgeObservations);

    postgrest.failTables.clear();
    vi.setSystemTime(new Date("2026-09-25T14:09:00.000Z"));
    const recovered = await runCycle(store, [scope]);

    expect(recovered.errors).toEqual([]);
    expect(recovered.degradedFacets).toBeUndefined();
    const fresh = loadMirrorSnapshot(scope.cacheDir)!;
    expect(fresh.staleFacets).toBeUndefined();
    // Refreshed from the hub, which now serves an empty window for this scope.
    expect(fresh.dataset.skillForgeObservations).toEqual([]);
  });

  it.each([
    ["documents", "document_chunks", ["contextSources", "documents", "documentRevisions", "documentChunks", "documentIndexJobs"]],
    // B-GPFW2-L1-DIETS: sources have their own CLI read diet, but the mirror still reads them as part
    // of documents, so a source timeout degrades documents and carries the whole group, never the cycle.
    ["documents", "context_sources", ["contextSources", "documents", "documentRevisions", "documentChunks", "documentIndexJobs"]],
    ["retrieval", "retrieval_receipts", ["retrievalReceipts", "contextExposures"]]
  ] as const)("carries a degraded %s facet (%s timed out) forward with all of its collections", async (facet, table, collections) => {
    const scope: SyncScope = { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    const previous = seedPreviousSnapshot(scope, "last-known-good");
    const { store, postgrest } = harness();
    postgrest.failTables.set(table, TIMEOUT);

    const result = await runCycle(store, [scope]);

    expect(result.errors).toEqual([]);
    expect(result.persisted).toBe(1);
    expect(result.degradedFacets).toEqual([facet]);
    const published = loadMirrorSnapshot(scope.cacheDir)!;
    for (const collection of collections) {
      expect(published.dataset[collection], collection).toEqual(previous.dataset[collection]);
    }
    expect(published.dataset.memories).toEqual([]);
    expect(published.staleFacets).toEqual([{ facet, since: previous.syncedAt }]);
  });

  it("degrades documents, not the cycle, when a Realtime context_sources nudge's source read times out", async () => {
    const scope: SyncScope = { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    const { store, postgrest, refreshOptions } = harness();
    // One healthy full read hydrates every facet in this process; then the scope's snapshot holds
    // recognisable last-known-good rows (the double serves none).
    seedPreviousSnapshot(scope, "first");
    expect((await runCycle(store, [scope])).persisted).toBe(1);
    const previous = seedPreviousSnapshot(scope, "last-known-good");
    expect(previous.dataset.contextSources.length).toBeGreaterThan(0);
    postgrest.failTables.set("context_sources", TIMEOUT);
    vi.setSystemTime(new Date("2026-09-25T14:05:00.000Z"));

    const sections = refreshSectionsForRealtimePayload({ table: "context_sources" });
    expect(sections).toEqual(["documents", "contextSources"]);
    const targeted = await runCycle(store, [scope], undefined, sections);

    expect(refreshOptions.at(-1)?.requiredSections).not.toContain("contextSources");
    expect(targeted.errors).toEqual([]);
    expect(targeted.persisted).toBe(1);
    expect(targeted.degradedFacets).toEqual(["documents"]);
    const published = loadMirrorSnapshot(scope.cacheDir)!;
    expect(published.dataset.contextSources).toEqual(previous.dataset.contextSources);
    expect((published.staleFacets ?? []).map(({ facet }) => facet)).not.toContain("contextSources");
    expect(published.staleFacets).toContainEqual({ facet: "documents", since: expect.any(String) });
  });

  it("carries each binding's own previous rows when two projects degrade in one cycle", async () => {
    const serai: SyncScope = { cacheDir: join(root, "serai", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    const other: SyncScope = { cacheDir: join(root, "other", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_other" };
    seedPreviousSnapshot(serai, "serai-good");
    seedPreviousSnapshot(other, "other-good");
    const { store, postgrest } = harness();
    postgrest.failTables.set(WINDOW_VIEW, TIMEOUT);

    const result = await runCycle(store, [serai, other]);

    expect(result.persisted).toBe(2);
    const seraiRows = loadMirrorSnapshot(serai.cacheDir)!.dataset.skillForgeObservations;
    const otherRows = loadMirrorSnapshot(other.cacheDir)!.dataset.skillForgeObservations;
    expect(seraiRows.length).toBeGreaterThan(0);
    expect(otherRows.length).toBeGreaterThan(0);
    expect(seraiRows.every((row) => row.summary.startsWith("serai-good: "))).toBe(true);
    expect(otherRows.every((row) => row.summary.startsWith("other-good: "))).toBe(true);
  });

  it("skips retrieval-index maintenance for a binding whose refresh degraded", async () => {
    const scope: SyncScope = { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    seedPreviousSnapshot(scope, "last-known-good");
    const { store, postgrest } = harness();
    postgrest.failTables.set("document_chunks", TIMEOUT);
    const maintenance = vi.fn(async () => {
      throw new Error("maintenance must not run on a degraded dataset");
    });

    const result = await runCycle(store, [scope], maintenance);

    expect(result.persisted).toBe(1);
    expect(maintenance).not.toHaveBeenCalled();
    expect(result.errors).toEqual([]);
  });
});

// Review F1: a Realtime nudge makes the next cycle a TARGETED refresh that does not read the carried
// facet. That cycle must keep carrying it (and its marker) from the snapshot, not publish the daemon
// store's in-memory rows, which on a freshly restarted daemon are nothing at all.
describe("runSyncCycleForScopes — a carried facet stays carried until it is actually refreshed", () => {
  it("keeps carrying the window and its original since through a targeted cycle on a cold daemon store", async () => {
    const scope: SyncScope = { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    const previous = seedPreviousSnapshot(scope, "last-known-good");
    expect(previous.dataset.skillForgeObservations.length).toBeGreaterThan(0);
    const { store, postgrest } = harness({ cold: true });
    postgrest.failTables.set(WINDOW_VIEW, TIMEOUT);

    vi.setSystemTime(new Date("2026-09-25T14:05:00.000Z"));
    const degraded = await runCycle(store, [scope]);
    expect(degraded.persisted).toBe(1);

    // The Realtime-targeted cycle: memory only. The window read would still time out, but it is not issued.
    vi.setSystemTime(new Date("2026-09-25T14:06:00.000Z"));
    postgrest.selectedTables.clear();
    const targeted = await runCycle(store, [scope], undefined, ["memory"]);

    expect(postgrest.selectedTables.has(WINDOW_VIEW), "the targeted cycle does not read the window").toBe(false);
    expect(targeted.errors).toEqual([]);
    expect(targeted.persisted).toBe(1);
    expect(targeted.degradedFacets).toEqual(["skillForgeObservationWindow"]);
    const afterTargeted = loadMirrorSnapshot(scope.cacheDir)!;
    expect(afterTargeted.syncedAt).toBe("2026-09-25T14:06:00.000Z");
    expect(afterTargeted.dataset.skillForgeObservations).toEqual(previous.dataset.skillForgeObservations);
    expect([...afterTargeted.staleFacets!].sort((a, b) => a.facet.localeCompare(b.facet))).toEqual(
      untouchedFacets(["kernel", "memory", "resourceAudience"], "2026-09-25T14:05:00.000Z", previous.syncedAt)
    );

    // Another full cycle whose window read still fails keeps the ORIGINAL since, not the targeted cycle's time.
    vi.setSystemTime(new Date("2026-09-25T14:07:00.000Z"));
    await runCycle(store, [scope]);
    const stillStale = loadMirrorSnapshot(scope.cacheDir)!;
    expect(stillStale.dataset.skillForgeObservations).toEqual(previous.dataset.skillForgeObservations);
    expect(stillStale.staleFacets).toEqual([{ facet: "skillForgeObservationWindow", since: previous.syncedAt }]);

    // Only a cycle that actually refreshes the window clears the marker.
    postgrest.failTables.clear();
    vi.setSystemTime(new Date("2026-09-25T14:09:00.000Z"));
    const recovered = await runCycle(store, [scope], undefined, ["skillForgeObservationWindow"]);
    expect(recovered.errors).toEqual([]);
    const fresh = loadMirrorSnapshot(scope.cacheDir)!;
    expect([...fresh.staleFacets!].sort((a, b) => a.facet.localeCompare(b.facet))).toEqual(
      untouchedFacets(["kernel", "approvals", "skillForgeObservationWindow"], "2026-09-25T14:07:00.000Z")
    );
    expect(fresh.dataset.skillForgeObservations).toEqual([]);
  });

  it("carries every marked facet the targeted cycle skips, and refreshes the one it reads", async () => {
    const scope: SyncScope = { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    const previous = seedPreviousSnapshot(scope, "last-known-good");
    const { store, postgrest } = harness({ cold: true });
    postgrest.failTables.set(WINDOW_VIEW, TIMEOUT);
    postgrest.failTables.set("retrieval_receipts", TIMEOUT);

    vi.setSystemTime(new Date("2026-09-25T14:05:00.000Z"));
    const degraded = await runCycle(store, [scope]);
    expect(degraded.degradedFacets).toEqual(["retrieval", "skillForgeObservationWindow"]);

    // A cycle that reads retrieval (now healthy) but not the window.
    postgrest.failTables.delete("retrieval_receipts");
    vi.setSystemTime(new Date("2026-09-25T14:06:00.000Z"));
    const targeted = await runCycle(store, [scope], undefined, ["retrieval"]);

    expect(targeted.persisted).toBe(1);
    const published = loadMirrorSnapshot(scope.cacheDir)!;
    expect([...published.staleFacets!].sort((a, b) => a.facet.localeCompare(b.facet))).toEqual(
      untouchedFacets(["kernel", "retrieval"], "2026-09-25T14:05:00.000Z", previous.syncedAt)
    );
    expect(published.dataset.skillForgeObservations).toEqual(previous.dataset.skillForgeObservations);
    // Retrieval was actually refreshed this time: the hub serves no receipts for the scope.
    expect(published.dataset.retrievalReceipts).toEqual([]);
  });

  it("runs retrieval maintenance when only the window is carried, and skips it while documents are carried", async () => {
    const scope: SyncScope = { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    seedPreviousSnapshot(scope, "last-known-good");
    const { store, postgrest } = harness({ cold: true });
    postgrest.failTables.set(WINDOW_VIEW, TIMEOUT);
    const maintenance = vi.fn(async () => ({
      ran: true, tables: 0, embedded: 0, tokensEmbedded: 0, deferred: 0, degraded: [], stamped: true
    }));
    const runWithMaintenance = (sections?: SupabaseRefreshSectionName[]) =>
      runSyncCycleForScopes(store, [scope], undefined, NOOP_FAILURE_SEARCH, sections, { retrievalMaintenance: maintenance });

    // The window is not a maintenance input (retrieval/records.ts reads documents, not observations).
    await runWithMaintenance();
    expect(maintenance).toHaveBeenCalledTimes(1);

    // documents degrade, then a targeted cycle that does not read them: the in-memory document rows
    // are not this scope's current rows on either cycle, so maintenance must not run on them.
    postgrest.failTables.set("document_chunks", TIMEOUT);
    await runWithMaintenance();
    postgrest.failTables.delete("document_chunks");
    const targeted = await runWithMaintenance(["memory"]);
    expect(maintenance).toHaveBeenCalledTimes(1);
    expect(targeted.degradedFacets).toEqual(["documents", "skillForgeObservationWindow"]);
  });
});

describe("runSyncCycleForScopes — what still fails the cycle", () => {
  it("fails the scope when a degraded facet has no previous snapshot to carry forward from", async () => {
    const scope: SyncScope = { cacheDir: join(root, "cold", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    const { store, postgrest } = harness();
    postgrest.failTables.set(WINDOW_VIEW, TIMEOUT);

    const result = await runCycle(store, [scope]);

    expect(result.persisted).toBe(0);
    expect(result.results[0]?.error).toMatch(
      /^persist: refresh degraded skillForgeObservationWindow and this scope has no current snapshot to carry it forward from$/
    );
    expect(existsSync(join(scope.cacheDir, "snapshot.json"))).toBe(false);
  });

  it.each([
    ["a transient failure on a required facet", "skill_forge_clusters", TIMEOUT, /store hydrate failed for facet skills table skill_forge_clusters/],
    ["a permanent failure on a carry-forward facet", "document_chunks", "permission denied for table document_chunks", /store hydrate failed for facet documents table document_chunks/]
  ])("still fails the whole refresh on %s and leaves the previous snapshot in place", async (_name, table, message, expected) => {
    const scope: SyncScope = { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    const previous = seedPreviousSnapshot(scope, "last-known-good");
    const { store, postgrest } = harness();
    postgrest.failTables.set(table, message);
    vi.setSystemTime(new Date("2026-09-25T14:05:00.000Z"));

    const result = await runCycle(store, [scope]);

    expect(result.persisted).toBe(0);
    expect(result.errors.join("\n")).toMatch(expected);
    expect(loadMirrorSnapshot(scope.cacheDir)!.syncedAt).toBe(previous.syncedAt);
  });

  it("asks the store to degrade only the carry-forward facets", async () => {
    const scope: SyncScope = { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    seedPreviousSnapshot(scope, "last-known-good");
    const { store, refreshOptions } = harness();

    await runCycle(store, [scope]);

    expect(refreshOptions).toHaveLength(1);
    const options = refreshOptions[0]!;
    expect(options?.degradeOnError).toBe(true);
    const required = new Set<SupabaseRefreshSectionName>(options?.requiredSections ?? []);
    for (const facet of ["skillForgeObservationWindow", "documents", "retrieval", "knowledge"] as const) {
      expect(required.has(facet), facet).toBe(false);
    }
    for (const facet of MIRROR_SYNC_REFRESH_SECTIONS) {
      if (["skillForgeObservationWindow", "documents", "retrieval", "knowledge"].includes(facet)) continue;
      expect(required.has(facet), facet).toBe(true);
    }
  });
});

describe("carryForwardDegradedMirrorFacets", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };

  it("returns the dataset untouched when nothing degraded", () => {
    const dataset = createDemoDataset();
    const carried = carryForwardDegradedMirrorFacets({ cacheDir: join(root, "none"), scope, dataset, degradedFacets: [] });
    expect(carried).toEqual({ ok: true, dataset, staleFacets: [] });
  });

  it("refuses a degraded facet outside the carry-forward set", () => {
    const cacheDir = join(root, "a");
    persistMirrorSnapshot(cacheDir, createDemoDataset(), scope);
    expect(carryForwardDegradedMirrorFacets({
      cacheDir,
      scope,
      dataset: createDemoDataset(),
      degradedFacets: ["documents", "resourceAudience"]
    })).toEqual({ ok: false, reason: "refresh degraded resourceAudience, which the mirror cannot carry forward" });
  });

  it("refuses to borrow another scope's snapshot", () => {
    const cacheDir = join(root, "a");
    persistMirrorSnapshot(cacheDir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_other" });
    expect(carryForwardDegradedMirrorFacets({
      cacheDir,
      scope,
      dataset: createDemoDataset(),
      degradedFacets: ["retrieval"]
    })).toEqual({ ok: false, reason: "refresh degraded retrieval and this scope has no current snapshot to carry it forward from" });
  });

  it("replaces exactly the degraded facets' collections, deduplicated and in a stable order", () => {
    const cacheDir = join(root, "a");
    const previousDataset = createDemoDataset();
    previousDataset.contextSources = previousDataset.contextSources.map((source) => ({ ...source, name: `old ${source.name}` }));
    persistMirrorSnapshot(cacheDir, previousDataset, scope);
    const previous = loadMirrorSnapshot(cacheDir)!;
    const fresh = createDemoDataset();
    fresh.memories = [];
    fresh.contextSources = [];

    const carried = carryForwardDegradedMirrorFacets({
      cacheDir,
      scope,
      dataset: fresh,
      degradedFacets: ["retrieval", "documents", "retrieval"]
    });

    if (!carried.ok) throw new Error(carried.reason);
    expect(carried.staleFacets).toEqual([
      { facet: "documents", since: previous.syncedAt },
      { facet: "retrieval", since: previous.syncedAt }
    ]);
    expect(carried.dataset.contextSources).toEqual(previous.dataset.contextSources);
    expect(carried.dataset.retrievalReceipts).toEqual(previous.dataset.retrievalReceipts);
    expect(carried.dataset.memories).toEqual([]);
    expect(carried.dataset.skillForgeObservations).toBe(fresh.skillForgeObservations);
    expect(fresh.contextSources).toEqual([]);
  });
});

// REFRESH-TIMEOUT-0925 F8. Carried documents are the previous snapshot's rows, but their audience
// markings came from the fresh read, so a marking that vanished from that read let a carried row fall
// back to the wider scope audience. A carried resource with no fresh marking now keeps its previous
// one, but only restrictively.
describe("carryForwardDegradedMirrorFacets — carried documents keep their audience", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
  const AT = "2026-09-01T00:00:00.000Z";

  function documentRow(id: string, documentScope: "project" | "global" = "project"): DocumentRecord {
    return {
      id,
      workspaceId: "ws_demo",
      ...(documentScope === "project" ? { projectId: "proj_serai" } : {}),
      scope: documentScope,
      sourceUri: `test://${id}`,
      path: `${id}.md`,
      title: id,
      mimeType: "text/markdown",
      kind: "markdown",
      status: "active",
      currentRevisionId: `rev_${id}`,
      currentVersion: 1,
      contentHash: `hash_${id}`,
      createdBy: "agent_test",
      updatedBy: "agent_test",
      createdAt: AT,
      updatedAt: AT
    };
  }

  function markingFor(resourceKind: ShareableResourceKind, resourceId: string, audience: ResourceAudience): ResourceMarking {
    return {
      id: `marking_${resourceKind}_${resourceId}_${audience}`,
      workspaceId: "ws_demo",
      resourceKind,
      resourceId,
      audience,
      ...(audience === "seat-private" ? { seatOwnerId: "user_owner_of_doc" } : {}),
      createdBy: "user_owner_of_doc",
      createdAt: AT,
      updatedAt: AT
    };
  }

  /** The previous snapshot holds the document and its marking; returns the cache dir. */
  function publishPrevious(document: DocumentRecord, marking: ResourceMarking, extra: ResourceMarking[] = []): string {
    const cacheDir = join(root, "audience");
    const dataset = createDemoDataset();
    dataset.documents = [document];
    dataset.resourceMarkings = [...dataset.resourceMarkings, marking, ...extra];
    persistMirrorSnapshot(cacheDir, dataset, scope);
    return cacheDir;
  }

  /** The fresh read: documents degraded (none in the store), markings read without the document's row. */
  function freshRead(markings: ResourceMarking[] = []): HubDataset {
    const dataset = createDemoDataset();
    dataset.resourceMarkings = [...dataset.resourceMarkings, ...markings];
    dataset.resourceMarkingHorizons = [{ workspaceId: "ws_demo", state: "complete" }];
    return dataset;
  }

  function carry(cacheDir: string, fresh: HubDataset, degradedFacets: string[] = ["documents"]): HubDataset {
    const carried = carryForwardDegradedMirrorFacets({ cacheDir, scope, dataset: fresh, degradedFacets });
    if (!carried.ok) throw new Error(carried.reason);
    return carried.dataset;
  }

  it("keeps the previous seat-private marking of a carried document whose marking vanished from the fresh read", () => {
    const document = documentRow("doc_private");
    const previousMarking = markingFor("document", document.id, "seat-private");
    const cacheDir = publishPrevious(document, previousMarking);
    const fresh = freshRead();
    const freshMarkings = fresh.resourceMarkings;
    // Without the carry the absence is conclusive, so the document would read as project-shared.
    expect(resolveResourceMarking(fresh, document, "document", document.id).audience).toBe("project-shared");

    const published = carry(cacheDir, fresh);

    expect(published.documents.map((row) => row.id)).toEqual([document.id]);
    const resolved = resolveResourceMarking(published, document, "document", document.id);
    expect(resolved).toEqual(previousMarking);
    expect(resolved.audience).toBe("seat-private");
    // The daemon store's own rows are not touched.
    expect(fresh.resourceMarkings).toBe(freshMarkings);
    expect(fresh.resourceMarkings.some((row) => row.resourceId === document.id)).toBe(false);
  });

  it("keeps the previous marking of a carried context source the same way", () => {
    const document = documentRow("doc_with_source");
    const cacheDir = join(root, "audience-source");
    const previous = createDemoDataset();
    const source = previous.contextSources.find((row) => row.projectId === "proj_serai")!;
    const sourceMarking = markingFor("context-source", source.id, "seat-crew");
    previous.documents = [document];
    previous.resourceMarkings = [...previous.resourceMarkings, sourceMarking];
    persistMirrorSnapshot(cacheDir, previous, scope);

    const published = carry(cacheDir, freshRead());

    expect(resolveResourceMarking(published, source, "context-source", source.id)).toEqual(sourceMarking);
  });

  it("lets a fresh marking win, even when it is wider than the previous one", () => {
    const document = documentRow("doc_widened");
    const cacheDir = publishPrevious(document, markingFor("document", document.id, "seat-private"));
    const widened = markingFor("document", document.id, "workspace-shared");

    const published = carry(cacheDir, freshRead([widened]));

    expect(published.resourceMarkings.filter((row) => row.resourceId === document.id)).toEqual([widened]);
  });

  it("does not keep a previous marking wider than the audience the absence resolves to", () => {
    const document = documentRow("doc_promoted");
    const cacheDir = publishPrevious(document, markingFor("document", document.id, "workspace-shared"));

    const published = carry(cacheDir, freshRead());

    expect(published.resourceMarkings.some((row) => row.resourceId === document.id)).toBe(false);
    expect(resolveResourceMarking(published, document, "document", document.id).audience).toBe("project-shared");
  });

  it("leaves the owner-only stand-in alone when the fresh read cannot prove the absence", () => {
    const document = documentRow("doc_unproven");
    const cacheDir = publishPrevious(document, markingFor("document", document.id, "project-shared"));
    const fresh = freshRead();
    fresh.resourceMarkingHorizons = [{ workspaceId: "ws_demo", state: "unavailable" }];

    const published = carry(cacheDir, fresh);

    expect(published.resourceMarkings.some((row) => row.resourceId === document.id)).toBe(false);
    expect(resolveResourceMarking(published, document, "document", document.id).id).toMatch(/^unknown_audience_/);
  });

  it("carries no markings when documents are not carried", () => {
    const document = documentRow("doc_not_carried");
    const cacheDir = publishPrevious(document, markingFor("document", document.id, "seat-private"));
    const fresh = freshRead();

    const published = carry(cacheDir, fresh, ["retrieval"]);

    expect(published.resourceMarkings).toBe(fresh.resourceMarkings);
  });
});
