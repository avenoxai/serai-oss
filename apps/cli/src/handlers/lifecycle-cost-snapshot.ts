/**
 * Production caller for the lifecycle relation-cost snapshot (`hub janitor cost-snapshot`).
 *
 * `buildLifecycleCostSnapshotMetrics` is pure by construction: `packages/core/src/**` is a passive
 * library that may not perform host I/O and may not read `process.env`. Something on a HOST surface
 * therefore has to run the query and hand the rows in — this file is that host surface.
 *
 * The chain it closes, end to end:
 *
 *   `Q10_RELATIONS_P25` (compiled, hash-pinned statement bundle)
 *     -> `db-cost-snapshot-v1` resolver ticket (`packages/core/src/host-commands.ts`)
 *       -> `scripts/db-q.mjs` against the Supabase Management API with `read_only: true`
 *         -> `buildLifecycleCostSnapshotMetrics` (pure, one record per RELATION, never per tenant)
 *           -> `appendMetricSnapshots` (append-only `metric_snapshots`, never an upsert)
 *             -> `recordLifecycleHealthOnStore` (health recomputed on THIS observation)
 *
 * Two properties are load-bearing and are pinned by tests rather than left to comment:
 *
 *  1. **Nothing is recorded from an empty observation.** If no page executed, the verb records no
 *     metrics and writes no health receipt. Recording `entryHealth: []` would publish a snapshot
 *     asserting "no live relation was observed", which is a claim about storage the run never made.
 *  2. **Every host command is approval-gated, always** (`orchestrator.ts`: `gated = ... ||
 *     Boolean(hostCommand)`). So the verb is two-phase: bare issues the page tickets and returns
 *     their resume handles; `--handle a,b,c` resumes the approved ones and does the recording.
 */
import { randomUUID } from "node:crypto";
import {
  DB_COST_SNAPSHOT_PAGINATION,
  DB_COST_SNAPSHOT_STATEMENTS,
  appendMetricSnapshots,
  buildLifecycleCostSnapshotMetrics,
  lifecycleCostSnapshotPriorSamples,
  lifecycleEntryHealthFromCostSnapshot,
  loadSecureHostCommandConfig,
  recordLifecycleHealthOnStore,
  renderDbCostSnapshotStatement,
  sha256,
  type HostCommandRequestV0,
  type HostCommandResolverProfileV0,
  type HostCredentialReferenceV0,
  type HubStore,
  type LifecycleRelationCostRow,
  type PolicyEngine,
  type UUID
} from "@serai/core";
import { assertSurface } from "../cli-validators.js";
import {
  handleHostCommandCommand,
  hostCommandUnavailableEnvelope,
  type HostCommandHandlerRuntimeOptions
} from "./host-command.js";
import {
  handleInvocationResumeCommand,
  type InvocationResumeHostCommandBinding
} from "./invocation-resume.js";

/**
 * The paginated relation-cost statement this verb runs.
 *
 * `Q10_RELATIONS_P25` is the widest registered page for the relation family (25 rows/page across
 * offsets 0/25/50/75/100/125). The statement id and every offset are verified against the compiled bundle
 * before the ticket is issued, so this verb can never widen the governed allowlist by itself.
 */
export const LIFECYCLE_COST_SNAPSHOT_STATEMENT_ID = "Q10_RELATIONS_P25";

/** The two exact credential slots `db-cost-snapshot-v1` demands, in profile order. */
const DB_COST_CREDENTIAL_SLOTS = ["project-ref", "access-token"] as const;
const LIFECYCLE_COST_SNAPSHOT_INVOCATION_VERSION = "lifecycle-cost-snapshot-v1";
const LIFECYCLE_COST_SNAPSHOT_TOOL_NAME = "host.command.db-cost-snapshot-v1";

export type LifecycleCostSnapshotPageStatus =
  | "executed"
  | "needs_approval"
  | "blocked"
  | "failed"
  | "pending"
  | "unavailable"
  | "unreadable";

