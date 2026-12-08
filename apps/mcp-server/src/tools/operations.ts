import { authenticateMcpRequest } from "../auth.js";
import {
  compileOperationBrief,
  publicOperationInputShape,
  selectPublicOperationInput,
  type PublicOperationName,
  describeDataset,
  listDatasetsForScope,
  listOperationsForScope,
  openCycleForOperation,
  resolveDataset,
  type DatasetQueryRequest
} from "@serai/core";
import { z } from "zod";
import type { ToolHandlerContext } from "../tool-loader.js";
import {
  authInputSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
} from "../server-context.js";

/**
 * operations domain tools — Operations Layer v1 (ADR adr-operations-layer-v1.md).
 * hub_dataset_* / hub_operation_* mirror the CLI `hub dataset …` / `hub operation …` semantics:
 * reads hit the hydrated runtime store directly; every mutation routes through
 * invokeGovernedMcpTool → the governed hub.dataset_* / hub.operation_* catalog verbs (policy,
 * approvals, one receipt per call — one per BATCH for ingest, never per row).
 */

const scopeInputSchema = {
  workspaceId: z.string().optional(), projectId: z.string().optional(), actorId: z.string().optional()
};

// These adapters derive publication, validation and forwarding from the same native fields.
// The dispatcher refuses unknown fields before its strip-unknown projection loses them, while
// retaining its existing handling of caller scope keys. Keep the original governed handler
// visible to the loader's direct-write guard; do not hide it behind a callback wrapper.
function registerOperationTool(
  name: PublicOperationName,
  description: string,
  governed: boolean,
  handler: (input: any, context: ToolHandlerContext) => Promise<any>
) {
  const domainShape = publicOperationInputShape(name);
  const envelope = { ...scopeInputSchema, ...authInputSchema, ...(governed ? governedInvocationInputSchema : {}) };
  const inputRules = " Input must match the published schema; extra fields, including surface or an unpublished sessionId, are refused.";
  const listRules = name === "hub.dataset_list" || name === "hub.operation_list"
    ? " limit must be an integer from 1 to 200; omission uses 50."
    : "";
  registerTool(name.replace("hub.", "hub_"), description + inputRules + listRules, { ...envelope, ...domainShape }, handler);
}

function governedOperationsIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  const actorId = auth.actorId;
  if (!actorId) throw new Error("actorId is required for governed dataset/operation mutations.");
  return { workspaceId: auth.workspaceId, actorId };
}

export function registerOperationsTools(): void {


registerOperationTool(
  "hub.dataset_list",
  "List datasets in scope with schema, dims, row count, and freshness descriptors.",
  false,
  async (input, handlerContext) => {
    const selectors = selectPublicOperationInput("hub.dataset_list", input);
    const auth = authenticateMcpRequest(input);
    const snapshot = handlerContext.store.snapshot();
    return jsonResponse({
      datasets: listDatasetsForScope(snapshot, auth.workspaceId, input.projectId)
        .slice(0, selectors.limit)
        .map((record) => describeDataset(snapshot, record))
    });
  }
);


registerOperationTool(
  "hub.dataset_describe",
  "Describe one dataset: schema, dims, row count, freshness, and ingest history head.",
  false,
  async (input, handlerContext) => {
    const selectors = selectPublicOperationInput("hub.dataset_describe", input);
    const auth = authenticateMcpRequest(input);
    const snapshot = handlerContext.store.snapshot();
    const record = resolveDataset(snapshot, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      datasetRef: selectors.datasetRef
    });
    if (!record) throw new Error(`Unknown dataset: ${input.datasetRef}`);
    return jsonResponse({ dataset: describeDataset(snapshot, record) });
  }
);


registerOperationTool(
  "hub.dataset_query",
  "Run the structured deterministic dataset query DSL (filter/group/aggregate; capped with an honest truncated flag — never semantic top-k).",
  false,
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const request = selectPublicOperationInput("hub.dataset_query", input) as DatasetQueryRequest;
    return jsonResponse({
      result: await handlerContext.store.queryDataset({
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        request
      })
    });
  }
);


registerOperationTool(
  "hub.dataset_create",
  "Create a typed, append-only dataset (row schema + dims) through the governed tool router.",
  true,
  async (input, handlerContext) => {
    const auth = governedOperationsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.dataset_create", selectPublicOperationInput("hub.dataset_create", input));
  }
);


registerOperationTool(
  "hub.dataset_update",
  "Update a dataset's name, description, or status through the governed tool router (row schema is immutable in v0).",
  true,
  async (input, handlerContext) => {
    const auth = governedOperationsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.dataset_update", selectPublicOperationInput("hub.dataset_update", input));
  }
);


