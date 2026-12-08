import { buildCompiledContextSourceDocumentInput } from "../../documents/compile.js";
import { createFactRecord } from "../../facts.js";
import { assertFactSourceEvidence, FactEvidenceError, optionalFactStringField } from "../../fact-evidence.js";
import { canReadResource, resolveResourceViewer } from "../../sharing/visibility.js";
import { MemoryReconciliationError } from "../../memory.js";
import { redactDiagnosticsText } from "../../diagnostics-redaction.js";
import { createReceipt, manualReceiptMetadata, sha256 } from "../../receipt.js";
import type { ToolExecutionInput } from "../../tool-executors.js";
import type { FactRecord, MemoryReconciliationErrorCode, ReconcileMemoryProposal } from "../../types.js";
import { createResourceVersion } from "../../versioning.js";
import {
  numberField,
  optionalRecordField,
  receiptStatusField,
  recordField,
  requireNumberField,
  requireRiskLevelField,
  requireStringField,
  resourceKindField,
  resourceVersionOperationField,
  stringArrayField,
  stringField
} from "../field-parsers.js";
import { getNativeStore } from "../native-context.js";

const DEFINITIVE_MEMORY_REJECTIONS = new Set<MemoryReconciliationErrorCode>([
  "invalid_proposal",
  "unsafe_content",
  "identity_mismatch",
  "idempotency_conflict",
  "prior_not_found",
  "prior_scope_mismatch",
  "prior_audience_unknown",
  "prior_not_readable",
  "prior_not_mutable",
  "source_receipt_not_found",
  "source_receipt_scope_mismatch",
  "source_receipt_not_readable",
  "source_receipt_not_eligible",
  "audience_intersection_empty",
  "temporal_mismatch",
  "stale_revision",
  "memory_atomic_reconciliation_required"
]);

/**
 * Bring a cited evidence receipt, and its authoritative audience rows, into the snapshot when they
 * predate the backend's hydration windows (Supabase hydrates only the newest rows: a few hours of
 * receipts on a busy project; audience markings are paged up to a ceiling, and a workspace past it
 * or on a degraded refresh is marked non-complete in `resourceMarkingHorizons`).
 *
 * Only the ACTOR-SCOPED point read is used: the id is caller-supplied, and the unscoped
 * `ensureReceiptsLoaded` has no tenant predicate, so it would pull foreign rows into the cache and
 * turn an out-of-scope id into a cross-tenant existence oracle (the admission check answers
 * `fact_source_unavailable` for an absent AND an out-of-scope id alike). A project fact may also
 * cite the actor's own workspace-global receipt, so that scope is tried second. Remaining limit:
 * another actor's receipt outside the window stays unavailable.
 * Backends without the method (in-memory, JSONL) already hold every receipt in the snapshot.
 */
async function loadFactEvidenceReceipt(
  store: NonNullable<ToolExecutionInput["store"]>,
  input: ToolExecutionInput,
  receiptId: string
): Promise<void> {
  if (store.ensureScopedReceiptLoadedById) {
    const scope = { workspaceId: input.workspaceId, actorId: input.actorId, receiptId };
    const loaded = await store.ensureScopedReceiptLoadedById({ ...scope, projectId: input.projectId });
    if (!loaded && input.projectId !== undefined) {
      await store.ensureScopedReceiptLoadedById(scope);
    }
  }
  // The admission decision reads the receipt's audience marking. The Supabase backend pages
  // `resource_scope_bindings` up to a ceiling and records how complete that is per workspace
  // (`resourceMarkingHorizons`, PRLAND-0923-F10); past the ceiling, or on a degraded refresh, a
  // seat-private marking can still be missing from the snapshot and would otherwise read as
  // "unmarked" and fall back to the WIDER scope audience. Point-read this receipt's own audience
  // rows (workspace- and kind-scoped, as the targeted skill reads do) before deciding. Backends
  // without the point read are judged by their horizons instead (see `factEvidenceDataset`).
  await store.ensureResourceAudienceLoaded?.({
    workspaceId: input.workspaceId,
    resourceKind: "receipt",
    resourceIds: [receiptId]
  });
}

