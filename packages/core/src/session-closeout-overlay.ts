/**
 * LOAD-REGRESSION-0925 F2 — the session rows a lagging closeout read cannot see in its snapshot.
 *
 * Every installed hook fire is a fresh process. On the local warm mirror it boots from
 * `snapshot.json` and journals its writes to the outbox; the sync daemon drains (and compacts) the
 * outbox before it re-pulls and re-persists the snapshot. So a Stop that fires seconds after the
 * turn's `Skill` load and its governed work sees neither: live 2026-09-25 02:03:47Z, session
 * 5efba965 recorded `workAfterLoadCount: 0` five seconds after a Bash call, and the observed
 * closeout evidence (DEC0924-C-NEW-2) was never written.
 *
 * The overlay carries this session's rows from the places a lagging cache keeps them outside its
 * adopted snapshot — a newer snapshot generation on disk, the drain-preserved sidecar, the pending
 * outbox — so the observed-evidence read can union them. It follows the repair-ask marker pattern
 * (review G1): `complete` is set only when every such place was actually read, and a caller must not
 * write observed evidence rows from a lagging view whose coverage is not complete.
 *
 * A store WITHOUT `readSessionCloseoutOverlay` holds its whole world in its snapshot (in-memory,
 * JSONL, SQLite) or reads the durable database itself (Supabase): its snapshot is the authority and
 * no overlay applies.
 */
import type {
  HookEventRecord,
  HubDataset,
  SkillAttributionEvent,
  SkillForgeObservation,
  SkillOutcomeEvent,
  ToolCallReceipt,
  UUID
} from "./types.js";

export interface SessionCloseoutOverlayScope {
  workspaceId: UUID;
  sessionId: UUID;
}

export interface SessionCloseoutOverlay {
  hookEvents: HookEventRecord[];
  receipts: ToolCallReceipt[];
  skillAttributionEvents: SkillAttributionEvent[];
  skillOutcomeEvents: SkillOutcomeEvent[];
  skillForgeObservations: SkillForgeObservation[];
  /**
   * True only when every place a lagging cache can hold this session's rows was read. A partial
   * overlay can still prove presence (a load, some work); it can never prove absence.
   */
  complete: boolean;
}

export interface SessionCloseoutOverlayStore {
  /** Implemented only by lagging caches (the local hook mirror). Sync: it reads local files. */
  readSessionCloseoutOverlay?(scope: SessionCloseoutOverlayScope): SessionCloseoutOverlay;
}

/** The dataset collections the overlay can extend. */
export const SESSION_CLOSEOUT_OVERLAY_COLLECTIONS = [
  "hookEvents",
  "receipts",
  "skillAttributionEvents",
  "skillOutcomeEvents",
  "skillForgeObservations"
] as const;
export type SessionCloseoutOverlayCollection = (typeof SESSION_CLOSEOUT_OVERLAY_COLLECTIONS)[number];

/** One session row recovered from an outbox record, keyed by the collection it extends. */
export interface SessionCloseoutOverlayRow {
  collection: SessionCloseoutOverlayCollection;
  workspaceId: UUID;
  sessionId: UUID;
  row: Record<string, unknown>;
}

export function emptySessionCloseoutOverlay(complete: boolean): SessionCloseoutOverlay {
  return {
    hookEvents: [],
    receipts: [],
    skillAttributionEvents: [],
    skillOutcomeEvents: [],
    skillForgeObservations: [],
    complete
  };
}

/** True when the store is a lagging cache whose closeout reads must be unioned with an overlay. */
export function storeHasLaggingSessionCloseoutView(store: unknown): boolean {
  return typeof (store as SessionCloseoutOverlayStore | undefined)?.readSessionCloseoutOverlay === "function";
}

/**
 * The overlay for one session, or `undefined` when the store's snapshot is itself the authority.
 * A lagging store whose read throws yields an EMPTY, INCOMPLETE overlay: the closeout then writes no
 * observed evidence rather than trusting the lagging snapshot alone.
 */