registerOperationTool(
  "hub.dataset_ingest",
  "Append a validated batch of rows to a dataset — one receipt per batch, atomic reject on any invalid row, idempotent replay by key.",
  true,
  async (input, handlerContext) => {
    const auth = governedOperationsIdentity(input);
    // The idempotencyKey is the BATCH key (dataset_ingests.idempotency_key): core's domain-level
    // replay returns the ORIGINAL ingest record, which is strictly more useful than the envelope's
    // receipt replay. Strip it from the invocation envelope so the two layers never shadow each
    // other (an envelope replay would hide the ingest payload; a re-attempt with different
    // metadata under the same batch key would otherwise fail the envelope's input-hash pin).
    return invokeGovernedMcpTool({ ...input, ...auth, idempotencyKey: undefined }, "hub.dataset_ingest", selectPublicOperationInput("hub.dataset_ingest", input));
  }
);


registerOperationTool(
  "hub.dataset_void_ingest",
  "Void an ingest batch through the governed tool router; its rows are excluded from every subsequent query.",
  true,
  async (input, handlerContext) => {
    const auth = governedOperationsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.dataset_void_ingest", selectPublicOperationInput("hub.dataset_void_ingest", input));
  }
);


registerOperationTool(
  "hub.operation_list",
  "List operations in scope (active first), each with its open cycle when one exists.",
  false,
  async (input, handlerContext) => {
    const selectors = selectPublicOperationInput("hub.operation_list", input);
    const auth = authenticateMcpRequest(input);
    const snapshot = handlerContext.store.snapshot();
    return jsonResponse({
      operations: listOperationsForScope(snapshot, auth.workspaceId, input.projectId)
        .slice(0, selectors.limit)
        .map((operation) => ({
          ...operation,
          openCycle: openCycleForOperation(snapshot, operation.id)
        }))
    });
  }
);


registerOperationTool(
  "hub.operation_brief",
  "Compile the deterministic compounding brief: KPIs vs targets with trend, last-K cycle ledger, dataset freshness, and playbook pointers.",
  false,
  async (input, handlerContext) => {
    const selectors = selectPublicOperationInput("hub.operation_brief", input);
    const auth = authenticateMcpRequest(input);
    return jsonResponse({
      brief: compileOperationBrief(handlerContext.store.snapshot(), {
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        operationRef: selectors.operationRef,
        cycleLimit: selectors.cycleLimit
      })
    });
  }
);


registerOperationTool(
  "hub.operation_create",
  "Create a named recurring operation (objective + KPI targets + playbook references) through the governed tool router.",
  true,
  async (input, handlerContext) => {
    const auth = governedOperationsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.operation_create", selectPublicOperationInput("hub.operation_create", input));
  }
);


registerOperationTool(
  "hub.operation_update",
  "Update an operation's objective, KPIs, or composition references through the governed tool router (versioned).",
  true,
  async (input, handlerContext) => {
    const auth = governedOperationsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.operation_update", selectPublicOperationInput("hub.operation_update", input));
  }
);


registerOperationTool(
  "hub.operation_set_status",
  "Transition an operation between draft, active, paused, and archived through the governed tool router.",
  true,
  async (input, handlerContext) => {
    const auth = governedOperationsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.operation_set_status", selectPublicOperationInput("hub.operation_set_status", input));
  }
);


registerOperationTool(
  "hub.operation_link_dataset",
  "Link a dataset to an operation with a read or write role through the governed tool router.",
  true,
  async (input, handlerContext) => {
    const auth = governedOperationsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.operation_link_dataset", selectPublicOperationInput("hub.operation_link_dataset", input));
  }
);


registerOperationTool(
  "hub.operation_cycle_open",
  "Open the next operation cycle through the governed tool router: reserves the cycle number, starts a run, and mints an assigned operation-cycle task. A second open converges on the typed cycle_already_open outcome. dueAt, windowStart, and windowEnd must be ISO-8601 timestamps with a zone when provided.",
  true,
  async (input, handlerContext) => {
    const auth = governedOperationsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.operation_cycle_open", selectPublicOperationInput("hub.operation_cycle_open", input));
  }
);


registerOperationTool(
  "hub.operation_cycle_close",
  "Close an open operation cycle through the governed tool router: computes source-bound KPIs over the cycle window, merges agent-reported values, finishes the run and task.",
  true,
  async (input, handlerContext) => {
    const auth = governedOperationsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.operation_cycle_close", selectPublicOperationInput("hub.operation_cycle_close", input));
  }
);


registerOperationTool(
  "hub.operation_cycle_abandon",
  "Abandon an open operation cycle that will not complete through the governed tool router; fails the task and finishes the run with the reason.",
  true,
  async (input, handlerContext) => {
    const auth = governedOperationsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.operation_cycle_abandon", selectPublicOperationInput("hub.operation_cycle_abandon", input));
  }
);

}
