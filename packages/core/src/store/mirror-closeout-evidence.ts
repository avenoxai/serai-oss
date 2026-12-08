import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { directoryFsyncSupported, fsyncDirectory } from "./file-lock.js";
import {
  CLOSEOUT_ENFORCEMENT_BLOCKED,
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED,
  emptySessionCloseoutEvidence,
  repairAskedSlugsFromHookEvents,
  resolveSessionCloseoutEvidence,
  SessionCloseoutEvidenceUnavailableError,
  type SessionCloseoutEvidence,
  type SessionCloseoutEvidenceScope
} from "../skill-closeout-enforcement.js";
import {
  SESSION_CLOSEOUT_OVERLAY_COLLECTIONS,
  sessionCloseoutOverlayRowFromOutboxRecord,
  sessionCloseoutOverlayRowsFromDataset,
  sessionCloseoutOverlayRowTimeMs,
  type SessionCloseoutOverlayRow
} from "../session-closeout-overlay.js";
import type { HookEventRecord, HubDataset, SkillOutcomeEvent } from "../types.js";
import type { OutboxRecord } from "./mirror.js";
import { isRecord, outboxErrorMessage } from "./mirror-outbox-primitives.js";

// The mirror's closeout-evidence durability family, split out of store/mirror.ts (A-STORE-4):
// the multi-replica closeout-evidence file (`closeout-evidence.json` + backup + durability
// marker, written atomically with fsync), the repair-ask sidecar, and the session-row sidecar
// with its stale-publisher protection. store/mirror.ts owns when these run (snapshot publication
// and the drain checkpoint); this module owns their on-disk formats. Bodies and constants moved
// verbatim. It imports store/mirror.ts for types only, so there is no runtime cycle.

export const CLOSEOUT_EVIDENCE_FILE = "closeout-evidence.json";
const CLOSEOUT_EVIDENCE_BACKUP_FILE = "closeout-evidence.backup.json";
const CLOSEOUT_EVIDENCE_REQUIRED_FILE = "closeout-evidence.required";
/**
 * FU1 repair-ask markers preserved across the drain (review G1). A file of its own rather than a
 * field in `closeout-evidence.json`: an older reader rejects any entry it cannot call positive,
 * and a slug-only entry would have failed its whole replica set during a mixed-version window.
 */
const REPAIR_ASK_EVIDENCE_FILE = "closeout-repair-asks.json";
/** Newest sessions kept by the ask sidecar; an evicted session can at worst be asked once more. */
const REPAIR_ASK_EVIDENCE_MAX_ENTRIES = 2048;
/** Suppress repair asks while a replacement sidecar cannot account for pre-corruption history. */
export const REPAIR_ASK_COVERAGE_RESET_HOLD_MS = 24 * 60 * 60 * 1000;
/**
 * LOAD-REGRESSION-0925 F2: drained session rows the observed-closeout read needs until a re-pulled
 * snapshot holds them (see `persistDrainedCloseoutSessionRows`). Its own file, like the ask sidecar,
 * so no older reader of `closeout-evidence.json` ever meets an entry shape it would reject.
 */
const CLOSEOUT_SESSION_ROWS_FILE = "closeout-session-rows.json";
/** Uncovered rows kept; evicting one pushes `coveredOnceSyncedAt` forward, so readers fail closed. */
const CLOSEOUT_SESSION_ROWS_MAX_ENTRIES = 20_000;
/** A row no published snapshot has covered in this long (dead-lettered, outside the refresh window) is dropped. */
const CLOSEOUT_SESSION_ROWS_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export interface MirrorCloseoutEvidenceEntry extends SessionCloseoutEvidenceScope, SessionCloseoutEvidence {
  lastSeq: number;
}

interface MirrorCloseoutEvidenceFile {
  schemaVersion: 1;
  entries: MirrorCloseoutEvidenceEntry[];
}

export function positiveCloseoutEvidence(evidence: SessionCloseoutEvidence): boolean {
  return evidence.blockedMarkerPresent || evidence.satisfiedMarkerPresent ||
    evidence.ratedOutcomesPresent || evidence.testingStageNotePresent === true;
}

