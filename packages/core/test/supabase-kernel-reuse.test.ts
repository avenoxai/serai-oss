import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  KERNEL_PROJECT_COLUMNS, KERNEL_REUSE_MAX_AGE_MS, KERNEL_WORKSPACE_COLUMNS, type SupabaseRefreshSectionName
} from "../src/supabase/refresh-config.js";
import { StaleRefreshHandleError } from "../src/supabase-store.js";
import {
  assertDbReadShapes, createBudgetStore, DB_NOW, DB_SCOPE, pinDbBudgetEnv, type DbRequest, type DbResponder
} from "./helpers/db-request-recorder.js";

// A scoped hook refreshes `kernel` first (identity is checked on it) and then the rest of its
// diet. The store reads the kernel tables on every refresh, so the second refresh used to read
// all eight of them again (#212). `reuseKernelWithinMs` lets a caller that has just done the
// first refresh skip that repeat; the store grants it only when it can prove the rows it holds
// are its own complete kernel read of the same scope. Every refusal below must read kernel.

const KERNEL_TABLES = [
  "actor_scope_intents", "agent_identities", "owner_api_keys", "projects",
  "resource_permissions", "sessions", "workspace_members", "workspaces"
] as const;
const ACTOR_ID = "10000000-0000-4000-8000-0000000000aa";
const OWNER_ID = "10000000-0000-4000-8000-000000000003";
const OTHER_PROJECT_ID = "10000000-0000-4000-8000-0000000000cc";
const REUSE_MS = 2_000;

const actorRow = {
  id: ACTOR_ID, workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, owner_id: OWNER_ID,
  scope: "project", surface: "claude-code", label: "fixture", display_name: "fixture", capabilities: [],
  metadata: {}, status: "active", created_at: DB_NOW, updated_at: DB_NOW
};
const receiptRow = {
  id: "10000000-0000-4000-8000-0000000000dd", workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId,
  owner_id: OWNER_ID, scope: "project", actor_id: ACTOR_ID, surface: "claude-code", tool_name: "fixture.echo",
  provider: "mcp", risk_level: "read", status: "executed", input_hash: "a".repeat(64), summary: "fixture",
  metadata: {}, started_at: DB_NOW
};

const respond: DbResponder = (request, url) => {
  if (request.method !== "GET") return undefined;
  if (request.table === "agent_identities") return { body: [actorRow] };
  if (request.table === "tool_call_receipts") return { body: [receiptRow] };
  // The second project used by the scope-switch cases.
  if (request.table === "projects" && url.searchParams.get("id") === `eq.${OTHER_PROJECT_ID}`) {
    return { body: [{ id: OTHER_PROJECT_ID, workspace_id: DB_SCOPE.workspaceId, owner_id: OWNER_ID, slug: "other", name: "Other", created_at: DB_NOW, updated_at: DB_NOW }] };
  }
  return undefined;
};

const kernelReads = (requests: readonly DbRequest[]) =>
  Object.fromEntries(KERNEL_TABLES.map((table) => [table, requests.filter((request) => request.table === table).length]));
const NO_KERNEL_READS = Object.fromEntries(KERNEL_TABLES.map((table) => [table, 0]));
const ONE_KERNEL_READ_EACH = Object.fromEntries(KERNEL_TABLES.map((table) => [table, 1]));

/** The `select` of every workspaces and projects read, in request order per table. */
const scopeRowSelects = (requests: readonly DbRequest[]) => ({
  workspaces: requests.filter((request) => request.table === "workspaces").map((request) => request.select),
  projects: requests.filter((request) => request.table === "projects").map((request) => request.select)
});
const KERNEL_SCOPE_ROW_SELECTS = {
  workspaces: [KERNEL_WORKSPACE_COLUMNS.replaceAll(" ", "")],
  projects: [KERNEL_PROJECT_COLUMNS.replaceAll(" ", "")]
};

