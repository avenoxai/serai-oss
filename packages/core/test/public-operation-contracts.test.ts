import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import {
  parsePublicOperationInput, publicOperationContracts, PublicOperationInputError,
  PUBLIC_OPERATION_BRIEF_CYCLE_DEFAULT, PUBLIC_OPERATION_LIST_DEFAULT, PUBLIC_OPERATION_LIST_MAX,
  type PublicOperationName
} from "../src/public-operation-contracts.js";
import { validateCatalogToolInput } from "../src/tool-router/input-validation.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "cli" as const };
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime("2026-10-01T12:00:00.000Z"); });
afterEach(() => vi.useRealTimers());

describe("shared public operation contracts", () => {
  it("retains the complete sixteen-tool family in the real surface inventory", () => {
    const run = spawnSync(process.execPath, ["scripts/surface-parity-inventory.mjs", "--json", "--no-check"], {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8"
    });
    expect(run.status, run.stderr).toBe(0);
    const names = JSON.parse(run.stdout).items.mcpRegisteredTools;
    expect(Object.keys(publicOperationContracts)).toHaveLength(16);
    for (const name of Object.keys(publicOperationContracts)) expect(names).toContain(name.replace("hub.", "hub_"));
  });

  it("makes intentional list conventions explicit and rejects unsupported limits", () => {
    for (const name of ["hub.dataset_list", "hub.operation_list"] as const) {
      expect(parsePublicOperationInput(name, {})).toEqual({ limit: PUBLIC_OPERATION_LIST_DEFAULT });
      expect(parsePublicOperationInput(name, {}, { transport: "cli" }).limit).toBeUndefined();
      expect(parsePublicOperationInput(name, { limit: 0 }, { transport: "cli" })).toEqual({ limit: 0 });
      for (const limit of [-1, 0, 1.5, PUBLIC_OPERATION_LIST_MAX + 1, null, "20"]) {
        expect(() => parsePublicOperationInput(name, { limit })).toThrow(PublicOperationInputError);
      }
    }
    expect(PUBLIC_OPERATION_BRIEF_CYCLE_DEFAULT).toBe(3);
    expect(parsePublicOperationInput("hub.operation_brief", { operationRef: "fixture", cycleLimit: 0 }).cycleLimit).toBe(0);
  });

  it("bounds error output without echoing caller values or arbitrary key names", () => {
    const secret = ["sk", "FAKE_TEST_TOKEN_invalid_cell"].join("-");
    let failure: unknown;
    try {
      parsePublicOperationInput("hub.dataset_ingest", {
        datasetRef: "fixture", rows: Array.from({ length: 100 }, () => ({ values: { [secret]: { secret } } }))
      });
    } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(PublicOperationInputError);
    const error = failure as PublicOperationInputError;
    expect(error.fieldErrors.length).toBeLessThanOrEqual(16);
    expect(error.omittedIssueCount).toBeGreaterThan(0);
    expect(error.message).not.toContain(secret);
    expect(JSON.stringify(error.fieldErrors)).not.toContain(secret);
  });

  it.each([
    ["hub.operation_cycle_close", { cycleId: "fixture", outcomeSummary: "done", reportedKpis: { throughput: "invalid" } }],
    ["hub.dataset_query", { dataset: "fixture", where: [{ field: "values.count", op: "eq", value: 2, ignoredCondition: true }] }],
    ["hub.dataset_ingest", { datasetRef: "fixture", rows: [{ values: { count: 2 }, ignoredDimension: true }] }],
    ["hub.operation_list", { limit: -1 }]
  ] as const)("refuses unsupported %s shape even when a customized raw catalog permits it", async (toolName, toolInput) => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find(candidate => candidate.name === toolName)!;
    tool.inputSchema = { type: "object", additionalProperties: true };
    const store = new InMemoryHubStore(dataset);
    const beforeApprovals = store.snapshot().approvals.length;
    const result = await invokeToolThroughHub({ store, ...scope, toolName, toolInput, enrichment: false });
    expect(result.decision).toBe("failed");
    expect(result.receipt.metadata?.finalizationStage).toBe("input_validation_failed");
    expect(result.receipt.metadata?.inputSchemaKind).toBe("json-schema");
    expect(store.snapshot().approvals).toHaveLength(beforeApprovals);
  });

  it("treats an undefined value as transport omission, exactly like the compact catalog check", async () => {
    const dataset = createDemoDataset();
    const name: PublicOperationName = "hub.dataset_describe";
    const tool = dataset.tools.find(candidate => candidate.name === name)!;
    // Object-literal adapters keep optional keys with `undefined`; JSON cannot author them.
    expect(() => validateCatalogToolInput(name, tool.inputSchema, { datasetRef: "fixture", projectId: undefined })).not.toThrow();
    expect(() => validateCatalogToolInput(name, tool.inputSchema, { datasetRef: "fixture", projectId: "proj_serai" }))
      .toThrow(/unadvertised input field "projectId"/);
    tool.inputSchema = { type: "object", additionalProperties: true };
    expect(() => validateCatalogToolInput(name, tool.inputSchema, { datasetRef: "fixture", projectId: undefined })).not.toThrow();
    expect(() => validateCatalogToolInput(name, tool.inputSchema, { datasetRef: "fixture", projectId: "proj_serai" }))
      .toThrow(/Invalid field \$input for hub\.dataset_describe/);
  });

  it("keeps missing-field preflight separate from execution-time requiredness", async () => {
    const dataset = createDemoDataset();
    const name: PublicOperationName = "hub.dataset_describe";
    const tool = dataset.tools.find(candidate => candidate.name === name)!;
    expect(() => validateCatalogToolInput(name, tool.inputSchema, {})).not.toThrow();
    expect(() => parsePublicOperationInput(name, {})).toThrow(PublicOperationInputError);
    const result = await invokeToolThroughHub({ store: new InMemoryHubStore(dataset), ...scope, toolName: name, toolInput: {}, enrichment: false });
    expect(result.decision).toBe("failed");
    expect(result.reason).toContain("requires datasetRef");
  });
});