function normalizeMirrorCloseoutEvidenceEntry(value: unknown): MirrorCloseoutEvidenceEntry | undefined {
  if (!isRecord(value)) return undefined;
  const workspaceId = value.workspaceId;
  const sessionId = value.sessionId;
  const lastSeq = value.lastSeq;
  if (typeof workspaceId !== "string" || workspaceId.length === 0) return undefined;
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  if (!Number.isSafeInteger(lastSeq) || (lastSeq as number) < 1) return undefined;
  const entry: MirrorCloseoutEvidenceEntry = {
    workspaceId,
    sessionId,
    lastSeq: lastSeq as number,
    blockedMarkerPresent: value.blockedMarkerPresent === true,
    satisfiedMarkerPresent: value.satisfiedMarkerPresent === true,
    ratedOutcomesPresent: value.ratedOutcomesPresent === true,
    ...(value.testingStageNotePresent === true ? { testingStageNotePresent: true as const } : {})
  };
  return positiveCloseoutEvidence(entry) ? entry : undefined;
}

interface MirrorCloseoutEvidenceReplicaRead {
  exists: boolean;
  file?: MirrorCloseoutEvidenceFile;
  error?: unknown;
}

function readMirrorCloseoutEvidenceReplica(dir: string, fileName: string): MirrorCloseoutEvidenceReplicaRead {
  const path = join(dir, fileName);
  if (!existsSync(path)) return { exists: false };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.entries)) {
      throw new Error("unsupported closeout evidence file");
    }
    const entries = parsed.entries.map(normalizeMirrorCloseoutEvidenceEntry);
    if (entries.some((entry) => entry === undefined)) throw new Error("invalid closeout evidence entry");
    return {
      exists: true,
      file: { schemaVersion: 1, entries: entries as MirrorCloseoutEvidenceEntry[] }
    };
  } catch (error) {
    return { exists: true, error };
  }
}

export function mergeMirrorCloseoutEvidenceEntries(
  entries: readonly MirrorCloseoutEvidenceEntry[]
): MirrorCloseoutEvidenceEntry[] {
  const merged = new Map<string, MirrorCloseoutEvidenceEntry>();
  for (const entry of entries) {
    const key = closeoutEvidenceEntryKey(entry);
    const prior = merged.get(key);
    merged.set(key, prior
      ? {
          workspaceId: entry.workspaceId,
          sessionId: entry.sessionId,
          lastSeq: Math.max(prior.lastSeq, entry.lastSeq),
          blockedMarkerPresent: prior.blockedMarkerPresent || entry.blockedMarkerPresent,
          satisfiedMarkerPresent: prior.satisfiedMarkerPresent || entry.satisfiedMarkerPresent,
          ratedOutcomesPresent: prior.ratedOutcomesPresent || entry.ratedOutcomesPresent,
          ...(prior.testingStageNotePresent === true || entry.testingStageNotePresent === true
            ? { testingStageNotePresent: true as const }
            : {})
        }
      : entry);
  }
  return [...merged.values()];
}

/**
 * Union every valid replica. Positive flags are monotonic, so replica divergence after a partial
 * write is repaired without discarding evidence. Missing replicas are legacy-compatible; if a
 * replica exists but no valid peer remains, the caller must fail loudly instead of emitting a
 * stale negative verdict.
 */
export function readMirrorCloseoutEvidenceReplicas(dir: string): MirrorCloseoutEvidenceFile {
  const replicas = [
    readMirrorCloseoutEvidenceReplica(dir, CLOSEOUT_EVIDENCE_FILE),
    readMirrorCloseoutEvidenceReplica(dir, CLOSEOUT_EVIDENCE_BACKUP_FILE)
  ];
  const valid = replicas.flatMap((replica) => replica.file ? replica.file.entries : []);
  if (replicas.some((replica) => replica.file !== undefined)) {
    return { schemaVersion: 1, entries: mergeMirrorCloseoutEvidenceEntries(valid) };
  }
  if (
    replicas.every((replica) => !replica.exists) &&
    !existsSync(join(dir, CLOSEOUT_EVIDENCE_REQUIRED_FILE))
  ) {
    return { schemaVersion: 1, entries: [] };
  }
  throw new SessionCloseoutEvidenceUnavailableError(
    "Mirror closeout evidence is unreadable in every existing replica"
  );
}

// The platform rule lives in the leaf `file-lock.ts` so the migration and the embedding
// cache share it; re-exported here because this module is where it was introduced.
export { directoryFsyncSupported };

