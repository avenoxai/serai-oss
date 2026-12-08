import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readDashboardDaoFamily } from "./helpers/dashboard-dao-family";

// Pins the read/write split for every store-backed DAO loader — the loadRuntimeStoreSnapshot
// contract made an EXPLICIT, source-scanned decision table so a future DAO cannot silently pick
// the wrong loader.
//
// The rule (see lib/runtime-store.ts + lib/runtime-snapshot-cache.ts):
//   * loadRuntimeStoreSnapshot shares ONE hydrated store across requests for the same scope+sections
//     within a short TTL. ONLY a call site whose returned store is NEVER mutated and NEVER flushed
//     may use it. A shared instance receiving one request's writes while another reads is a race.
//   * loadRuntimeStore returns a per-request store (React-cache memoized per render only). Every
//     mutation/flush path — and every read that reaches a store method which mutates the in-memory
//     dataset (e.g. appendRetrievalReceipt) — MUST keep it.
//
// "loadRuntimeStore(" is not a substring of "loadRuntimeStoreSnapshot(" (the next char is "S", not
// "("), so a body that only calls the snapshot loader does NOT contain "loadRuntimeStore(" — the
// negative assertions below rely on that.

function read(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

// Extract a single-return loader function body: from its `function <name>(` declaration to the
// first closing brace at column 0 (`\n}`). Every loader in the table is a one-return helper whose
// only column-0 brace is its own terminator, so nested `{ sections: [...] }` literals and indented
// `if {}` blocks are captured, not mistaken for the end.
function loaderBody(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  expect(start, `missing function ${name}`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf("\n}", start);
  expect(end, `unterminated function ${name}`).toBeGreaterThan(start);
  return source.slice(start, end + 2);
}

// ---------------------------------------------------------------------------------------------
// READ-ONLY loaders → the shared cross-request snapshot. Each returned store is only projected
// (pure functions over store.snapshot(), or store read methods verified to not mutate the dataset)
// and is never flushed.
// ---------------------------------------------------------------------------------------------
const SNAPSHOT_LOADERS: Array<[file: string, loader: string, why: string]> = [
  ["run-events.ts", "loadStore", "getRunTimeline = buildRunTimeline over the snapshot (no mutation)"],
  ["workflows.ts", "loadStore", "getWorkflowsDashboard projects over the snapshot"],
  ["scratchpad.ts", "loadStore", "listScratchpadNotes is a pure projection"],
  ["worklog.ts", "loadStore", "listWorklogEntries is a pure projection"],
  ["extensions.ts", "loadStore", "pure dataset filters + listExtensionReadiness"],
  ["recipes.ts", "loadStore", "listRecipes / buildRecipeReadiness are pure"],
  ["workspace-setup-progress.ts", "loadStore", "pure derivation over the snapshot"],
  ["operations.ts", "loadOperationsStore", "buildOperationSourceRecords / resolveOperation are pure"],
  ["agents.ts", "loadStore", "snapshot().actors + listAgentEnrollments (both non-mutating)"],
  ["war-room.ts", "loadSnapshotStore", "buildWarRoomSnapshot is a pure projection"],
  ["dashboard/positions.ts", "loadPositionsRuntimeStore", "buildPositionsView is pure; the seat-template WRITE lives in the API route"],
  ["fleet.ts", "loadReadStore", "getFleetDashboard runs the reaper in DRY-RUN only (non-mutating) + getFleetDetail is pure"],
  ["triggers.ts", "loadReadStore", "listTriggerRegistrations / listInboundEvents are pure"],
  ["owner-elevation.ts", "loadReadStore", "buildAgentRows / resolveOwnerElevation are pure"],
  ["delegation-messages.ts", "loadReadStore", "listDelegationMessages is a pure projection (lazy-TTL computed on read)"]
];

// ---------------------------------------------------------------------------------------------
// MUTATING / auth-gated loaders → a per-request store. Each reaches a store write + flush, OR (for
// documents) a "read" that appends a retrieval receipt to the in-memory dataset, OR gates a WRITE
// authorization decision that must read fresh membership rather than a TTL-stale snapshot.
// ---------------------------------------------------------------------------------------------
const PER_REQUEST_LOADERS: Array<[file: string, loader: string, why: string]> = [
  ["documents.ts", "loadStore", "read methods call appendRetrievalReceipt (mutates the dataset); saves flush"],
  ["war-room.ts", "loadEmitStore", "emitWarRoomEvent + flush"],
  ["fleet.ts", "loadStore", "reapFleetRunsRecord applies the reaper (settle/abandon writes) + flush"],
  ["triggers.ts", "loadStore", "registerTrigger / recordInboundEvent(AndDispatch) / ingestHarnessRunReport write + flush"],
  ["owner-elevation.ts", "loadStore", "withOwnerElevationOwner grants/revokes + flush"],
  ["delegation-messages.ts", "loadStore", "answerDelegationQuestion + flush"],
  ["approvals.ts", "loadStore", "decideApproval + flush"],
  ["diagnostics.ts", "loadStore", "createDiagnosticsBundle + flush"],
  ["sharing.ts", "loadStore", "grantResourceShare / revokeResourceShare + flush (both consumers write)"],
  ["skills.ts", "loadSkillImprovementStore", "resolveSkillImprovementOnStore + flush (write-heavy DAO — stays conservative)"]
];

describe("read-only DAO loaders use the cross-request snapshot", () => {
  it.each(SNAPSHOT_LOADERS)("%s %s → loadRuntimeStoreSnapshot", (file, loader) => {
    const body = loaderBody(read(`../lib/dao/${file}`), loader);
    expect(body, `${file} ${loader} must hydrate via loadRuntimeStoreSnapshot`).toContain("loadRuntimeStoreSnapshot(");
    expect(body, `${file} ${loader} must not also reach for the per-request loader`).not.toContain("loadRuntimeStore(");
  });
});

describe("mutating / auth-gated DAO loaders keep a per-request store", () => {
  it.each(PER_REQUEST_LOADERS)("%s %s → loadRuntimeStore", (file, loader) => {
    const body = loaderBody(read(`../lib/dao/${file}`), loader);
    expect(body, `${file} ${loader} must hydrate a per-request store via loadRuntimeStore`).toContain("loadRuntimeStore(");
    expect(body, `${file} ${loader} must NOT share a snapshot store`).not.toContain("loadRuntimeStoreSnapshot(");
  });
});

describe("split read/write DAOs route each consumer to the right loader", () => {
  it("fleet: both read dashboards call loadReadStore; the reaper calls loadStore", () => {
    const source = read("../lib/dao/fleet.ts");
    // getFleetDashboard + getFleetDetail.
    expect(source.match(/await loadReadStore\(\{ workspaceId, projectId \}\)/g) ?? []).toHaveLength(2);
    // reapFleetRunsRecord (the mutation path).
    expect(source).toContain("const store = await loadStore({ workspaceId, projectId });");
  });

  it("triggers: the dashboard read calls loadReadStore; the writes call loadStore", () => {
    const source = read("../lib/dao/triggers.ts");
    expect(source).toContain("await loadReadStore({ workspaceId, projectId }, { sections: TRIGGER_SECTIONS })");
    // The write DAOs still pass through the per-request loadStore.
    expect(source).toContain("await loadStore({ workspaceId, projectId }, { sections: TRIGGER_SECTIONS })");
  });

  it("owner-elevation: the dashboard read calls loadReadStore; the mutation helper calls loadStore", () => {
    const source = read("../lib/dao/owner-elevation.ts");
    expect(source).toContain("await loadReadStore({ workspaceId, projectId })");
    expect(source).toContain("await loadStore({ workspaceId, projectId })");
  });

  it("delegation-messages: the inbox read calls loadReadStore; the answer write calls loadStore", () => {
    const source = read("../lib/dao/delegation-messages.ts");
    expect(source).toContain("await loadReadStore({ workspaceId, projectId })");
    expect(source).toContain("await loadStore({ workspaceId, projectId })");
  });

  it("war-room: the snapshot read uses the snapshot loader; the emit write uses the per-request loader", () => {
    const source = read("../lib/dao/war-room.ts");
    expect(loaderBody(source, "loadSnapshotStore")).toContain("loadRuntimeStoreSnapshot(");
    expect(loaderBody(source, "loadEmitStore")).toContain("loadRuntimeStore(");
    expect(loaderBody(source, "loadEmitStore")).not.toContain("loadRuntimeStoreSnapshot(");
  });
});

describe("call-site conversions outside a dedicated loader", () => {
  it("dashboard.ts: health + positions reads are snapshot-shared and the per-request import is gone", () => {
    // dashboard.ts is a re-export surface: the negative pin below must scan every module behind it.
    const source = readDashboardDaoFamily();
    // getHealthDashboard (the most-hit health card) + the positions read.
    expect(source).toContain("loadRuntimeStoreSnapshot({ workspaceId: scope.workspaceId, projectId: scope.projectId })");
    expect(loaderBody(source, "loadPositionsRuntimeStore")).toContain("loadRuntimeStoreSnapshot(");
    // Fully converted — no stray per-request loader (import dropped).
    expect(source).not.toContain("loadRuntimeStore(");
  });

  it("workspaces.ts: the settings READ is snapshot-shared, the gardener WRITE stays per-request", () => {
    const source = read("../lib/dao/workspaces.ts");
    // getWorkspaceSettings — store used only for the auth-wall snapshot, never mutated/flushed.
    expect(source).toContain('loadRuntimeStoreSnapshot({ workspaceId: id }, { sections: ["kernel"] })');
    // updateWorkspaceGardenerSettings — appendReceipt + flush.
    expect(source).toContain('loadRuntimeStore({ workspaceId: id }, { sections: ["kernel", "receipts"] })');
  });

  it("positions API route: seat-template mutations keep a per-request store", () => {
    const body = loaderBody(read("../app/api/positions/route.ts"), "loadPositionsStore");
    expect(body).toContain("loadRuntimeStore(");
    expect(body).not.toContain("loadRuntimeStoreSnapshot(");
  });

  it("web-effect.ts: the shared read/write loader stays per-request (withWebWrite flushes)", () => {
    const source = read("../lib/web-effect.ts");
    // defaultLoadStore backs both withWebRead and the flushing withWebWrite; it cannot share a store.
    expect(source).toContain("const defaultLoadStore = ");
    expect(source).toContain("loadRuntimeStore({ workspaceId: scope.workspaceId, projectId: scope.projectId }, options)");
    // The rationale comment names the snapshot loader as prose; assert there is no actual CALL.
    expect(source).not.toContain("loadRuntimeStoreSnapshot(");
  });

  it("skills.ts: the whole DAO stays per-request (write-heavy + auth walls on write flows)", () => {
    const source = read("../lib/dao/skills.ts");
    // Four per-request stores, none TTL-cached: the shared write-wall resolver that every skill mutation
    // (review, dismissal, curation run, improvement decision) authorizes through, the candidate-action
    // auth wall, the improvement-resolution store, and the dashboard read's audience store (RDM1001-15),
    // which decides which skills a viewer may see and so reads fresh markings and membership too.
    expect(source.match(/loadRuntimeStore\(/g) ?? []).toHaveLength(4);
    expect(source).not.toContain("loadRuntimeStoreSnapshot");
  });
});
