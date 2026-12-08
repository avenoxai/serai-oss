import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  NATIVE_MEMORY_RECORD_INPUT_SCHEMA,
  NATIVE_MEMORY_RECORD_PREDECESSOR_INPUT_SCHEMAS
} from "../src/agent-enrollment.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import {
  applyToolCatalogReconcile,
  planToolCatalogReconcile
} from "../src/tool-catalog-reconcile.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { HubDataset, ReconcileMemoryProposal, ToolCatalogEntry } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai"
};
const actorId = "agent_codex";

function proposal(): ReconcileMemoryProposal {
  return {
    operation: "NOOP",
    priors: [],
    sourceReceiptIds: ["receipt_context"],
    rationale: "The existing memory remains authoritative."
  };
}

function datasetWithMemoryRow(
  transform: (row: ToolCatalogEntry) => ToolCatalogEntry
): HubDataset {
  const dataset = createDemoDataset();
  dataset.tools = dataset.tools.map((tool) =>
    tool.name === "hub.record_memory" ? transform(tool) : tool
  );
  return dataset;
}

function customNamespaceMemoryRow(
  row: ToolCatalogEntry,
  inputSchema: Record<string, unknown>
): ToolCatalogEntry {
  return {
    ...row,
    id: "tool_operator_namespace_memory",
    namespace: "operator.custom",
    description: "Operator namespace memory route",
    providerToolSlug: "operator.record_memory",
    executorBackend: "local-mcp",
    allowedSurfaces: ["cli"],
    inputSchema,
    riskLevel: "destructive",
    requiresApproval: false,
    status: "disabled",
    metadata: { owner: "operator", schemaPolicy: "custom-namespace" }
  };
}

