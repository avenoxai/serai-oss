// Scratchpad notes: low-ceremony operator/agent notes with durable persistence.
import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  isUuid,
  mapScratchpadNoteRow,
  scopedRow,
  type DbRecord
} from "../row-mappers.js";
import type { ScratchpadIntakeRequest, ScratchpadIntakeResult } from "../../contracts/repositories.js";
import {
  findCorrelationPartner,
  normalizeScratchpadMetadata,
  normalizeScratchpadLabels,
  type FindCorrelationPartnerInput
} from "../../scratchpad.js";
import type { ScratchpadNote } from "../../types.js";
import { executeScratchpadIntakeCas } from "./scratchpad-cas.js";

export function appendScratchpadNote(ctx: SupabaseStoreContext, record: ScratchpadNote): ScratchpadNote {
  const normalized: ScratchpadNote = record.metadata === undefined
    ? { ...record }
    : { ...record, metadata: normalizeScratchpadMetadata(record.metadata) };
  const index = ctx.dataset.scratchpadNotes.findIndex((item) => item.id === normalized.id);
  if (index >= 0) {
    ctx.dataset.scratchpadNotes[index] = normalized;
  } else {
    ctx.dataset.scratchpadNotes.push(normalized);
  }
  ctx.enqueue(() => persistScratchpadNote(ctx, normalized));
  return normalized;
}

export async function persistScratchpadNote(ctx: SupabaseStoreContext, record: ScratchpadNote) {
  await ctx.upsert("scratchpad_notes", await buildScratchpadNoteRow(ctx, record));
}

async function buildScratchpadNoteRow(
  ctx: SupabaseStoreContext,
  record: ScratchpadNote,
  contentKey = record.contentKey,
  normalizationVersion = record.normalizationVersion
): Promise<DbRecord> {
  const metadata = normalizeScratchpadMetadata(record.metadata);
  const refs = await ctx.resolveActorRefs({
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    actorId: record.createdBy
  });
  const createdByAlias = ctx.resolveAlias(record.createdBy);
  const createdBy = isUuid(createdByAlias) ? createdByAlias : refs.actorId ?? refs.ownerId;
  const substrate: DbRecord = {};
  if (contentKey !== undefined) substrate.content_key = contentKey;
  if (normalizationVersion !== undefined) substrate.normalization_version = normalizationVersion;
  if (record.labels !== undefined) {
    substrate.labels = normalizeScratchpadLabels(record.labels);
  }
  if (record.occurrenceCount !== undefined) substrate.occurrence_count = record.occurrenceCount;
  if (record.firstSeenAt !== undefined) substrate.first_seen_at = record.firstSeenAt;
  if (record.lastSeenAt !== undefined) substrate.last_seen_at = record.lastSeenAt;
  if (record.reporterActorIds !== undefined) {
    substrate.reporter_actor_ids = record.reporterActorIds.filter(isUuid);
  }
  if (record.reporterSurfaces !== undefined) substrate.reporter_surfaces = record.reporterSurfaces;
  if (record.duplicateOfId !== undefined) {
    substrate.duplicate_of_id = isUuid(record.duplicateOfId) ? record.duplicateOfId : null;
  }
  if (record.relatedNoteIds !== undefined) {
    substrate.related_note_ids = record.relatedNoteIds.filter(isUuid);
  }
  return {
    id: isUuid(record.id) ? record.id : deterministicUuid(`scratchpad-note:${record.id}`),
    ...scopedRow(refs, record),
    created_by: createdBy,
    surface: record.surface,
    runtime_family: record.runtimeFamily,
    agent_label: record.agentLabel ?? null,
    session_id: record.sessionId ?? null,
    kind: record.kind,
    area: record.area ?? null,
    severity: record.severity ?? null,
    status: record.status,
    title: record.title,
    body: record.body,
    source_receipt_ids: record.sourceReceiptIds.filter(isUuid),
    ...substrate,
    metadata: metadata ?? {},
    created_at: record.createdAt,
    updated_at: record.updatedAt
  };
}