export function writeDurableAtomicMirrorFile(
  dir: string,
  fileName: string,
  content: string,
  options: { force?: boolean } = {}
): void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, fileName);
  if (!options.force && existsSync(path)) {
    try {
      if (readFileSync(path, "utf8") === content) return;
    } catch {
      // Heal an unreadable replica with the known-good merged payload below.
    }
  }
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
    fsyncDirectory(dir);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(tmp)) {
      try {
        unlinkSync(tmp);
      } catch {
        // The durable target was never replaced; leave cleanup best-effort.
      }
    }
  }
}

function writeMirrorCloseoutEvidenceReplica(
  dir: string,
  fileName: string,
  content: string,
  options: { force?: boolean } = {}
): void {
  writeDurableAtomicMirrorFile(dir, fileName, content, options);
}

/** Backup first: a partial write leaves either the old primary or the new backup readable. */
export function writeMirrorCloseoutEvidenceReplicas(
  dir: string,
  entries: readonly MirrorCloseoutEvidenceEntry[]
): void {
  const markerPath = join(dir, CLOSEOUT_EVIDENCE_REQUIRED_FILE);
  const markerExists = existsSync(markerPath);
  const content = JSON.stringify({ schemaVersion: 1, entries: [...entries] } satisfies MirrorCloseoutEvidenceFile);
  // Before the first marker, rewrite even byte-identical legacy files so both are fsynced under
  // this protocol. The marker is durable only after both replicas and their directory entries.
  writeMirrorCloseoutEvidenceReplica(dir, CLOSEOUT_EVIDENCE_BACKUP_FILE, content, { force: !markerExists });
  writeMirrorCloseoutEvidenceReplica(dir, CLOSEOUT_EVIDENCE_FILE, content, { force: !markerExists });
  writeDurableAtomicMirrorFile(
    dir,
    CLOSEOUT_EVIDENCE_REQUIRED_FILE,
    JSON.stringify({ schemaVersion: 1 })
  );
}

export function closeoutEvidenceEntryCoveredBySnapshot(
  entry: MirrorCloseoutEvidenceEntry,
  dataset: Pick<HubDataset, "hookEvents" | "skillOutcomeEvents" | "scratchpadNotes">
): boolean {
  const snapshot = resolveSessionCloseoutEvidence(dataset, {
    workspaceId: entry.workspaceId,
    sessionId: entry.sessionId
  });
  return (
    (!entry.blockedMarkerPresent || snapshot.blockedMarkerPresent) &&
    (!entry.satisfiedMarkerPresent || snapshot.satisfiedMarkerPresent) &&
    (!entry.ratedOutcomesPresent || snapshot.ratedOutcomesPresent) &&
    (entry.testingStageNotePresent !== true || snapshot.testingStageNotePresent === true)
  );
}

export function closeoutEvidenceEntryFromOutboxRecord(record: OutboxRecord): MirrorCloseoutEvidenceEntry | undefined {
  const value = record.args?.[0];
  if (!isRecord(value)) return undefined;
  const scratchpadNote = record.method === "appendScratchpadNote"
    ? value
    : record.method === "intakeScratchpadNote" && isRecord(value.record)
      ? value.record
      : undefined;
  const scopedValue = scratchpadNote ?? value;
  const workspaceId = scopedValue.workspaceId;
  const sessionId = scopedValue.sessionId;
  if (typeof workspaceId !== "string" || workspaceId.length === 0) return undefined;
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  const evidence = scratchpadNote
    ? resolveSessionCloseoutEvidence(
        { hookEvents: [], skillOutcomeEvents: [], scratchpadNotes: [scratchpadNote as unknown as HubDataset["scratchpadNotes"][number]] },
        { workspaceId, sessionId }
      )
    : record.method === "appendHookEvent"
      ? resolveSessionCloseoutEvidence(
          { hookEvents: [value as unknown as HookEventRecord], skillOutcomeEvents: [] },
          { workspaceId, sessionId }
        )
      : record.method === "appendSkillOutcomeEvent"
        ? resolveSessionCloseoutEvidence(
            { hookEvents: [], skillOutcomeEvents: [value as unknown as SkillOutcomeEvent] },
            { workspaceId, sessionId }
          )
        : emptySessionCloseoutEvidence();
  if (!positiveCloseoutEvidence(evidence)) return undefined;
  return { workspaceId, sessionId, lastSeq: record.seq, ...evidence };
}

function closeoutEvidenceEntryKey(entry: SessionCloseoutEvidenceScope): string {
  return JSON.stringify([entry.workspaceId, entry.sessionId]);
}

export interface MirrorRepairAskEntry extends SessionCloseoutEvidenceScope {
  slugs: string[];
  lastSeq: number;
}

