// Operations Layer v1 (ADR docs/architecture/adr-operations-layer-v1.md) — native executors for
// the governed hub.dataset_* / hub.operation_* verbs. Every mutation routes through the store
// facade (createDataset/ingestDatasetRows/…), which mints the domain receipt whose toolName
// matches the seeded slug (hub_dataset_create ↔ hub.dataset_create). Reads are snapshot-local
// except hub.dataset_query, which awaits the store's query path (TS evaluator on in-memory/JSONL,
// the dataset_query SECURITY DEFINER RPC on Supabase).
import { describeDataset, listDatasetsForScope, resolveDataset } from "../../datasets.js";
import {
  listOperationsForScope,
  openOperationCycleViaStore,
  type OpenOperationCycleInput
} from "../../operations.js";
import type { ToolExecutionInput } from "../../tool-executors.js";
import type {
  DatasetIngestRowInput,
  DatasetQueryRequest,
  DatasetStatus,
  OperationCycleReportedKpi,
  OperationDatasetLinkRole,
  OperationStatus,
  UUID
} from "../../types.js";
import {
  agentSurfaceField,
  numberField,
  optionalRecordField,
  positiveIntegerField,
  requireStringField,
  stringArrayField,
  stringField
} from "../field-parsers.js";
import { getNativeStore } from "../native-context.js";
import { PUBLIC_OPERATION_LIST_DEFAULT } from "../../public-operation-contracts.js";

// `null` clears an operation reference (applyReference semantics); `undefined` leaves it alone.
function nullableStringField(record: Record<string, unknown>, key: string): string | null | undefined {
  if (record[key] === null) return null;
  return stringField(record, key);
}