describe("SupabaseHubStore kernel reuse across a kernel-first refresh pair", () => {
  let restoreEnv: (() => void) | undefined;
  beforeEach(() => {
    restoreEnv = pinDbBudgetEnv("schema-v2-off");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(DB_NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
    restoreEnv?.();
  });

  async function kernelFirst(options: Parameters<ReturnType<typeof createBudgetStore>["store"]["refresh"]>[1] = {}) {
    const budget = createBudgetStore(respond);
    await budget.store.refresh(DB_SCOPE, { sections: ["kernel"], requiredSections: ["kernel"], ...options });
    return { ...budget, afterKernel: budget.requests.length };
  }

  it("reads the kernel tables once across the pair and keeps the rows the first refresh committed", async () => {
    const { store, requests, afterKernel } = await kernelFirst();
    // Scope resolution reads workspaces and projects in the kernel facet's shape, and the
    // facet takes those rows instead of reading the two tables again.
    expect(kernelReads(requests)).toEqual(ONE_KERNEL_READ_EACH);
    expect(scopeRowSelects(requests)).toEqual(KERNEL_SCOPE_ROW_SELECTS);
    const actorsBefore = store.snapshot().actors;

    await store.refresh(DB_SCOPE, { sections: ["receipts", "host"], reuseKernelWithinMs: REUSE_MS });

    const second = requests.slice(afterKernel);
    expect(kernelReads(second)).toEqual(NO_KERNEL_READS);
    // The diet itself is still read in full, and applied.
    expect(second.map((request) => request.table).sort()).toEqual(["agent_harness_profiles", "hook_events", "tool_call_receipts"]);
    const snapshot = store.snapshot();
    expect(snapshot.receipts.map((receipt) => receipt.id)).toEqual([receiptRow.id]);
    expect(snapshot.workspaces.map((workspace) => workspace.id)).toEqual([DB_SCOPE.workspaceId]);
    expect(snapshot.projects.map((project) => project.id)).toEqual([DB_SCOPE.projectId]);
    expect(snapshot.actors).toEqual(actorsBefore);
    expect(snapshot.actors.map((actor) => actor.id)).toEqual([ACTOR_ID]);
    assertDbReadShapes(requests, []);
  });

  it("reports a reused kernel as not supplied by the handle", async () => {
    const { store } = await kernelFirst();
    const reused = await store.prepareRefresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(reused.plannedFacets).not.toContain("kernel");
    expect(reused.sections).not.toContain("kernel");
    expect(reused.plannedFacets).toContain("receipts");
    const read = await store.prepareRefresh(DB_SCOPE, { sections: ["receipts"] });
    expect(read.plannedFacets).toContain("kernel");
    expect(read.sections).toContain("kernel");
  });

  it("keeps reading kernel on every refresh when the caller does not ask for reuse", async () => {
    const { store, requests, afterKernel } = await kernelFirst();
    await store.refresh(DB_SCOPE, { sections: ["receipts", "host"] });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it.each<[string, SupabaseRefreshSectionName[] | undefined]>([
    ["names kernel itself", ["kernel", "receipts"]],
    ["names kernel through nothing else but itself", ["kernel"]],
    ["names no sections", undefined],
    ["names an empty section list", []]
  ])("reads kernel when the reusing refresh %s", async (_label, sections) => {
    const { store, requests, afterKernel } = await kernelFirst();
    await store.refresh(DB_SCOPE, { sections, reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it.each<[string, SupabaseRefreshSectionName[]]>([
    ["kernel alone", ["kernel"]],
    ["kernel beside the diet", ["receipts", "kernel"]]
  ])("reads kernel when the reusing refresh requires %s without naming it", async (_label, requiredSections) => {
    const { store, requests, afterKernel } = await kernelFirst();
    const handle = await store.prepareRefresh(DB_SCOPE, {
      sections: ["receipts", "host"], requiredSections, reuseKernelWithinMs: REUSE_MS
    });
    expect(handle.plannedFacets).toContain("kernel");
    store.commitRefresh(handle);
    expect(kernelReads(requests.slice(afterKernel))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("still reuses kernel when the reusing refresh requires only sections of its own diet", async () => {
    const { store, requests, afterKernel } = await kernelFirst();
    await store.refresh(DB_SCOPE, {
      sections: ["receipts", "host"], requiredSections: ["receipts"], reuseKernelWithinMs: REUSE_MS
    });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(NO_KERNEL_READS);
  });

  it("fails a reusing refresh that requires kernel when the kernel read fails", async () => {
    let kernelFails = false;
    const budget = createBudgetStore((request, url) => {
      if (kernelFails && request.table === "workspace_members") {
        return { status: 500, body: { message: "kernel unavailable" } };
      }
      return respond(request, url);
    });
    await budget.store.refresh(DB_SCOPE, { sections: ["kernel"], requiredSections: ["kernel"] });
    const afterFirst = budget.requests.length;
    kernelFails = true;
    await expect(budget.store.refresh(DB_SCOPE, {
      sections: ["receipts"], requiredSections: ["kernel"], reuseKernelWithinMs: REUSE_MS
    })).rejects.toThrow();
    expect(budget.requests.slice(afterFirst).some((request) => request.table === "workspace_members")).toBe(true);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "2000" as unknown as number])(
    "reads kernel for the unusable bound %s",
    async (bound) => {
      const { store, requests, afterKernel } = await kernelFirst();
      await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: bound });
      expect(kernelReads(requests.slice(afterKernel))).toEqual(ONE_KERNEL_READ_EACH);
    }
  );

  it("honours the caller's bound to the millisecond", async () => {
    const { store, requests, afterKernel } = await kernelFirst();
    vi.setSystemTime(new Date(Date.parse(DB_NOW) + REUSE_MS));
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(NO_KERNEL_READS);

    const afterReuse = requests.length;
    vi.setSystemTime(new Date(Date.parse(DB_NOW) + REUSE_MS + 1));
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterReuse))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("does not let a reusing refresh extend the age of the kernel read it relied on", async () => {
    const { store, requests } = await kernelFirst();
    vi.setSystemTime(new Date(Date.parse(DB_NOW) + REUSE_MS - 1));
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    const afterReuse = requests.length;
    // 2 ms later the original kernel read is past the bound, although a refresh just committed.
    vi.setSystemTime(new Date(Date.parse(DB_NOW) + REUSE_MS + 1));
    await store.refresh(DB_SCOPE, { sections: ["host"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterReuse))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("caps an oversized bound at the store's own ceiling", async () => {
    const { store, requests, afterKernel } = await kernelFirst();
    vi.setSystemTime(new Date(Date.parse(DB_NOW) + KERNEL_REUSE_MAX_AGE_MS));
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: 3_600_000 });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(NO_KERNEL_READS);

    const afterReuse = requests.length;
    vi.setSystemTime(new Date(Date.parse(DB_NOW) + KERNEL_REUSE_MAX_AGE_MS + 1));
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: 3_600_000 });
    expect(kernelReads(requests.slice(afterReuse))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("reads kernel when the clock has moved behind the recorded commit", async () => {
    const { store, requests, afterKernel } = await kernelFirst();
    vi.setSystemTime(new Date(Date.parse(DB_NOW) - 1));
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("reads kernel when the wall clock was set back over a kernel read that is really past the bound", async () => {
    // A backwards wall-clock step smaller than the real elapsed time leaves a small, positive
    // wall age. Only the monotonic clock still shows how long ago the kernel was read.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime(new Date(DB_NOW));
    const { store, requests, afterKernel } = await kernelFirst();
    vi.advanceTimersByTime(60_000);
    vi.setSystemTime(new Date(Date.parse(DB_NOW) + 1));
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("reads kernel when only the wall clock shows the bound has passed, as after a machine sleep", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime(new Date(DB_NOW));
    const { store, requests, afterKernel } = await kernelFirst();
    // The monotonic clock did not move; the wall clock is one millisecond past the bound.
    vi.setSystemTime(new Date(Date.parse(DB_NOW) + REUSE_MS + 1));
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("reuses when both clocks agree the kernel read is inside the bound", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime(new Date(DB_NOW));
    const { store, requests, afterKernel } = await kernelFirst();
    vi.advanceTimersByTime(REUSE_MS);
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(NO_KERNEL_READS);
    const afterReuse = requests.length;
    vi.advanceTimersByTime(1);
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterReuse))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("ignores a caller that sets the store's own reuse verdict", async () => {
    const { store, requests, afterKernel } = await kernelFirst();
    await store.refresh(DB_SCOPE, { sections: ["receipts"], kernelReused: true });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("reads kernel on a store that has not committed one", async () => {
    const { store, requests } = createBudgetStore(respond);
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests)).toEqual(ONE_KERNEL_READ_EACH);
    expect(scopeRowSelects(requests)).toEqual(KERNEL_SCOPE_ROW_SELECTS);
  });

  it("reads kernel for a different scope than the one it holds", async () => {
    const { store, requests, afterKernel } = await kernelFirst();
    await store.refresh(
      { workspaceId: DB_SCOPE.workspaceId, projectId: OTHER_PROJECT_ID },
      { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS }
    );
    const second = requests.slice(afterKernel);
    // Resolving the new scope reads its workspace and project rows in the kernel shape; the
    // kernel facet reads every other table and takes those two rows from the resolution.
    expect(kernelReads(second)).toEqual(ONE_KERNEL_READ_EACH);
    expect(scopeRowSelects(second)).toEqual(KERNEL_SCOPE_ROW_SELECTS);
    expect(second.find((request) => request.table === "projects")?.filters)
      .toContainEqual(["id", `eq.${OTHER_PROJECT_ID}`]);
    expect(store.snapshot().projects.map((project) => project.id)).toEqual([OTHER_PROJECT_ID]);

    // The store now holds the other project's kernel: the first scope must be read again too.
    const afterSwitch = requests.length;
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterSwitch))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("reads kernel for the workspace-wide scope after a project-scoped kernel read", async () => {
    const { store, requests, afterKernel } = await kernelFirst();
    await store.refresh({ workspaceId: DB_SCOPE.workspaceId }, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    // Resolving the workspace-wide scope reads the workspace row, which the kernel facet takes;
    // the facet's own projects read asks for every project of the workspace, not one id.
    const second = requests.slice(afterKernel);
    expect(kernelReads(second)).toEqual(ONE_KERNEL_READ_EACH);
    expect(scopeRowSelects(second)).toEqual(KERNEL_SCOPE_ROW_SELECTS);
    expect(second.find((request) => request.table === "projects")?.filters)
      .toEqual([["workspace_id", `eq.${DB_SCOPE.workspaceId}`]]);
  });

  it.each([
    ["the kernel facet", { sections: ["kernel" as const] }],
    ["a kernel table", { tables: ["agent_identities"] }],
    ["everything", "all" as const]
  ])("reads kernel after an invalidation of %s", async (_label, invalidation) => {
    const { store, requests, afterKernel } = await kernelFirst();
    store.invalidateFreshness(invalidation);
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("still reuses after an invalidation that does not touch kernel", async () => {
    const { store, requests, afterKernel } = await kernelFirst();
    store.invalidateFreshness({ sections: ["receipts"] });
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(NO_KERNEL_READS);
  });

  it("does not treat a kernel read that skipped the session window as complete", async () => {
    const { store, requests, afterKernel } = await kernelFirst({ skipSessionWindow: true });
    expect(requests.filter((request) => request.table === "sessions")).toHaveLength(0);
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterKernel))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("drops the recorded kernel when a later session-skipping read replaces it", async () => {
    const { store, requests } = await kernelFirst();
    await store.refresh(DB_SCOPE, { sections: ["host"], skipSessionWindow: true });
    const afterSkip = requests.length;
    await store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    expect(kernelReads(requests.slice(afterSkip))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("reads kernel for a filtered run-event page, which is its own projection", async () => {
    const { store, requests, afterKernel } = await kernelFirst();
    await store.refresh(
      { ...DB_SCOPE, runId: "10000000-0000-4000-8000-0000000000ee", sinceSequence: 0 },
      { sections: ["executionEvents"], reuseKernelWithinMs: REUSE_MS }
    );
    expect(kernelReads(requests.slice(afterKernel))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("does not record a kernel read that degraded", async () => {
    const budget = createBudgetStore((request, url) =>
      request.table === "owner_api_keys"
        ? { status: 404, body: { code: "42P01", message: 'relation "public.owner_api_keys" does not exist' } }
        : respond(request, url));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await budget.store.refresh(DB_SCOPE, { sections: ["kernel"], degradeOnError: true });
    } finally { warn.mockRestore(); }
    expect(budget.store.lastHydrationDegrade?.facets).toContain("kernel");
    const afterKernel = budget.requests.length;
    const warnAgain = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await budget.store.refresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS, degradeOnError: true });
    } finally { warnAgain.mockRestore(); }
    expect(kernelReads(budget.requests.slice(afterKernel))).toEqual(ONE_KERNEL_READ_EACH);
  });

  it("refuses to commit a kernel-reusing handle once another scope's kernel has replaced it", async () => {
    const { store } = await kernelFirst();
    const handle = await store.prepareRefresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    await store.refresh({ workspaceId: DB_SCOPE.workspaceId, projectId: OTHER_PROJECT_ID }, { sections: ["kernel"] });

    let thrown: unknown;
    try { store.commitRefresh(handle); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(StaleRefreshHandleError);
    expect((thrown as StaleRefreshHandleError).invalidatedFacets).toEqual(["kernel"]);
    expect((thrown as Error).message).toMatch(/^Supabase refresh handle became stale before commit \(facets invalidated: kernel\)$/);
    // Nothing from the refused handle was applied over the other project's projection.
    expect(store.snapshot().projects.map((project) => project.id)).toEqual([OTHER_PROJECT_ID]);
    expect(store.snapshot().receipts).toEqual([]);
  });

  it("refuses to commit a kernel-reusing handle after kernel was invalidated mid-flight", async () => {
    const { store } = await kernelFirst();
    const handle = await store.prepareRefresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    store.invalidateFreshness({ tables: ["agent_identities"] });
    expect(() => store.commitRefresh(handle)).toThrow(/facets invalidated: kernel/);
  });

  it("commits a kernel-reusing handle when the same scope's kernel was re-read in between", async () => {
    const { store } = await kernelFirst();
    const handle = await store.prepareRefresh(DB_SCOPE, { sections: ["receipts"], reuseKernelWithinMs: REUSE_MS });
    await store.refresh(DB_SCOPE, { sections: ["kernel"] });
    expect(() => store.commitRefresh(handle)).not.toThrow();
    expect(store.snapshot().receipts.map((receipt) => receipt.id)).toEqual([receiptRow.id]);
    expect(store.snapshot().actors.map((actor) => actor.id)).toEqual([ACTOR_ID]);
  });
});

// Scope resolution reads one `workspaces` row and one `projects` row ahead of every refresh, and
// the kernel facet then read the same two rows again by the ids resolution returned (#212: two
// of the ten requests of a kernel refresh). Within one refresh the facet now takes the rows
// resolution read. Nothing is carried from one refresh to the next, and a row is taken only
// when it is the row the facet would have selected.
describe("SupabaseHubStore scope rows read once per refresh", () => {
  const NARROW_SCOPE_SELECT = "id,owner_id,slug";
  let restoreEnv: (() => void) | undefined;
  beforeEach(() => {
    restoreEnv = pinDbBudgetEnv("schema-v2-off");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(DB_NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
    restoreEnv?.();
  });

  it("commits the workspace and project rows scope resolution read, with their kernel fields", async () => {
    const { store, requests } = createBudgetStore(respond);
    await store.refresh(DB_SCOPE, { sections: ["kernel"], requiredSections: ["kernel"] });
    expect(kernelReads(requests)).toEqual(ONE_KERNEL_READ_EACH);
    expect(requests).toHaveLength(KERNEL_TABLES.length);
    expect(scopeRowSelects(requests)).toEqual(KERNEL_SCOPE_ROW_SELECTS);
    const snapshot = store.snapshot();
    expect(snapshot.workspaces).toHaveLength(1);
    expect(snapshot.workspaces[0]).toMatchObject({ id: DB_SCOPE.workspaceId, slug: "budget", name: "Budget", ownerId: OWNER_ID });
    expect(snapshot.projects).toHaveLength(1);
    expect(snapshot.projects[0]).toMatchObject({ id: DB_SCOPE.projectId, workspaceId: DB_SCOPE.workspaceId, slug: "budget", name: "Budget" });
    assertDbReadShapes(requests, []);
  });

  it("does not carry the rows to the next refresh: a cached scope leaves both reads to the kernel facet", async () => {
    const { store, requests } = createBudgetStore(respond);
    await store.refresh(DB_SCOPE, { sections: ["kernel"] });
    const afterFirst = requests.length;
    await store.refresh(DB_SCOPE, { sections: ["kernel"] });
    const second = requests.slice(afterFirst);
    expect(kernelReads(second)).toEqual(ONE_KERNEL_READ_EACH);
    // The facet's own reads: by resolved id, not through the resolver's single-row lookup.
    expect(second.find((request) => request.table === "workspaces")?.filters).toEqual([["id", `eq.${DB_SCOPE.workspaceId}`]]);
    expect(second.find((request) => request.table === "projects")?.filters)
      .toEqual([["workspace_id", `eq.${DB_SCOPE.workspaceId}`], ["id", `eq.${DB_SCOPE.projectId}`]]);
  });

  it("keeps both reads on a full refresh, which may queue between them", async () => {
    const { store, requests } = createBudgetStore(respond);
    await store.refresh(DB_SCOPE);
    expect(scopeRowSelects(requests)).toEqual({
      workspaces: [NARROW_SCOPE_SELECT, ...KERNEL_SCOPE_ROW_SELECTS.workspaces],
      projects: [NARROW_SCOPE_SELECT, ...KERNEL_SCOPE_ROW_SELECTS.projects]
    });
  });

  it("takes the row of a workspace named by slug, under the id resolution returned", async () => {
    const { store, requests } = createBudgetStore(respond);
    await store.refresh({ workspaceId: "budget", projectId: DB_SCOPE.projectId }, { sections: ["kernel"] });
    // The refresh then resolves the id it was given back, which is a different cache key: one
    // narrow lookup per table. The facet itself still reads neither.
    expect(kernelReads(requests)).toEqual({ ...ONE_KERNEL_READ_EACH, projects: 2, workspaces: 2 });
    expect(scopeRowSelects(requests)).toEqual({
      workspaces: [...KERNEL_SCOPE_ROW_SELECTS.workspaces, NARROW_SCOPE_SELECT],
      projects: [...KERNEL_SCOPE_ROW_SELECTS.projects, NARROW_SCOPE_SELECT]
    });
    expect(requests.find((request) => request.table === "workspaces")?.filters).toEqual([["slug", "eq.budget"]]);
    expect(store.snapshot().workspaces.map((workspace) => workspace.id)).toEqual([DB_SCOPE.workspaceId]);
    expect(store.snapshot().projects.map((project) => project.id)).toEqual([DB_SCOPE.projectId]);
  });

  it("reads projects again when the resolved project row does not belong to the resolved workspace", async () => {
    const strayWorkspaceId = "10000000-0000-4000-8000-0000000000ee";
    let projectReads = 0;
    const { store, requests } = createBudgetStore((request, url) => {
      if (request.method === "GET" && request.table === "projects") {
        projectReads += 1;
        // Only the resolver's lookup is answered with a row from another workspace.
        if (projectReads === 1) {
          return { body: { id: DB_SCOPE.projectId, workspace_id: strayWorkspaceId, owner_id: OWNER_ID, slug: "stray", name: "Stray", created_at: DB_NOW, updated_at: DB_NOW } };
        }
      }
      return respond(request, url);
    });
    await store.refresh(DB_SCOPE, { sections: ["kernel"] });
    expect(kernelReads(requests)).toEqual({ ...ONE_KERNEL_READ_EACH, projects: 2 });
    expect(store.snapshot().projects.map((project) => [project.workspaceId, project.name]))
      .toEqual([[DB_SCOPE.workspaceId, "Budget"]]);
  });

  it("ignores rows a caller supplies in place of the store's own resolution", async () => {
    const { store, requests } = createBudgetStore(respond);
    const forged = {
      workspace: { id: DB_SCOPE.workspaceId, owner_id: ACTOR_ID, slug: "forged", name: "Forged", settings: {}, created_at: DB_NOW },
      project: { id: DB_SCOPE.projectId, workspace_id: DB_SCOPE.workspaceId, owner_id: ACTOR_ID, slug: "forged", name: "Forged", created_at: DB_NOW, updated_at: DB_NOW }
    };
    // Full refresh and sectioned refresh: neither accepts the option from outside.
    await store.refresh(DB_SCOPE, { resolvedScopeRows: forged });
    expect(store.snapshot().workspaces.map((workspace) => [workspace.name, workspace.ownerId])).toEqual([["Budget", OWNER_ID]]);
    const afterFull = requests.length;
    await store.refresh(DB_SCOPE, { sections: ["kernel"], resolvedScopeRows: forged });
    expect(kernelReads(requests.slice(afterFull))).toEqual(ONE_KERNEL_READ_EACH);
    expect(store.snapshot().workspaces.map((workspace) => [workspace.name, workspace.ownerId])).toEqual([["Budget", OWNER_ID]]);
    expect(store.snapshot().projects.map((project) => project.name)).toEqual(["Budget"]);
  });

  it("with the scope cache off, the refresh's second resolution stays narrow and the facet still reads nothing", async () => {
    process.env.SERAI_SCOPE_CACHE_TTL_MS = "0";
    const { store, requests } = createBudgetStore(respond);
    await store.refresh(DB_SCOPE, { sections: ["kernel"] });
    expect(scopeRowSelects(requests)).toEqual({
      workspaces: [...KERNEL_SCOPE_ROW_SELECTS.workspaces, NARROW_SCOPE_SELECT],
      projects: [...KERNEL_SCOPE_ROW_SELECTS.projects, NARROW_SCOPE_SELECT]
    });
    expect(store.snapshot().workspaces.map((workspace) => workspace.name)).toEqual(["Budget"]);
  });

  it("still refuses a missing workspace before any facet runs", async () => {
    const { store, requests } = createBudgetStore((request, url) =>
      request.table === "workspaces" ? { body: null } : respond(request, url));
    await expect(store.refresh(DB_SCOPE, { sections: ["kernel"] })).rejects.toThrow(/Workspace not found for SupabaseHubStore/);
    expect(requests.map((request) => request.table)).toEqual(["workspaces"]);
  });
});