interface MirrorRepairAskFile {
  schemaVersion: 1;
  entries: MirrorRepairAskEntry[];
  coverageResetAt?: string;
}

function normalizeMirrorRepairAskEntry(value: unknown): MirrorRepairAskEntry | undefined {
  if (!isRecord(value)) return undefined;
  const { workspaceId, sessionId, lastSeq, slugs } = value;
  if (typeof workspaceId !== "string" || workspaceId.length === 0) return undefined;
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  if (!Number.isSafeInteger(lastSeq) || (lastSeq as number) < 1) return undefined;
  if (!Array.isArray(slugs) || slugs.length === 0 || slugs.some((slug) => typeof slug !== "string" || slug.length === 0)) {
    return undefined;
  }
  return { workspaceId, sessionId, lastSeq: lastSeq as number, slugs: [...new Set(slugs as string[])].sort() };
}

/**
 * The ask sidecar, or `undefined` when a file exists but cannot be read: the caller then cannot
 * rule out an earlier ask and must not ask (review G1). A missing file is an empty, readable one.
 */
export function readMirrorRepairAskEvidence(dir: string): MirrorRepairAskFile | undefined {
  const path = join(dir, REPAIR_ASK_EVIDENCE_FILE);
  if (!existsSync(path)) return { schemaVersion: 1, entries: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.entries)) return undefined;
    const entries = parsed.entries.map(normalizeMirrorRepairAskEntry);
    if (entries.some((entry) => entry === undefined)) return undefined;
    const coverageResetAt = parsed.coverageResetAt;
    if (coverageResetAt !== undefined &&
      (typeof coverageResetAt !== "string" || !Number.isFinite(Date.parse(coverageResetAt)))) return undefined;
    return {
      schemaVersion: 1,
      entries: entries as MirrorRepairAskEntry[],
      ...(typeof coverageResetAt === "string" ? { coverageResetAt } : {})
    };
  } catch {
    return undefined;
  }
}

export function repairAskEntryFromOutboxRecord(record: OutboxRecord): MirrorRepairAskEntry | undefined {
  if (record.method !== "appendHookEvent") return undefined;
  const value = record.args?.[0];
  if (!isRecord(value)) return undefined;
  const workspaceId = value.workspaceId;
  const sessionId = value.sessionId;
  if (typeof workspaceId !== "string" || workspaceId.length === 0) return undefined;
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  const slugs = repairAskedSlugsFromHookEvents([value as unknown as HookEventRecord], { workspaceId, sessionId });
  return slugs.length > 0 ? { workspaceId, sessionId, slugs, lastSeq: record.seq } : undefined;
}

/**
 * Merge ask markers into the ask sidecar, under the caller's closeout-evidence lock. The drain
 * carries drained markers before its HWM hides their outbox records, and the hook stamps its own
 * marker when it shows the ask, so suppression never depends on the sync daemon's build. An
 * unreadable sidecar is replaced rather than allowed to wedge either writer. The replacement
 * records `coverageResetAt`, and readers withhold every ask for REPAIR_ASK_COVERAGE_RESET_HOLD_MS
 * after it: history the replacement lost is withheld, never asked again, inside the hold.
 */
export function persistDrainedRepairAsks(dir: string, additions: readonly MirrorRepairAskEntry[]): void {
  if (additions.length === 0) return;
  const path = join(dir, REPAIR_ASK_EVIDENCE_FILE);
  const current = readMirrorRepairAskEvidence(dir);
  const coverageResetAt = current?.coverageResetAt ?? (existsSync(path) ? new Date().toISOString() : undefined);
  const merged = new Map<string, MirrorRepairAskEntry>();
  for (const entry of [...(current?.entries ?? []), ...additions]) {
    const key = closeoutEvidenceEntryKey(entry);
    const prior = merged.get(key);
    merged.set(key, prior
      ? { ...entry, lastSeq: Math.max(prior.lastSeq, entry.lastSeq), slugs: [...new Set([...prior.slugs, ...entry.slugs])].sort() }
      : entry);
  }
  const entries = [...merged.values()]
    .sort((left, right) => right.lastSeq - left.lastSeq)
    .slice(0, REPAIR_ASK_EVIDENCE_MAX_ENTRIES);
  writeDurableAtomicMirrorFile(dir, REPAIR_ASK_EVIDENCE_FILE, JSON.stringify({
    schemaVersion: 1,
    entries,
    ...(coverageResetAt ? { coverageResetAt } : {})
  } satisfies MirrorRepairAskFile));
}

