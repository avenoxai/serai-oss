import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { authenticateMcpRequest } from "../auth.js";
import {
  buildScratchpadIntake,
  buildHubErrorEnvelope,
  hubFailureProjection,
  ingestHarnessRunReportOnStore,
  intakeObservation,
  isScratchpadEnabled,
  isoInstantToEpochNanos,
  listScratchpadListItems,
  listScratchpadNotes,
  parseHarnessRunReport,
  assertScratchpadMetadataBounds,
  createReceipt,
  normalizeScratchpadLabels,
  SCRATCHPAD_LABEL_GUIDANCE,
  SCRATCHPAD_LABEL_INPUT_LIMIT,
  SCRATCHPAD_AREA_INPUT_LIMIT,
  SCRATCHPAD_BODY_CODE_UNIT_LIMIT,
  SCRATCHPAD_KEY_INPUT_LIMIT,
  SCRATCHPAD_METADATA_STRING_LIMIT,
  SCRATCHPAD_TITLE_INPUT_LIMIT,
  SCRATCHPAD_TOOL_NAME_INPUT_LIMIT,
  sha256,
  type AgentSurface,
  type HubStore,
  type IntakeObservationResult,
  type ScratchpadListItem,
} from "@serai/core";
import { z } from "zod";
import { logRawMcpToolError } from "../errors.js";
import {
  agentSurfaceSchema,
  assertKnownHarnessReportScope,
  assertOptionalScopeMatch,
  authInputSchema,
  flushRuntimeStore,
  jsonResponse,
  registerTool,
} from "../server-context.js";

function intakeContext(input: {
  store: HubStore;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  surface: AgentSurface;
  sessionId?: string;
}) {
  return {
    dataset: input.store.snapshot(),
    repository: {
      intakeScratchpadNote: async (request: Parameters<HubStore["intakeScratchpadNote"]>[0]) => {
        try {
          return await input.store.intakeScratchpadNote(request);
        } catch (error) {
          throw new ScratchpadMutationFailure("intake", error);
        }
      },
      appendScratchpadNote: (record: Parameters<HubStore["appendScratchpadNote"]>[0]) =>
        input.store.appendScratchpadNote(record),
      appendReceipt: (receipt: Parameters<HubStore["appendReceipt"]>[0]) =>
        input.store.appendReceipt(receipt),
      flush: async () => {
        try {
          await flushRuntimeStore();
        } catch (error) {
          throw new ScratchpadMutationFailure("flush", error);
        }
      }
    },
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId
  };
}

class ScratchpadMutationFailure extends Error {
  constructor(
    readonly phase: "intake" | "flush" | "handler",
    readonly cause: unknown
  ) {
    super(`Scratchpad mutation failed during ${phase}.`);
    this.name = "ScratchpadMutationFailure";
  }
}

type ScratchpadMutationTool = "hub_intake" | "hub_scratchpad_write" | "hub_report_tool_issue";

// Validate the same vocabulary as the store before entering the mutation path.
// A bad label is actionable input, not an opaque backend failure. The caught
// normalizer error may contain authored bytes, so only fixed guidance escapes.
const scratchpadLabelsSchema = z.array(z.string()).max(SCRATCHPAD_LABEL_INPUT_LIMIT)
  .superRefine((labels, context) => {
    try {
      normalizeScratchpadLabels(labels);
    } catch {
      context.addIssue({ code: z.ZodIssueCode.custom, message: SCRATCHPAD_LABEL_GUIDANCE });
    }
  }).describe(SCRATCHPAD_LABEL_GUIDANCE);

/**
 * Log the RAW failure cause to the server-side channel.
 *
 * Passing the agent-facing sanitized text here logged the constant
 * "MCP tool failed inside the hub…" and left the real cause existing nowhere — the exact
 * failure the contract on `logRawMcpToolError` (errors.ts) forbids: the agent is told to
 * "check server logs", so the logs must actually carry the cause. `logRawMcpToolError`
 * redacts secret-shaped substrings itself and deliberately keeps internal paths/hints,
 * which is the whole point of a server-side log. The agent-facing payloads below stay
 * sanitized — they carry fixed, scrubbed messages plus a `diagnosticRef` that correlates
 * to this log line.
 */
