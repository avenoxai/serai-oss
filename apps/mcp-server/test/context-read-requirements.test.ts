import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  contextReadHydrationOptions,
  createDemoDataset,
  resolveContextReadRequirements,
  setDatasetHydrationDiagnostics,
  type HubDataset,
  type SqliteHubStore
} from "@serai/core";
import { mcpToolRefreshSections } from "../src/refresh-sections.js";

let runtime: typeof import("../src/server-context.js");
const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
const generatedAt = "2026-10-09T00:00:00.000Z";
let dataset: HubDataset;

beforeAll(async () => {
  vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
  runtime = await import("../src/server-context.js");
});
afterAll(() => vi.unstubAllEnvs());
beforeEach(() => {
  dataset = runtime.getRuntimeStore().snapshot();
  Object.assign(dataset, createDemoDataset());
  setDatasetHydrationDiagnostics(dataset, { source: "derived", generatedAt, degraded: false, tables: [] });
});

describe("MCP context read requirements at real callsites", () => {
  it.each(["documents", "memories", "receipts", "skills", "contractBody"])("uses the shared targeted plan for %s", rel => {
    const input = { uri: `serai://context/snapshot_read_requirement/${rel}` };
    const plan = resolveContextReadRequirements({ mode: "resource", rel });
    const options = runtime.hydrateOptionsForMcpTool("hub_read_context_resource", input);
    expect(options.contextReadRequirements).toEqual(plan);
    expect(options.sections).toEqual(mcpToolRefreshSections("hub_read_context_resource", input));
    expect(options.requiredSections).toEqual(plan.requiredSections);
    expect(options.sections).not.toContain("retrieval");
    expect(options.sections).not.toContain("execution");
  });

  it("refuses a widened declared plan at the actual runtime hydrate boundary", async () => {
    const plan = resolveContextReadRequirements({ mode: "resource", rel: "receipts" });
    await expect(runtime.hydrateRuntimeStore(scope, {
      ...contextReadHydrationOptions(plan), sections: [...plan.sections, "memory"]
    })).rejects.toMatchObject({ reason: "read-plan-mismatch" });
  });

  it.each([
    { framePurpose: "boot", externalMemory: true },
    { framePurpose: "gate", externalMemory: false },
    { framePurpose: "reanchor", externalMemory: true, knownStateHash: "cached_state" }
  ] as const)("refuses missing authority before $framePurpose can use a fallback snapshot", async input => {
    const plan = resolveContextReadRequirements();
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase", generatedAt, degraded: false,
      readCoverage: { ...scope, selectedSections: plan.sections, appliedSections: plan.sections, reusedSections: [] },
      tables: [{ table: "resource_scope_bindings", facet: "resourceAudience", status: "absent", returned: 0 }]
    });
    const receiptsBefore = dataset.retrievalReceipts.length;
    await expect(runtime.getRuntimeContext({ ...scope, actorId: "agent_codex", surface: "codex", ...input }))
      .rejects.toMatchObject({ code: "context_read_requirements_unavailable", sections: ["resourceAudience"] });
    expect(dataset.retrievalReceipts).toHaveLength(receiptsBefore);
  });

  it("returns explicit optional degradation with the exact freshly resolved tuning", async () => {
    const plan = resolveContextReadRequirements();
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase", generatedAt, degraded: true, degradedFacets: ["memory"],
      readCoverage: { ...scope, selectedSections: plan.sections,
        appliedSections: plan.sections.filter(section => section !== "memory"), reusedSections: [] },
      tables: [{ table: "memories", facet: "memory", status: "degraded", returned: 0 }]
    });
    dataset.workspaceTuningOverrides = [{ id: "active_tuning", workspaceId: scope.workspaceId, revision: 2,
      values: { "retrieval.rrfK": 40 }, status: "active", proposedBy: "agent_codex", proposedAt: generatedAt }];
    const result = await runtime.getRuntimeContextOrDegraded({
      ...scope, actorId: "agent_codex", surface: "codex", framePurpose: "gate"
    });
    if ("degraded" in result) throw new Error("Known local workspace unexpectedly refused.");
    expect(result.bundle.diagnostics.hydration).toMatchObject({ degraded: true, degradedFacets: ["memory"] });
    expect(result.tuning.knobs["retrieval.rrfK"]!.value).toBe(40);
    expect(result.tuning.tuningVersion).toContain("+ws.2");
  });

  it("reads peer-committed SQLite resource content without invoking a full context read", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-mcp-context-sqlite-"));
    const databasePath = join(directory, "context.sqlite");
    vi.useFakeTimers();
    vi.setSystemTime(new Date(generatedAt));
    vi.stubEnv("SERAI_STORE_MODE", "sqlite");
    vi.stubEnv("SERAI_STORE_PATH", databasePath);
    vi.stubEnv("SERAI_SQLITE_CREATE_IF_MISSING", "1");
    vi.stubEnv("SERAI_AUTH_MODE", "local");
    vi.stubEnv("SERAI_MCP_SURFACE", "mcp");
    // A separate runtime instance owns the reader connection. Both connections use the
    // real SQLite journal and public store APIs; no database/fetch implementation is replaced.
    vi.resetModules();
    const currentRuntime = await import("../src/server-context.js");
    const core = await import("@serai/core");
    const { registerContextTools } = await import("../src/tools/context.js");
    registerContextTools();
    currentRuntime.toolLoader.loadTool("hub_read_context_resource");
    const reader = currentRuntime.getRuntimeStore() as SqliteHubStore;
    expect(reader.capabilities.backendKind).toBe("sqlite");
    const peer = new core.SqliteHubStore(core.createDemoDataset(), databasePath);
    const compile = vi.spyOn(reader, "getContext");
    const read = async (uri = "serai://context/previous-sqlite-observation/memories") => {
      const result = await currentRuntime.dispatchActiveToolCall("hub_read_context_resource", {
        ...scope, actorId: "agent_codex", surface: "mcp", uri, maxTokens: 16000
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      return JSON.parse(result.content[0]?.text ?? "{}");
    };
    try {
      const initial = await read();
      const prior = peer.snapshot().memories.find(row => initial.section.some((item: { id: string }) => item.id === row.id))!;
      expect(prior).toBeDefined();
      const replacement = peer.appendMemory({ ...prior, id: "memory_peer_context_current",
        content: "Current context truth committed by another SQLite connection.", createdAt: generatedAt });
      expect(reader.snapshot().memories.some(row => row.id === replacement.id)).toBe(false);
      const current = await read(initial.uri);
      expect(current.section.find((row: { id: string }) => row.id === replacement.id)?.content).toBe(replacement.content);
      expect(current.section.some((row: { id: string }) => row.id === prior.id)).toBe(false);
      expect(current.continuation.contentHash).not.toBe(initial.continuation.contentHash);
      expect(compile).not.toHaveBeenCalled();
    } finally {
      compile.mockRestore();
      peer.close();
      reader.close();
      vi.useRealTimers();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
