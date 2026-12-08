import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset, InMemoryHubStore, invokeToolThroughHub, publicOperationContracts,
  type DatasetRowSchema, type HubStore, type PublicOperationName
} from "@serai/core";
import { createTunnelMcpHandler } from "../src/http.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const ROW_SCHEMA: DatasetRowSchema = { type: "object", properties: { count: { type: "number" } }, required: ["count"] };
const httpConfig = { staticToken: "fixture-operation-tunnel", staticWorkspaceId: SCOPE.workspaceId, staticActorId: SCOPE.actorId, required: true };
type Surface = "native" | "stdio" | "http";

function payload(result: any): any {
  return JSON.parse(result.content.find((entry: any) => entry.type === "text").text);
}

describe("public operation contracts through real native, MCP and HTTP wrappers", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "serai-operation-contract-"));
  let client: Client;
  let server: any;
  let runtimeStore: HubStore;

  beforeAll(async () => {
    mkdirSync(join(repoRoot, ".git"));
    mkdirSync(join(repoRoot, ".serai"));
    writeFileSync(join(repoRoot, ".serai", "config.json"), JSON.stringify({ workspace: SCOPE.workspaceId, project: SCOPE.projectId, schemaVersion: 1 }));
    vi.stubEnv("SERAI_MCP_NO_AUTOSTART", "1");
    vi.stubEnv("SERAI_RUNTIME_MODE", "demo");
    vi.stubEnv("SERAI_AUTH_MODE", "demo");
    vi.stubEnv("SERAI_REPO_ROOT", repoRoot);
    vi.stubEnv("SERAI_STORE_PATH", "");
    const context = await import("../src/server-context.js");
    await import("../src/index.js");
    server = context.server;
    runtimeStore = context.getRuntimeStore();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "public-operation-conformance", version: "1.0.0" });
    await client.connect(clientTransport);
    await client.callTool({ name: "hub_load_tools", arguments: { domain: "operations" } });
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-10-01T12:00:00.000Z");
    // The server's fixture store is intentionally long-lived; each test replaces its data with
    // a fresh demo seed, never a mocked core method, database implementation or crypto primitive.
    Object.assign(runtimeStore.snapshot(), createDemoDataset());
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => {
    await client?.close();
    await server?.close();
    vi.unstubAllEnvs();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  function surfaceCall(surface: Surface, store: HubStore) {
    const tunnel = createTunnelMcpHandler({ store, config: httpConfig });
    return async (name: PublicOperationName, input: Record<string, unknown>, approvalId?: string) => {
      if (surface === "stdio") {
        return payload(await client.callTool({ name: name.replace("hub.", "hub_"), arguments: { ...SCOPE, ...input, ...(approvalId ? { approvalId } : {}) } }));
      }
      if (surface === "http") {
        const response = await tunnel({
          headers: { authorization: `Bearer ${httpConfig.staticToken}` },
          body: { tool: "hub_invoke_tool", input: { ...SCOPE, toolName: name, toolInput: input, approvalId, enrichment: { mode: "lean", executePrewarm: false } } }
        });
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return (response.body as any).result;
      }
      return invokeToolThroughHub({ store, ...SCOPE, surface: "cli", toolName: name, toolInput: input, approvalId, enrichment: false });
    };
  }

  async function approved(
    store: HubStore, call: ReturnType<typeof surfaceCall>, name: PublicOperationName, input: Record<string, unknown>
  ): Promise<any> {
    let result = await call(name, input);
    if (result.decision === "needs_approval") {
      expect(result.approval?.id).toBeTruthy();
      store.decideApproval({ ...SCOPE, approvalId: result.approval.id, decision: "approved", decidedBy: "user_avenox", ownerOverride: true, reason: "Fixture conformance approval" });
      result = await call(name, input, result.approval.id);
    }
    if (result.decision !== undefined) expect(result.decision, JSON.stringify(result)).toBe("executed");
    expect(result.error, JSON.stringify(result)).toBeUndefined();
    return result.output ?? result;
  }

  it.each<Surface>(["native", "stdio", "http"])("%s executes all sixteen operations with optional fields and governed approvals intact", async surface => {
    const store = surface === "stdio" ? runtimeStore : new InMemoryHubStore(createDemoDataset());
    const call = surfaceCall(surface, store);
    const covered = new Set<PublicOperationName>();
    const run = (name: PublicOperationName, input: Record<string, unknown>) => {
      covered.add(name);
      return approved(store, call, name, input);
    };
    const dataset = await run("hub.dataset_create", { name: "Input contract", slug: "input-contract", description: "All fields", rowSchema: ROW_SCHEMA, dims: ["channel"], metadata: { marker: "create" } });
    expect(dataset.record).toMatchObject({ slug: "input-contract", dims: ["channel"], description: "All fields", metadata: { marker: "create" } });
    const updatedDataset = await run("hub.dataset_update", { datasetRef: dataset.record.id, name: "Updated input contract", description: "", status: "active", metadata: { extra: true } });
    expect(updatedDataset.record).toMatchObject({ name: "Updated input contract", description: "", status: "active", metadata: { extra: true } });
    const ingest = await run("hub.dataset_ingest", {
      datasetRef: dataset.record.id, idempotencyKey: "contract-batch", sourceReceiptId: dataset.receipt?.id,
      metadata: { source: "conformance" }, rows: [
        { observedAt: "2026-09-30T12:00:00Z", dims: { channel: "a" }, values: { count: 3 } },
        { observedAt: "2026-09-30T13:00:00Z", dims: { channel: "b" }, values: { count: 8 } }
      ]
    });
    expect(ingest).toMatchObject({ rowCount: 2, idempotencyKey: "contract-batch" });
    const queried = await run("hub.dataset_query", {
      dataset: dataset.record.id, where: [{ field: "values.count", op: "gte", value: 4 }], groupBy: ["dims.channel"],
      aggregates: [{ fn: "sum", field: "values.count", as: "countTotal" }], orderBy: [{ field: "countTotal", dir: "desc" }], limit: 1
    });
    expect((queried.result ?? queried).groups).toEqual([{ group: { "dims.channel": "b" }, values: { countTotal: 8 } }]);
    expect((await run("hub.dataset_describe", { datasetRef: dataset.record.id })).dataset).toMatchObject({ rowCount: 2, dims: ["channel"] });
    expect((await run("hub.dataset_list", { limit: 1 })).datasets).toHaveLength(1);

    const refs = { goalProfileId: "goal-fixture", recipeId: "recipe-fixture", playbookSkillSlug: "skill-fixture", runbookDocumentId: "document-fixture", scheduleId: "schedule-fixture" };
    const operation = await run("hub.operation_create", { name: "Contract operation", slug: "contract-operation", objective: "Keep every field", status: "draft", kpis: [{ key: "manual", direction: "gte", target: 10 }], ...refs, metadata: { marker: "operation" } });
    expect(operation.record).toMatchObject({ ...refs, objective: "Keep every field", status: "draft", metadata: { marker: "operation" } });
    const update = await run("hub.operation_update", { operationRef: operation.record.id, name: "Updated operation", objective: "", ...Object.fromEntries(Object.keys(refs).map(key => [key, null])) });
    expect(update.record).toMatchObject({ name: "Updated operation", objective: "" });
    for (const key of Object.keys(refs)) expect(update.record[key]).toBeUndefined();
    expect((await run("hub.operation_set_status", { operationRef: operation.record.id, status: "active" })).record.status).toBe("active");
    await run("hub.operation_link_dataset", { operationRef: operation.record.id, datasetRef: dataset.record.id, role: "read" });
    const openInput = {
      operationRef: operation.record.id, assignedActorId: SCOPE.actorId, intervalMinutes: 60,
      dueAt: "2026-10-03T00:00:00Z"
    };
    const opened = await run("hub.operation_cycle_open", { ...openInput, idempotencyKey: "contract-cycle" });
    expect(opened.cycle.windowEnd).toBe(openInput.dueAt);
    expect(opened.cycle.windowStart).toBe("2026-10-02T23:00:00.000Z");
    const closed = await run("hub.operation_cycle_close", { cycleId: opened.cycle.id, outcomeSummary: "Measured all fields", nextCycleNotes: "Carry this forward", reportedKpis: { manual: 7 } });
    expect(closed.cycle).toMatchObject({ status: "completed", outcomeSummary: "Measured all fields", nextCycleNotes: "Carry this forward", kpiMeasurements: { manual: { value: 7 } } });
    expect((await run("hub.operation_brief", { operationRef: operation.record.id, cycleLimit: 0 })).brief.recentCycles).toHaveLength(0);
    expect((await run("hub.operation_list", { limit: 1 })).operations).toHaveLength(1);
    const next = await run("hub.operation_cycle_open", {
      ...openInput, idempotencyKey: "contract-cycle-next", windowStart: "2026-10-03T00:00:00Z", windowEnd: "2026-10-03T01:00:00Z"
    });
    expect(next.cycle).toMatchObject({ windowStart: "2026-10-03T00:00:00Z", windowEnd: "2026-10-03T01:00:00Z" });
    expect((await run("hub.operation_cycle_abandon", { cycleId: next.cycle.id, reason: "Fixture complete" })).cycle.status).toBe("abandoned");
    await run("hub.dataset_void_ingest", { ingestId: ingest.ingest.id, reason: "Fixture complete" });
    expect((await run("hub.dataset_describe", { datasetRef: dataset.record.id })).dataset.rowCount).toBe(0);
    expect([...covered].sort()).toEqual(Object.keys(publicOperationContracts).sort());
  });

  it("MCP and HTTP keep the bounded 50 default while CLI omission remains a separate convention", async () => {
    const seed = createDemoDataset();
    seed.datasets = Array.from({ length: 55 }, (_, index) => ({
      id: `dataset-${index}`, workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, scope: "project" as const,
      ownerId: "user_avenox", name: `Dataset ${index}`, slug: `dataset-${index}`, description: "", status: "active" as const,
      rowSchema: ROW_SCHEMA, dims: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z"
    }));
    Object.assign(runtimeStore.snapshot(), seed);
    expect(payload(await client.callTool({ name: "hub_dataset_list", arguments: SCOPE })).datasets).toHaveLength(50);
    const http = await surfaceCall("http", new InMemoryHubStore(seed))("hub.dataset_list", {});
    expect(http.output.datasets).toHaveLength(50);
    const { handleDatasetsCommand } = await import("../../cli/src/handlers/datasets.js");
    const listed = await handleDatasetsCommand({ command: "datasets", flags: {}, argv: ["datasets"], runtimeStore: new InMemoryHubStore(seed), ...SCOPE, invokeGovernedCliTool: async () => ({}) }) as any;
    expect(listed.datasets).toHaveLength(55);
  });

  it.each([false, true])("rejects dropped top-level and nested fields on MCP (viaHubCall=%s)", async viaHubCall => {
    for (const input of [
      { dataset: "fixture", unsupportedFilter: { private: "not echoed" } },
      { dataset: "fixture", where: [{ field: "values.count", op: "eq", value: 2, ignored: true }] },
      { dataset: "fixture", where: [{ field: "values.count", op: "eq", value: null }] }
    ]) {
      const result = await client.callTool(viaHubCall
        ? { name: "hub_call", arguments: { tool: "hub_dataset_query", input: { ...SCOPE, ...input } } }
        : { name: "hub_dataset_query", arguments: { ...SCOPE, ...input } });
      expect(result.isError).toBe(true);
      expect(payload(result)).toMatchObject({ error: "invalid_tool_input", requestedTool: "hub_dataset_query" });
    }
  });

  it.each([false, true])("redacts caller field names from both refusal channels (viaHubCall=%s)", async viaHubCall => {
    const secret = ["sk", "FAKE_TEST_TOKEN_refusal_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    for (const [name, input, expectedField] of [
      ["hub_dataset_list", { [secret]: true }, "$input"],
      ["hub_dataset_ingest", { datasetRef: "fixture", rows: [{ values: {}, dims: { [secret]: 42 } }] }, "rows.0.dims.*"],
      ["hub_dataset_ingest", { datasetRef: "fixture", rows: [{ values: {}, dims: { privateCustomerLabel: 42 } }] }, "rows.0.dims.*"]
    ] as const) {
      const result = await client.callTool(viaHubCall
        ? { name: "hub_call", arguments: { tool: name, input: { ...SCOPE, ...input } } }
        : { name, arguments: { ...SCOPE, ...input } });
      expect(result.isError).toBe(true);
      const textPayload = payload(result);
      for (const body of [textPayload, result.structuredContent]) {
        expect(JSON.stringify(body)).not.toContain(secret);
        expect(JSON.stringify(body)).not.toContain("privateCustomerLabel");
        expect(body).toMatchObject({
          error: "invalid_tool_input", requestedTool: name,
          rejectedFields: [{ field: expectedField }], failure: { code: "INVALID_TOOL_INPUT" }
        });
      }
      expect(result.structuredContent).toEqual(textPayload);
    }
  });

  it.each([false, true])("distinguishes safe unknown fields so callers can repair both typos (viaHubCall=%s)", async viaHubCall => {
    const input = { ...SCOPE, limmit: 5, limt: 6 };
    const result = await client.callTool(viaHubCall
      ? { name: "hub_call", arguments: { tool: "hub_dataset_list", input } }
      : { name: "hub_dataset_list", arguments: input });
    expect(result.isError).toBe(true);
    for (const body of [payload(result), result.structuredContent]) {
      expect(body).toMatchObject({ rejectedFields: [
        { field: "limmit", code: "unsupported_field" },
        { field: "limt", code: "unsupported_field" }
      ] });
    }
  });
});