function logRawScratchpadFailure(context: string, error: unknown): void {
  logRawMcpToolError(context, error);
}

async function scratchpadMutationFailureResponse(input: {
  store: HubStore;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  sessionId?: string;
  toolName: ScratchpadMutationTool;
  surface: AgentSurface;
  request: Record<string, unknown>;
  failure: ScratchpadMutationFailure;
}) {
  const code = "scratchpad_mutation_failed";
  const failedReceipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName: input.toolName,
    riskLevel: "write",
    status: "failed",
    input: {
      toolName: input.toolName,
      surface: input.surface,
      requestHash: sha256(input.request)
    },
    completedAt: new Date().toISOString(),
    metadata: {
      errorCode: code,
      failurePhase: input.failure.phase,
      commitState: "unknown"
    }
  });

  let receipt: typeof failedReceipt | undefined;
  let receiptState: "recorded" | "unknown" | "unavailable" = "unavailable";
  try {
    receipt = await input.store.appendReceipt(failedReceipt);
    try {
      await flushRuntimeStore();
      receiptState = "recorded";
    } catch {
      receiptState = "unknown";
    }
  } catch {
    // The diagnostic remains usable even when the same provider cannot persist it.
  }

  const diagnosticRef = failedReceipt.id;
  logRawScratchpadFailure(`${input.toolName}:${diagnosticRef}`, input.failure.cause);
  const message = "The hub could not confirm whether the scratchpad mutation committed.";
  const guidance = Object.hasOwn(input.request, "idempotencyKey")
    ? "Retry only with the same idempotencyKey, or inspect the scoped scratchpad before retrying."
    : "Inspect the scoped scratchpad before retrying; use an idempotencyKey on future attempts.";
  const envelope = buildHubErrorEnvelope({
    code: "DURABLE_WRITE_UNCONFIRMED",
    message,
    diagnosticRef,
    recovery: guidance,
    retryable: true,
    ...(receiptState === "recorded" && receipt ? { receiptId: receipt.id } : {})
  });
  const payload = {
    error: code,
    requestedTool: input.toolName,
    commitState: "unknown" as const,
    receiptState,
    guidance,
    ...envelope,
    ...hubFailureProjection(envelope),
    ...(receiptState === "recorded" && receipt ? { receipt } : {})
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true as const
  };
}

async function runScratchpadMutation<T>(
  context: Omit<Parameters<typeof scratchpadMutationFailureResponse>[0], "failure">,
  mutation: () => Promise<T>
): Promise<T | Awaited<ReturnType<typeof scratchpadMutationFailureResponse>>> {
  try {
    return await mutation();
  } catch (error) {
    const failure = error instanceof ScratchpadMutationFailure
      ? error
      : new ScratchpadMutationFailure("handler", error);
    return scratchpadMutationFailureResponse({ ...context, failure });
  }
}

function assertScratchpadMutationInput(input: {
  store: HubStore;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  surface: AgentSurface;
  sessionId?: string;
  observation: Parameters<typeof intakeObservation>[1];
  face?: "scratchpad" | "tool-issue";
}): void {
  buildScratchpadIntake({
    dataset: input.store.snapshot(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId ?? input.observation.sessionId,
    kind: input.observation.kind,
    area: input.observation.area,
    severity: input.observation.severity,
    status: input.observation.status,
    title: input.observation.title,
    body: input.observation.body,
    labels: input.observation.labels,
    sourceReceiptIds: input.observation.sourceReceiptIds,
    sourceReceiptId: input.observation.sourceReceiptId,
    taskId: input.observation.taskId,
    runId: input.observation.runId,
    idempotencyKey: input.observation.idempotencyKey,
    metadata: input.observation.metadata,
    toolName: input.observation.toolName
  }, { face: input.face });
}

function structuredScratchpadError(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true as const
  };
}

