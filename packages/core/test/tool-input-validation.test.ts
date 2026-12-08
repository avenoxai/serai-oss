import { describe, expect, it, vi } from "vitest";
import type { ComposioAdapter } from "../src/composio.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  assertSupportedCatalogInputSchema,
  assertToolInputDepth,
  TOOL_INPUT_MAX_DEPTH,
  ToolInputDepthError,
  ToolInputInspectionError,
  ToolInputValidationError,
  validateCatalogToolInput
} from "../src/tool-router/input-validation.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { ToolCatalogEntry } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  sessionId: "session_input_validation"
};

describe("next-wave router boundaries: malformed schema and depth configuration", () => {
  function nestedContainers(depth: number): Record<string, unknown> {
    return JSON.parse(`${'{"payload":'.repeat(depth - 1)}{}${"}".repeat(depth - 1)}`) as Record<string, unknown>;
  }

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "retains the default bounded walk for nonfinite limit %s",
    (limit) => {
      // Acyclic input terminates even on the broken baseline; do not use a cycle here.
      expect(() => assertToolInputDepth(nestedContainers(64), "toolInput", limit)).not.toThrow();
      expect(() => assertToolInputDepth(nestedContainers(65), "toolInput", limit)).toThrow(ToolInputDepthError);
    }
  );

  it.each([0, -1, 0.5])("preserves explicit finite container refusal at limit %s", (limit) => {
    expect(() => assertToolInputDepth({}, "toolInput", limit)).toThrow(ToolInputDepthError);
  });

  it.each(["prototype-less", "throwing-coercion"] as const)(
    "records unsupported schema for a %s token without coercing it",
    async (kind) => {
      const coerce = vi.fn(() => { throw new Error("schema token coercion must not run"); });
      const token: object = kind === "prototype-less"
        ? Object.create(null) as object
        : { [Symbol.toPrimitive]: coerce, toString: coerce };
      const dataset = createDemoDataset();
      const tool = composioReadTool(`composio.next_wave_${kind.replaceAll("-", "_")}`, { value: token });
      dataset.tools.push(tool);
      // Keep the authored in-process token: the default JSON clone would erase its prototype
      // and coercion methods before the boundary under test ever sees it.
      const store = new InMemoryHubStore(dataset, { clone: false });
      const execute = vi.fn();
      const result = await invokeToolThroughHub({
        store,
        ...scope,
        toolName: tool.name,
        toolInput: { value: "fixture" },
        enrichment: false,
        composioAdapter: successfulAdapter(execute)
      });
      expect(result.decision).toBe("failed");
      expect(result.output).toMatchObject({ code: "unsupported_tool_input_schema" });
      expect(result.receipt.metadata).toMatchObject({
        finalizationStage: "input_validation_failed",
        inputValidationCode: "unsupported_tool_input_schema"
      });
      expect(coerce).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    }
  );
});

function composioReadTool(name: string, inputSchema: Record<string, unknown>): ToolCatalogEntry {
  return {
    id: `tool_${name.replace(/[^a-z0-9]+/gi, "_")}`,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    integrationConnectionId: "int_composio",
    provider: "composio",
    providerToolSlug: name.toUpperCase().replace(/[^A-Z0-9]+/g, "_"),
    name,
    namespace: "composio",
    description: "Read-only validation probe.",
    riskLevel: "read",
    requiresApproval: false,
    inputSchema
  };
}

function successfulAdapter(execute = vi.fn()): ComposioAdapter {
  return {
    executeTool: async (input) => {
      execute(input);
      return { successful: true, data: { ok: true } };
    }
  };
}