export async function intakeScratchpadNote(
  ctx: SupabaseStoreContext,
  request: ScratchpadIntakeRequest
): Promise<ScratchpadIntakeResult> {
  if (request.occurrence.noteId !== request.record.id) {
    throw new Error("Scratchpad occurrence noteId must be the candidate note id.");
  }
  const note = await buildScratchpadNoteRow(
    ctx,
    request.record,
    request.contentKey,
    request.normalizationVersion
  );
  // Intake does not hydrate scratchpad history. Read only recent canonical candidates
  // when this observation names a tool, then apply the same correlation rule as local stores.
  // This is the only correlation read on the Supabase write path (it also covers mirror-first
  // writes replayed from the outbox). It is advisory: a failed read keeps the relatedNoteIds the
  // record already carried, and the append-only feedback write still lands.
  const contentKeyFacets = request.record.metadata?.scratchpadContentKeyV2;
  const toolName = typeof request.record.metadata?.toolName === "string"
    ? request.record.metadata.toolName
    : contentKeyFacets && typeof contentKeyFacets === "object" && !Array.isArray(contentKeyFacets) &&
        "toolName" in contentKeyFacets &&
        typeof contentKeyFacets.toolName === "string"
      ? contentKeyFacets.toolName
      : undefined;
  if (typeof toolName === "string" && toolName.trim()) {
    const now = request.record.createdAt;
    const cutoff = new Date(Date.parse(now) - 10 * 60 * 1_000).toISOString();
    try {
      const rows = await ctx.selectRows(
        "scratchpad_notes",
        "id,workspace_id,project_id,scope,created_by,reporter_actor_ids,area,metadata,status,last_seen_at,updated_at,duplicate_of_id",
        (query) => {
          const scoped = query.eq("workspace_id", note.workspace_id)
            .in("status", ["open", "triaged"])
            .is("duplicate_of_id", null)
            .gte("updated_at", cutoff);
          return note.project_id === null
            ? scoped.is("project_id", null)
            : scoped.eq("project_id", note.project_id);
        }
      );
      const partner = findCorrelationPartner({ scratchpadNotes: rows.map(mapScratchpadNoteRow) }, {
        workspaceId: String(note.workspace_id),
        ...(note.project_id ? { projectId: String(note.project_id) } : {}),
        actorId: String(note.created_by),
        toolName,
        excludeNoteId: String(note.id),
        now
      });
      note.related_note_ids = partner ? [partner.id] : [];
    } catch {
      // The raw read error is not echoed: database error text stays out of the write path's output.
      console.warn("[serai] scratchpad correlation read failed; the feedback note is written with its existing related ids.");
    }
  }
  const occurrenceRefs = await ctx.resolveActorRefs({
    workspaceId: request.occurrence.workspaceId,
    projectId: request.occurrence.projectId,
    actorId: request.occurrence.actorId
  });
  if (
    occurrenceRefs.workspaceId !== note.workspace_id ||
    (occurrenceRefs.projectId ?? null) !== (note.project_id ?? null)
  ) {
    throw new Error("Scratchpad occurrence scope must match the candidate note scope.");
  }

  const resolvedOptionalUuid = (value: string | undefined): string | null => {
    if (!value) return null;
    const resolved = ctx.resolveAlias(value);
    return isUuid(resolved) ? resolved : null;
  };
  const occurrence: DbRecord = {
    id: isUuid(request.occurrence.id)
      ? request.occurrence.id
      : deterministicUuid(`scratchpad-note-occurrence:${request.occurrence.id}`),
    workspace_id: occurrenceRefs.workspaceId,
    project_id: occurrenceRefs.projectId ?? null,
    note_id: note.id,
    occurrence_key: request.occurrence.occurrenceKey,
    actor_id: occurrenceRefs.actorId,
    surface: request.occurrence.surface,
    session_id: request.occurrence.sessionId ?? null,
    source_receipt_id: resolvedOptionalUuid(request.occurrence.sourceReceiptId),
    task_id: resolvedOptionalUuid(request.occurrence.taskId),
    run_id: resolvedOptionalUuid(request.occurrence.runId),
    created_at: request.occurrence.createdAt
  };

  const payload = await executeScratchpadIntakeCas(ctx, {
    note,
    occurrence,
    contentKey: request.contentKey,
    normalizationVersion: request.normalizationVersion
  });
  const persisted = mapScratchpadNoteRow(payload.note);
  ctx.idAliases.set(request.record.id, persisted.id);
  const index = ctx.dataset.scratchpadNotes.findIndex(
    (item) => item.id === request.record.id || item.id === persisted.id
  );
  if (index >= 0) ctx.dataset.scratchpadNotes[index] = persisted;
  else ctx.dataset.scratchpadNotes.push(persisted);
  return { note: persisted, outcome: payload.outcome };
}

/** Read only recent same-tool candidates before append-only intake. */
export async function findCorrelationPartnerId(
  ctx: SupabaseStoreContext,
  input: FindCorrelationPartnerInput
): Promise<string | undefined> {
  const nowMs = input.now instanceof Date ? input.now.getTime() : Date.parse(input.now ?? new Date().toISOString());
  const cutoff = new Date(nowMs - 10 * 60 * 1_000).toISOString();
  const toolName = input.toolName.normalize("NFC").trim();
  if (!toolName) return undefined;
  // Same scope, window, and canonical-open predicate findCorrelationPartner re-applies below,
  // pushed down so the write path reads only live candidates.
  const recentCanonical = (query: any) => {
    const scoped = query.eq("workspace_id", ctx.resolveAlias(input.workspaceId));
    return (input.projectId
      ? scoped.eq("project_id", ctx.resolveAlias(input.projectId))
      : scoped.is("project_id", null))
      .gte("updated_at", cutoff)
      .in("status", ["open", "triaged"])
      .is("duplicate_of_id", null);
  };
  const abortable = (query: any) => input.signal && typeof query.abortSignal === "function"
    ? query.abortSignal(input.signal)
    : query;
  const candidates = await Promise.all([
    ctx.selectRowsPaged("scratchpad_notes", "*", (query) =>
      abortable(recentCanonical(query).in("area", [`tool:${toolName}`, `tool: ${toolName}`])
        .order("updated_at", { ascending: true }).order("id", { ascending: true }))),
    ctx.selectRowsPaged("scratchpad_notes", "*", (query) =>
      abortable(recentCanonical(query).eq("metadata->>toolName", toolName)
        .order("updated_at", { ascending: true }).order("id", { ascending: true })))
  ]);
  const notes = [...new Map(candidates.flat().map((row) => [String(row.id), mapScratchpadNoteRow(row)])).values()];
  return findCorrelationPartner({ ...ctx.dataset, scratchpadNotes: notes }, input)?.id;
}