async function scratchpadReceiptAppendFailureResponse(input: {
  store: HubStore;
  result: IntakeObservationResult;
  toolName: ScratchpadMutationTool;
  persisted: Record<string, unknown>;
}) {
  const code = "scratchpad_receipt_append_failed";
  const markerFailurePrefix = "pending audit marker persistence failed: ";
  const auditMarkerState = input.result.audit.status === "pending" &&
    input.result.audit.reason.startsWith(markerFailurePrefix)
    ? "unavailable"
    : "recorded";
  const primaryReceipt = input.result.receipt;
  const diagnosticReceipt = createReceipt({
    workspaceId: primaryReceipt.workspaceId,
    projectId: primaryReceipt.projectId,
    actorId: primaryReceipt.actorId,
    sessionId: primaryReceipt.sessionId,
    toolName: input.toolName,
    riskLevel: "write",
    status: "failed",
    input: {
      primaryReceiptId: primaryReceipt.id,
      scratchpadNoteId: input.result.note.id
    },
    completedAt: new Date().toISOString(),
    metadata: {
      errorCode: code,
      failurePhase: "receipt",
      commitState: "committed",
      receiptState: "unavailable",
      auditMarkerState,
      primaryReceiptId: primaryReceipt.id,
      scratchpadNoteId: input.result.note.id
    }
  });

  let recordedDiagnosticReceipt: typeof diagnosticReceipt | undefined;
  let diagnosticReceiptState: "recorded" | "unknown" | "unavailable" = "unavailable";
  try {
    recordedDiagnosticReceipt = await input.store.appendReceipt(diagnosticReceipt);
    try {
      await flushRuntimeStore();
      diagnosticReceiptState = "recorded";
    } catch {
      diagnosticReceiptState = "unknown";
    }
  } catch {
    // The response and stderr diagnosticRef remain available when audit storage is down.
  }

  const diagnosticRef = diagnosticReceipt.id;
  const rawFailure = input.result.audit.status === "pending"
    ? input.result.audit.reason
    : "Scratchpad primary receipt append failed.";
  logRawScratchpadFailure(`${input.toolName}:${diagnosticRef}:audit`, rawFailure);
  const message = "The scratchpad note committed, but its primary receipt could not be recorded.";
  const guidance = "Do not retry the mutation; inspect the persisted note and reconcile its pending audit receipt.";
  const envelope = buildHubErrorEnvelope({
    code: "RECEIPT_WRITE_FAILED",
    message,
    diagnosticRef,
    recovery: guidance,
    retryable: false,
    doNotRetrySameRoute: true
  });
  const payload = {
    error: code,
    requestedTool: input.toolName,
    commitState: "committed" as const,
    receiptState: "unavailable" as const,
    diagnosticReceiptState,
    auditMarkerState,
    guidance,
    ...input.persisted,
    receipt: null,
    primaryReceiptId: primaryReceipt.id,
    ...(diagnosticReceiptState === "recorded" && recordedDiagnosticReceipt
      ? { diagnosticReceipt: recordedDiagnosticReceipt }
      : {}),
    ...envelope,
    ...hubFailureProjection(envelope)
  };
  return structuredScratchpadError(payload);
}

async function intakeResponse(
  store: HubStore,
  result: IntakeObservationResult,
  key: "note" | "issue",
  toolName: ScratchpadMutationTool
) {
  const warning = result.note.metadata?.surfaceAdjusted
    ? `surface adjusted to ${result.note.surface}; actor is not registered for the requested surface`
    : undefined;
  if (result.audit.status === "recorded") {
    return jsonResponse({ [key]: result.note, receipt: result.audit.receipt, ...(warning ? { warning } : {}) });
  }
  return scratchpadReceiptAppendFailureResponse({
    store,
    result,
    toolName,
    persisted: { [key]: result.note, ...(warning ? { warning } : {}) }
  });
}

const scratchpadMetadataSchema = z.unknown().superRefine((metadata, context) => {
  try {
    assertScratchpadMetadataBounds(metadata);
  } catch (error) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}).transform((metadata) => metadata as Record<string, unknown>);

const SCRATCHPAD_CURSOR_VERSION = 1;

interface ScratchpadListCursorPayload {
  version: typeof SCRATCHPAD_CURSOR_VERSION;
  updatedAt: string;
  id: string;
  queryHash: string;
}