export interface LifecycleCostSnapshotPage {
  /** Registered page offset, when the page was issued by this verb. */
  offset?: number;
  /** Resume handle, on an issued-but-unapproved page or a page resumed by handle. */
  handle?: string;
  status: LifecycleCostSnapshotPageStatus;
  /** Relation rows accepted from this page. */
  rows?: number;
  code?: string;
  reason?: string;
}

export interface LifecycleCostSnapshotCommandInput {
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  runtime?: HostCommandHandlerRuntimeOptions;
  policyEngine?: PolicyEngine;
  /** Clock fallback when no page reported a `captured_at`. Tests pin it; production omits it. */
  now?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function commaList(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

function registeredOffsets(statementId: string): number[] {
  const pagination = (DB_COST_SNAPSHOT_PAGINATION as Record<string, { rendered: readonly { offset: number }[] }>)[statementId];
  if (!pagination) throw new Error(`${statementId} is not a paginated db-cost statement.`);
  return pagination.rendered.map((page) => page.offset).sort((left, right) => left - right);
}

interface LifecycleCostSnapshotHandleBinding extends InvocationResumeHostCommandBinding {
  handle: string;
  batchId: string;
  captureId: string;
}

function snapshotPageIdempotencyKey(input: {
  batchId: string;
  captureId: string;
  statementId: string;
  offset: number;
}): string {
  return [
    LIFECYCLE_COST_SNAPSHOT_INVOCATION_VERSION,
    input.batchId,
    input.captureId,
    input.statementId,
    String(input.offset)
  ].join(":");
}

function parseSnapshotPageIdempotencyKey(value: string | undefined): {
  batchId: string;
  captureId: string;
  statementId: string;
  offset: number;
} | undefined {
  const parts = value?.split(":") ?? [];
  if (parts.length !== 5 || parts[0] !== LIFECYCLE_COST_SNAPSHOT_INVOCATION_VERSION) return undefined;
  if (!/^[0-9a-f]{32}$/u.test(parts[1]!) || !/^[0-9a-f]{32}$/u.test(parts[2]!)) return undefined;
  const offset = Number(parts[4]);
  if (!Number.isSafeInteger(offset) || offset < 0 || String(offset) !== parts[4]) return undefined;
  return { batchId: parts[1]!, captureId: parts[2]!, statementId: parts[3]!, offset };
}

function inspectSnapshotHandles(input: {
  handles: readonly string[];
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  statementId: string;
  profile: HostCommandResolverProfileV0;
}): { bindings: LifecycleCostSnapshotHandleBinding[]; batchId: string; captureId: string } | { error: string } {
  const expectedOffsets = registeredOffsets(input.statementId);
  const scriptPath = input.profile.boundFiles?.[0]?.path;
  if (!scriptPath) return { error: "The db-cost-snapshot-v1 profile has no exact bound script." };
  if (input.handles.length !== expectedOffsets.length || new Set(input.handles).size !== input.handles.length) {
    return { error: `Expected one unique ${input.statementId} handle for offsets ${expectedOffsets.join(", ")}.` };
  }
  const bindings: LifecycleCostSnapshotHandleBinding[] = [];
  for (const handle of input.handles) {
    const approval = input.runtimeStore.snapshot().approvals.find((candidate) =>
      candidate.id === handle &&
      candidate.workspaceId === input.workspaceId &&
      (candidate.projectId ?? undefined) === (input.projectId ?? undefined) &&
      candidate.actorId === input.actorId
    );
    const metadata = approval?.metadata;
    const safe = isRecord(metadata?.hostCommandSafeEnvelope) ? metadata.hostCommandSafeEnvelope : undefined;
    const replay = isRecord(metadata?.resumableInvocation) ? metadata.resumableInvocation : undefined;
    const idempotencyKey = typeof replay?.idempotencyKey === "string"
      ? replay.idempotencyKey
      : undefined;
    const key = parseSnapshotPageIdempotencyKey(idempotencyKey);
    let rendered: ReturnType<typeof renderDbCostSnapshotStatement> | undefined;
    try {
      rendered = key?.statementId === input.statementId
        ? renderDbCostSnapshotStatement(input.statementId, key.offset)
        : undefined;
    } catch {
      rendered = undefined;
    }
    const expectedArgvHash = rendered ? sha256([scriptPath, rendered.sql]) : undefined;
    const safeBoundFileHashes = Array.isArray(safe?.boundFileHashes) ? safe.boundFileHashes : [];
    if (
      approval?.toolName !== LIFECYCLE_COST_SNAPSHOT_TOOL_NAME ||
      safe?.resolverId !== "db-cost-snapshot-v1" ||
      safe?.argCount !== 2 ||
      safe?.credentialCount !== 2 ||
      safe?.timeoutMs !== DB_COST_SNAPSHOT_STATEMENTS.Q10_RELATIONS_P25.clientBudgetMs ||
      safeBoundFileHashes.length !== 1 ||
      safeBoundFileHashes[0] !== input.profile.boundFiles?.[0]?.sha256 ||
      typeof safe.descriptorHash !== "string" ||
      safe.descriptorHash !== approval.inputHash ||
      safe.argvHash !== expectedArgvHash ||
      replay?.toolName !== LIFECYCLE_COST_SNAPSHOT_TOOL_NAME ||
      replay?.idempotencyKey !== idempotencyKey ||
      replay?.inputHash !== approval.inputHash ||
      metadata?.idempotencyKey !== `${idempotencyKey}:approval-request` ||
      !key ||
      key.statementId !== input.statementId
    ) {
      return {
        error: `Every handle must be a sealed db-cost-snapshot-v1 ${input.statementId} page from this producer.`
      };
    }
    bindings.push({
      handle,
      batchId: key.batchId,
      captureId: key.captureId,
      toolName: approval.toolName,
      resolverId: String(safe.resolverId),
      statementId: key.statementId,
      offset: key.offset,
      idempotencyKey: idempotencyKey!,
      descriptorHash: String(safe.descriptorHash),
      argvHash: String(safe.argvHash)
    });
  }
  const batchIds = new Set(bindings.map((binding) => binding.batchId));
  const captureIds = new Set(bindings.map((binding) => binding.captureId));
  if (batchIds.size !== 1 || captureIds.size !== 1) {
    return { error: "Every handle must belong to the same snapshot batch and capture." };
  }
  const actualOffsets = bindings.map((binding) => binding.offset).sort((left, right) => left - right);
  if (actualOffsets.some((offset, index) => offset !== expectedOffsets[index])) {
    return { error: `Expected exactly one ${input.statementId} handle for offsets ${expectedOffsets.join(", ")}.` };
  }
  bindings.sort((left, right) => left.offset - right.offset);
  return {
    bindings,
    batchId: bindings[0]!.batchId,
    captureId: bindings[0]!.captureId
  };
}

/**
 * Derive the request's credential references from the secure host profile itself.
 *
 * `assertExactDbCostCredentialProfile` already guarantees the profile carries exactly two slots
 * with exactly ONE allowed reference each, so this derivation is unambiguous. Reading it here is
 * what keeps the verb flag-free: no credential name is ever typed on a command line, and the
 * request can only ever name a reference the profile already allows.
 */
function credentialRefsFromProfile(
  profile: HostCommandResolverProfileV0
): Record<string, HostCredentialReferenceV0> {
  const refs: Record<string, HostCredentialReferenceV0> = {};
  for (const slot of DB_COST_CREDENTIAL_SLOTS) {
    const policy = (profile.credentialSlots ?? []).find((candidate) => candidate.slot === slot);
    const vaultRef = policy?.allowedVaultRefs?.[0];
    const hostEnvName = policy?.allowedHostEnvNames?.[0];
    if (vaultRef) refs[slot] = { kind: "vault", ref: vaultRef as `vault://${string}` };
    else if (hostEnvName) refs[slot] = { kind: "host-env", name: hostEnvName };
    else throw new Error(`The db-cost-snapshot-v1 profile declares no allowed reference for the ${slot} credential slot.`);
  }
  return refs;
}

function costSnapshotRequest(
  offset: number,
  credentialRefs: Record<string, HostCredentialReferenceV0>
): HostCommandRequestV0 {
  return {
    version: 0,
    command: "db-cost-snapshot",
    // Exactly the statement id plus its canonical offset. The resolver re-renders and re-hashes the
    // SQL from the compiled bundle, so nothing about the query text travels through this verb.
    argv: [LIFECYCLE_COST_SNAPSHOT_STATEMENT_ID, String(offset)],
    credentialRefs
  };
}

export type LifecycleCostSnapshotPageParse =
  | { rows: LifecycleRelationCostRow[] }
  | { error: string };

/**
 * Read the relation rows out of one EXECUTED host-command envelope.
 *
 * `db-q.mjs` prints the Management API response body verbatim, so stdout is a JSON array of row
 * objects. `finalizeClaimedHostCommandExecution` already refuses to mark a `db-cost-snapshot-v1`
 * result executed unless stdout parses as an array of at most `maxRows` rows carrying exactly the
 * statement's declared columns (`transport-tickets.ts` `isValidDbCostSnapshotResult`), so in
 * practice an executed page is well-formed. This function is the second belt: a truncated capture,
 * a scrubbed body, or a shape the transport ever stops checking is reported as an unreadable page
 * rather than thrown, because one bad page must not discard the pages that did read cleanly.
 *
 * Exported so those defensive branches are directly testable; the transport makes them unreachable
 * from the governed path today, and an untested guard is a guard nobody can trust later.
 */
export function parseCostSnapshotPage(envelope: Record<string, unknown>): LifecycleCostSnapshotPageParse {
  const output = envelope.output;
  if (!isRecord(output)) return { error: "the executed page carried no host output" };
  if (output.truncated === true) {
    return { error: "the page output reached the host output limit and was truncated" };
  }
  const stdout = output.stdout;
  if (typeof stdout !== "string" || !stdout.trim()) return { error: "the page produced no stdout" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { error: "the page stdout is not JSON; the transport may have redacted or truncated it" };
  }
  if (!Array.isArray(parsed)) return { error: "the page stdout is not a JSON array of relation rows" };
  if (!parsed.every(isRecord)) return { error: "the page stdout carried a non-object relation row" };
  return { rows: parsed as LifecycleRelationCostRow[] };
}

function envelopeStatus(envelope: Record<string, unknown>): LifecycleCostSnapshotPageStatus {
  const status = typeof envelope.status === "string" ? envelope.status : undefined;
  if (status === "unavailable") return "unavailable";
  if (status === "pending") return "pending";
  const decision = typeof envelope.decision === "string" ? envelope.decision : "";
  if (decision === "executed") return "executed";
  if (decision === "needs_approval") return "needs_approval";
  if (decision === "blocked") return "blocked";
  return "failed";
}

function finiteNonNegative(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.trunc(parsed);
}

function validateSnapshotRows(rows: readonly LifecycleRelationCostRow[], statementId: string): string | undefined {
  const relationNames = new Set<string>();
  let totalRelations: number | undefined;
  let captureContext: string | undefined;
  for (const row of rows) {
    if (row.statement_id !== statementId) {
      return `A resumed row was not produced by ${statementId}.`;
    }
    if (typeof row.captured_at !== "string" || !Number.isFinite(Date.parse(row.captured_at))) {
      return "A resumed row carried no valid capture timestamp.";
    }
    const reportedTotal = finiteNonNegative(row.total_relation_count);
    if (reportedTotal === undefined) return "A resumed row carried no valid total_relation_count.";
    if (totalRelations !== undefined && reportedTotal !== totalRelations) {
      return "Snapshot pages disagree on total_relation_count.";
    }
    totalRelations = reportedTotal;
    const relation = typeof row.relation_name === "string" ? row.relation_name.trim() : "";
    const schema = typeof row.relation_schema === "string" ? row.relation_schema.trim() : "";
    const relationKey = `${schema}\0${relation}`;
    if (!relation || relationNames.has(relationKey)) {
      return "Snapshot pages carry a missing or duplicate relation identity.";
    }
    relationNames.add(relationKey);
    const context = JSON.stringify([
      row.bundle_version,
      row.server_started_at,
      row.database_stats_reset_context,
      row.object_counter_reset
    ]);
    if (captureContext !== undefined && context !== captureContext) {
      return "Snapshot pages do not share one database capture context.";
    }
    captureContext = context;
  }
  return undefined;
}

export async function handleLifecycleCostSnapshotCommand(
  input: LifecycleCostSnapshotCommandInput
): Promise<Record<string, unknown>> {
  if (!input.actorId) throw new Error("janitor cost-snapshot requires an actor.");
  const surface = assertSurface(String(input.flags.surface));
  const handles = commaList(input.flags.handle);
  const scope = { workspaceId: input.workspaceId, projectId: input.projectId };
  const statementId = LIFECYCLE_COST_SNAPSHOT_STATEMENT_ID;
  let profile: HostCommandResolverProfileV0 | undefined;
  try {
    const config = await loadSecureHostCommandConfig({
      configPath: input.runtime?.configPath,
      env: input.runtime?.env,
      currentUid: input.runtime?.currentUid
    });
    profile = config.profiles.find(
      (candidate) => candidate.resolverId === "db-cost-snapshot-v1" && candidate.enabled === true
    );
  } catch {
    profile = undefined;
  }
  if (!profile) {
    return {
      command: "janitor:cost-snapshot",
      statementId,
      mode: handles.length > 0 ? "resume" : "issue",
      ...hostCommandUnavailableEnvelope("db_cost_snapshot_profile_unavailable"),
      pages: [],
      recorded: 0
    };
  }
  let batchId: string | undefined;
  let captureId: string | undefined;
  let resumeBindings: LifecycleCostSnapshotHandleBinding[] = [];

  if (handles.length > 0) {
    // Validate the WHOLE batch before consuming one approval. Sequentially discovering a bad last
    // handle would already have executed earlier pages and made a mixed batch partly irreversible.
    const inspected = inspectSnapshotHandles({
      handles,
      runtimeStore: input.runtimeStore,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      statementId,
      profile
    });
    if ("error" in inspected) {
      return {
        command: "janitor:cost-snapshot",
        statementId,
        mode: "resume",
        status: "invalid_handles",
        code: "lifecycle_cost_snapshot_handle_mismatch",
        reason: inspected.error,
        pages: [],
        pendingHandles: [],
        recorded: 0,
        relations: [],
        coverage: {
          observedRows: 0,
          observedRelations: 0,
          totalRelations: null,
          complete: false
        }
      };
    }
    resumeBindings = inspected.bindings;
    batchId = inspected.batchId;
    captureId = inspected.captureId;
  }

  const pages: LifecycleCostSnapshotPage[] = [];
  const rows: LifecycleRelationCostRow[] = [];
  let capturedAt: string | undefined;
  let totalRelations: number | undefined;

  const ingest = (
    page: Pick<LifecycleCostSnapshotPage, "offset" | "handle">,
    envelope: Record<string, unknown>
  ): void => {
    const status = envelopeStatus(envelope);
    if (status !== "executed") {
      pages.push({
        ...page,
        status,
        ...(typeof envelope.resumeHandle === "string" ? { handle: envelope.resumeHandle } : {}),
        ...(typeof envelope.code === "string" ? { code: envelope.code } : {}),
        ...(typeof envelope.reason === "string" ? { reason: envelope.reason } : {})
      });
      return;
    }
    const parsed = parseCostSnapshotPage(envelope);
    if ("error" in parsed) {
      pages.push({ ...page, status: "unreadable", rows: 0, reason: parsed.error });
      return;
    }
    for (const row of parsed.rows) {
      rows.push(row);
      const reported = finiteNonNegative(row.total_relation_count);
      if (reported !== undefined) totalRelations = Math.max(totalRelations ?? 0, reported);
      if (capturedAt === undefined && typeof row.captured_at === "string") {
        const at = Date.parse(row.captured_at);
        if (Number.isFinite(at)) capturedAt = new Date(at).toISOString();
      }
    }
    pages.push({ ...page, status: "executed", rows: parsed.rows.length });
  };

  if (handles.length > 0) {
    // Phase two: resume in canonical offset order after the sealed resolver/statement/batch/capture
    // contract above proved that this is exactly the set phase one issued.
    for (const binding of resumeBindings) {
      const envelope = await handleInvocationResumeCommand({
        command: "invocation-resume",
        flags: {
          handle: binding.handle,
          surface,
          ...(input.flags.session ? { session: input.flags.session } : {}),
          ...(input.flags.runId ? { runId: input.flags.runId } : {})
        },
        runtimeStore: input.runtimeStore,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        hostCommandRuntime: input.runtime,
        policyEngine: input.policyEngine,
        expectedHostCommand: binding
      });
      ingest({ handle: binding.handle, offset: binding.offset }, isRecord(envelope) ? envelope : {});
    }
  } else {
    // Phase one: issue one governed ticket per registered page. The credential references come from
    // the secure host profile, so an unavailable/unconfigured runtime short-circuits before any
    // approval is minted rather than after.
    const offsets = registeredOffsets(statementId);
    const batchSeed = input.flags.idempotencyKey === undefined
      ? randomUUID()
      : String(input.flags.idempotencyKey);
    batchId = sha256({
      version: LIFECYCLE_COST_SNAPSHOT_INVOCATION_VERSION,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      batchSeed
    }).slice(0, 32);
    captureId = sha256({ batchId, statementId, offsets }).slice(0, 32);
    const credentialRefs = credentialRefsFromProfile(profile);
    // Every registered offset is issued. `total_relation_count` only arrives WITH a page, and no
    // page executes during issue (approval is mandatory), so there is no honest way to issue fewer
    // tickets than the statement registers. Pages past the end of the relation list answer with an
    // empty array and contribute nothing.
    for (const offset of offsets) {
      const envelope = await handleHostCommandCommand({
        flags: {
          surface,
          input: JSON.stringify(costSnapshotRequest(offset, credentialRefs)),
          ...(input.flags.session ? { session: input.flags.session } : {}),
          ...(input.flags.runId ? { runId: input.flags.runId } : {}),
          idempotencyKey: snapshotPageIdempotencyKey({ batchId, captureId, statementId, offset })
        },
        runtimeStore: input.runtimeStore,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        runtime: input.runtime,
        policyEngine: input.policyEngine
      });
      ingest({ offset }, envelope);
      // A runtime that reported itself unavailable will report the same for every later page;
      // stop rather than mint tickets nothing can execute.
      if (pages[pages.length - 1]!.status === "unavailable") break;
    }
  }

  const pendingHandles = pages
    .filter((page) => page.status === "needs_approval" && page.handle)
    .map((page) => page.handle!);

  if (rows.length === 0) {
    // Nothing observed. Recording an empty entry-health projection here would publish a lifecycle
    // health snapshot asserting that no live relation exists — a storage claim this run never made.
    const unavailable = pages.find((page) => page.status === "unavailable");
    return {
      command: "janitor:cost-snapshot",
      statementId,
      mode: handles.length > 0 ? "resume" : "issue",
      batchId,
      captureId,
      ...(unavailable
        ? hostCommandUnavailableEnvelope(unavailable.reason ?? unavailable.code ?? "host_command_runtime_unavailable")
        : { status: pendingHandles.length > 0 ? "needs_approval" : "empty" }),
      pages,
      pendingHandles,
      recorded: 0,
      relations: [],
      coverage: {
        observedRows: 0,
        observedRelations: 0,
        totalRelations: totalRelations ?? null,
        complete: false
      }
    };
  }

  const rowValidationError = validateSnapshotRows(rows, statementId);
  if (rowValidationError) {
    return {
      command: "janitor:cost-snapshot",
      statementId,
      mode: handles.length > 0 ? "resume" : "issue",
      batchId,
      captureId,
      status: "invalid_capture",
      code: "lifecycle_cost_snapshot_capture_mismatch",
      reason: rowValidationError,
      pages,
      pendingHandles,
      recorded: 0,
      relations: [],
      coverage: {
        observedRows: rows.length,
        observedRelations: 0,
        totalRelations: totalRelations ?? null,
        complete: false
      }
    };
  }

  const snapshot = buildLifecycleCostSnapshotMetrics({
    rows,
    capturedAt: capturedAt ?? input.now ?? new Date().toISOString(),
    // The seven-day derivative reads the prior `lifecycle.entry.logical_bytes` series back out of
    // the store; it is never recomputed and never assumed to be zero.
    priorSamples: lifecycleCostSnapshotPriorSamples(input.runtimeStore.snapshot(), scope),
    source: "projection",
    ...(input.flags.runId ? { runRef: String(input.flags.runId) } : {})
  });
  const coverage = {
    ...snapshot.coverage,
    complete: snapshot.coverage.complete &&
      pages.length === registeredOffsets(statementId).length &&
      pages.every((page) => page.status === "executed")
  };
  if (!coverage.complete) {
    const health = recordLifecycleHealthOnStore(input.runtimeStore, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface,
      now: snapshot.capturedAt,
      entryHealth: [],
      relationCostCoverage: coverage
    });
    return {
      command: "janitor:cost-snapshot",
      statementId,
      mode: handles.length > 0 ? "resume" : "issue",
      batchId,
      captureId,
      status: "incomplete",
      capturedAt: snapshot.capturedAt,
      pages,
      pendingHandles,
      recorded: 0,
      skipped: snapshot.skipped,
      relations: snapshot.relations,
      coverage,
      health: {
        status: health.projection.status,
        activeAlerts: health.projection.summary.activeAlerts,
        criticalAlerts: health.projection.summary.criticalAlerts,
        relationCostCaptureComplete: false,
        receiptId: health.receipt.id
      }
    };
  }
  const appended = appendMetricSnapshots(input.runtimeStore, scope, snapshot.rows);
  const health = recordLifecycleHealthOnStore(input.runtimeStore, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface,
    now: snapshot.capturedAt,
    // Health is computed on THIS observation rather than on whatever the store happened to hold a
    // moment ago, so the growth alarm and the snapshot that caused it can never disagree.
    entryHealth: lifecycleEntryHealthFromCostSnapshot(snapshot),
    relationCostCoverage: coverage
  });

  return {
    command: "janitor:cost-snapshot",
    statementId,
    mode: handles.length > 0 ? "resume" : "issue",
    batchId,
    captureId,
    status: "recorded",
    capturedAt: snapshot.capturedAt,
    pages,
    pendingHandles,
    recorded: appended.length,
    skipped: snapshot.skipped,
    relations: snapshot.relations,
    coverage,
    health: {
      status: health.projection.status,
      activeAlerts: health.projection.summary.activeAlerts,
      criticalAlerts: health.projection.summary.criticalAlerts,
      relationCostCaptureComplete: true,
      relationsOverGrowthBudget: health.projection.outcome?.relationsOverGrowthBudget ?? [],
      receiptId: health.receipt.id
    }
  };
}
