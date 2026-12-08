// Operations Layer v1 — `hub dataset …` verbs (ADR docs/architecture/adr-operations-layer-v1.md).
// Reads (list/describe/query) hit the hydrated runtime store directly; every mutation routes
// through invokeGovernedCliTool → hub.dataset_* so policy, approvals, and the one-receipt-per-batch
// envelope all apply (the PreToolUse posture, needs_approval → --approvalId re-invoke dance).
import { readFileSync } from "node:fs";
import {
  describeDataset,
  listDatasetsForScope,
  resolveDataset,
  sha256,
  parsePublicOperationInput,
  type HubStore,
  type UUID
} from "@serai/core";
import { positionalAfterVerb } from "../dispatch/verb-argv.js";
import { parseOptionalListLimit, parseDatasetIngestRows, parseJsonFlag } from "../cli-validators.js";
import { publicOperationCliInput } from "../public-operation-input.js";

export interface DatasetsCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  argv: string[];
  invokeGovernedCliTool: (toolName: string, toolInput: Record<string, unknown>) => Promise<unknown>;
}

// `hub dataset describe growth-metrics` / `hub dataset:describe growth-metrics` — the positional
// after the verb (located by token, never a fixed argv index) is the dataset ref; flags win when
// both are present.
function datasetRefFrom(input: DatasetsCommandInput): string {
  const positional = positionalAfterVerb(input.argv, input.command);
  const ref = (input.flags.dataset ? String(input.flags.dataset) : undefined)
    ?? positional
    ?? (input.flags.resourceId ? String(input.flags.resourceId) : undefined);
  if (!ref) throw new Error(`hub ${input.command.replace(":", " ")} requires a dataset id or slug (--dataset or positional).`);
  return ref;
}

export async function handleDatasetsCommand(input: DatasetsCommandInput): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId, argv, invokeGovernedCliTool } = input;

  if (command === "datasets" || command === "dataset:list") {
    const snapshot = runtimeStore.snapshot();
    // A negative limit is an empty page, not "everything but the last n" (slice's negative end).
    const { limit } = parsePublicOperationInput("hub.dataset_list", { limit: parseOptionalListLimit(flags.limit) }, { transport: "cli" });
    return {
      datasets: listDatasetsForScope(snapshot, workspaceId, projectId)
        .slice(0, limit)
        .map((record) => describeDataset(snapshot, record))
    };
  }

  if (command === "dataset:describe") {
    const snapshot = runtimeStore.snapshot();
    const datasetRef = datasetRefFrom(input);
    const record = resolveDataset(snapshot, { workspaceId, projectId, datasetRef });
    // The message is fixed text: the failure envelope runs it through the transient classifier, so a
    // ref such as `metrics-timeout` would turn this miss into a retryable outage. The ref travels in
    // `dataset`, which the classifier does not read. An unknown ref and a dataset outside the
    // caller's scope get the same answer.
    if (!record) throw Object.assign(new Error("Dataset not found in scope."), { code: "dataset_not_found", dataset: datasetRef });
    return { dataset: describeDataset(snapshot, record) };
  }

  if (command === "dataset:query") {
    // Request from --input/--query JSON (or --file); --dataset / the positional fills the dataset
    // ref when the JSON omits it. Runs the structured deterministic DSL — TS evaluator on
    // in-memory/JSONL, the dataset_query RPC on Supabase.
    const decoded = parseJsonFlag<unknown>(flags.input ?? flags.query, "input");
    const raw = decoded === undefined ? (flags.file ? readQueryRequestFile(String(flags.file)) : {}) : decoded;
    const object = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
    const request = parsePublicOperationInput("hub.dataset_query", object
      ? { ...object, dataset: Object.hasOwn(object, "dataset") ? object.dataset : datasetRefFrom(input) }
      : raw);
    return {
      result: await runtimeStore.queryDataset({
        workspaceId,
        projectId,
        request
      })
    };
  }

  if (command === "dataset:create") {
    const rowSchema = parseJsonFlag<Record<string, unknown>>(flags.rowSchema, "rowSchema");
    if (!rowSchema) throw new Error("dataset create requires --rowSchema '<json>' (the JSON Schema subset for one row's values).");
    return await invokeGovernedCliTool("hub.dataset_create", publicOperationCliInput({
      name: "hub.dataset_create", flags, argv, overrides: { rowSchema }
    }));
  }

  if (command === "dataset:update") {
    return await invokeGovernedCliTool("hub.dataset_update", publicOperationCliInput({
      name: "hub.dataset_update", flags, argv, overrides: { datasetRef: datasetRefFrom(input) }
    }));
  }

  if (command === "dataset:ingest") {
    const datasetRef = datasetRefFrom(input);
    const rows = parseDatasetIngestRows(flags);
    // Amendment v1.1 #6 + the brief's contract: an idempotency key is required — auto-derive a
    // deterministic one from the batch content when absent (stable across the needs_approval →
    // approved re-invoke) and surface it in the result payload.
    const idempotencyKey = flags.idempotencyKey
      ? String(flags.idempotencyKey)
      : `ingest-${sha256({ datasetRef, rows }).slice(0, 24)}`;
    const result = await invokeGovernedCliTool("hub.dataset_ingest", publicOperationCliInput({
      name: "hub.dataset_ingest", flags, argv, inputIsDomainObject: false,
      overrides: { datasetRef, rows, idempotencyKey }
    }));
    if (result && typeof result === "object" && !Array.isArray(result)) {
      return { ...(result as Record<string, unknown>), idempotencyKey };
    }
    return result;
  }

  if (command === "dataset:void-ingest") {
    const ingestId = flags.ingestId ? String(flags.ingestId) : flags.resourceId ? String(flags.resourceId) : "";
    if (!ingestId) throw new Error("dataset void-ingest requires --ingestId.");
    return await invokeGovernedCliTool("hub.dataset_void_ingest", publicOperationCliInput({
      name: "hub.dataset_void_ingest", flags, argv, overrides: { ingestId }
    }));
  }

  throw new Error(`Unsupported dataset command: ${command}`);
}

// --file for dataset:query — read + parse the file as a JSON request object.
function readQueryRequestFile(path: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("query file must hold a JSON object request.");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`--file could not be read as a JSON query request: ${message}`);
  }
}