function scratchpadCursorQueryHash(
  input: Record<string, unknown>,
  workspaceId: string
): string {
  return createHash("sha256").update(JSON.stringify({
    workspaceId,
    projectId: input.projectId,
    surface: input.surface,
    face: input.face,
    kind: input.kind,
    status: input.status ?? "active",
    area: input.area,
    labels: input.labels,
    severity: input.severity,
    minOccurrenceCount: input.minOccurrenceCount,
    updatedSince: input.updatedSince,
    canonicalOnly: input.canonicalOnly
  })).digest("base64url");
}

function encodeScratchpadListCursor(
  item: ScratchpadListItem,
  queryHash: string
): string {
  const payload: ScratchpadListCursorPayload = {
    version: SCRATCHPAD_CURSOR_VERSION,
    updatedAt: item.updatedAt,
    id: item.id,
    queryHash
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function invalidScratchpadCursor(): Error {
  return new Error("Invalid scratchpad cursor. Start again without cursor.");
}

function decodeScratchpadListCursor(
  cursor: string,
  queryHash: string
): ScratchpadListCursorPayload {
  if (!cursor || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalidScratchpadCursor();
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) throw invalidScratchpadCursor();
    const payload = JSON.parse(bytes.toString("utf8")) as Partial<ScratchpadListCursorPayload>;
    if (
      payload.version !== SCRATCHPAD_CURSOR_VERSION ||
      typeof payload.updatedAt !== "string" ||
      !Number.isFinite(Date.parse(payload.updatedAt)) ||
      typeof payload.id !== "string" ||
      payload.id.length === 0 ||
      payload.queryHash !== queryHash
    ) {
      throw invalidScratchpadCursor();
    }
    return payload as ScratchpadListCursorPayload;
  } catch {
    throw invalidScratchpadCursor();
  }
}

function scratchpadItemFollowsCursor(
  item: ScratchpadListItem,
  cursor: ScratchpadListCursorPayload
): boolean {
  const itemUpdatedAt = Date.parse(item.updatedAt);
  const cursorUpdatedAt = Date.parse(cursor.updatedAt);
  if (!Number.isFinite(itemUpdatedAt)) return false;
  // Match the core list's exact time order, including legacy Date.parse inputs.
  const itemTime = isoInstantToEpochNanos(item.updatedAt) ?? BigInt(itemUpdatedAt) * 1_000_000n;
  const cursorTime = isoInstantToEpochNanos(cursor.updatedAt) ?? BigInt(cursorUpdatedAt) * 1_000_000n;
  return itemTime < cursorTime ||
    (itemTime === cursorTime && item.id.localeCompare(cursor.id) > 0);
}

async function unifiedIntakeResponse(store: HubStore, result: IntakeObservationResult) {
  const persisted = {
    ...result.envelope,
    relatedNoteIds: [...(result.note.relatedNoteIds ?? [])],
    note: result.note
  };
  if (result.audit.status === "recorded") {
    return jsonResponse({ ...persisted, receipt: result.audit.receipt });
  }
  return scratchpadReceiptAppendFailureResponse({
    store,
    result,
    toolName: "hub_intake",
    persisted
  });
}

function ingestHarnessReportFace(
  input: {
    content: string;
    idempotencyKey?: string;
    workspaceId?: string;
    projectId?: string;
    actorId?: string;
    hubToken?: string;
  },
  store: HubStore
) {
  const parsed = parseHarnessRunReport(input.content);
  if (!parsed.ok || !parsed.report) {
    throw new Error(`Invalid harness run report: ${parsed.errors.join("; ")}`);
  }
  const report = parsed.report;
  if (!report.projectId) {
    throw new Error("Invalid harness run report: projectId must be a non-empty string");
  }
  assertOptionalScopeMatch("workspaceId", input.workspaceId, report.workspaceId);
  assertOptionalScopeMatch("projectId", input.projectId, report.projectId);
  assertOptionalScopeMatch("actorId", input.actorId, report.actorId);
  authenticateMcpRequest({ ...input, workspaceId: report.workspaceId, actorId: report.actorId });
  assertKnownHarnessReportScope({
    workspaceId: report.workspaceId,
    projectId: report.projectId,
    actorId: report.actorId
  });
  return ingestHarnessRunReportOnStore(store, {
    report,
    idempotencyKey: input.idempotencyKey,
    expectedWorkspaceId: report.workspaceId,
    expectedProjectId: report.projectId,
    expectedActorId: report.actorId
  });
}

/**
 * scratchpad domain tools. An agent logs durable, internal notes about hub friction
 * or improvement ideas while it works — the dogfood signal Serai mines to fix the hub.
 * Each note is stamped with the calling surface (harness) + runtime family so friction
 * can be sliced by where it happened. Env-gated (SERAI_SCRATCHPAD_ENABLED, default on).
 * Lazily registered via hub_load_tools("scratchpad") — not a bootstrap tool.
 */
export function registerScratchpadTools(): void {


registerTool(
  "hub_intake",
  "Record one standardized intake observation. Scratchpad and tool-issue faces share the deduplicating scratchpad intake service; harness-report preserves the existing harness ingestion path and storage.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    // Harness reports retain their existing parser contract, while scratchpad
    // faces receive the canonical body-bound error from the core intake service.
    content: z.string().min(1).refine((value) => value.trim().length > 0, {
      message: "content must contain at least one non-whitespace character"
    }),
    kind: z.enum(["friction", "bug", "improvement", "idea", "praise"]).optional(),
    face: z.enum(["scratchpad", "tool-issue", "harness-report"]).default("scratchpad"),
    tool: z.string().max(SCRATCHPAD_TOOL_NAME_INPUT_LIMIT).optional(),
    // Core owns the bounded vocabulary, normalization, max-8 unique rule, and
    // max-40-character rule. Validate through that same normalizer here so
    // invalid labels receive bounded field diagnostics before any mutation.
    labels: scratchpadLabelsSchema.optional(),
    severity: z.enum(["low", "medium", "high"]).optional(),
    area: z.string().max(SCRATCHPAD_AREA_INPUT_LIMIT).optional(),
    title: z.string().max(SCRATCHPAD_TITLE_INPUT_LIMIT).optional(),
    idempotencyKey: z.string().max(SCRATCHPAD_KEY_INPUT_LIMIT).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    if (input.face === "harness-report") {
      return jsonResponse(ingestHarnessReportFace(input, handlerContext.store));
    }
    const auth = authenticateMcpRequest(input);
    if (!isScratchpadEnabled()) {
      throw new Error("Scratchpad intake is disabled (SERAI_SCRATCHPAD_ENABLED=0). Set it to 1 or unset it to record observations.");
    }
    const actorId = auth.actorId;
    if (!actorId) {
      throw new Error("hub_intake requires actorId or a hub token bound to an actor.");
    }
    const context = {
      store: handlerContext.store,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId,
      toolName: "hub_intake" as const,
      surface: input.surface,
      request: input
    };
    const observation = {
      body: input.content,
      kind: input.kind,
      area: input.area,
      severity: input.severity,
      title: input.title,
      labels: input.labels,
      idempotencyKey: input.idempotencyKey,
      toolName: input.tool
    };
    assertScratchpadMutationInput({
      ...context,
      observation,
      face: input.face
    });
    return runScratchpadMutation(context, async () => {
      const result = await intakeObservation(intakeContext({
        store: handlerContext.store,
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId,
        surface: input.surface
      }), observation, { face: input.face });
      return unifiedIntakeResponse(handlerContext.store, result);
    });
  }
);


registerTool(
  "hub_scratchpad_write",
  "Log a durable, internal hub friction or improvement note while you work — the dogfood signal Serai mines to fix the hub. Scoped to workspace+project and stamped with your surface and runtime family automatically. Receipt-backed; notes persist across sessions. Env-gated via SERAI_SCRATCHPAD_ENABLED.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    body: z.string().min(1).max(SCRATCHPAD_BODY_CODE_UNIT_LIMIT).refine((value) => value.trim().length > 0, {
      message: "body must contain at least one non-whitespace character"
    }),
    title: z.string().max(SCRATCHPAD_TITLE_INPUT_LIMIT).optional(),
    kind: z.enum(["friction", "bug", "improvement", "idea", "praise"]).optional(),
    area: z.string().max(SCRATCHPAD_AREA_INPUT_LIMIT).optional(),
    severity: z.enum(["low", "medium", "high"]).optional(),
    status: z.enum(["open", "triaged", "resolved", "wontfix"]).optional(),
    labels: scratchpadLabelsSchema.optional(),
    sessionId: z.string().max(SCRATCHPAD_KEY_INPUT_LIMIT).optional(),
    idempotencyKey: z.string().max(SCRATCHPAD_KEY_INPUT_LIMIT).optional(),
    metadata: scratchpadMetadataSchema.optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!isScratchpadEnabled()) {
      throw new Error("Scratchpad is disabled (SERAI_SCRATCHPAD_ENABLED=0). Set it to 1 or unset it to log notes.");
    }
    const actorId = auth.actorId;
    if (!actorId) {
      throw new Error("hub_scratchpad_write requires actorId or a hub token bound to an actor.");
    }
    const context = {
      store: handlerContext.store,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId,
      sessionId: input.sessionId,
      toolName: "hub_scratchpad_write" as const,
      surface: input.surface,
      request: input
    };
    const observation = {
      title: input.title,
      kind: input.kind,
      area: input.area,
      severity: input.severity,
      status: input.status,
      body: input.body,
      labels: input.labels,
      idempotencyKey: input.idempotencyKey,
      metadata: input.metadata
    };
    assertScratchpadMutationInput({ ...context, observation });
    return runScratchpadMutation(context, async () => {
      const result = await intakeObservation(intakeContext({
        store: handlerContext.store,
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId,
        surface: input.surface,
        sessionId: input.sessionId
      }), observation);
      return intakeResponse(handlerContext.store, result, "note", "hub_scratchpad_write");
    });
  }
);