describe("compact catalog input schema", () => {
  it("recognizes every schema token advertised by the seeded catalog", () => {
    for (const tool of createDemoDataset().tools) {
      expect(() => assertSupportedCatalogInputSchema(tool.name, tool.inputSchema), tool.name).not.toThrow();
    }
  });

  it.each([
    ["string", "value"],
    ["number", 3],
    ["boolean", false],
    ["null", null],
    ["object", { nested: true }],
    ["array", ["anything", 1]],
    ["unknown", null],
    ["string[]", ["a", "b"]],
    ["object[]", [{ a: 1 }, { b: 2 }]],
    ["unknown[]", [null, "a", 2]],
    ["RiskLevel", "read"],
    ["DatasetRowSchema", { type: "object" }],
    ["OperationKpi[]", [{ name: "throughput" }]],
    ["Record<string,string>", { A: "one", B: "two" }],
    ["Record<ContextCollectionName, number>", { receipts: 20 }],
    ["array|object", [{ key: "throughput", value: 3 }]],
    ["array|object", { throughput: 3 }],
    ["string|null", "goal_1"],
    ["string|null", null],
    ["workspace|project|session", "project"],
    ["all|first-success|quorum:N", "quorum:2"]
  ])("accepts the supported %s shape", (descriptor, value) => {
    expect(() => validateCatalogToolInput("hub.schema_probe", { value: descriptor }, { value })).not.toThrow();
  });

  it.each([
    ["string", 3],
    ["number", "3"],
    ["number", Number.NaN],
    ["boolean", "false"],
    ["null", "null"],
    ["object", []],
    ["array", {}],
    ["string[]", ["ok", 2]],
    ["object[]", [{ ok: true }, null]],
    ["RiskLevel", 1],
    ["DatasetRowSchema", 1],
    ["OperationKpi[]", { name: "throughput" }],
    ["OperationKpi[]", [null]],
    ["Record<string,string>", { A: 1 }],
    ["array|object", "array"],
    ["Record<ContextCollectionName, number>", { receipts: "20" }],
    ["workspace|project|session", "global"],
    ["all|first-success|quorum:N", "quorum:many"],
    ["all|first-success|quorum:N", "quorum:-1"],
    ["all|first-success|quorum:N", "quorum:1.5"],
    ["all|first-success|quorum:N", "quorum: 2"]
  ])("rejects a supplied value outside the %s shape", (descriptor, value) => {
    expect(() => validateCatalogToolInput("hub.schema_probe", { value: descriptor }, { value }))
      .toThrow(/hub\.schema_probe input field "value"/);
  });

  it("allows serialization-equivalent optional omission but rejects explicit null and wrong primitive values", () => {
    expect(() => validateCatalogToolInput("hub.schema_probe", { limit: "number?" }, {})).not.toThrow();
    expect(() => validateCatalogToolInput("hub.schema_probe", { limit: "number?" }, { limit: undefined })).not.toThrow();
    expect(() => validateCatalogToolInput("hub.schema_probe", { limit: "number?" }, { limit: null }))
      .toThrow(/expected number/);
    expect(() => validateCatalogToolInput("hub.schema_probe", { limit: "number?" }, { limit: "3" }))
      .toThrow(/expected number/);
  });

  it("preserves the seeded get-context nullable fields without widening ordinary strings", () => {
    const tool = createDemoDataset().tools.find((entry) => entry.name === "hub.get_context");
    if (!tool) throw new Error("missing seeded hub.get_context tool");
    expect(() => validateCatalogToolInput(tool.name, tool.inputSchema, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      goalId: null,
      sessionIntent: null
    })).not.toThrow();
    expect(() => validateCatalogToolInput(tool.name, tool.inputSchema, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex",
      goalId: 7
    })).toThrow(/input field "goalId" expected string\|null/);
  });

  it("treats compact schemas as closed while preserving advertised values and optional omission", () => {
    expect(() => validateCatalogToolInput("hub.schema_probe", { limit: "number?" }, { limit: 3 })).not.toThrow();
    expect(() => validateCatalogToolInput("hub.schema_probe", { limit: "number?" }, {})).not.toThrow();
    expect(() => validateCatalogToolInput("hub.schema_probe", { limit: "number?" }, { limti: 3 }))
      .toThrow(/unadvertised input field "limti"/);
  });

  it("treats unadvertised undefined adapter fields as JSON-wire omission", () => {
    expect(() => validateCatalogToolInput(
      "hub.schema_probe",
      { limit: "number?" },
      { limit: 3, projectId: undefined }
    )).not.toThrow();
  });

  it("advertises the operation-cycle KPI shorthand with exact nullable array and map shapes", () => {
    const closeTool = createDemoDataset().tools.find((tool) => tool.name === "hub.operation_cycle_close");
    if (!closeTool) throw new Error("missing seeded hub.operation_cycle_close tool");

    expect(() => validateCatalogToolInput(
      "hub.operation_cycle_close",
      closeTool.inputSchema,
      { cycleId: "cycle_1", outcomeSummary: "closed", reportedKpis: [{ key: "manual_score", value: 42 }] }
    )).not.toThrow();
    expect(() => validateCatalogToolInput(
      "hub.operation_cycle_close",
      closeTool.inputSchema,
      { cycleId: "cycle_1", outcomeSummary: "closed", reportedKpis: { manual_score: null } }
    )).not.toThrow();
    for (const reportedKpis of [
      [null],
      [{}],
      [{ key: 3, value: 42 }],
      [{ key: "manual_score", value: "42" }],
      [{ key: "manual_score", value: 42, extra: true }],
      { manual_score: "42" },
      "manual_score"
    ]) {
      expect(() => validateCatalogToolInput(
        "hub.operation_cycle_close",
        closeTool.inputSchema,
        { cycleId: "cycle_1", outcomeSummary: "closed", reportedKpis }
      )).toThrow(/input field "reportedKpis" expected OperationCycleReportedKpiInput/);
    }
  });

  it("rejects null dataset cells at the catalog boundary", () => {
    const tool = createDemoDataset().tools.find((entry) => entry.name === "hub.dataset_ingest");
    if (!tool) throw new Error("missing seeded hub.dataset_ingest tool");
    expect(() => validateCatalogToolInput(tool.name, tool.inputSchema, {
      datasetRef: "dataset_1",
      rows: [{ values: { count: null } }]
    })).toThrow(/input field "rows" expected DatasetIngestRowInput\[\]/);
  });

  it("keeps corrected native catalog fields aligned with their handler and MCP contracts", () => {
    const expectedFields: Record<string, string[]> = {
      "hub.get_context": [
        "workspaceId", "projectId", "surface", "goalId", "sessionIntent", "task", "taskHint",
        "eventName", "budget", "forceRefresh", "limit", "collectionLimits"
      ],
      "hub.record_memory": ["operation", "candidate", "priors", "sourceReceiptIds", "rationale"],
      "hub.propose_skill": [
        "surface", "sessionId", "name", "description", "triggerReason", "draftContent", "sourceReceiptIds",
        "acknowledgedSimilarSkillIds", "dedupDecision", "recommendationId", "expectedRevision", "evidence"
      ],
      "hub.add_skill": [
        "surface", "sessionId", "name", "description", "triggerReason", "draftContent", "sourceReceiptIds",
        "acknowledgedSimilarSkillIds", "dedupDecision", "evidence"
      ],
      "hub.evaluate_skill_forge": [
        "surface", "sessionId", "task", "loadedSkillNames", "toolCallCount", "sourceReceiptIds", "observations",
        "workflowSummary", "correction", "errorRecovery", "integrationPattern", "repoConvention", "explicitHumanRequest",
        // SKR-30 (autoskill-0912 W2): the caller's own closeout carriers. Live rows are
        // widened by supabase/migrations/20260912010000_skill_forge_closeout_input_fields.sql.
        "noSkillReason", "skillCloseoutUnavailable"
      ],
      "hub.record_skill_forge_feedback": [
        "clusterId", "candidateId", "signalKind", "verdict", "reasonCode", "mergeThreshold", "observedLift"
      ],
      "hub.dismiss_forge_recommendation": ["recommendationId", "reason", "expectedRevision", "signalKind"],
      "hub.resolve_skill_improvement": ["id", "resolution", "reason", "doctorFindings"],
      "hub.record_skill_contribution": [
        "name", "content", "description", "triggerReason", "proposedResourceId", "sourceReceiptIds",
        "toolSequence", "compatibility", "supportFiles", "parentVersionId", "recommendationId",
        "expectedRevision"
      ],
      "hub.merge_skills": [
        "targetIds", "name", "description", "content", "sourceReceiptIds", "recommendationId", "expectedRevision"
      ],
      "hub.register_trigger": [
        "surface", "kind", "managedBy", "status", "name", "displayName", "description", "sourceProvider",
        "sourceEvent", "codePath", "codeSymbol", "codeVersion", "targetToolName", "safeConfig", "metadata"
      ],
      "hub.record_inbound_event": [
        "surface", "triggerId", "sourceProvider", "sourceEvent", "externalEventId", "idempotencyKey",
        "payload", "payloadRef", "safePayload", "status", "metadata"
      ],
      "hub.record_inbound_event_and_dispatch": [
        "surface", "triggerId", "sourceProvider", "sourceEvent", "externalEventId", "idempotencyKey",
        "payload", "payloadRef", "safePayload", "status", "metadata"
      ],
      "hub.plan_recipe_run": [
        "surface", "sessionId", "recipeId", "slug", "versionId", "paramValues", "idempotencyKey"
      ],
      "hub.delegate_task": [
        "surface", "instructions", "source", "runId", "assignedActorId", "assignedSurface", "providerAdapter",
        "laneRole", "fleetCategory", "laneClaims", "dependsOn", "targetToolName", "targetRecipeId", "targetWorkflowId",
        "context", "sourceReceiptIds", "idempotencyKey", "requiresApproval", "approvalReason", "metadata"
      ],
      "hub.delegate_batch": [
        "surface", "runId", "contextSnapshotId", "fanOutGroupId", "joinPolicy", "requireFleetVerification",
        "idempotencyKey", "items", "metadata"
      ],
      "hub.join_fanout": [
        "runId", "fanOutGroupId", "joinPolicy", "idempotencyKey", "requireFleetVerification"
      ],
      "hub.create_workflow_schedule": [
        "surface", "name", "description", "targetKind", "scope", "nextRunAt", "intervalMinutes", "targetRecipeId",
        "targetRecipeSlug", "targetToolName", "targetWorkflowId", "targetOperationId", "paramValues", "toolInput",
        "timezone", "idempotencyKey", "metadata"
      ],
      "hub.run_workflow_schedule_now": ["surface", "scheduleId", "dueAt", "idempotencyKey"],
      "hub.reconcile_delegation": ["surface", "apply", "now"],
      "hub.create_compaction_artifact": [
        "surface", "kind", "title", "summary", "sessionId", "runId", "sourceRunId", "sourceEventIds", "content",
        "sourceReceiptIds", "idempotencyKey", "metadata"
      ],
      "hub.ask_delegation_question": [
        "surface", "taskId", "body", "question", "options", "proposedDefault", "blocking", "ttlMinutes", "idempotencyKey", "metadata"
      ],
      "hub.advise_delegation": [
        "surface", "taskId", "body", "guidance", "decidedBy", "metadata", "idempotencyKey"
      ],
      "hub.note_delegation_progress": ["surface", "taskId", "note", "idempotencyKey"],
      "hub.answer_delegation_question": [
        "surface", "messageId", "answer", "decidedBy", "ownerOverride", "reason"
      ],
      "hub.create_goal": [
        "name", "description", "anchors", "sourceWeightOverrides", "toolBoosts", "skillBoosts", "status",
        "sourceReceiptIds", "metadata"
      ],
      "hub.update_goal": [
        "goalId", "name", "description", "anchors", "mergeAnchors", "sourceWeightOverrides", "toolBoosts",
        "skillBoosts", "status", "metadata"
      ],
      "hub.link_resource_to_goal": [
        "goalId", "resourceKind", "resourceId", "boost", "sourceReceiptIds", "metadata"
      ],
      "hub.start_run": [
        "surface", "sessionId", "title", "task", "idempotencyKey", "safeSummary", "contextSnapshotId",
        "contractHash", "stateHash", "metadata"
      ],
      "hub.append_run_event": [
        "runId", "surface", "sessionId", "eventType", "status", "title", "safePayload", "payloadRef",
        "risk", "sensitivity", "toolName", "receiptId", "approvalId", "policyDecisionEventId", "hookEventId",
        "warRoomEventId", "contextSnapshotId", "contractHash", "stateHash", "idempotencyKey", "metadata"
      ],
      "hub.finish_run": [
        "runId", "surface", "sessionId", "status", "summary", "safeSummary", "receiptId", "approvalId",
        "contextSnapshotId", "contractHash", "stateHash", "idempotencyKey", "metadata"
      ],
      "hub.diagnostics": ["runId", "actorId", "surface", "sessionId", "redactionPolicy", "limit"],
      "hub.create_document": [
        "contextSourceId", "documentId", "sourceUri", "path", "title", "mimeType", "content",
        "contentBase64", "rawContentRef", "metadata", "idempotencyKey"
      ],
      "hub.update_document": [
        "documentId", "parentRevisionId", "contextSourceId", "sourceUri", "path", "title", "mimeType",
        "content", "contentBase64", "rawContentRef", "metadata", "idempotencyKey"
      ],
      "hub.move_document": [
        "documentId", "parentRevisionId", "path", "title", "metadata", "idempotencyKey"
      ],
      "hub.compile_context_source": [
        "contextSourceId", "title", "content", "path", "sourceRevisionIds", "sourceChunkIds", "idempotencyKey"
      ],
      "hub.archive_document": ["documentId", "parentRevisionId", "idempotencyKey"],
      "hub.patch_document_lines": [
        "documentId", "parentRevisionId", "startLine", "endLine", "replacementContent", "metadata", "idempotencyKey"
      ],
      "hub.restore_document_revision": [
        "documentId", "targetRevisionId", "parentRevisionId", "metadata", "idempotencyKey"
      ],
      "hub.set_mode": [
        "mode", "surface", "scope", "sessionId", "ttlMs", "targetActorId", "surfaceOverride"
      ],
      "hub.clear_mode": ["surface", "scope", "sessionId", "targetActorId", "surfaceOverride"],
      "hub.create_soul_profile": [
        "name", "summary", "body", "status", "visibility", "injectionMode", "appliesToSurfaces", "toneTags",
        "boundaries", "anchors", "evolveFromMemory", "sourceReceiptIds", "metadata"
      ],
      "hub.record_soul_event": ["profileId", "eventType", "summary", "body", "sourceReceiptIds"],
      "hub.create_seat_profile": [
        "memberId", "preferredName", "legalName", "handle", "pronouns", "avatar", "roleSummary", "languages",
        "timezone", "briefing", "toneTags", "expertiseTags", "boundaries", "anchors", "status", "visibility",
        "injectionMode", "appliesToSurfaces", "sourceReceiptIds", "metadata"
      ],
      "hub.record_seat_profile_event": ["profileId", "eventType", "summary", "body", "sourceReceiptIds"],
      "hub.bind_agent_to_seat": ["seatProfileId", "boundBy", "sessionId", "expiresAt", "metadata"],
      "hub.decrypt_payload": ["sealedPayload", "keyId"],
      "hub.create_seat_template": [
        "key", "label", "description", "baseRole", "riskCeiling", "defaultAudience", "capabilities", "toolDefaults",
        "isDefault", "metadata"
      ],
      "hub.update_seat_template": [
        "key", "label", "description", "baseRole", "riskCeiling", "defaultAudience", "capabilities",
        "toolDefaults", "isDefault", "status"
      ],
      "hub.record_resource_version": [
        "resourceKind", "resourceId", "resourceName", "operation", "snapshot", "changeSummary", "sourceReceiptIds"
      ],
      "hub.open_handoff": [
        "task", "summary", "sessionId", "targetActorId", "targetSurface", "receiptIds", "memoryIds", "fileRefs",
        "pendingApprovalIds", "skillIds", "blockers", "ttlMinutes"
      ],
      "hub.load_handoff": ["handoffId", "sessionId", "surface"],
      "hub.dataset_create": [
        "name", "slug", "description", "rowSchema", "dims", "sourceReceiptId", "metadata"
      ],
      "hub.dataset_update": ["datasetRef", "name", "description", "status", "metadata"],
      "hub.dataset_ingest": ["datasetRef", "rows", "idempotencyKey", "sourceReceiptId", "metadata"],
      "hub.operation_create": [
        "name", "slug", "objective", "status", "kpis", "goalProfileId", "recipeId", "playbookSkillSlug",
        "runbookDocumentId", "scheduleId", "sourceReceiptId", "metadata"
      ],
      "hub.operation_update": [
        "operationRef", "name", "objective", "kpis", "goalProfileId", "recipeId", "playbookSkillSlug",
        "runbookDocumentId", "scheduleId", "metadata"
      ],
      "hub.operation_cycle_open": [
        "operationRef", "assignedActorId", "scheduleId", "dueAt", "windowStart", "windowEnd", "intervalMinutes",
        "idempotencyKey"
      ]
    };
    const tools = createDemoDataset().tools;
    for (const [toolName, expected] of Object.entries(expectedFields)) {
      const tool = tools.find((entry) => entry.name === toolName);
      if (!tool) throw new Error(`missing seeded ${toolName} tool`);
      expect(Object.keys(tool.inputSchema).sort(), toolName).toEqual([...expected].sort());
    }

    expect(tools.find((entry) => entry.name === "hub.record_memory")?.inputSchema).toEqual({
      operation: "string",
      candidate: "object?",
      priors: "object[]",
      sourceReceiptIds: "string[]",
      rationale: "string"
    });

    const closeTool = tools.find((entry) => entry.name === "hub.operation_cycle_close");
    expect(Object.keys(closeTool?.inputSchema ?? {}).sort())
      .toEqual(["cycleId", "nextCycleNotes", "outcomeSummary", "reportedKpis"]);
    expect(closeTool?.inputSchema.reportedKpis).toBe("OperationCycleReportedKpiInput?");

    const remoteCatalog = createDemoDataset().extensionCatalog.find((entry) => entry.slug === "remote-mcp-http");
    expect(remoteCatalog?.tools.find((tool) => tool.slug === "search")?.inputSchema).toEqual({ query: "string" });
  });

  it("surfaces an unknown compact token as an actionable catalog error even when the field is omitted", () => {
    expect(() => validateCatalogToolInput("hub.schema_probe", { limit: "Numberish?" }, {}))
      .toThrow('Tool hub.schema_probe advertises unsupported input schema token "Numberish" for field "limit".');
  });
});