export function readSessionCloseoutOverlayOnStore(
  store: unknown,
  scope: { workspaceId: UUID; sessionId?: UUID }
): SessionCloseoutOverlay | undefined {
  if (!scope.sessionId) return undefined;
  const reader = store as SessionCloseoutOverlayStore;
  if (typeof reader?.readSessionCloseoutOverlay !== "function") return undefined;
  try {
    return reader.readSessionCloseoutOverlay({ workspaceId: scope.workspaceId, sessionId: scope.sessionId });
  } catch {
    return emptySessionCloseoutOverlay(false);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function pick(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (value[key] !== undefined) out[key] = value[key];
  }
  return out;
}

// Only the fields the closeout facts, the observed-evidence planner and the native-load ledger read.
// Everything else (payload bodies, tool output, context) stays out, so the drain sidecar stays small.
const HOOK_EVENT_FIELDS = [
  "id", "workspaceId", "projectId", "scope", "actorId", "surface", "sessionId", "runId",
  "eventName", "decision", "toolName", "receiptId", "createdAt"
] as const;
const RECEIPT_FIELDS = [
  "id", "workspaceId", "projectId", "scope", "actorId", "surface", "sessionId", "runId",
  "toolName", "status", "riskLevel", "startedAt", "completedAt"
] as const;
const OBSERVATION_FIELDS = [
  "id", "workspaceId", "projectId", "actorId", "surface", "sessionId", "eventName", "createdAt", "sourceReceiptIds"
] as const;

/** A load report's sources, kept to the name, slug and kind the closeout read uses. */
function overlayLoadSources(value: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(value)) return undefined;
  const sources = value.flatMap((source) => {
    if (!isRecord(source)) return [];
    const projected: Record<string, unknown> = {};
    for (const key of ["name", "slug", "sourceKind"] as const) {
      if (typeof source[key] === "string") projected[key] = source[key];
    }
    return Object.keys(projected).length > 0 ? [projected] : [];
  });
  return sources.length > 0 ? sources : undefined;
}

/**
 * The session row an outbox record carries for the closeout read, projected to the fields that
 * read needs, or `undefined` when the record is irrelevant to it. Hook events count only when they
 * are work (PostToolUse) or report loaded skills; attribution and outcome events are kept whole.
 */
export function sessionCloseoutOverlayRowFromOutboxRecord(record: {
  method: string;
  args?: unknown[];
}): SessionCloseoutOverlayRow | undefined {
  const value = record.args?.[0];
  if (!isRecord(value)) return undefined;
  const workspaceId = nonEmptyString(value.workspaceId);
  const sessionId = nonEmptyString(value.sessionId);
  if (!workspaceId || !sessionId) return undefined;
  switch (record.method) {
    case "appendHookEvent": {
      const metadata = isRecord(value.metadata) ? value.metadata : undefined;
      const loadedSkillNames = Array.isArray(metadata?.loadedSkillNames) ? metadata.loadedSkillNames : undefined;
      if (value.eventName !== "PostToolUse" && !loadedSkillNames) return undefined;
      // LOADREG-F7: the load's source kinds and the skills a call authored decide whether a
      // read-before-edit counts as a load, so both ride along, sources trimmed to that decision.
      const loadedSkillSources = loadedSkillNames ? overlayLoadSources(metadata?.loadedSkillSources) : undefined;
      const authoredSkillNames = Array.isArray(metadata?.authoredSkillNames) ? metadata.authoredSkillNames : undefined;
      return {
        collection: "hookEvents",
        workspaceId,
        sessionId,
        row: {
          ...pick(value, HOOK_EVENT_FIELDS),
          reason: "",
          metadata: {
            ...(loadedSkillNames ? { loadedSkillNames } : {}),
            ...(loadedSkillSources ? { loadedSkillSources } : {}),
            ...(authoredSkillNames ? { authoredSkillNames } : {})
          }
        }
      };
    }
    case "appendReceipt":
      return { collection: "receipts", workspaceId, sessionId, row: pick(value, RECEIPT_FIELDS) };
    case "appendSkillAttributionEvent":
      return { collection: "skillAttributionEvents", workspaceId, sessionId, row: { ...value } };
    case "appendSkillOutcomeEvent":
      return { collection: "skillOutcomeEvents", workspaceId, sessionId, row: { ...value } };
    case "appendSkillForgeObservation":
      if (value.eventName !== "PostToolUse") return undefined;
      return { collection: "skillForgeObservations", workspaceId, sessionId, row: pick(value, OBSERVATION_FIELDS) };
    default:
      return undefined;
  }
}