interface MirrorCloseoutSessionRowEntry extends SessionCloseoutOverlayRow {
  /**
   * The outbox seq whose drain carried this row, or 0 for a row checkpointed out of a snapshot a
   * publication was about to replace (see `protectCloseoutSessionRowsFromStalePublisher`).
   */
  seq: number;
  /** When the row entered the sidecar. */
  drainedAt: string;
}

interface MirrorCloseoutSessionRowsFile {
  schemaVersion: 1;
  /**
   * A reader may call this sidecar complete only against a snapshot persisted at or after this
   * instant. The epoch when coverage began with the very first outbox record (nothing was ever
   * drained past this sidecar); otherwise the moment coverage (re)started, because rows drained
   * before that are only guaranteed in a later snapshot. It also moves forward past any uncovered
   * row the age limit or the size cap drops.
   */
  coveredOnceSyncedAt: string;
  /**
   * LOAD-REGRESSION-0925 review F1: the highest outbox seq whose drain carried its rows here. A
   * drain by a build that predates this sidecar advances the high-water mark without writing it,
   * so a reader treats `carriedThroughSeq < lastPushedSeq` as a gap (incomplete), and the next
   * drain that sees the gap restarts coverage.
   */
  carriedThroughSeq: number;
  entries: MirrorCloseoutSessionRowEntry[];
}

const CLOSEOUT_SESSION_ROWS_EPOCH = new Date(0).toISOString();

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function laterIso(left: string | undefined, right: string | undefined): string | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Date.parse(left) >= Date.parse(right) ? left : right;
}

function normalizeMirrorCloseoutSessionRowEntry(value: unknown): MirrorCloseoutSessionRowEntry | undefined {
  if (!isRecord(value)) return undefined;
  const { collection, workspaceId, sessionId, row, seq, drainedAt } = value;
  if (
    collection !== "hookEvents" && collection !== "receipts" && collection !== "skillAttributionEvents" &&
    collection !== "skillOutcomeEvents" && collection !== "skillForgeObservations"
  ) return undefined;
  if (typeof workspaceId !== "string" || workspaceId.length === 0) return undefined;
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  if (!isRecord(row) || !Number.isSafeInteger(seq) || (seq as number) < 0 || !isIsoTimestamp(drainedAt)) return undefined;
  return { collection, workspaceId, sessionId, row, seq: seq as number, drainedAt };
}

/** The drain-preserved session rows, or `undefined` when absent or unreadable (never complete). */
export function readMirrorCloseoutSessionRows(dir: string): MirrorCloseoutSessionRowsFile | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, CLOSEOUT_SESSION_ROWS_FILE), "utf8")) as unknown;
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.entries)) return undefined;
    if (!isIsoTimestamp(parsed.coveredOnceSyncedAt)) return undefined;
    if (!Number.isSafeInteger(parsed.carriedThroughSeq) || (parsed.carriedThroughSeq as number) < 0) return undefined;
    const entries = parsed.entries.map(normalizeMirrorCloseoutSessionRowEntry);
    if (entries.some((entry) => entry === undefined)) return undefined;
    return {
      schemaVersion: 1,
      coveredOnceSyncedAt: parsed.coveredOnceSyncedAt,
      carriedThroughSeq: parsed.carriedThroughSeq as number,
      entries: entries as MirrorCloseoutSessionRowEntry[]
    };
  } catch {
    return undefined;
  }
}

function writeMirrorCloseoutSessionRows(dir: string, file: MirrorCloseoutSessionRowsFile): void {
  writeDurableAtomicMirrorFile(dir, CLOSEOUT_SESSION_ROWS_FILE, JSON.stringify(file));
}

/** Age-out and size cap, shared by every writer; a dropped row moves the coverage start past it. */
function boundCloseoutSessionRows(file: MirrorCloseoutSessionRowsFile, nowIso: string): MirrorCloseoutSessionRowsFile {
  let coveredOnceSyncedAt = file.coveredOnceSyncedAt;
  const cutoffMs = Date.parse(nowIso) - CLOSEOUT_SESSION_ROWS_MAX_AGE_MS;
  let entries = file.entries.filter((entry) => {
    if (Date.parse(entry.drainedAt) >= cutoffMs) return true;
    coveredOnceSyncedAt = laterIso(coveredOnceSyncedAt, entry.drainedAt) ?? coveredOnceSyncedAt;
    return false;
  });
  entries.sort((left, right) => left.seq - right.seq || Date.parse(left.drainedAt) - Date.parse(right.drainedAt));
  if (entries.length > CLOSEOUT_SESSION_ROWS_MAX_ENTRIES) {
    for (const entry of entries.slice(0, entries.length - CLOSEOUT_SESSION_ROWS_MAX_ENTRIES)) {
      coveredOnceSyncedAt = laterIso(coveredOnceSyncedAt, entry.drainedAt) ?? coveredOnceSyncedAt;
    }
    entries = entries.slice(-CLOSEOUT_SESSION_ROWS_MAX_ENTRIES);
  }
  return { ...file, coveredOnceSyncedAt, entries };
}