describe("governed invocation input validation", () => {
  it("fails a supplied compact-schema type violation before execution and never writes an executed receipt", async () => {
    const dataset = createDemoDataset();
    const tool = composioReadTool("composio.compact_validation", { limit: "number?" });
    dataset.tools.push(tool);
    const store = new InMemoryHubStore(dataset);
    const execute = vi.fn();

    const result = await invokeToolThroughHub({
      store,
      ...scope,
      toolName: tool.name,
      toolInput: { limit: "not-a-number" },
      enrichment: false,
      composioAdapter: successfulAdapter(execute)
    });

    expect(result.decision).toBe("failed");
    expect(result.reason).toMatch(/input field "limit" expected number/);
    expect(result.receipt.status).toBe("failed");
    expect(result.receipt.metadata).toMatchObject({
      finalizationStage: "input_validation_failed",
      targetToolName: tool.name,
      inputSchemaKind: "compact"
    });
    expect(result.receipt.metadata).not.toHaveProperty("executorOutcome");
    expect(execute).not.toHaveBeenCalled();
    expect(store.snapshot().receipts.some((receipt) =>
      receipt.sessionId === scope.sessionId &&
      receipt.metadata?.targetToolName === tool.name &&
      receipt.status === "executed"
    )).toBe(false);
  });

  it("keeps an omitted compact optional field valid and executes the handler", async () => {
    const dataset = createDemoDataset();
    const tool = composioReadTool("composio.compact_optional", { limit: "number?" });
    dataset.tools.push(tool);
    const store = new InMemoryHubStore(dataset);
    const execute = vi.fn();

    const result = await invokeToolThroughHub({
      store,
      ...scope,
      toolName: tool.name,
      toolInput: {},
      enrichment: false,
      composioAdapter: successfulAdapter(execute)
    });

    expect(result.decision).toBe("executed");
    expect(result.receipt.status).toBe("executed");
    expect(execute).toHaveBeenCalledOnce();
  });

  it("fails an unadvertised compact key before execution instead of silently defaulting it", async () => {
    const dataset = createDemoDataset();
    const tool = composioReadTool("composio.compact_closed", { limit: "number?" });
    dataset.tools.push(tool);
    const store = new InMemoryHubStore(dataset);
    const execute = vi.fn();

    const result = await invokeToolThroughHub({
      store,
      ...scope,
      toolName: tool.name,
      toolInput: { limti: 3 },
      enrichment: false,
      composioAdapter: successfulAdapter(execute)
    });

    expect(result.decision).toBe("failed");
    expect(result.reason).toMatch(/unadvertised input field "limti"/);
    expect(result.receipt.metadata).toMatchObject({ finalizationStage: "input_validation_failed" });
    expect(execute).not.toHaveBeenCalled();
    expect(store.snapshot().receipts.some((receipt) =>
      receipt.sessionId === scope.sessionId &&
      receipt.metadata?.targetToolName === tool.name &&
      receipt.status === "executed"
    )).toBe(false);
  });

  it.each([
    ["null row", [null]],
    ["missing values", [{}]],
    ["array values", [{ values: [] }]],
    ["null cell", [{ values: { count: null } }]],
    ["non-string dimension", [{ values: { count: 1 }, dims: { region: 7 } }]],
    ["invalid nested cell", [{ values: { count: { nested: true } } }]],
    ["numeric observedAt", [{ values: { count: 1 }, observedAt: 123 }]]
  ])("rejects a structurally invalid dataset row (%s) before a domain idempotency replay", async (_label, rows) => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((entry) => entry.name === "hub.dataset_ingest");
    if (!tool) throw new Error("missing seeded hub.dataset_ingest tool");
    tool.riskLevel = "read";
    tool.requiresApproval = false;
    const store = new InMemoryHubStore(dataset);
    store.createDataset({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      name: "Router validation replay dataset",
      slug: "router_validation_replay",
      rowSchema: {
        type: "object",
        properties: { count: { type: "integer" } },
        required: ["count"]
      }
    });
    store.ingestDatasetRows({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      datasetRef: "router_validation_replay",
      rows: [{ values: { count: 1 } }],
      idempotencyKey: "router-replay-rows"
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope,
      toolName: tool.name,
      toolInput: {
        datasetRef: "router_validation_replay",
        rows,
        idempotencyKey: "router-replay-rows"
      },
      enrichment: false
    });

    expect(result.decision).toBe("failed");
    expect(result.reason).toMatch(/input field "rows" expected DatasetIngestRowInput\[\]/);
    expect(result.receipt.metadata).toMatchObject({ finalizationStage: "input_validation_failed" });
    expect(store.snapshot().datasetRows).toHaveLength(1);
  });

  it.each([
    ["canonical array", [{ key: "manual_score", value: 42 }]],
    ["map shorthand", { manual_score: 42 }]
  ])("keeps the operation-cycle handler compatible with the %s KPI shape", async (_label, reportedKpis) => {
    const dataset = createDemoDataset();
    const tool = dataset.tools.find((entry) => entry.name === "hub.operation_cycle_close");
    if (!tool) throw new Error("missing seeded hub.operation_cycle_close tool");
    tool.riskLevel = "read";
    tool.requiresApproval = false;
    const store = new InMemoryHubStore(dataset);
    const operation = store.createOperation({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      name: `Cycle close ${_label}`,
      status: "active",
      kpis: [{ key: "manual_score", label: "Manual score", direction: "gte", target: 1 }]
    }).record;
    const opened = store.openOperationCycle({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      surface: scope.surface,
      operationRef: operation.id
    });

    const result = await invokeToolThroughHub({
      store,
      ...scope,
      toolName: tool.name,
      toolInput: {
        cycleId: opened.cycle.id,
        outcomeSummary: `Closed with ${_label}`,
        reportedKpis
      },
      enrichment: false
    });

    expect(result.decision).toBe("executed");
    expect(store.snapshot().operationCycles.find((cycle) => cycle.id === opened.cycle.id)?.kpiMeasurements)
      .toMatchObject({ manual_score: { value: 42, source: "agent-reported" } });
  });

  it("uses canonical JSON Schema validation for raw catalog schemas before execution", async () => {
    const dataset = createDemoDataset();
    const tool = composioReadTool("composio.raw_validation", {
      type: "object",
      properties: { limit: { type: "number" } },
      additionalProperties: false
    });
    dataset.tools.push(tool);
    const store = new InMemoryHubStore(dataset);
    const execute = vi.fn();

    const result = await invokeToolThroughHub({
      store,
      ...scope,
      toolName: tool.name,
      toolInput: { limit: "not-a-number" },
      enrichment: false,
      composioAdapter: successfulAdapter(execute)
    });

    expect(result.decision).toBe("failed");
    expect(result.receipt.status).toBe("failed");
    expect(result.receipt.metadata).toMatchObject({
      finalizationStage: "input_validation_failed",
      targetToolName: tool.name,
      inputSchemaKind: "json-schema"
    });
    expect(result.reason).toMatch(/JSON Schema validation/);
    expect(execute).not.toHaveBeenCalled();
  });

  it("isolates raw schema compilation when distinct catalog schemas reuse the same $id", async () => {
    const dataset = createDemoDataset();
    const sharedId = "https://schemas.serai.test/catalog-input";
    const first = composioReadTool("composio.raw_shared_id_first", {
      $id: sharedId,
      type: "object",
      properties: { limit: { type: "number" } },
      required: ["limit"],
      additionalProperties: false
    });
    const second = composioReadTool("composio.raw_shared_id_second", {
      $id: sharedId,
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
      additionalProperties: false
    });
    dataset.tools.push(first, second);
    const store = new InMemoryHubStore(dataset);
    const execute = vi.fn();
    const adapter = successfulAdapter(execute);

    const firstResult = await invokeToolThroughHub({
      store,
      ...scope,
      toolName: first.name,
      toolInput: { limit: 1 },
      enrichment: false,
      composioAdapter: adapter
    });
    const secondResult = await invokeToolThroughHub({
      store,
      ...scope,
      toolName: second.name,
      toolInput: { limit: 1 },
      enrichment: false,
      composioAdapter: adapter
    });

    expect(firstResult.decision).toBe("executed");
    expect(secondResult.decision).toBe("failed");
    expect(secondResult.reason).toMatch(/JSON Schema validation/);
    expect(secondResult.receipt.metadata).toMatchObject({ finalizationStage: "input_validation_failed" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(store.snapshot().receipts.some((receipt) =>
      receipt.sessionId === scope.sessionId &&
      receipt.metadata?.targetToolName === second.name &&
      receipt.status === "executed"
    )).toBe(false);
  });
});

describe("raw JSON Schema validator faults", () => {
  const recursiveSchema = {
    type: "object",
    properties: { self: { $ref: "#" } }
  };

  function deeplyNested(depth: number): unknown {
    // Parsed from JSON text, as a wire payload would be: no cycle, only depth.
    return JSON.parse(`${'{"self":'.repeat(depth)}{}${"}".repeat(depth)}`);
  }

  it.each([
    ["a self-referencing input", () => {
      const input: Record<string, unknown> = {};
      input.self = input;
      return input;
    }],
    ["a very deeply nested input", () => deeplyNested(100_000)]
  ])("rejects %s against a recursive $ref through the validation envelope", (_name, build) => {
    const toolName = `composio.recursive_${_name.replace(/\W+/g, "_")}`;
    const input = build();
    let thrown: unknown;
    try {
      validateCatalogToolInput(toolName, recursiveSchema, input);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ToolInputValidationError);
    expect(thrown).toMatchObject({
      code: "invalid_tool_input",
      schemaKind: "json-schema",
      message: `Tool ${toolName} input could not be validated against its JSON Schema.`
    });
  });

  it("keeps ordinary recursive-schema results on the structured path", () => {
    expect(validateCatalogToolInput("composio.recursive_ok", recursiveSchema, deeplyNested(5))).toBe("json-schema");
    expect(() => validateCatalogToolInput("composio.recursive_bad", recursiveSchema, { self: { self: 1 } }))
      .toThrowError(/^Tool composio\.recursive_bad input failed JSON Schema validation: /);
  });
});

describe("governed invocation input nesting bound", () => {
  // `levels` containers in total, the top-level object included, parsed from JSON text as a wire
  // payload would be.
  function nestedInput(levels: number): Record<string, unknown> {
    return JSON.parse(`${'{"payload":'.repeat(levels - 1)}{}${"}".repeat(levels - 1)}`) as Record<string, unknown>;
  }

  function nestingFixture(name: string) {
    const dataset = createDemoDataset();
    const tool = composioReadTool(name, { payload: "object?" });
    dataset.tools.push(tool);
    const store = new InMemoryHubStore(dataset);
    return { tool, store, receiptCount: () => store.snapshot().receipts.length };
  }

  describe("assertToolInputDepth", () => {
    it.each([
      ["a primitive", 7],
      ["null", null],
      ["undefined", undefined],
      ["an empty object", {}],
      ["a wide but shallow object", Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => [`k${index}`, [index]]))]
    ])("accepts %s", (_name, value) => {
      expect(() => assertToolInputDepth(value, "toolInput")).not.toThrow();
    });

    it("counts arrays and objects alike and accepts exactly the limit", () => {
      expect(() => assertToolInputDepth([[{ a: [1] }]], "toolInput", 4)).not.toThrow();
      expect(() => assertToolInputDepth([[{ a: [[1]] }]], "toolInput", 4)).toThrowError(ToolInputDepthError);
    });

    it("never runs an accessor while measuring depth", () => {
      const getter = vi.fn(() => ({ nested: true }));
      const value: Record<string, unknown> = { plain: { a: 1 } };
      Object.defineProperty(value, "hostile", { enumerable: true, get: getter });
      const arrayValue: unknown[] = [];
      Object.defineProperty(arrayValue, "0", { enumerable: true, get: getter });
      expect(() => assertToolInputDepth(value, "toolInput")).not.toThrow();
      expect(() => assertToolInputDepth(arrayValue, "toolInput")).not.toThrow();
      expect(getter).not.toHaveBeenCalled();
    });

    it.each([
      ["one level past the limit", () => nestedInput(TOOL_INPUT_MAX_DEPTH + 1)],
      ["100,000 levels", () => nestedInput(100_000)],
      ["a self-referencing value", () => {
        const value: Record<string, unknown> = {};
        value.self = value;
        return value;
      }]
    ])("refuses %s with the input-validation code", (_name, build) => {
      let thrown: unknown;
      try {
        assertToolInputDepth(build(), "toolInput");
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(ToolInputDepthError);
      expect(thrown).toMatchObject({
        code: "invalid_tool_input",
        field: "toolInput",
        limit: TOOL_INPUT_MAX_DEPTH,
        message: `toolInput nests deeper than ${TOOL_INPUT_MAX_DEPTH} levels.`
      });
    });
  });

  it("executes an input nested exactly to the limit", async () => {
    const { tool, store } = nestingFixture("composio.nesting_at_limit");
    const execute = vi.fn();
    const result = await invokeToolThroughHub({
      store,
      ...scope,
      toolName: tool.name,
      toolInput: nestedInput(TOOL_INPUT_MAX_DEPTH),
      enrichment: false,
      composioAdapter: successfulAdapter(execute)
    });
    expect(result.decision).toBe("executed");
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([
    ["one level past the limit", () => nestedInput(TOOL_INPUT_MAX_DEPTH + 1)],
    ["100,000 levels deep", () => nestedInput(100_000)],
    ["self-referencing", () => {
      const value: Record<string, unknown> = {};
      value.payload = value;
      return value;
    }]
  ])("refuses a tool input %s before hashing, receipts or execution", async (_name, build) => {
    const { tool, store, receiptCount } = nestingFixture(`composio.nesting_${_name.replace(/\W+/g, "_")}`);
    const execute = vi.fn();
    const before = receiptCount();
    await expect(invokeToolThroughHub({
      store,
      ...scope,
      toolName: tool.name,
      toolInput: build(),
      enrichment: false,
      composioAdapter: successfulAdapter(execute)
    })).rejects.toMatchObject({
      name: "ToolInputDepthError",
      code: "invalid_tool_input",
      message: `toolInput nests deeper than ${TOOL_INPUT_MAX_DEPTH} levels.`
    });
    expect(execute).not.toHaveBeenCalled();
    expect(receiptCount()).toBe(before);
  });

  it("refuses a host command request nested past the limit before any runtime is consulted", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(invokeToolThroughHub({
      store,
      ...scope,
      hostCommand: nestedInput(100_000)
    } as unknown as Parameters<typeof invokeToolThroughHub>[0], {})).rejects.toMatchObject({
      name: "ToolInputDepthError",
      code: "invalid_tool_input",
      message: `hostCommand nests deeper than ${TOOL_INPUT_MAX_DEPTH} levels.`
    });
  });
});


describe("in-process input inspection failures", () => {
  const inspectThrown = vi.fn(() => { throw new Error("must not inspect the thrown value"); });
  const hostileError = () => new Proxy({}, { get: inspectThrown, getPrototypeOf: inspectThrown });

  it.each(["ownKeys", "getOwnPropertyDescriptor"] as const)(
    "refuses a %s trap through the public invocation before state or execution changes",
    async (trap) => {
      const dataset = createDemoDataset();
      const tool = composioReadTool("composio.input_trap", { value: "string" });
      dataset.tools.push(tool);
      const store = new InMemoryHubStore(dataset);
      const before = store.snapshot();
      const execute = vi.fn();
      const getter = vi.fn(() => "never read");
      const target = Object.defineProperty({ value: "fixture" }, "accessor", { enumerable: true, get: getter });
      const toolInput = new Proxy(target, { [trap]: () => { throw hostileError(); } });
      await expect(invokeToolThroughHub({
        store, ...scope, toolName: tool.name, toolInput,
        enrichment: false, composioAdapter: successfulAdapter(execute)
      })).rejects.toMatchObject({
        name: "ToolInputInspectionError", code: "invalid_tool_input",
        field: "toolInput", message: "toolInput properties could not be inspected."
      });
      expect(execute).not.toHaveBeenCalled();
      expect(getter).not.toHaveBeenCalled();
      expect(store.snapshot()).toEqual(before);
      expect(inspectThrown).not.toHaveBeenCalled();
    }
  );

  it("does not inspect hostile errors from native public-field validation", () => {
    const metadata = new Proxy({}, { get() { throw hostileError(); } });
    expect(() => validateCatalogToolInput("hub.dataset_create", { metadata: "object?" }, { metadata }))
      .toThrowError(new ToolInputValidationError({
        message: "Tool hub.dataset_create input could not be validated against its compact schema.",
        schemaKind: "compact"
      }));
    expect(inspectThrown).not.toHaveBeenCalled();
  });

  it("distinguishes unreadable input from excessive nesting", () => {
    const input = new Proxy({}, { ownKeys() { throw new Error("trap sentinel"); } });
    expect(() => assertToolInputDepth(input, "hostCommand")).toThrow(ToolInputInspectionError);
    expect(() => assertToolInputDepth(input, "hostCommand")).not.toThrow(ToolInputDepthError);
  });

  it.each([
    ["enumeration", () => new Proxy({}, { ownKeys() { throw hostileError(); } })],
    ["descriptor", () => new Proxy({ value: "fixture" }, { getOwnPropertyDescriptor() { throw hostileError(); } })],
    ["read", () => new Proxy({ value: "fixture" }, { get() { throw hostileError(); } })],
    ["nested shape", () => ({ value: new Proxy({}, { ownKeys() { throw hostileError(); } }) })],
    ["revoked proxy", () => { const proxy = Proxy.revocable({}, {}); proxy.revoke(); return proxy.proxy; }]
  ])("normalizes compact %s faults without disclosing the thrown value", (_name, build) => {
    expect(() => validateCatalogToolInput("composio.input_trap", { value: "Record<string,string>" }, build()))
      .toThrowError(new ToolInputValidationError({
        message: "Tool composio.input_trap input could not be validated against its compact schema.",
        schemaKind: "compact"
      }));
    expect(inspectThrown).not.toHaveBeenCalled();
  });
});
