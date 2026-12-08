import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { isAudienceReadable, resolveResourceViewer, resolveResourceViewerByOwner } from "../src/sharing.js";
import { canonicalTargetToolName } from "../src/context/tools.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { HubDataset, ToolCatalogEntry } from "../src/types.js";

const roots: string[] = [];
const openSqlite: SqliteHubStore[] = [];
afterEach(() => {
  for (const store of openSqlite.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Backend = "memory" | "jsonl" | "sqlite";
const BACKENDS: Backend[] = ["memory", "jsonl", "sqlite"];

function openStore(backend: Backend) {
  if (backend === "memory") return new InMemoryHubStore(createDemoDataset());
  const root = mkdtempSync(join(tmpdir(), "serai-scoped-targets-"));
  roots.push(root);
  if (backend === "jsonl") return new JsonlHubStore(createDemoDataset(), join(root, "store.jsonl"));
  const store = new SqliteHubStore(createDemoDataset(), join(root, "store.sqlite"));
  openSqlite.push(store);
  return store;
}

/** A demo catalog entry visible in the demo project scope, picked by invariant rather than id. */
function scopedDottedTool(dataset: HubDataset): ToolCatalogEntry {
  const tool = dataset.tools.find(
    (item) =>
      item.workspaceId === "ws_demo" &&
      item.name.includes(".") &&
      (item.scope === "global" || item.projectId === "proj_serai")
  );
  if (!tool) throw new Error("demo dataset has no scoped dotted tool");
  return tool;
}

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

describe("canonicalTargetToolName", () => {
  it("returns the catalog name for the exact, underscored and mcp__ forms", () => {
    const dataset = createDemoDataset();
    const tool = scopedDottedTool(dataset);
    const terminal = tool.name.split(".").pop()!;

    expect(canonicalTargetToolName(dataset, SCOPE, tool.name)).toBe(tool.name);
    expect(canonicalTargetToolName(dataset, SCOPE, tool.name.replace(/\./g, "_"))).toBe(tool.name);
    expect(canonicalTargetToolName(dataset, SCOPE, `mcp__${tool.namespace}__${terminal}`)).toBe(tool.name);
  });

  it.each([
    ["undefined", undefined],
    ["empty", ""],
    ["whitespace", "   "],
    ["separators only", "___"],
    ["unknown name", "not a catalog tool"]
  ])("returns undefined for %s", (_label, name) => {
    expect(canonicalTargetToolName(createDemoDataset(), SCOPE, name)).toBeUndefined();
  });

  it("never throws for a workspace or project the dataset does not hold", () => {
    const dataset = createDemoDataset();
    const tool = scopedDottedTool(dataset);
    expect(canonicalTargetToolName(dataset, { workspaceId: "ws_absent" }, tool.name)).toBeUndefined();
    expect(() => canonicalTargetToolName(dataset, { workspaceId: "ws_demo", projectId: "proj_absent" }, tool.name)).not.toThrow();
  });

  it("does not resolve a project-scoped tool from another project", () => {
    const dataset = createDemoDataset();
    const base = scopedDottedTool(dataset);
    const foreign: ToolCatalogEntry = {
      ...base,
      id: "tool_foreign_scope_probe",
      name: "probe.foreign_only",
      scope: "project",
      projectId: "proj_elsewhere"
    };
    dataset.tools.push(foreign);
    expect(canonicalTargetToolName(dataset, SCOPE, "probe_foreign_only")).toBeUndefined();
    expect(canonicalTargetToolName(dataset, { ...SCOPE, projectId: "proj_elsewhere" }, "probe_foreign_only"))
      .toBe("probe.foreign_only");
  });

  it("refuses to guess when two different entries collapse onto the same alias", () => {
    const dataset = createDemoDataset();
    const base = scopedDottedTool(dataset);
    dataset.tools.push(
      { ...base, id: "tool_collide_a", name: "probe.collide_one", scope: "global", projectId: undefined },
      { ...base, id: "tool_collide_b", name: "probe.collideone", scope: "global", projectId: undefined }
    );
    expect(canonicalTargetToolName(dataset, SCOPE, "probe_collide_one")).toBeUndefined();
    // An exact catalog name still wins over the collapsed form.
    expect(canonicalTargetToolName(dataset, SCOPE, "probe.collide_one")).toBe("probe.collide_one");
  });
});

describe("schedule and trigger targets store the catalog name", () => {
  it.each(BACKENDS)("canonicalizes the underscored and mcp__ aliases on %s", (backend) => {
    const store = openStore(backend);
    const tool = scopedDottedTool(store.snapshot());
    const terminal = tool.name.split(".").pop()!;

    const schedule = store.createWorkflowSchedule({
      ...SCOPE, actorId: "agent_codex", surface: "codex",
      name: "alias schedule", targetKind: "tool", targetToolName: tool.name.replace(/\./g, "_"),
      nextRunAt: "2026-10-08T00:00:00.000Z"
    });
    const trigger = store.registerTrigger({
      ...SCOPE, actorId: "agent_codex",
      kind: "webhook", managedBy: "code", name: "alias-trigger", sourceProvider: "github",
      sourceEvent: "pull_request.opened", targetToolName: `mcp__${tool.namespace}__${terminal}`
    });

    expect(schedule.schedule.targetToolName).toBe(tool.name);
    expect(trigger.registration.targetToolName).toBe(tool.name);
  });

  it.each(BACKENDS)("replays an identical keyed alias request without extra schedules or receipts on %s", (backend) => {
    const store = openStore(backend);
    for (const alias of ["hub_get_context", "mcp__hub__get_context"]) {
      const request = { ...SCOPE, actorId: "agent_codex", surface: "codex" as const,
        name: "retry alias", targetKind: "tool" as const, targetToolName: alias,
        nextRunAt: "2026-10-08T00:00:00.000Z", idempotencyKey: `alias-key-${alias}` };
      const first = store.createWorkflowSchedule(request);
      const receiptCount = store.snapshot().receipts.length;
      const retry = store.createWorkflowSchedule(request);
      const canonicalRetry = store.createWorkflowSchedule({ ...request, targetToolName: "hub.get_context" });
      expect(first.schedule.targetToolName).toBe("hub.get_context");
      expect(retry.existing).toBe(true);
      expect(retry.schedule.id).toBe(first.schedule.id);
      expect(canonicalRetry.schedule.id).toBe(first.schedule.id);
      expect(retry.receipt.id).toBe(first.receipt.id);
      expect(store.snapshot().receipts).toHaveLength(receiptCount);
      expect(store.snapshot().workflowSchedules.filter((schedule) => schedule.metadata?.idempotencyKey === request.idempotencyKey)).toHaveLength(1);
      expect(() => store.createWorkflowSchedule({ ...request, targetToolName: "hub.invoke_tool" }))
        .toThrow(/^Workflow schedule idempotency key conflicts with a different target\.$/);
    }
  });

  it("recognizes a known stored legacy alias without rewriting the schedule", () => {
    const store = openStore("memory");
    const request = { ...SCOPE, actorId: "agent_codex", surface: "codex" as const,
      name: "legacy retry", targetKind: "tool" as const, targetToolName: "hub_get_context",
      nextRunAt: "2026-10-08T00:00:00.000Z", idempotencyKey: "legacy-alias-key" };
    const first = store.createWorkflowSchedule(request);
    first.schedule.targetToolName = "mcp__hub__get_context";
    const receiptCount = store.snapshot().receipts.length;
    const retry = store.createWorkflowSchedule(request);
    expect(retry.existing).toBe(true);
    expect(retry.schedule.id).toBe(first.schedule.id);
    expect(retry.schedule.targetToolName).toBe("mcp__hub__get_context");
    expect(store.snapshot().receipts).toHaveLength(receiptCount);
  });

  it.each(BACKENDS)("keeps a name absent from the catalog verbatim on %s", (backend) => {
    const store = openStore(backend);
    const schedule = store.createWorkflowSchedule({
      ...SCOPE, actorId: "agent_codex", surface: "codex",
      name: "missing", targetKind: "tool", targetToolName: "bench-l2-run", nextRunAt: "2026-10-08T00:00:00.000Z"
    });
    const trigger = store.registerTrigger({
      ...SCOPE, actorId: "agent_codex",
      kind: "webhook", managedBy: "code", name: "missing", sourceProvider: "github",
      sourceEvent: "pull_request.opened", targetToolName: "___"
    });

    expect(schedule.schedule.targetToolName).toBe("bench-l2-run");
    expect(trigger.registration.targetToolName).toBe("___");
  });

  it.each(BACKENDS)("still refuses a tool schedule with no target on %s", (backend) => {
    const store = openStore(backend);
    expect(() => store.createWorkflowSchedule({
      ...SCOPE, actorId: "agent_codex", surface: "codex",
      name: "no target", targetKind: "tool", nextRunAt: "2026-10-08T00:00:00.000Z"
    })).toThrow(/^Workflow schedule targeting a tool requires targetToolName\.$/);
  });
});

describe("tool target canonicalization respects the acting seat", () => {
  function privateTargetStore() {
    const store = openStore("memory");
    const dataset = store.snapshot();
    const template = dataset.actors.find((actor) => actor.id === "agent_codex")!;
    dataset.actors.push({ ...template, id: "agent_target_editor", ownerId: "user_ayse" });
    const tool = { ...scopedDottedTool(dataset), id: "opaque-target-id",
      name: "review.private_catalog_name", providerToolSlug: "PRIVATE_PROVIDER_ALIAS" };
    dataset.tools.push(tool);
    dataset.resourceMarkings.push({ id: "private-target-marking", workspaceId: SCOPE.workspaceId,
      resourceKind: "tool", resourceId: tool.id, audience: "seat-private", maxAudience: "seat-private",
      seatOwnerId: "user_avenox", createdAt: "2026-10-08T00:00:00.000Z", updatedAt: "2026-10-08T00:00:00.000Z" });
    return { store, tool };
  }

  it.each(["opaque-target-id", "PRIVATE_PROVIDER_ALIAS"])("keeps an unreadable target indistinguishable from an unknown target (%s)", (alias) => {
    const { store, tool } = privateTargetStore();
    const dataset = store.snapshot();
    const scope = { ...SCOPE, actorId: "agent_target_editor" };
    const viewer = resolveResourceViewer(dataset, scope.workspaceId, scope.actorId, scope);
    expect(isAudienceReadable({ dataset, viewer, resource: tool, resourceKind: "tool" })).toBe(false);
    const schedule = store.createWorkflowSchedule({ ...scope, surface: "codex", name: "private target",
      targetKind: "tool", targetToolName: alias, nextRunAt: "2026-10-08T00:00:00.000Z", idempotencyKey: "private-target-key" });
    const receiptCount = dataset.receipts.length;
    expect.soft(schedule.schedule.targetToolName).toBe(alias);
    const retry = store.createWorkflowSchedule({ ...scope, surface: "codex", name: "private target",
      targetKind: "tool", targetToolName: alias, nextRunAt: "2026-10-08T00:00:00.000Z", idempotencyKey: "private-target-key" });
    expect(retry.schedule.id).toBe(schedule.schedule.id);
    expect(dataset.receipts).toHaveLength(receiptCount);
    for (const actorId of [scope.actorId, "user_ayse"]) {
      const trigger = store.registerTrigger({ ...SCOPE, actorId, kind: "webhook", managedBy: "code",
        name: `hidden-${actorId}`, sourceProvider: "fixture", sourceEvent: "changed", targetToolName: alias });
      expect.soft(trigger.registration.targetToolName).toBe(alias);
      expect(trigger.registration.ownerId).toBe("user_ayse");
    }
  });

  it("canonicalizes a human caller's own private tool using its verified principal", () => {
    const { store, tool } = privateTargetStore();
    const dataset = store.snapshot();
    dataset.resourceMarkings.find((marking) => marking.resourceId === tool.id)!.seatOwnerId = "user_ayse";
    const viewer = resolveResourceViewerByOwner(dataset, SCOPE.workspaceId, "user_ayse", SCOPE);
    expect(isAudienceReadable({ dataset, viewer, resource: tool, resourceKind: "tool" })).toBe(true);
    const trigger = store.registerTrigger({ ...SCOPE, actorId: "user_ayse", kind: "webhook", managedBy: "code",
      name: "human-private", sourceProvider: "fixture", sourceEvent: "changed", targetToolName: tool.id });
    expect(trigger.registration.targetToolName).toBe(tool.name);
    expect(trigger.registration.actorId).toBeUndefined();
  });
});