function ingestRowsField(record: Record<string, unknown>, toolName: string): DatasetIngestRowInput[] {
  const value = record.rows;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${toolName} requires rows (a non-empty array of {observedAt?, dims?, values}).`);
  }
  return value as DatasetIngestRowInput[];
}

// Accept either [{key, value}] or a plain {key: value} map for agent-reported KPI measurements.
function reportedKpisField(record: Record<string, unknown>): OperationCycleReportedKpi[] | undefined {
  const value = record.reportedKpis;
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value as OperationCycleReportedKpi[];
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).map(([key, raw]) => ({
      key,
      value: typeof raw === "number" && Number.isFinite(raw) ? raw : null
    }));
  }
  throw new Error("reportedKpis must be an array of {key, value} or a {key: value} object.");
}

function datasetQueryRequestField(toolInput: Record<string, unknown>, toolName: string): DatasetQueryRequest {
  const source = (optionalRecordField(toolInput, "request") ?? toolInput) as Record<string, unknown>;
  const dataset = stringField(source, "dataset") ?? stringField(toolInput, "dataset");
  if (!dataset) throw new Error(`${toolName} requires a dataset (id or slug).`);
  return { ...(source as unknown as DatasetQueryRequest), dataset };
}

export async function handleOperationsDatasets(
  input: ToolExecutionInput,
  toolInput: Record<string, unknown>
): Promise<unknown | undefined> {
  switch (input.tool.name) {
    // ------------------------------------------------------------------ datasets
    case "hub.dataset_create": {
      const store = getNativeStore(input);
      return store.createDataset({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        name: requireStringField(toolInput, "name", input.tool.name),
        slug: stringField(toolInput, "slug"),
        description: stringField(toolInput, "description"),
        rowSchema: toolInput.rowSchema,
        dims: stringArrayField(toolInput, "dims"),
        sourceReceiptId: stringField(toolInput, "sourceReceiptId"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.dataset_update": {
      const store = getNativeStore(input);
      return store.updateDataset({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        datasetRef: requireStringField(toolInput, "datasetRef", input.tool.name),
        name: stringField(toolInput, "name"),
        description: typeof toolInput.description === "string" ? toolInput.description : undefined,
        status: stringField(toolInput, "status") as DatasetStatus | undefined,
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.dataset_ingest": {
      const store = getNativeStore(input);
      const idempotencyKey = stringField(toolInput, "idempotencyKey");
      const result = store.ingestDatasetRows({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        datasetRef: requireStringField(toolInput, "datasetRef", input.tool.name),
        rows: ingestRowsField(toolInput, input.tool.name),
        idempotencyKey,
        sourceReceiptId: stringField(toolInput, "sourceReceiptId"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
      // One receipt per batch; echo the batch key (auto-derived keys must be visible to the caller)
      // and a compact row count instead of the full row payload.
      return {
        ingest: result.ingest,
        rowCount: result.rows.length,
        replayed: result.replayed,
        idempotencyKey: result.ingest.idempotencyKey ?? idempotencyKey,
        receipt: result.receipt
      };
    }
    case "hub.dataset_void_ingest": {
      const store = getNativeStore(input);
      return store.voidDatasetIngest({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        ingestId: requireStringField(toolInput, "ingestId", input.tool.name) as UUID,
        reason: stringField(toolInput, "reason")
      });
    }
    case "hub.dataset_query": {
      const store = getNativeStore(input);
      return store.queryDataset({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        request: datasetQueryRequestField(toolInput, input.tool.name)
      });
    }
    case "hub.dataset_list": {
      const store = getNativeStore(input);
      const snapshot = store.snapshot();
      const limit = numberField(toolInput, "limit") ?? PUBLIC_OPERATION_LIST_DEFAULT;
      return {
        datasets: listDatasetsForScope(snapshot, input.workspaceId, input.projectId)
          .slice(0, limit)
          .map((record) => describeDataset(snapshot, record))
      };
    }
    case "hub.dataset_describe": {
      const store = getNativeStore(input);
      const snapshot = store.snapshot();
      const datasetRef = requireStringField(toolInput, "datasetRef", input.tool.name);
      const record = resolveDataset(snapshot, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        datasetRef
      });
      if (!record) throw new Error(`Unknown dataset: ${datasetRef}`);
      return { dataset: describeDataset(snapshot, record) };
    }
    // ---------------------------------------------------------------- operations
    case "hub.operation_create": {
      const store = getNativeStore(input);
      return store.createOperation({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        name: requireStringField(toolInput, "name", input.tool.name),
        slug: stringField(toolInput, "slug"),
        objective: stringField(toolInput, "objective"),
        status: stringField(toolInput, "status") as OperationStatus | undefined,
        kpis: toolInput.kpis,
        goalProfileId: stringField(toolInput, "goalProfileId"),
        recipeId: stringField(toolInput, "recipeId"),
        playbookSkillSlug: stringField(toolInput, "playbookSkillSlug"),
        runbookDocumentId: stringField(toolInput, "runbookDocumentId"),
        scheduleId: stringField(toolInput, "scheduleId"),
        sourceReceiptId: stringField(toolInput, "sourceReceiptId"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.operation_update": {
      const store = getNativeStore(input);
      return store.updateOperation({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        operationRef: requireStringField(toolInput, "operationRef", input.tool.name),
        name: stringField(toolInput, "name"),
        objective: typeof toolInput.objective === "string" ? toolInput.objective : undefined,
        kpis: toolInput.kpis,
        goalProfileId: nullableStringField(toolInput, "goalProfileId"),
        recipeId: nullableStringField(toolInput, "recipeId"),
        playbookSkillSlug: nullableStringField(toolInput, "playbookSkillSlug"),
        runbookDocumentId: nullableStringField(toolInput, "runbookDocumentId"),
        scheduleId: nullableStringField(toolInput, "scheduleId"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.operation_set_status": {
      const store = getNativeStore(input);
      return store.setOperationStatus({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        operationRef: requireStringField(toolInput, "operationRef", input.tool.name),
        status: requireStringField(toolInput, "status", input.tool.name) as OperationStatus
      });
    }
    case "hub.operation_link_dataset": {
      const store = getNativeStore(input);
      return store.linkOperationDataset({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        operationRef: requireStringField(toolInput, "operationRef", input.tool.name),
        datasetRef: requireStringField(toolInput, "datasetRef", input.tool.name),
        role: stringField(toolInput, "role") as OperationDatasetLinkRole | undefined
      });
    }
    case "hub.operation_brief": {
      const store = getNativeStore(input);
      return {
        brief: store.compileOperationBrief({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          operationRef: requireStringField(toolInput, "operationRef", input.tool.name),
          cycleLimit: numberField(toolInput, "cycleLimit")
        })
      };
    }
    case "hub.operation_list": {
      const store = getNativeStore(input);
      const limit = numberField(toolInput, "limit") ?? PUBLIC_OPERATION_LIST_DEFAULT;
      return {
        operations: listOperationsForScope(store.snapshot(), input.workspaceId, input.projectId).slice(0, limit)
      };
    }
    case "hub.operation_cycle_open": {
      const store = getNativeStore(input);
      const open: OpenOperationCycleInput = {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        operationRef: requireStringField(toolInput, "operationRef", input.tool.name),
        assignedActorId: stringField(toolInput, "assignedActorId"),
        scheduleId: stringField(toolInput, "scheduleId"),
        intervalMinutes: positiveIntegerField(toolInput, "intervalMinutes", input.tool.name),
        dueAt: stringField(toolInput, "dueAt"),
        windowStart: stringField(toolInput, "windowStart"),
        windowEnd: stringField(toolInput, "windowEnd"),
        idempotencyKey: stringField(toolInput, "idempotencyKey")
      };
      // Prefers the Supabase CAS RPC (operation_cycle_open_once) and falls back to the synchronous
      // single-writer check-and-insert — amendment v1.1 #2.
      return openOperationCycleViaStore(store, open);
    }
    case "hub.operation_cycle_close": {
      const store = getNativeStore(input);
      return store.closeOperationCycle({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        cycleId: requireStringField(toolInput, "cycleId", input.tool.name) as UUID,
        outcomeSummary: requireStringField(toolInput, "outcomeSummary", input.tool.name),
        nextCycleNotes: stringField(toolInput, "nextCycleNotes"),
        reportedKpis: reportedKpisField(toolInput)
      });
    }
    case "hub.operation_cycle_abandon": {
      const store = getNativeStore(input);
      return store.abandonOperationCycle({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        cycleId: requireStringField(toolInput, "cycleId", input.tool.name) as UUID,
        reason: stringField(toolInput, "reason")
      });
    }
    default:
      return undefined;
  }
}