export async function handleContentRecords(input: ToolExecutionInput, toolInput: Record<string, unknown>): Promise<unknown | undefined> {
  switch (input.tool.name) {
    case "hub.record_memory": {
      const store = getNativeStore(input);
      if (!input.invocationId || !input.finalReceiptId || !input.inputHash || !input.idempotencyKey) {
        throw new Error("Atomic memory reconciliation requires trusted invocation, receipt, hash, and idempotency bindings.");
      }
      try {
        const result = await store.reconcileMemory(toolInput as unknown as ReconcileMemoryProposal, {
          sagaId: input.invocationId,
          invocationId: input.invocationId,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          sessionId: input.sessionId,
          finalReceiptId: input.finalReceiptId,
          inputHash: input.inputHash,
          idempotencyKey: input.idempotencyKey
        });
        if (result.status === "stale") {
          return {
            __seraiDefinitiveNoEffect: true,
            code: result.code,
            output: result
          };
        }
        return {
          accepted: true,
          result,
          landing: result.status === "applied"
            ? `hub store; atomic: true; visibility: ${result.marking.audience}`
            : "hub store; atomic: true; no-op: accepted"
        };
      } catch (error) {
        if (error instanceof MemoryReconciliationError && DEFINITIVE_MEMORY_REJECTIONS.has(error.code)) {
          return {
            __seraiDefinitiveNoEffect: true,
            code: error.code,
            output: { status: "rejected", code: error.code, reason: redactDiagnosticsText(error.message) }
          };
        }
        throw error;
      }
    }
    case "hub.record_fact": {
      const store = getNativeStore(input);
      // Validate before appendFact: a rejected evidence pointer must not retire existing truth.
      // Snapshot validation is defense-in-depth; atomic durable reconciliation remains separate.
      let fact: FactRecord;
      try {
        const sourceReceiptId = optionalFactStringField(toolInput, "sourceReceiptId");
        const validAt = optionalFactStringField(toolInput, "validAt");
        if (sourceReceiptId !== undefined) {
          await loadFactEvidenceReceipt(store, input, sourceReceiptId);
          const dataset = store.snapshot();
          // Without the point read (the CLI mirror store), the snapshot horizons decide.
          const factEvidenceDataset = store.ensureResourceAudienceLoaded
            ? {
              receipts: dataset.receipts,
              resourceMarkings: dataset.resourceMarkings,
              // complete-marking-set: loadFactEvidenceReceipt point-read this receipt's own audience rows (ensureResourceAudienceLoaded), so its absence here is conclusive and a snapshot-wide horizon must not turn it into UNKNOWN.
              resourceMarkingHorizons: []
            }
            : dataset;
          const viewer = resolveResourceViewer(dataset, input.workspaceId, input.actorId, {
            projectId: input.projectId
          });
          assertFactSourceEvidence(factEvidenceDataset, {
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            sourceReceiptId
          }, (_receipt, marking) => canReadResource({
            marking,
            viewer,
            grants: dataset.resourceShareGrants
          }));
        }
        fact = createFactRecord({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          entityType: requireStringField(toolInput, "entityType", input.tool.name),
          entityId: requireStringField(toolInput, "entityId", input.tool.name),
          predicate: requireStringField(toolInput, "predicate", input.tool.name),
          value: requireStringField(toolInput, "value", input.tool.name),
          confidence: numberField(toolInput, "confidence"),
          validAt,
          sourceReceiptId
        });
      } catch (error) {
        if (error instanceof FactEvidenceError) {
          // Same shape as the memory rejections above: the reason names the failing field. Fact
          // messages carry field names and normalised instants only, never caller-supplied ids.
          return {
            __seraiDefinitiveNoEffect: true,
            code: error.code,
            output: { status: "rejected", code: error.code, reason: redactDiagnosticsText(error.message) }
          };
        }
        throw error;
      }
      // Keep persistence outside the definitive-no-effect catch: a store failure may be uncertain.
      store.appendFact(fact);
      return { accepted: true, fact, supersededIds: fact.supersedes ?? [] };
    }
    case "hub.create_document":
    case "hub.update_document": {
      const store = getNativeStore(input);
      const updating = input.tool.name === "hub.update_document";
      const result = store.upsertDocument({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        contextSourceId: stringField(toolInput, "contextSourceId"),
        documentId: updating
          ? requireStringField(toolInput, "documentId", input.tool.name)
          : stringField(toolInput, "documentId"),
        parentRevisionId: stringField(toolInput, "parentRevisionId"),
        sourceUri: stringField(toolInput, "sourceUri"),
        path: stringField(toolInput, "path"),
        title: stringField(toolInput, "title"),
        mimeType: stringField(toolInput, "mimeType"),
        content: stringField(toolInput, "content"),
        contentBase64: stringField(toolInput, "contentBase64"),
        rawContentRef: stringField(toolInput, "rawContentRef"),
        metadata: optionalRecordField(toolInput, "metadata"),
        idempotencyKey: stringField(toolInput, "idempotencyKey")
      });
      return result;
    }
    case "hub.move_document": {
      const store = getNativeStore(input);
      return store.moveDocument({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        documentId: requireStringField(toolInput, "documentId", input.tool.name),
        parentRevisionId: stringField(toolInput, "parentRevisionId"),
        path: requireStringField(toolInput, "path", input.tool.name),
        title: stringField(toolInput, "title"),
        metadata: optionalRecordField(toolInput, "metadata"),
        idempotencyKey: stringField(toolInput, "idempotencyKey")
      });
    }
    case "hub.compile_context_source": {
      const store = getNativeStore(input);
      const compiledInput = buildCompiledContextSourceDocumentInput({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        contextSourceId: requireStringField(toolInput, "contextSourceId", input.tool.name),
        title: requireStringField(toolInput, "title", input.tool.name),
        content: requireStringField(toolInput, "content", input.tool.name),
        path: stringField(toolInput, "path"),
        sourceRevisionIds: stringArrayField(toolInput, "sourceRevisionIds"),
        sourceChunkIds: stringArrayField(toolInput, "sourceChunkIds")
      });
      return store.upsertDocument({
        ...compiledInput,
        idempotencyKey: stringField(toolInput, "idempotencyKey")
      });
    }
    case "hub.archive_document": {
      const store = getNativeStore(input);
      return store.archiveDocument({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        documentId: requireStringField(toolInput, "documentId", input.tool.name),
        parentRevisionId: stringField(toolInput, "parentRevisionId"),
        idempotencyKey: stringField(toolInput, "idempotencyKey")
      });
    }
    case "hub.patch_document_lines": {
      const store = getNativeStore(input);
      return store.patchDocumentLines({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        documentId: requireStringField(toolInput, "documentId", input.tool.name),
        parentRevisionId: stringField(toolInput, "parentRevisionId"),
        startLine: requireNumberField(toolInput, "startLine", input.tool.name),
        endLine: numberField(toolInput, "endLine"),
        replacementContent: requireStringField(toolInput, "replacementContent", input.tool.name),
        metadata: optionalRecordField(toolInput, "metadata"),
        idempotencyKey: stringField(toolInput, "idempotencyKey")
      });
    }
    case "hub.restore_document_revision": {
      const store = getNativeStore(input);
      return store.restoreDocumentRevision({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        documentId: requireStringField(toolInput, "documentId", input.tool.name),
        targetRevisionId: requireStringField(toolInput, "targetRevisionId", input.tool.name),
        parentRevisionId: stringField(toolInput, "parentRevisionId"),
        metadata: optionalRecordField(toolInput, "metadata"),
        idempotencyKey: stringField(toolInput, "idempotencyKey")
      });
    }
    case "hub.record_resource_version": {
      const store = getNativeStore(input);
      const result = createResourceVersion({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        resourceKind: resourceKindField(toolInput, "resourceKind", input.tool.name),
        resourceId: stringField(toolInput, "resourceId"),
        resourceName: requireStringField(toolInput, "resourceName", input.tool.name),
        operation: resourceVersionOperationField(toolInput, "operation"),
        snapshot: recordField(toolInput, "snapshot", input.tool.name),
        changeSummary: requireStringField(toolInput, "changeSummary", input.tool.name),
        sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds")
      });
      return { version: result.version };
    }
    case "hub.record_receipt": {
      const store = getNativeStore(input);
      if (!Object.prototype.hasOwnProperty.call(toolInput, "input")) {
        throw new Error(`${input.tool.name} requires input.`);
      }
      const output = toolInput.output;
      const receipt = store.appendReceipt(createReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: input.sessionId,
        toolName: requireStringField(toolInput, "toolName", input.tool.name),
        riskLevel: requireRiskLevelField(toolInput, "riskLevel", input.tool.name),
        status: receiptStatusField(toolInput, "status", input.tool.name),
        approvalId: stringField(toolInput, "recordedApprovalId"),
        previousReceiptHash: stringField(toolInput, "previousReceiptHash"),
        outputHash: output === undefined ? undefined : sha256(output),
        metadata: manualReceiptMetadata("native.hub.record_receipt", {
          governedRecorder: true,
          recordedByTool: input.tool.name
        }),
        input: toolInput.input
      }));
      return { receipt };
    }
    default:
      return undefined;
  }
}