/** The drain cursor a batch checkpoint carries into the session-row sidecar. */
export interface CloseoutSessionRowsDrainCursor {
  /** The high-water mark before this batch. */
  previousAckedSeq: number;
  /** The high-water mark this batch advances to. */
  ackedThroughSeq: number;
  /** Records the server refused: never durable, so never evidence (review F8). */
  deadLetterSeqs: ReadonlySet<number>;
}

/**
 * LOAD-REGRESSION-0925 F2: carry the drained batch's closeout-relevant session rows (work, load
 * reports, attribution and outcome rows) into a sidecar before the HWM hides and compaction deletes
 * them, under the caller's evidence lock. The drain runs before the snapshot re-pull, and a
 * drain-only cycle re-pulls nothing, so without this a Stop in that interval could see these rows
 * nowhere.
 *
 * Nothing here parses `snapshot.json` (review F2): rows leave the sidecar at snapshot publication
 * (`reconcileCloseoutSessionRowsAfterPublication`), or through the age limit and size cap, which
 * move the coverage start forward. The seq watermark proves every drained seq passed through here;
 * a drain that finds a gap (an older build advanced the HWM, or the file is missing after earlier
 * drains) restarts coverage instead of claiming it.
 */
export function persistDrainedCloseoutSessionRows(
  dir: string,
  records: readonly OutboxRecord[],
  cursor: CloseoutSessionRowsDrainCursor
): void {
  if (records.length === 0 && cursor.ackedThroughSeq <= cursor.previousAckedSeq) return;
  const nowIso = new Date().toISOString();
  const existing = readMirrorCloseoutSessionRows(dir);
  const firstSeq = records.reduce((min, record) => Math.min(min, record.seq), Number.POSITIVE_INFINITY);
  // Fresh: nothing was ever drained before this batch, which starts at the outbox's first record.
  const fresh = cursor.previousAckedSeq === 0 && firstSeq === 1;
  const gap = existing ? existing.carriedThroughSeq < cursor.previousAckedSeq : !fresh;
  const coveredOnceSyncedAt = existing
    ? (gap ? laterIso(existing.coveredOnceSyncedAt, nowIso) ?? nowIso : existing.coveredOnceSyncedAt)
    : (gap ? nowIso : CLOSEOUT_SESSION_ROWS_EPOCH);
  const additions: MirrorCloseoutSessionRowEntry[] = [];
  for (const record of records) {
    if (cursor.deadLetterSeqs.has(record.seq)) continue;
    const row = sessionCloseoutOverlayRowFromOutboxRecord(record);
    if (row) additions.push({ ...row, seq: record.seq, drainedAt: nowIso });
  }
  const next = boundCloseoutSessionRows({
    schemaVersion: 1,
    coveredOnceSyncedAt,
    carriedThroughSeq: Math.max(existing?.carriedThroughSeq ?? 0, cursor.ackedThroughSeq),
    entries: [...(existing?.entries ?? []), ...additions]
  }, nowIso);
  const unchanged = existing !== undefined &&
    additions.length === 0 &&
    next.entries.length === existing.entries.length &&
    next.coveredOnceSyncedAt === existing.coveredOnceSyncedAt &&
    next.carriedThroughSeq === existing.carriedThroughSeq;
  if (unchanged) return;
  writeMirrorCloseoutSessionRows(dir, next);
}

/**
 * Review F5: before a publication replaces `snapshot.json`, checkpoint every closeout-relevant
 * session row the OUTGOING snapshot holds that the candidate lacks although the row sits inside the
 * candidate's own time window. That absence is not window trimming; it is a stale projection (a
 * SessionStart seed or a manual sync publishing an older hydration with a newer `syncedAt`), and
 * without this the rows a drain already pruned against the outgoing snapshot would vanish from every
 * closeout while coverage still reads complete. Runs under the publication lock, on the outgoing
 * parse the closeout-evidence checkpoint already made: no extra `snapshot.json` read.
 */