/**
 * The session rows of `dataset`, projected the same way the outbox rows are: one session's when a
 * scope is given, every session's otherwise (the stale-publisher checkpoint at snapshot publication).
 */
export function sessionCloseoutOverlayRowsFromDataset(
  dataset: Pick<HubDataset, SessionCloseoutOverlayCollection>,
  scope?: SessionCloseoutOverlayScope
): SessionCloseoutOverlayRow[] {
  const rows: SessionCloseoutOverlayRow[] = [];
  const methods: Array<[SessionCloseoutOverlayCollection, string]> = [
    ["hookEvents", "appendHookEvent"],
    ["receipts", "appendReceipt"],
    ["skillAttributionEvents", "appendSkillAttributionEvent"],
    ["skillOutcomeEvents", "appendSkillOutcomeEvent"],
    ["skillForgeObservations", "appendSkillForgeObservation"]
  ];
  for (const [collection, method] of methods) {
    for (const value of (dataset[collection] ?? []) as unknown[]) {
      if (!isRecord(value)) continue;
      if (scope && (value.workspaceId !== scope.workspaceId || value.sessionId !== scope.sessionId)) continue;
      const row = sessionCloseoutOverlayRowFromOutboxRecord({ method, args: [value] });
      if (row) rows.push(row);
    }
  }
  return rows;
}

/**
 * When a projected row happened, in epoch ms: `createdAt` for hook events, observations, outcome and
 * attribution rows (the attribution factory sets it to `occurredAt`), the completion or start time
 * for a receipt. `undefined` when the row carries none.
 */
export function sessionCloseoutOverlayRowTimeMs(row: Record<string, unknown>): number | undefined {
  for (const key of ["createdAt", "completedAt", "startedAt", "occurredAt"] as const) {
    const value = row[key];
    if (typeof value !== "string") continue;
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
  return undefined;
}

/** Fold projected rows for ONE session into an overlay, de-duplicated by row id (first wins). */
export function sessionCloseoutOverlayFromRows(
  rows: Iterable<SessionCloseoutOverlayRow>,
  scope: SessionCloseoutOverlayScope,
  complete: boolean
): SessionCloseoutOverlay {
  const overlay = emptySessionCloseoutOverlay(complete);
  const seen = new Set<string>();
  for (const entry of rows) {
    if (entry.workspaceId !== scope.workspaceId || entry.sessionId !== scope.sessionId) continue;
    const id = nonEmptyString(entry.row.id);
    const key = id ? `${entry.collection}:${id}` : undefined;
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    (overlay[entry.collection] as unknown[]).push(entry.row);
  }
  return overlay;
}

function unionById<T>(base: readonly T[] | undefined, extra: readonly T[]): T[] {
  const rows = [...(base ?? [])];
  if (extra.length === 0) return rows;
  const ids = new Set(rows.map((row) => (row as { id?: unknown }).id).filter((id) => typeof id === "string"));
  for (const row of extra) {
    const id = (row as { id?: unknown }).id;
    if (typeof id === "string" && ids.has(id)) continue;
    if (typeof id === "string") ids.add(id);
    rows.push(row);
  }
  return rows;
}

/**
 * The closeout's view: the snapshot with the overlay's session rows appended. A row the snapshot
 * already holds wins (it is the fuller record). Pure; the snapshot itself is not mutated.
 */
export function datasetWithSessionCloseoutOverlay<T extends Pick<HubDataset, SessionCloseoutOverlayCollection>>(
  dataset: T,
  overlay: SessionCloseoutOverlay | undefined
): T {
  if (!overlay) return dataset;
  return {
    ...dataset,
    hookEvents: unionById(dataset.hookEvents, overlay.hookEvents),
    receipts: unionById(dataset.receipts, overlay.receipts),
    skillAttributionEvents: unionById(dataset.skillAttributionEvents, overlay.skillAttributionEvents),
    skillOutcomeEvents: unionById(dataset.skillOutcomeEvents, overlay.skillOutcomeEvents),
    skillForgeObservations: unionById(dataset.skillForgeObservations, overlay.skillForgeObservations)
  };
}