registerTool(
  "hub_report_tool_issue",
  "Report a failed or misbehaving native, Serai, or MCP tool into Serai's receipt-backed scratchpad triage queue. toolName is a free-form identifier, so MCP-qualified names are accepted without an enum/schema mismatch.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    toolName: z.string().min(1).max(SCRATCHPAD_TOOL_NAME_INPUT_LIMIT),
    report: z.string().min(1).max(SCRATCHPAD_BODY_CODE_UNIT_LIMIT).refine((value) => value.trim().length > 0, {
      message: "report must contain at least one non-whitespace character"
    }),
    severity: z.enum(["low", "medium", "high"]).optional(),
    labels: scratchpadLabelsSchema.optional(),
    sessionId: z.string().max(SCRATCHPAD_KEY_INPUT_LIMIT).optional(),
    idempotencyKey: z.string().max(SCRATCHPAD_KEY_INPUT_LIMIT).optional(),
    metadata: scratchpadMetadataSchema.optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!isScratchpadEnabled()) {
      throw new Error("Scratchpad is disabled (SERAI_SCRATCHPAD_ENABLED=0). Set it to 1 or unset it to report tool issues.");
    }
    const actorId = auth.actorId;
    if (!actorId) {
      throw new Error("hub_report_tool_issue requires actorId or a hub token bound to an actor.");
    }
    const context = {
      store: handlerContext.store,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId,
      sessionId: input.sessionId,
      toolName: "hub_report_tool_issue" as const,
      surface: input.surface,
      request: input
    };
    const observation = {
      body: input.report,
      toolName: input.toolName,
      severity: input.severity,
      labels: input.labels,
      idempotencyKey: input.idempotencyKey,
      metadata: input.metadata
    };
    assertScratchpadMutationInput({ ...context, observation, face: "tool-issue" });
    return runScratchpadMutation(context, async () => {
      const result = await intakeObservation(intakeContext({
        store: handlerContext.store,
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId,
        surface: input.surface,
        sessionId: input.sessionId
      }), observation, { face: "tool-issue" });
      return intakeResponse(handlerContext.store, result, "issue", "hub_report_tool_issue");
    });
  }
);