export function protectCloseoutSessionRowsFromStalePublisher(
  dir: string,
  outgoing: HubDataset | undefined,
  candidate: HubDataset
): void {
  if (!outgoing) return;
  const candidateIds = snapshotRowIdsByCollection(candidate);
  const candidateOldest = oldestRowTimeByCollection(candidate);
  const nowIso = new Date().toISOString();
  const lost: MirrorCloseoutSessionRowEntry[] = [];
  for (const row of sessionCloseoutOverlayRowsFromDataset(outgoing)) {
    const id = row.row.id;
    if (typeof id !== "string" || candidateIds.get(row.collection)?.has(id) === true) continue;
    const time = sessionCloseoutOverlayRowTimeMs(row.row);
    const oldest = candidateOldest.get(row.collection);
    // An empty candidate collection has no window to trim by: every missing row counts as lost.
    if (oldest !== undefined && (time === undefined || time < oldest)) continue;
    lost.push({ ...row, seq: 0, drainedAt: nowIso });
  }
  if (lost.length === 0) return;
  const existing = readMirrorCloseoutSessionRows(dir);
  // A sidecar this publication creates proves nothing about earlier drains: carriedThroughSeq 0
  // keeps it incomplete until a drain restarts coverage with a real watermark.
  writeMirrorCloseoutSessionRows(dir, boundCloseoutSessionRows({
    schemaVersion: 1,
    coveredOnceSyncedAt: existing?.coveredOnceSyncedAt ?? nowIso,
    carriedThroughSeq: existing?.carriedThroughSeq ?? 0,
    entries: [...(existing?.entries ?? []), ...lost]
  }, nowIso));
}

/**
 * Review F2: prune the session-row sidecar against the candidate a publication just made durable,
 * in memory, instead of re-parsing `snapshot.json` on every drain batch. A row leaves when:
 *   - the candidate holds its id;
 *   - it predates the candidate's window for its collection (only the sidecar could ever show it,
 *     which is the refresh-window bound every snapshot read already has); or
 *   - its drain seq is at or below `coversOutboxThroughSeq`, the cursor a drain-then-refresh
 *     publisher (the sync daemon, `hub sync`) proves its dataset was refreshed after. This is what
 *     bounds Skill Forge observations, whose ids rarely reach a snapshot at all.
 */
export function reconcileCloseoutSessionRowsAfterPublication(
  dir: string,
  candidate: HubDataset,
  coversOutboxThroughSeq: number | undefined
): void {
  const existing = readMirrorCloseoutSessionRows(dir);
  if (!existing) return;
  const candidateIds = snapshotRowIdsByCollection(candidate);
  const candidateOldest = oldestRowTimeByCollection(candidate);
  const kept = existing.entries.filter((entry) => {
    const id = entry.row.id;
    if (typeof id === "string" && candidateIds.get(entry.collection)?.has(id) === true) return false;
    const time = sessionCloseoutOverlayRowTimeMs(entry.row);
    const oldest = candidateOldest.get(entry.collection);
    if (time !== undefined && oldest !== undefined && time < oldest) return false;
    if (coversOutboxThroughSeq !== undefined && entry.seq > 0 && entry.seq <= coversOutboxThroughSeq) return false;
    return true;
  });
  if (kept.length === existing.entries.length) return;
  writeMirrorCloseoutSessionRows(dir, { ...existing, entries: kept });
}

/** Row ids per overlay collection in a snapshot dataset: the proof a sidecar row is covered. */
function snapshotRowIdsByCollection(dataset: HubDataset): Map<string, Set<string>> {
  const ids = new Map<string, Set<string>>();
  for (const collection of SESSION_CLOSEOUT_OVERLAY_COLLECTIONS) {
    const rows = (dataset[collection] ?? []) as ReadonlyArray<{ id?: unknown }>;
    ids.set(collection, new Set(rows.map((row) => row.id).filter((id): id is string => typeof id === "string")));
  }
  return ids;
}

/** The oldest row time per overlay collection: the start of the snapshot's window for it. */
function oldestRowTimeByCollection(dataset: HubDataset): Map<string, number> {
  const oldest = new Map<string, number>();
  for (const collection of SESSION_CLOSEOUT_OVERLAY_COLLECTIONS) {
    for (const row of (dataset[collection] ?? []) as unknown[]) {
      if (!isRecord(row)) continue;
      const time = sessionCloseoutOverlayRowTimeMs(row);
      if (time === undefined) continue;
      const prior = oldest.get(collection);
      if (prior === undefined || time < prior) oldest.set(collection, time);
    }
  }
  return oldest;
}