describe("guarded hub.record_memory catalog schema upgrade", () => {
  it("fails through the real router with the stored predecessor and passes schema validation after governed reconcile", async () => {
    const dataset = datasetWithMemoryRow((row) => ({
      ...row,
      inputSchema: { ...NATIVE_MEMORY_RECORD_PREDECESSOR_INPUT_SCHEMAS[0] }
    }));
    const store = new InMemoryHubStore(dataset);
    const before = await invokeToolThroughHub({
      store,
      ...scope,
      actorId,
      surface: "codex",
      toolName: "hub.record_memory",
      toolInput: proposal(),
      idempotencyKey: "catalog-before",
      enrichment: false
    });
    expect(before).toMatchObject({
      decision: "failed",
      receipt: {
        status: "failed",
        metadata: {
          finalizationStage: "input_validation_failed",
          inputValidationCode: "invalid_tool_input",
          inputValidationField: "operation"
        }
      }
    });

    const plan = planToolCatalogReconcile({ ...scope, dataset: store.snapshot() });
    expect(plan.update).toEqual([
      expect.objectContaining({
        name: "hub.record_memory",
        changedFields: ["inputSchema"],
        after: expect.objectContaining({ inputSchema: NATIVE_MEMORY_RECORD_INPUT_SCHEMA })
      })
    ]);
    const applied = await applyToolCatalogReconcile(store, {
      ...scope,
      actorId,
      expectedPlanHash: plan.planHash,
      plan
    });
    expect(applied.status).toBe("executed");
    expect(applied.versions).toHaveLength(1);

    const after = await invokeToolThroughHub({
      store,
      ...scope,
      actorId,
      surface: "codex",
      toolName: "hub.record_memory",
      toolInput: proposal(),
      idempotencyKey: "catalog-after",
      enrichment: false
    });
    expect(after.decision).toBe("needs_approval");
    expect(after.receipt.metadata?.finalizationStage).not.toBe("input_validation_failed");
  });

  it("persists the explicit upgrade in JSONL while preserving id, scope, disable, risk, and approval posture", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-memory-catalog-upgrade-"));
    const path = join(directory, "events.jsonl");
    const liveId = "tool_operator_preserved_memory";
    const initial = datasetWithMemoryRow((row) => ({
      ...row,
      id: liveId,
      scope: "project",
      projectId: scope.projectId,
      status: "disabled",
      riskLevel: "external",
      requiresApproval: false,
      inputSchema: { ...NATIVE_MEMORY_RECORD_PREDECESSOR_INPUT_SCHEMAS[0] }
    }));
    try {
      const writer = new JsonlHubStore(initial, path);
      const plan = planToolCatalogReconcile({ ...scope, dataset: writer.snapshot() });
      expect(plan.update).toEqual([
        expect.objectContaining({
          name: "hub.record_memory",
          changedFields: ["inputSchema"],
          after: expect.objectContaining({
            id: liveId,
            scope: "project",
            projectId: scope.projectId,
            status: "disabled",
            riskLevel: "external",
            requiresApproval: false
          })
        })
      ]);

      const result = await applyToolCatalogReconcile(writer, {
        ...scope,
        actorId,
        expectedPlanHash: plan.planHash,
        plan
      });
      expect(result.status).toBe("executed");

      const replayed = new JsonlHubStore(initial, path);
      expect(replayed.snapshot().tools.find((tool) => tool.name === "hub.record_memory")).toMatchObject({
        id: liveId,
        scope: "project",
        projectId: scope.projectId,
        status: "disabled",
        riskLevel: "external",
        requiresApproval: false,
        inputSchema: NATIVE_MEMORY_RECORD_INPUT_SCHEMA
      });
      expect(replayed.snapshot().receipts).toEqual(expect.arrayContaining([
        expect.objectContaining({ toolName: "hub.reconcile_tool_catalog", status: "planned" }),
        expect.objectContaining({ toolName: "hub.reconcile_tool_catalog", status: "executed" })
      ]));
      expect(replayed.snapshot().resourceVersions).toEqual(expect.arrayContaining([
        expect.objectContaining({ resourceKind: "tool", resourceId: liveId })
      ]));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses customized or unknown stored schemas without mutating them", () => {
    const customSchema = { namespace: "string", operatorField: "string" };
    const dataset = datasetWithMemoryRow((row) => ({
      ...row,
      id: "tool_operator_custom_memory",
      inputSchema: customSchema,
      riskLevel: "destructive",
      requiresApproval: false,
      status: "disabled"
    }));
    const before = structuredClone(dataset.tools);

    expect(() => planToolCatalogReconcile({ ...scope, dataset })).toThrow(
      /refused hub\.record_memory row tool_operator_custom_memory.*customized or unknown.*Preserve the custom row.*rerun the dry run before apply/is
    );
    expect(dataset.tools).toEqual(before);
  });

  it.each([
    ["predecessor", NATIVE_MEMORY_RECORD_PREDECESSOR_INPUT_SCHEMAS[0]],
    ["current", NATIVE_MEMORY_RECORD_INPUT_SCHEMA]
  ] as const)("refuses a %s memory schema outside the canonical hub namespace without planning a mutation", (_kind, schema) => {
    const dataset = datasetWithMemoryRow((row) => customNamespaceMemoryRow(row, { ...schema }));
    const before = structuredClone(dataset.tools);

    expect(() => planToolCatalogReconcile({ ...scope, dataset })).toThrow(
      /refused hub\.record_memory row tool_operator_namespace_memory.*operator\.custom.*canonical native hub namespace.*No catalog changes were planned/is
    );
    expect(dataset.tools).toEqual(before);
  });

  it.each([
    ["predecessor", NATIVE_MEMORY_RECORD_PREDECESSOR_INPUT_SCHEMAS[0]],
    ["current", NATIVE_MEMORY_RECORD_INPUT_SCHEMA]
  ] as const)("leaves JSONL byte state and the full %s operator-namespace row unchanged", (_kind, schema) => {
    const directory = mkdtempSync(join(tmpdir(), "serai-memory-catalog-namespace-"));
    const path = join(directory, "events.jsonl");
    const initial = datasetWithMemoryRow((row) => customNamespaceMemoryRow(row, { ...schema }));
    const original = structuredClone(initial.tools.find((tool) => tool.id === "tool_operator_namespace_memory"));
    if (!original) throw new Error("missing operator namespace memory row");
    const receiptCount = initial.receipts.length;
    const versionCount = initial.resourceVersions.length;
    try {
      const writer = new JsonlHubStore(initial, path);
      writer.appendTool(original);
      expect(existsSync(path)).toBe(true);
      const beforeJournal = readFileSync(path, "utf8");

      expect(() => planToolCatalogReconcile({ ...scope, dataset: writer.snapshot() })).toThrow(
        /canonical native hub namespace/is
      );

      const afterJournal = readFileSync(path, "utf8");
      expect(afterJournal).toBe(beforeJournal);
      expect(writer.snapshot().tools.find((tool) => tool.id === "tool_operator_namespace_memory")).toEqual(original);
      expect(writer.snapshot().receipts).toHaveLength(receiptCount);
      expect(writer.snapshot().resourceVersions).toHaveLength(versionCount);

      const replayed = new JsonlHubStore(initial, path);
      expect(replayed.snapshot().tools.find((tool) => tool.id === "tool_operator_namespace_memory")).toEqual(original);
      expect(replayed.snapshot().receipts).toHaveLength(receiptCount);
      expect(replayed.snapshot().resourceVersions).toHaveLength(versionCount);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