registerTool(
  "hub_scratchpad_list",
  "List durable hub scratchpad notes for the current workspace/project scope, newest-first. Defaults to active (open and triaged); status all includes closed history. Optionally filter by surface, kind, status, or area. An explicit limit returns that page size (maximum 200) plus an opaque nextCursor; pass that cursor with the same filters to continue. Omitting limit preserves the legacy unbounded response. Read-only.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.optional(),
    face: z.enum(["scratchpad", "tool-issue", "harness-report"]).optional(),
    kind: z.enum(["friction", "bug", "improvement", "idea", "praise"]).optional(),
    status: z.enum(["active", "all", "open", "triaged", "resolved", "wontfix"]).default("active"),
    area: z.string().optional(),
    labels: z.array(z.string()).optional(),
    severity: z.enum(["low", "medium", "high"]).optional(),
    minOccurrenceCount: z.number().int().positive().optional(),
    updatedSince: z.string().optional(),
    canonicalOnly: z.boolean().optional(),
    limit: z.number().int().positive().max(200).optional(),
    cursor: z.string().min(1).max(2048).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const queryHash = scratchpadCursorQueryHash(input, auth.workspaceId);
    const cursor = input.cursor
      ? decodeScratchpadListCursor(input.cursor, queryHash)
      : undefined;
    const pageLimit = input.limit;
    let items = listScratchpadListItems(handlerContext.store.snapshot(), {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      surface: input.surface,
      face: input.face,
      kind: input.kind,
      status: input.status,
      area: input.area,
      labels: input.labels,
      severity: input.severity,
      minOccurrenceCount: input.minOccurrenceCount,
      updatedSince: input.updatedSince,
      canonicalOnly: input.canonicalOnly
    });
    if (cursor) items = items.filter((item) => scratchpadItemFollowsCursor(item, cursor));
    const hasMore = pageLimit !== undefined && items.length > pageLimit;
    const page = pageLimit === undefined ? items : items.slice(0, pageLimit);
    const scratchpad = page.map((item) => ({
      ...item,
      workspaceId: auth.workspaceId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {})
    }));
    const last = page.at(-1);
    return jsonResponse({
      scratchpad,
      hasMore,
      ...(hasMore && last ? { nextCursor: encodeScratchpadListCursor(last, queryHash) } : {})
    });
  }
);

