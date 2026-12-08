import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDbRequestRecorder, DB_FIXTURE_KEY, DB_FIXTURE_URL, DB_NOW, DB_SCOPE, pinDbBudgetEnv, reportDbBaseline } from "../../../packages/core/test/helpers/db-request-recorder.js";

const actorId = "10000000-0000-4000-8000-000000000010";
const noteId = "10000000-0000-4000-8000-000000000020";
let restoreEnv: () => void;
let recorder: ReturnType<typeof createDbRequestRecorder>;
beforeEach(() => {
  restoreEnv = pinDbBudgetEnv("schema-v2-off");
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DB_NOW);
  for (const key of ["SERAI_HUB_TOKEN", "SERAI_HUB_TOKEN_SECRET", "SUPABASE_JWT_SECRET", "SERAI_AGENT_TOKEN", "SERAI_REPO_ROOT", "SERAI_RUNTIME_MODE", "SERAI_STORE_PATH"]) vi.stubEnv(key, "");
  // Pin telemetry off so random durable-runtime sampling cannot change this hydration budget.
  vi.stubEnv("SERAI_BENCH_TRACE", "0");
  vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
  vi.stubEnv("SERAI_MCP_SURFACE", "mcp");
  vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
  vi.stubEnv("SUPABASE_URL", DB_FIXTURE_URL);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", DB_FIXTURE_URL);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", DB_FIXTURE_KEY);
  vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "off");
  recorder ??= createDbRequestRecorder((request) => {
    if (request.method !== "GET") return { body: [] };
    if (request.table === "agent_identities") return { body: [{ id: actorId, workspace_id: DB_SCOPE.workspaceId, owner_id: "10000000-0000-4000-8000-000000000003", surface: "mcp", runtime_family: "coding-agent", connection_mode: "local", capabilities: [], display_name: "Fixture", label: "Fixture" }] };
    if (request.table === "scratchpad_notes") return { body: [{ id: noteId, workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, scope: "project", actor_id: actorId, surface: "mcp", kind: "bug", status: "open", body: "Scratchpad consumer must retain this finding", created_at: DB_NOW, updated_at: DB_NOW, metadata: {} }] };
    return undefined;
  });
  recorder.reset();
  vi.stubGlobal("fetch", recorder.fetch);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); restoreEnv(); });

async function execute(name: string, input: Record<string, unknown> = {}) {
  const context = await import("../src/server-context.js");
  (await import("../src/tools/scratchpad.js")).registerScratchpadTools();
  (await import("../src/tools/agents.js")).registerAgentsTools();
  const entry = context.toolLoader.getEntry(name);
  if (!entry) throw new Error(`Missing registered handler ${name}`);
  const response = await context.executeToolEntry(name, entry, { ...DB_SCOPE, actorId, surface: "mcp", ...input });
  return JSON.parse(response.content[0].text);
}

describe("MCP physical operation diets", () => {
  it("serves scratchpad data through the real registered handler on a cold store", async () => {
    const output = await execute("hub_scratchpad_get", { noteId });
    expect(output.note).toMatchObject({ id: noteId, body: "Scratchpad consumer must retain this finding" });
    expect(recorder.requests.filter((r) => r.table === "scratchpad_notes")).toHaveLength(1);
    reportDbBaseline("MCP scratchpad get", recorder.requests);
  });

  it("evaluates liveness without reading scratchpad history", async () => {
    const output = await execute("hub_evaluate_run_liveness", { runId: "10000000-0000-4000-8000-000000000099", now: DB_NOW });
    reportDbBaseline("MCP liveness diet", recorder.requests);
    expect(output.materialized).toBe(false);
    expect(recorder.requests.length).toBeLessThanOrEqual(33);
    expect(recorder.requests.some((r) => r.table === "scratchpad_notes")).toBe(false);
    // Kernel is unconditionally read by each refresh in the current store contract.
    // Removing the second read needs a retained-identity seam in L-C/L-D, not a diet omission.
    expect(recorder.requests.filter((r) => r.table === "agent_identities")).toHaveLength(2);
  });
});