/**
 * Review F9: the session-row sidecar is best-effort evidence, never a reason to wedge a drain's HWM
 * or fail a snapshot publication. On failure it is removed, so every reader answers incomplete (fail
 * closed) until the next drain restarts coverage.
 */
export function guardCloseoutSessionRows(dir: string, write: () => void): void {
  try {
    write();
  } catch (error) {
    try {
      rmSync(join(dir, CLOSEOUT_SESSION_ROWS_FILE), { force: true, recursive: true });
    } catch {
      // an unreadable leftover still reads as incomplete
    }
    process.stderr.write(
      `[serai] mirror closeout session-row sidecar write failed (${outboxErrorMessage(error)}); ` +
        "observed closeout evidence is withheld until the next drain restarts coverage\n"
    );
  }
}

export function readDurableCloseoutEvidence(
  dir: string,
  scope: SessionCloseoutEvidenceScope
): SessionCloseoutEvidence {
  const file = readMirrorCloseoutEvidenceReplicas(dir);
  const evidence = emptySessionCloseoutEvidence();
  for (const entry of file.entries) {
    if (entry.workspaceId !== scope.workspaceId || entry.sessionId !== scope.sessionId) continue;
    evidence.blockedMarkerPresent ||= entry.blockedMarkerPresent;
    evidence.satisfiedMarkerPresent ||= entry.satisfiedMarkerPresent;
    evidence.ratedOutcomesPresent ||= entry.ratedOutcomesPresent;
    if (entry.testingStageNotePresent === true) evidence.testingStageNotePresent = true;
  }
  return evidence;
}

export function closeoutEvidenceEntriesFromSnapshot(
  dataset: Pick<HubDataset, "hookEvents" | "skillOutcomeEvents" | "scratchpadNotes">,
  lastSeq: number
): MirrorCloseoutEvidenceEntry[] {
  const entries = new Map<string, MirrorCloseoutEvidenceEntry>();
  const mergePositive = (
    workspaceId: string,
    sessionId: string,
    evidence: SessionCloseoutEvidence
  ): void => {
    if (!positiveCloseoutEvidence(evidence)) return;
    const key = closeoutEvidenceEntryKey({ workspaceId, sessionId });
    const prior = entries.get(key);
    entries.set(key, {
      workspaceId,
      sessionId,
      lastSeq: Math.max(1, lastSeq),
      blockedMarkerPresent: prior?.blockedMarkerPresent === true || evidence.blockedMarkerPresent,
      satisfiedMarkerPresent: prior?.satisfiedMarkerPresent === true || evidence.satisfiedMarkerPresent,
      ratedOutcomesPresent: prior?.ratedOutcomesPresent === true || evidence.ratedOutcomesPresent,
      ...(prior?.testingStageNotePresent === true || evidence.testingStageNotePresent === true
        ? { testingStageNotePresent: true as const }
        : {})
    });
  };

  for (const event of dataset.hookEvents) {
    if (typeof event.workspaceId !== "string" || event.workspaceId.length === 0) continue;
    if (typeof event.sessionId !== "string" || event.sessionId.length === 0) continue;
    const marker = event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY];
    mergePositive(event.workspaceId, event.sessionId, {
      blockedMarkerPresent: marker === CLOSEOUT_ENFORCEMENT_BLOCKED,
      satisfiedMarkerPresent: marker === CLOSEOUT_ENFORCEMENT_SATISFIED,
      ratedOutcomesPresent: false
    });
  }
  for (const event of dataset.skillOutcomeEvents) {
    if (typeof event.workspaceId !== "string" || event.workspaceId.length === 0) continue;
    if (typeof event.sessionId !== "string" || event.sessionId.length === 0) continue;
    mergePositive(event.workspaceId, event.sessionId, {
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: true
    });
  }
  for (const note of dataset.scratchpadNotes) {
    if (typeof note.workspaceId !== "string" || note.workspaceId.length === 0) continue;
    if (typeof note.sessionId !== "string" || note.sessionId.length === 0) continue;
    mergePositive(note.workspaceId, note.sessionId, {
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: false,
      testingStageNotePresent: true
    });
  }
  return [...entries.values()];
}