registerTool(
  "hub_scratchpad_get",
  "Read one durable scratchpad note by exact id from the current workspace/project scope, including its full body and metadata. Read-only.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    noteId: z.string().min(1).max(SCRATCHPAD_KEY_INPUT_LIMIT),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const note = listScratchpadNotes(handlerContext.store.snapshot(), {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      status: "all"
    }).find((candidate) => candidate.id === input.noteId);
    if (!note) {
      throw new Error(`Scratchpad note ${input.noteId} was not found in the requested scope.`);
    }
    return jsonResponse({ note });
  }
);


registerTool(
  "hub_scratchpad_resolve",
  "Resolve (close) a durable hub scratchpad note — flip an open/triaged note to resolved, wontfix, or triaged with an optional reason. Receipt-backed; the status flip and a metadata.resolution stamp persist. Env-gated via SERAI_SCRATCHPAD_ENABLED.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    noteId: z.string().min(1),
    // "open" is intentionally absent — resolve closes a note, it does not reopen one.
    status: z.enum(["triaged", "resolved", "wontfix"]).default("resolved"),
    reason: z.string().max(SCRATCHPAD_METADATA_STRING_LIMIT).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!isScratchpadEnabled()) {
      throw new Error("Scratchpad is disabled (SERAI_SCRATCHPAD_ENABLED=0). Set it to 1 or unset it to resolve notes.");
    }
    const actorId = auth.actorId;
    if (!actorId) {
      throw new Error("hub_scratchpad_resolve requires actorId or a hub token bound to an actor.");
    }
    const result = handlerContext.store.resolveScratchpadNote({
      dataset: handlerContext.store.snapshot(),
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId,
      noteId: input.noteId,
      status: input.status,
      reason: input.reason
    });
    return jsonResponse({ note: result.record, receipt: result.receipt });
  }
);

}
