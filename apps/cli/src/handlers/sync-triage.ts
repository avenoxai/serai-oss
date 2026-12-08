import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as copyFileConstants,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, type Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import {
  appendOutboxRecord,
  fileFsyncOpenFlag,
  fsyncDirectory as fsyncDirectoryStrict,
  isDaemonLive,
  outboxCapBytes,
  redactDiagnosticsText,
  OUTBOX_WRITE_METHODS,
  OUTBOX_TRIAGE_TOMBSTONE_METHOD,
  readDaemonPidRecord,
  readOutboxRecords,
  readSyncState,
  syncLockPath,
  tryWithPathLockAsync,
  withOutboxMutationLock,
  type OutboxDeadLetterRecord,
  type OutboxRecord,
  type OutboxWriteMethod
} from "@serai/core";
import { daemonPidfilePath, resolveSeraiCacheDir } from "../agent-config.js";
import {
  ARCHIVE_RETAINED_HELP,
  DISCARD_RECOVERABLE_HELP,
  MIN_REDRIVE_ERROR_CONTAINS_LENGTH,
  REDRIVABLE_DLQ_ERROR_KIND_HELP,
  REDRIVABLE_DLQ_ERROR_KINDS,
  REDRIVE_ERROR_CONTAINS_HELP,
  REFUSED_REDRIVE_ERROR_KIND,
  REQUEUE_REFUSED_HELP
} from "../sync-triage-help.js";

const DEFAULT_DROP_METHOD = "appendSkillForgeCluster";
const DROP_ELIGIBLE_METHODS = new Set([DEFAULT_DROP_METHOD]);
const SEGMENT_NAME_RE = /^\d{20}\.jsonl$/;
export {
  ARCHIVE_RETAINED_HELP,
  DISCARD_RECOVERABLE_HELP,
  MIN_REDRIVE_ERROR_CONTAINS_LENGTH,
  REDRIVABLE_DLQ_ERROR_KIND_HELP,
  REDRIVABLE_DLQ_ERROR_KINDS,
  REDRIVE_ERROR_CONTAINS_HELP,
  REFUSED_REDRIVE_ERROR_KIND,
  REQUEUE_REFUSED_HELP
};
const REDRIVABLE_ERROR_KINDS = new Set<string>(REDRIVABLE_DLQ_ERROR_KINDS);
/** Cap-spills never failed a real push, so they are the one kind safe to replay unattended. */
export const AUTO_REDRIVE_ERROR_KIND = "capacity";
/**
 * The ONLY outbox methods `--requeueRefused` accepts. A method may be added here when BOTH hold,
 * and adding one requires a checked-in test that proves both:
 *
 * 1. **Payload-carried natural identity.** `naturalOperationIdentity` must derive the identity from
 *    the record's own payload (`id`, `sourceHash`, or a method-specific natural key). Methods whose
 *    payload carries none of those fall back to `${method}:operation:${operationId}` — and
 *    `appendOutboxRecord` mints a FRESH operationId on every append, so the re-queued record's
 *    identity never equals the dead letter's. Both duplicate defences (`newestByIdentity` and the
 *    pending-identity guard) silently become no-ops: an interrupted re-drive re-run turns 2 letters
 *    into 4 outbox records. `setSessionIntentState` and `setActorScopeIntentState` are exactly that
 *    shape, which is why an allowlist and not a warning.
 * 2. **Server-side idempotent write** on that same natural key, so a second delivery is a no-op
 *    rather than a duplicate row — the re-drive's crash window (append, then rewrite) can deliver
 *    twice when the operator re-runs after a drain, and that must stay harmless.
 *
 * `appendSkillForgeObservation` qualifies: its payload carries `id`, and the durable RPC dedupes on
 * `(workspace_id, actor_id, source_observation_id)`, returning `replayed: true` with zero deltas.
 */
export const REFUSED_REDRIVE_METHOD_ALLOWLIST = ["appendSkillForgeObservation"] as const;
/** Blast-radius preview budget: how much of each distinct matched error text is echoed back. */
const MATCHED_ERROR_TEXT_MAX_LENGTH = 160;
/** How many distinct matched error texts the readout lists before summarising the remainder. */
const MATCHED_ERROR_TEXT_LIMIT = 10;
/** `randomUUID()` width, used to model the bytes a replay line will occupy before writing it. */
const OUTBOX_REPLAY_ID_WIDTH = 36;
/** Digit budget for the replay sequence, so the projection can only over-estimate. */
const OUTBOX_REPLAY_SEQ_BUDGET = 16;

interface OutboxSeqSidecar {
  schemaVersion: 1 | 2;
  nextSeq: number;
  committedSeq?: number;
  activeSegment?: string;
}

interface ParsedOutboxLine {
  seq: number;
  method: string;
  operationId?: string;
  key?: string;
  createdAt?: string;
}

export type SyncTriageOutputKind = "legacy" | "segment" | "archive";

export interface SyncTriageCommandInput {
  flags: Record<string, unknown>;
  cwd?: string;
  now?: Date;
  /** Fault-injection seam for stream-safety tests. Production callers use the default file stream. */
  createOutputStream?: (path: string, kind: SyncTriageOutputKind, segmentFile?: string) => Writable;
}

export interface SyncTriageResult {
  mode: "dry-run" | "apply";
  cacheDir: string;
  lastPushedSeq: number;
  scanned: number;
  kept: number;
  keptUnparseable: number;
  dropped: {
    total: number;
    alreadyPushed: number;
    tombstoned: number;
    byMethod: Record<string, number>;
  };
  legacy: {
    existsBefore: boolean;
    existsAfter: boolean;
    bytesBefore: number;
    bytesAfter: number;
  };
  segments: {
    before: number;
    after: number;
    deleted: number;
    plannedAfter?: number;
    wouldDelete?: number;
  };
  bytes: {
    before: number;
    after: number;
    projectedAfter?: number;
  };
  archivePath?: string;
  elapsedMs: number;
  humanLines: string[];
}

export interface RedriveDlqCommandInput {
  flags: Record<string, unknown>;
  /**
   * Raw command argv. `--limit` is a shared oclif flag carrying a default of 16, so only an
   * argv occurrence proves the operator asked for a batch ceiling; without this the default
   * would silently strand every letter past the sixteenth.
   */
  argv?: readonly string[];
  cwd?: string;
  now?: Date;
  /** Fault seam for proving requeue-before-archive recovery. */
  afterRequeue?: () => void;
  /** Fault seam for proving the DLQ rewrite is restorable at every step. */
  afterRewriteStep?: (step: RedriveRewriteStep, index: number) => void;
}

/** Outbox byte accounting measured BEFORE any replay append, in both modes. */
export interface RedriveDlqOutboxCapacity {
  capBytes: number;
  usedBytes: number;
  headroomBytes: number;
  /** Bytes the planned replay would add to the outbox. */
  projectedBytes: number;
  /** Bytes by which the plan overshoots the headroom; 0 when it fits. Predicts the apply refusal. */
  wouldExceedHeadroomBy: number;
}

export interface RedriveDlqResult {
  mode: "dry-run" | "apply";
  cacheDir: string;
  method?: string;
  errorKind?: string;
  /** Case-sensitive substring the selected letters' recorded error text had to contain. */
  errorContains?: string;
  /** Present only when the opt-in server-refused re-drive was requested. */
  requeueRefused?: true;
  /** Present only when the operator typed `--limit`. */
  limit?: number;
  /** LETTERS: non-blank DLQ lines read. Blank separator lines are preserved but not counted. */
  scanned: number;
  /** LETTERS: unparseable or non-replayable lines, always left in place. */
  malformed: number;
  /** LETTERS: lines rejected by `--method`, `--errorKind` or `--errorContains`. */
  filteredOut: number;
  /** LETTERS: older duplicates collapsed into the newest letter of the same identity. */
  deduped: number;
  /** LETTERS that passed `--method` AND `--errorKind` AND `--errorContains`; only with that flag. */
  eligibleByErrorText?: number;
  /** Distinct error texts the needle matched, most letters first. Redacted, truncated to 160. */
  matchedErrorTexts?: Array<{ error: string; letters: number }>;
  /** IDENTITIES re-queued (one outbox record each). */
  requeued: number;
  /** IDENTITIES not re-queued this run: already pending, below the mark, or over `--limit`. */
  skipped: number;
  /** LETTERS belonging to a re-queued identity (includes its older duplicates). */
  requeuedLetters: number;
  /** LETTERS archived because an identical identity was already pending in the outbox. */
  supersededLetters: number;
  /** LETTERS moved into a `.redriven-*` archive. Always 0 on a dry run. */
  archived: number;
  /** LETTERS archived only because `--archiveRetained` cleared them. Always 0 on a dry run. */
  archivedRetained: number;
  /** LETTERS in the selection that `--requeueRefused` could still deliver. Only with that flag. */
  recoverableLetters?: number;
  /** LETTERS of that recoverable set destroyed under `--discardRecoverable`. Apply only. */
  archivedRecoverableLetters?: number;
  /** LETTERS deliberately left in the live DLQ. Always 0 on a dry run. */
  retained: number;
  /** GENERATIONS (DLQ files) rewritten. */
  archivedGenerations: number;
  /** Absolute `.pre-redrive-*` snapshot paths taken before the first mutation. Apply only. */
  snapshots?: string[];
  wouldRequeue?: number;
  wouldArchive?: number;
  wouldArchiveGenerations?: number;
  wouldArchiveRetained?: number;
  wouldRetain?: number;
  outbox: RedriveDlqOutboxCapacity;
  humanLines: string[];
}

interface ScannedDlqLine {
  sourcePath: string;
  /** The line's ORIGINAL bytes including its own terminator (`\n`, `\r\n`, or none at EOF). */
  raw: Buffer;
  order: number;
  /** A blank separator line: preserved verbatim, never selected, never counted as a letter. */
  blank?: true;
  letter?: OutboxDeadLetterRecord;
  selected: boolean;
  identity?: string;
  updatedAt?: string;
}

interface StagedReplacement {
  targetPath: string;
  stagedPath?: string;
  backupPath: string;
  backedUp: boolean;
  installed: boolean;
}

interface ArchivePlan {
  stagedPath: string;
  finalPath: string;
  installed: boolean;
}

type Settled = { ok: true } | { ok: false; error: unknown };

function parseDropMethods(value: unknown): Set<string> {
  const csv = typeof value === "string" ? value : DEFAULT_DROP_METHOD;
  const methods = new Set(csv.split(",").map((method) => method.trim()).filter(Boolean));
  if (methods.size === 0) {
    throw new Error(`--dropMethods must name at least one derived method (${DEFAULT_DROP_METHOD}).`);
  }
  const forbidden = [...methods].filter((method) => !DROP_ELIGIBLE_METHODS.has(method));
  if (forbidden.length > 0) {
    throw new Error(
      `Refusing to drop authoritative outbox method(s): ${forbidden.join(", ")}. ` +
      `Only derived ${DEFAULT_DROP_METHOD} records are eligible for triage.`
    );
  }
  return methods;
}

function parseOutboxLine(line: string): ParsedOutboxLine | undefined {
  try {
    const parsed = JSON.parse(line) as {
      seq?: unknown;
      method?: unknown;
      operationId?: unknown;
      key?: unknown;
      createdAt?: unknown;
    } | null;
    if (
      !parsed ||
      !Number.isSafeInteger(parsed.seq) ||
      Number(parsed.seq) < 1 ||
      typeof parsed.method !== "string" ||
      parsed.method.trim().length === 0
    ) return undefined;
    return {
      seq: parsed.seq as number,
      method: parsed.method,
      ...(typeof parsed.operationId === "string" ? { operationId: parsed.operationId } : {}),
      ...(typeof parsed.key === "string" ? { key: parsed.key } : {}),
      ...(typeof parsed.createdAt === "string" ? { createdAt: parsed.createdAt } : {})
    };
  } catch {
    return undefined;
  }
}

function parseDlqLine(line: string): OutboxDeadLetterRecord | undefined {
  try {
    const parsed = JSON.parse(line) as Partial<OutboxDeadLetterRecord>;
    if (
      !Number.isSafeInteger(parsed.seq) ||
      typeof parsed.method !== "string" ||
      !parsed.record ||
      !Number.isSafeInteger(parsed.record.seq) ||
      typeof parsed.record.method !== "string" ||
      !Array.isArray(parsed.record.args) ||
      Number(parsed.seq) < 1 ||
      Number(parsed.record.seq) < 1 ||
      parsed.seq !== parsed.record.seq ||
      parsed.method !== parsed.record.method
    ) return undefined;
    return parsed as OutboxDeadLetterRecord;
  } catch {
    return undefined;
  }
}

function recordObject(record: OutboxRecord): Record<string, unknown> | undefined {
  const value = record.args[0];
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringPart(value: unknown): string {
  return typeof value === "string" && value.length > 0 ? value : "_";
}

function naturalOperationIdentity(record: OutboxRecord): string {
  const value = recordObject(record);
  if (value) {
    if (record.method === "appendCoachSuppression") {
      return [
        record.method,
        stringPart(value.workspaceId),
        stringPart(value.projectId),
        stringPart(value.suggestionKey),
        stringPart(value.seatId)
      ].join(":");
    }
    if (record.method === "appendSkillUsage") {
      return [record.method, stringPart(value.workspaceId), stringPart(value.skillId)].join(":");
    }
    if (typeof value.id === "string" && value.id.length > 0) return `${record.method}:id:${value.id}`;
    if (typeof value.sourceHash === "string" && value.sourceHash.length > 0) {
      return `${record.method}:source:${value.sourceHash}`;
    }
  }
  return `${record.method}:operation:${record.operationId ?? record.key}`;
}

function recordUpdatedAt(letter: OutboxDeadLetterRecord): string {
  const value = recordObject(letter.record);
  return typeof value?.updatedAt === "string"
    ? value.updatedAt
    : letter.record.createdAt || letter.failedAt;
}

function isOutboxWriteMethod(method: string): method is OutboxWriteMethod {
  return (OUTBOX_WRITE_METHODS as readonly string[]).includes(method);
}

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/** Strip a line's own terminator and decode. Decoding is ONLY ever used to parse for selection. */
function decodeDlqLine(raw: Buffer): string {
  let end = raw.length;
  if (end > 0 && raw[end - 1] === LINE_FEED) end -= 1;
  if (end > 0 && raw[end - 1] === CARRIAGE_RETURN) end -= 1;
  return raw.subarray(0, end).toString("utf8");
}

/**
 * Stream a file as RAW line BUFFERS, each carrying its own terminator. `readline` strips
 * terminators and drops empty lines; a utf8 stream additionally rewrites any invalid byte as
 * U+FFFD. Both would silently alter a dead letter the operator still has to recover, so surviving
 * bytes are never decoded on the way back out — `text` exists only to parse a line for selection,
 * and a line that fails to decode or parse is simply an unselected line that survives unchanged.
 * Still streaming: a DLQ generation runs to 32 MiB.
 */
async function* readRawLines(path: string): AsyncGenerator<{ raw: Buffer; text: string }> {
  const stream = createReadStream(path);
  let buffer = Buffer.alloc(0);
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
    let start = 0;
    let index = buffer.indexOf(LINE_FEED, start);
    while (index >= 0) {
      const raw = Buffer.from(buffer.subarray(start, index + 1));
      yield { raw, text: decodeDlqLine(raw) };
      start = index + 1;
      index = buffer.indexOf(LINE_FEED, start);
    }
    buffer = start > 0 ? Buffer.from(buffer.subarray(start)) : buffer;
  }
  if (buffer.length > 0) {
    const raw = Buffer.from(buffer);
    yield { raw, text: decodeDlqLine(raw) };
  }
}

async function scanSourceLines(
  sourcePath: string,
  method?: string,
  errorKind?: string,
  errorContains?: string
): Promise<{
  lines: Omit<ScannedDlqLine, "order">[];
  scanned: number;
  malformed: number;
  filteredOut: number;
}> {
  const lines: Omit<ScannedDlqLine, "order">[] = [];
  let scanned = 0;
  let malformed = 0;
  let filteredOut = 0;
  for await (const { raw, text } of readRawLines(sourcePath)) {
    if (!text) {
      // A blank separator line is not a letter, but it IS bytes the operator had; keep it.
      lines.push({ sourcePath, raw, blank: true, selected: false });
      continue;
    }
    scanned += 1;
    const letter = parseDlqLine(text);
    if (!letter || !isOutboxWriteMethod(letter.record.method)) {
      malformed += 1;
      lines.push({ sourcePath, raw, selected: false });
      continue;
    }
    if (method && letter.record.method !== method) {
      filteredOut += 1;
      lines.push({ sourcePath, raw, letter, selected: false });
      continue;
    }
    if (errorKind && letter.errorKind !== errorKind) {
      filteredOut += 1;
      lines.push({ sourcePath, raw, letter, selected: false });
      continue;
    }
    // Case-sensitive on purpose: the operator names the exact refusal string the server
    // recorded, and a case-folded match would quietly widen the blast radius.
    if (errorContains && !(typeof letter.error === "string" && letter.error.includes(errorContains))) {
      filteredOut += 1;
      lines.push({ sourcePath, raw, letter, selected: false });
      continue;
    }
    lines.push({
      sourcePath,
      raw,
      letter,
      selected: true,
      identity: naturalOperationIdentity(letter.record),
      updatedAt: recordUpdatedAt(letter)
    });
  }
  return { lines, scanned, malformed, filteredOut };
}

async function scanDlqLines(
  cacheDir: string,
  method?: string,
  errorKind?: string,
  errorContains?: string
): Promise<{
  lines: ScannedDlqLine[];
  scanned: number;
  malformed: number;
  filteredOut: number;
}> {
  const path = join(cacheDir, "outbox.dlq.jsonl");
  const sources = [`${path}.1`, path].filter(existsSync);
  const results = await Promise.all(
    sources.map((sourcePath) => scanSourceLines(sourcePath, method, errorKind, errorContains))
  );

  const lines: ScannedDlqLine[] = [];
  let scanned = 0;
  let malformed = 0;
  let filteredOut = 0;
  let order = 0;

  for (const result of results) {
    scanned += result.scanned;
    malformed += result.malformed;
    filteredOut += result.filteredOut;
    for (const line of result.lines) {
      (line as ScannedDlqLine).order = order++;
      lines.push(line as ScannedDlqLine);
    }
  }
  return { lines, scanned, malformed, filteredOut };
}

/**
 * Group the selected letters by their recorded error text so a dry run can show exactly what an
 * `--errorContains` substring swept in. The guard on the needle is only a length floor, so this is
 * the operator's one chance to see the blast radius before applying it. Each text goes through the
 * shared diagnostics redactor and is truncated, because a dead letter's error is the raw server
 * message with no redaction anywhere on the write path.
 */
function summariseMatchedErrorTexts(lines: readonly ScannedDlqLine[]): Array<{ error: string; letters: number }> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    const raw = typeof line.letter?.error === "string" ? line.letter.error : "";
    const redacted = redactDiagnosticsText(raw);
    const error = redacted.length > MATCHED_ERROR_TEXT_MAX_LENGTH
      ? `${redacted.slice(0, MATCHED_ERROR_TEXT_MAX_LENGTH)}…`
      : redacted;
    counts.set(error, (counts.get(error) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([error, letters]) => ({ error, letters }))
    .sort((left, right) => right.letters - left.letters || left.error.localeCompare(right.error));
}

/** Steps of the DLQ rewrite a fault seam can interrupt, one pair per rewritten generation. */
export type RedriveRewriteStep = "archive-written" | "generation-installed";

/**
 * Timestamp for a FILENAME (the pre-redrive snapshots, the re-drive archives and the triage
 * archive): an ISO instant with `:` and `.` replaced. NTFS reads `:` as the alternate-data-stream
 * separator, so a raw ISO string is not a file name there: creating it fails with ENOENT.
 */
function redriveStamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

/**
 * fsync a directory so a rename/unlink inside it is durable. Not every filesystem allows opening
 * a directory for read; where it does not, the rename is still atomic against a process crash and
 * only power-loss ordering is weakened, so a refusal must not fail the recovery.
 *
 * The open/fsync/close itself is the shared core helper (`store/file-lock.ts`), which also owns
 * the one platform rule: win32 cannot fsync a directory handle, so the step is skipped there
 * instead of attempted and swallowed. Core's helper is strict; the DLQ recovery's tolerance of a
 * refusal is this wrapper's and stays here.
 */
export function fsyncDirectoryBestEffort(
  path: string,
  platform: NodeJS.Platform = process.platform,
  sync: (path: string, platform: NodeJS.Platform) => void = fsyncDirectoryStrict
): void {
  try {
    sync(path, platform);
  } catch {
    // Best effort: platform/filesystem does not support directory fsync.
  }
}

/**
 * Write `contents` so that a power loss cannot leave a torn file at `path`: stage a uniquely named
 * sibling in the SAME directory, fsync its data, rename it into place, then fsync the directory.
 * `renameSync` is atomic against a process crash but says nothing about whether the replacement's
 * data blocks reached the disk — which on the DLQ would mean a truncated last surviving copy.
 */
function writeDurableFile(path: string, contents: string | Buffer, mode?: number): void {
  const staged = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(staged, contents, mode !== undefined ? { mode, flag: "wx" } : { flag: "wx" });
    fsyncFile(staged);
    renameSync(staged, path);
  } catch (error) {
    try {
      rmSync(staged, { force: true });
    } catch {
      // Only our uniquely named staging file is removed; never mask the original failure.
    }
    throw error;
  }
  fsyncDirectoryBestEffort(dirname(path));
}

/** How many `.pre-redrive-*` snapshots of each DLQ generation are kept after a successful run. */
export const PRE_REDRIVE_SNAPSHOT_KEEP = 3;

interface PreRedriveSnapshot {
  sourcePath: string;
  snapshotPath: string;
}

/**
 * Copy every generation an `--apply` is about to rewrite to `<name>.pre-redrive-<ts>` BEFORE the
 * first mutation of the run (before the outbox appends, not just before the rewrite). Mode 0600,
 * fsynced, and never overwriting an existing snapshot: this file is the rollback for a recovery
 * pointed at data that exists nowhere else.
 */
function snapshotDlqGenerations(sourcePaths: readonly string[], now: Date): PreRedriveSnapshot[] {
  const stamp = redriveStamp(now);
  const snapshots: PreRedriveSnapshot[] = [];
  for (const sourcePath of sourcePaths) {
    const snapshotPath = `${sourcePath}.pre-redrive-${stamp}`;
    if (existsSync(snapshotPath)) {
      throw new Error(`Refusing to overwrite an existing pre-redrive snapshot: ${snapshotPath}`);
    }
    // copyFileSync with COPYFILE_EXCL: byte-exact (a read-then-write through utf8 corrupted the
    // rollback copy itself for invalid bytes), atomically refuses to overwrite, and keeps a 32 MiB
    // generation off the heap.
    copyFileSync(sourcePath, snapshotPath, copyFileConstants.COPYFILE_EXCL);
    chmodSync(snapshotPath, 0o600);
    fsyncFile(snapshotPath);
    fsyncDirectoryBestEffort(dirname(snapshotPath));
    snapshots.push({ sourcePath, snapshotPath });
  }
  return snapshots;
}

/**
 * Put every snapshotted generation back exactly as it was found, attempting ALL of them. A failure
 * on one generation must not abandon the others: the round-2 loop aborted at the first throw, so a
 * later generation stayed in its rewritten state while the operator saw only the restore error.
 */
function restoreDlqGenerations(
  snapshots: readonly PreRedriveSnapshot[]
): { restored: PreRedriveSnapshot[]; failed: Array<{ snapshot: PreRedriveSnapshot; error: unknown }> } {
  const restored: PreRedriveSnapshot[] = [];
  const failed: Array<{ snapshot: PreRedriveSnapshot; error: unknown }> = [];
  for (const snapshot of snapshots) {
    try {
      // Byte-exact and atomic: copy the snapshot to a staged sibling, fsync, then rename over the
      // live generation. Decoding here would undo the point of a byte-exact snapshot.
      const staged = `${snapshot.sourcePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        copyFileSync(snapshot.snapshotPath, staged, copyFileConstants.COPYFILE_EXCL);
        fsyncFile(staged);
        renameSync(staged, snapshot.sourcePath);
      } catch (error) {
        rmSync(staged, { force: true });
        throw error;
      }
      fsyncDirectoryBestEffort(dirname(snapshot.sourcePath));
      restored.push(snapshot);
    } catch (error) {
      failed.push({ snapshot, error });
    }
  }
  return { restored, failed };
}

/**
 * Raised when the rollback could not put every generation back. It carries the ORIGINAL failure as
 * `cause` and in the message, the absolute snapshot path for every generation, which generations
 * came back and which did not, and the exact `cp -p` line for each one that did not — because at
 * that point a human is the only remaining recovery path for the last surviving copy.
 */
class RedriveRollbackError extends Error {
  readonly snapshots: string[];
  readonly unrestored: string[];

  constructor(
    original: unknown,
    all: readonly PreRedriveSnapshot[],
    outcome: { restored: PreRedriveSnapshot[]; failed: Array<{ snapshot: PreRedriveSnapshot; error: unknown }> }
  ) {
    const originalMessage = original instanceof Error ? original.message : String(original);
    const lines = [
      `DLQ re-drive failed AND the rollback could not complete. Original failure: ${originalMessage}`,
      `Restored ${outcome.restored.length} of ${all.length} generation(s) from their pre-redrive snapshots.`,
      ...outcome.restored.map((entry) => `  restored: ${entry.sourcePath}`),
      ...outcome.failed.map(({ snapshot, error }) =>
        `  NOT restored: ${snapshot.sourcePath} — ${error instanceof Error ? error.message : String(error)}`),
      "Snapshots (kept; this run's snapshots are never pruned):",
      ...all.map((entry) => `  ${entry.sourcePath} <- ${entry.snapshotPath}`),
      "Recover each unrestored generation by hand, then re-run the dry run before any further apply:",
      ...outcome.failed.map(({ snapshot }) => `  cp -p '${snapshot.snapshotPath}' '${snapshot.sourcePath}'`)
    ];
    super(lines.join("\n"), { cause: original });
    this.name = "RedriveRollbackError";
    this.snapshots = all.map((entry) => entry.snapshotPath);
    this.unrestored = outcome.failed.map(({ snapshot }) => snapshot.sourcePath);
  }
}

/** Staging files `writeDurableFile` leaves behind on a crash: `<target>.<pid>.<uuid>.tmp`. */
const REDRIVE_STAGING_SUFFIX_RE = /\.\d+\.[0-9a-fA-F-]{36}\.tmp$/;

/**
 * Sweep staging files a previous crash left behind. They share the `.pre-redrive-` prefix and sort
 * after the real snapshot, so counting them toward keep-3 evicted genuine rollback copies.
 * Safe under the sync lock: a staging file is only ever live inside one locked mutation.
 */
function sweepRedriveStagingFiles(sourcePaths: readonly string[]): void {
  for (const sourcePath of new Set(sourcePaths)) {
    const directory = dirname(sourcePath);
    // Prefix-scoped: other subsystems stage with the same `<pid>.<uuid>.tmp` shape, and although
    // none of them writes into the cache root today, a directory-wide sweep is a latent hazard.
    const prefix = basename(sourcePath);
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch {
      continue;
    }
    const stale = names.filter((candidate) =>
      candidate.startsWith(prefix) && REDRIVE_STAGING_SUFFIX_RE.test(candidate));
    for (const name of stale) {
      try {
        rmSync(join(directory, name), { force: true });
      } catch {
        // A leftover staging file is inert; sweeping must never fail the recovery.
      }
    }
  }
}

/** Sidecar marking a snapshot as belonging to a run that COMPLETED. Only these are prunable. */
const PRE_REDRIVE_SUCCESS_SUFFIX = ".ok";

function markDlqSnapshotsSucceeded(snapshots: readonly PreRedriveSnapshot[], now: Date): void {
  for (const snapshot of snapshots) {
    try {
      writeFileSync(`${snapshot.snapshotPath}${PRE_REDRIVE_SUCCESS_SUFFIX}`, `${now.toISOString()}\n`, { mode: 0o600 });
    } catch {
      // Without the marker the snapshot is simply never pruned — the safe direction.
    }
  }
}

/**
 * Keep the newest {@link PRE_REDRIVE_SNAPSHOT_KEEP} snapshots per generation. Only snapshots of
 * runs that COMPLETED are candidates: a snapshot written by a run that ended in an error is the
 * operator's manual rollback copy and must outlive any number of later successful runs.
 */
function pruneDlqSnapshots(sourcePaths: readonly string[]): void {
  for (const sourcePath of new Set(sourcePaths)) {
    const directory = dirname(sourcePath);
    const prefix = `${basename(sourcePath)}.pre-redrive-`;
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch {
      continue;
    }
    const prunable = names
      .filter((name) => name.startsWith(prefix)
        && !name.endsWith(PRE_REDRIVE_SUCCESS_SUFFIX)
        && !REDRIVE_STAGING_SUFFIX_RE.test(name)
        && names.includes(`${name}${PRE_REDRIVE_SUCCESS_SUFFIX}`))
      .sort();
    for (const name of prunable.slice(0, Math.max(0, prunable.length - PRE_REDRIVE_SNAPSHOT_KEEP))) {
      try {
        rmSync(join(directory, name), { force: true });
        rmSync(join(directory, `${name}${PRE_REDRIVE_SUCCESS_SUFFIX}`), { force: true });
      } catch {
        // A stale snapshot is harmless; pruning must never fail a successful recovery.
      }
    }
  }
}

/**
 * Move exactly the consumed lines into a `.redriven-*` archive and rewrite each live generation
 * with everything else, byte-for-byte and in its original order.
 *
 * `consumedOrders` carries the scan order of lines that were genuinely resolved: re-queued now,
 * an older duplicate of such a letter, or superseded by a record with the same identity already
 * pending in the outbox. Passing "every line the filters selected" is what let a below-the-mark
 * or over-limit letter disappear into an archive no code path reads while nothing was delivered.
 */
function archiveConsumedDlqLines(
  lines: ScannedDlqLine[],
  consumedOrders: ReadonlySet<number>,
  now: Date,
  afterStep?: (step: RedriveRewriteStep, index: number) => void
): { archived: number; generations: number } {
  const stamp = redriveStamp(now);
  const bySource = new Map<string, ScannedDlqLine[]>();
  for (const line of lines) {
    const bucket = bySource.get(line.sourcePath) ?? [];
    bucket.push(line);
    bySource.set(line.sourcePath, bucket);
  }
  const plans = [...bySource.entries()]
    .map(([sourcePath, sourceLines]) => ({
      sourcePath,
      consumed: sourceLines.filter((line) => consumedOrders.has(line.order)),
      remaining: sourceLines.filter((line) => !consumedOrders.has(line.order))
    }))
    .filter((plan) => plan.consumed.length > 0);

  // Collision-check every generation before touching any of them, so a second-generation clash
  // cannot leave the first already rewritten.
  for (const plan of plans) {
    const archivePath = `${plan.sourcePath}.redriven-${stamp}`;
    if (existsSync(archivePath)) {
      throw new Error(`Refusing to overwrite existing DLQ re-drive archive: ${archivePath}`);
    }
  }

  const createdArchives: string[] = [];
  let archived = 0;
  let generations = 0;
  try {
    for (const [index, plan] of plans.entries()) {
      const archivePath = `${plan.sourcePath}.redriven-${stamp}`;
      // `raw` is the line's original BYTES including its own terminator, so concatenating returns
      // every byte exactly as it was read — CRLF stays CRLF, a blank line stays, a terminator-less
      // final line does not grow one, and an invalid UTF-8 byte is not rewritten as U+FFFD.
      // The archive is a complete, fsynced file on disk BEFORE the live generation is replaced.
      writeDurableFile(archivePath, Buffer.concat(plan.consumed.map((line) => line.raw)));
      createdArchives.push(archivePath);
      afterStep?.("archive-written", index);
      if (plan.remaining.length === 0) {
        rmSync(plan.sourcePath, { force: true });
        fsyncDirectoryBestEffort(dirname(plan.sourcePath));
      } else {
        writeDurableFile(plan.sourcePath, Buffer.concat(plan.remaining.map((line) => line.raw)));
      }
      afterStep?.("generation-installed", index);
      archived += plan.consumed.length;
      generations += 1;
    }
  } catch (error) {
    // The caller restores the live generations from the pre-run snapshots; clear the partial
    // archives so the retry is not blocked by its own predecessor's collision guard.
    for (const archivePath of createdArchives) {
      try {
        rmSync(archivePath, { force: true });
      } catch {
        // A uniquely stamped leftover archive is harmless; never mask the original failure.
      }
    }
    throw error;
  }
  return { archived, generations };
}

/** Bytes the durable outbox currently occupies: the legacy file plus every live segment. */
function outboxUsedBytes(cacheDir: string): number {
  let total = 0;
  const legacyPath = join(cacheDir, "outbox.jsonl");
  if (existsSync(legacyPath)) total += statSync(legacyPath).size;
  const segmentsDir = join(cacheDir, "outbox.segments");
  for (const file of listSegmentFiles(segmentsDir)) {
    total += statSync(join(segmentsDir, file)).size;
  }
  return total;
}

/**
 * Upper bound on the bytes one replay will add. `appendOutboxRecord` mints a fresh sequence,
 * operationId and createdAt, so the letter's own recorded line is not the right measure; this
 * models the record that will actually be written and rounds every unknown upward.
 */
function projectedOutboxLineBytes(record: OutboxRecord, now: Date): number {
  const modelled = JSON.stringify({
    schemaVersion: 2,
    seq: 0,
    operationId: "0".repeat(OUTBOX_REPLAY_ID_WIDTH),
    key: "0".repeat(OUTBOX_REPLAY_ID_WIDTH),
    method: record.method,
    args: record.args,
    createdAt: now.toISOString()
  });
  return Buffer.byteLength(modelled) + OUTBOX_REPLAY_SEQ_BUDGET + 1;
}

function triageTombstoneLine(record: ParsedOutboxLine, now: Date): string {
  const replayKey = record.operationId ?? record.key ?? `triage-seq-${record.seq}`;
  return `${JSON.stringify({
    schemaVersion: 2,
    seq: record.seq,
    operationId: replayKey,
    key: replayKey,
    method: OUTBOX_TRIAGE_TOMBSTONE_METHOD,
    args: [{ droppedMethod: record.method }],
    createdAt: record.createdAt ?? now.toISOString()
  })}\n`;
}

function listSegmentFiles(segmentsDir: string): string[] {
  if (!existsSync(segmentsDir)) return [];
  return readdirSync(segmentsDir).filter((file) => SEGMENT_NAME_RE.test(file)).sort();
}

function readOutboxSeqSidecar(cacheDir: string): OutboxSeqSidecar | undefined {
  const path = join(cacheDir, "outbox.seq.json");
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<OutboxSeqSidecar>;
    if (
      (parsed.schemaVersion !== 1 && parsed.schemaVersion !== 2) ||
      !Number.isSafeInteger(parsed.nextSeq) ||
      parsed.nextSeq! < 1
    ) return undefined;
    return {
      schemaVersion: parsed.schemaVersion,
      nextSeq: parsed.nextSeq!,
      ...(Number.isSafeInteger(parsed.committedSeq) ? { committedSeq: parsed.committedSeq } : {}),
      ...(typeof parsed.activeSegment === "string" ? { activeSegment: parsed.activeSegment } : {})
    };
  } catch {
    return undefined;
  }
}

function settle(promise: Promise<unknown>): Promise<Settled> {
  return promise.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error })
  );
}

function assertSettled(outcome: Settled): void {
  if (!outcome.ok) throw outcome.error;
}

function prematureWritableClose(): Error {
  return Object.assign(new Error("Premature close: writable stream closed before the write completed."), {
    code: "ERR_STREAM_PREMATURE_CLOSE"
  });
}

function writableFailure(stream: Writable): Error | undefined {
  if (stream.errored) return stream.errored;
  if (stream.destroyed || stream.closed) return prematureWritableClose();
  if (stream.writableEnded) {
    return Object.assign(new Error("write after end"), { code: "ERR_STREAM_WRITE_AFTER_END" });
  }
  return undefined;
}

function writeChunk(stream: Writable, chunk: string): void | Promise<void> {
  const beforeWrite = writableFailure(stream);
  if (beforeWrite) throw beforeWrite;
  // Each caller already observes finished()/pipeline and checks completion before
  // fsync and publication. Admission needs a waiter only while backpressured.
  if (stream.write(chunk)) return;

  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      stream.off("drain", onDrain);
      stream.off("error", onError);
      stream.off("close", onClose);
      stream.off("finish", onClose);
    };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const onClose = () => onError(stream.errored ?? prematureWritableClose());
    const onDrain = () => {
      const error = writableFailure(stream);
      if (error) { onError(error); return; }
      cleanup();
      resolve();
    };
    stream.once("drain", onDrain);
    stream.once("error", onError);
    stream.once("close", onClose);
    // The transaction cannot legitimately end this stream until its waiter settles.
    stream.once("finish", onClose);
    // write() can establish a terminal state synchronously, before listeners attach.
    const afterWrite = writableFailure(stream);
    if (afterWrite) onError(afterWrite);
    else if (!stream.writableNeedDrain) onDrain();
  });
}

/**
 * Flush a file this transaction just wrote so its data blocks are durable before the rename that
 * publishes it. The open flag is core's one platform rule (`fileFsyncOpenFlag`): Windows flushes
 * through FlushFileBuffers, which needs write access on the handle and answers EPERM for a
 * read-only one, so win32 opens `r+`; POSIX keeps the read-only open it has always used. Strict
 * on every platform: a failed open or flush throws and aborts the transaction.
 */
export function fsyncFile(path: string, platform: NodeJS.Platform = process.platform): void {
  const fd = openSync(path, fileFsyncOpenFlag(platform));
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function createOwnedStageFile(path: string, stagedPaths: Set<string>): void {
  writeFileSync(path, "", { flag: "wx" });
  stagedPaths.add(path);
}

function cleanupStagedPaths(stagedPaths: Set<string>): void {
  for (const path of stagedPaths) {
    try {
      rmSync(path, { force: true });
    } catch {
      // Best effort after a failed transaction. Only transaction-unique files are tracked.
    }
  }
  stagedPaths.clear();
}

function commitStagedReplacementSet(
  replacements: StagedReplacement[],
  archivePlan: ArchivePlan | undefined,
  stagedPaths: Set<string>
): void {
  if (archivePlan && existsSync(archivePlan.finalPath)) {
    throw new Error(`Refusing to overwrite an existing outbox triage archive: ${archivePlan.finalPath}`);
  }

  try {
    // Keep every original recoverable until all replacements AND the finalized
    // archive have installed successfully. Each rename stays on one filesystem.
    for (const replacement of replacements) {
      if (!existsSync(replacement.targetPath)) continue;
      renameSync(replacement.targetPath, replacement.backupPath);
      replacement.backedUp = true;
    }
    for (const replacement of replacements) {
      if (!replacement.stagedPath) continue; // deletion: the backup is removed only after commit
      renameSync(replacement.stagedPath, replacement.targetPath);
      stagedPaths.delete(replacement.stagedPath);
      replacement.installed = true;
    }
    if (archivePlan) {
      renameSync(archivePlan.stagedPath, archivePlan.finalPath);
      stagedPaths.delete(archivePlan.stagedPath);
      archivePlan.installed = true;
    }
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    if (archivePlan?.installed) {
      try {
        rmSync(archivePlan.finalPath, { force: true });
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    for (const replacement of [...replacements].reverse()) {
      if (replacement.installed) {
        try {
          rmSync(replacement.targetPath, { force: true });
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (replacement.backedUp) {
        try {
          renameSync(replacement.backupPath, replacement.targetPath);
          replacement.backedUp = false;
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError([error, ...rollbackErrors], "Outbox triage failed and rollback was incomplete.");
    }
    throw error;
  }

  // The replacement set and archive are now committed. Backups are no longer
  // part of rollback; remove them without turning a successful commit into a
  // misleading failure response.
  for (const replacement of replacements) {
    if (!replacement.backedUp) continue;
    try {
      rmSync(replacement.backupPath, { force: true });
      replacement.backedUp = false;
    } catch {
      // A uniquely named backup is harmless and preserves more data than deletion.
    }
  }
}

async function runTriageTransaction(input: {
  command: SyncTriageCommandInput;
  apply: boolean;
  archive: boolean;
  cacheDir: string;
  dropMethods: Set<string>;
  now: Date;
  startedAt: number;
}): Promise<SyncTriageResult> {
  const { command, apply, archive, cacheDir, dropMethods, now, startedAt } = input;
  const legacyPath = join(cacheDir, "outbox.jsonl");
  const legacyExistsBefore = existsSync(legacyPath);
  const segmentsDir = join(cacheDir, "outbox.segments");
  const segmentFiles = listSegmentFiles(segmentsDir);
  const sources: Array<{ kind: "legacy" | "segment"; path: string; segmentFile?: string }> = [
    ...(legacyExistsBefore ? [{ kind: "legacy" as const, path: legacyPath }] : []),
    ...segmentFiles.map((file) => ({ kind: "segment" as const, path: join(segmentsDir, file), segmentFile: file }))
  ];
  const lastPushedSeq = readSyncState(cacheDir).lastPushedSeq;
  const transactionId = `${process.pid}-${randomUUID()}`;
  const stagedPaths = new Set<string>();
  const replacements: StagedReplacement[] = [];
  const emptySegments = new Set<string>();
  const byMethod: Record<string, number> = {};
  const archiveDir = join(cacheDir, "outbox.archive");
  const archiveDirCreated = apply && archive && !existsSync(archiveDir);
  let scanned = 0;
  let kept = 0;
  let keptUnparseable = 0;
  let alreadyPushed = 0;
  let droppedTotal = 0;
  let tombstoned = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;
  let legacyBytesBefore = 0;
  let legacyProjectedBytesAfter = 0;
  let archiveInput: PassThrough | undefined;
  let archiveCompletion: Promise<Settled> | undefined;
  let archivePlan: ArchivePlan | undefined;

  const createOutput = command.createOutputStream ?? ((path: string) => createWriteStream(path, { flags: "a" }));

  try {
    if (apply && archive) {
      mkdirSync(archiveDir, { recursive: true });
      const finalPath = join(archiveDir, `${redriveStamp(now)}.dropped.jsonl.gz`);
      if (existsSync(finalPath)) {
        throw new Error(`Refusing to overwrite an existing outbox triage archive: ${finalPath}`);
      }
      const stagedPath = `${finalPath}.${transactionId}.tmp`;
      createOwnedStageFile(stagedPath, stagedPaths);
      archivePlan = { stagedPath, finalPath, installed: false };
      archiveInput = new PassThrough();
      archiveCompletion = settle(pipeline(
        archiveInput,
        createGzip(),
        createOutput(stagedPath, "archive")
      ));
    }

    for (const sourceFile of sources) {
      const sourceBytes = statSync(sourceFile.path).size;
      bytesBefore += sourceBytes;
      if (sourceFile.kind === "legacy") legacyBytesBefore = sourceBytes;
      let sourceKept = 0;
      let sourceKeptBytes = 0;
      let output: Writable | undefined;
      let outputCompletion: Promise<Settled> | undefined;
      let stagedPath: string | undefined;
      if (apply) {
        stagedPath = `${sourceFile.path}.${transactionId}.triage.tmp`;
        createOwnedStageFile(stagedPath, stagedPaths);
        output = createOutput(stagedPath, sourceFile.kind, sourceFile.segmentFile);
        // Attach completion/error observation immediately: createWriteStream can
        // emit asynchronously before the first backpressure boundary.
        outputCompletion = settle(finished(output));
      }
      const source = createReadStream(sourceFile.path, { encoding: "utf8" });
      const lines = createInterface({ input: source, crlfDelay: Infinity });

      try {
        for await (const line of lines) {
          scanned += 1;
          const record = parseOutboxLine(line);
          const serializedLine = `${line}\n`;
          let dropKind: "already-pushed" | "method" | undefined;
          if (!record) {
            keptUnparseable += 1;
          } else if (record.seq <= lastPushedSeq) {
            dropKind = "already-pushed";
            alreadyPushed += 1;
          } else if (dropMethods.has(record.method)) {
            dropKind = "method";
            byMethod[record.method] = (byMethod[record.method] ?? 0) + 1;
          }

          if (dropKind) {
            droppedTotal += 1;
            if (archiveInput) {
              const drain = writeChunk(archiveInput, serializedLine);
              if (drain) await drain;
            }
            if (dropKind === "method" && record) {
              const tombstone = triageTombstoneLine(record, now);
              tombstoned += 1;
              sourceKept += 1;
              sourceKeptBytes += Buffer.byteLength(tombstone);
              if (output) {
                const drain = writeChunk(output, tombstone);
                if (drain) await drain;
              }
            }
            continue;
          }

          kept += 1;
          sourceKept += 1;
          sourceKeptBytes += Buffer.byteLength(serializedLine);
          if (output) {
            const drain = writeChunk(output, serializedLine);
            if (drain) await drain;
          }
        }
        if (output && outputCompletion) {
          output.end();
          assertSettled(await outputCompletion);
          fsyncFile(stagedPath!);
        }
      } catch (error) {
        source.destroy();
        if (output && outputCompletion) {
          if (!output.destroyed) output.destroy();
          await outputCompletion;
        }
        throw error;
      } finally {
        lines.close();
      }

      bytesAfter += sourceKeptBytes;
      if (sourceFile.kind === "legacy") legacyProjectedBytesAfter = sourceKeptBytes;
      if (sourceFile.kind === "segment" && sourceKept === 0) emptySegments.add(sourceFile.segmentFile!);
      if (!apply) continue;

      const deleteEmptySegment = sourceFile.kind === "segment" && sourceKept === 0;
      if (deleteEmptySegment) {
        rmSync(stagedPath!, { force: true });
        stagedPaths.delete(stagedPath!);
      }
      replacements.push({
        targetPath: sourceFile.path,
        ...(!deleteEmptySegment ? { stagedPath } : {}),
        backupPath: `${sourceFile.path}.${transactionId}.triage.bak`,
        backedUp: false,
        installed: false
      });
    }

    if (archiveInput && archiveCompletion && archivePlan) {
      archiveInput.end();
      assertSettled(await archiveCompletion);
      // The archive is a complete, readable gzip on disk before any original
      // segment or the sequence sidecar is moved.
      fsyncFile(archivePlan.stagedPath);
    }

    if (apply) {
      const sidecar = readOutboxSeqSidecar(cacheDir);
      if (sidecar?.activeSegment && emptySegments.has(sidecar.activeSegment)) {
        const sidecarPath = join(cacheDir, "outbox.seq.json");
        const stagedPath = `${sidecarPath}.${transactionId}.triage.tmp`;
        createOwnedStageFile(stagedPath, stagedPaths);
        writeFileSync(stagedPath, JSON.stringify({
          schemaVersion: sidecar.schemaVersion,
          nextSeq: sidecar.nextSeq,
          ...(sidecar.committedSeq !== undefined ? { committedSeq: sidecar.committedSeq } : {})
        }));
        fsyncFile(stagedPath);
        replacements.push({
          targetPath: sidecarPath,
          stagedPath,
          backupPath: `${sidecarPath}.${transactionId}.triage.bak`,
          backedUp: false,
          installed: false
        });
      }
      commitStagedReplacementSet(replacements, archivePlan, stagedPaths);
      cleanupStagedPaths(stagedPaths);
    }
  } catch (error) {
    if (archiveInput && !archiveInput.destroyed) archiveInput.destroy();
    if (archiveCompletion) await archiveCompletion;
    cleanupStagedPaths(stagedPaths);
    if (archiveDirCreated) {
      try {
        rmdirSync(archiveDir);
      } catch {
        // Preserve a non-empty/pre-existing directory; only our staged file is removed.
      }
    }
    throw error;
  }

  const projectedSegmentCount = segmentFiles.length - emptySegments.size;
  const projectedBytesAfter = bytesAfter;
  const afterSegmentFiles = apply ? listSegmentFiles(segmentsDir) : undefined;
  const afterSegmentCount = afterSegmentFiles?.length ?? segmentFiles.length;
  const legacyExistsAfter = apply ? existsSync(legacyPath) : legacyExistsBefore;
  const legacyBytesAfter = apply && legacyExistsAfter ? statSync(legacyPath).size : legacyBytesBefore;
  if (apply) {
    bytesAfter = legacyBytesAfter + (afterSegmentFiles ?? []).reduce(
      (total, file) => total + statSync(join(segmentsDir, file)).size,
      0
    );
  } else {
    bytesAfter = bytesBefore;
  }
  const mode = apply ? "apply" : "dry-run";
  return {
    mode,
    cacheDir,
    lastPushedSeq,
    scanned,
    kept,
    keptUnparseable,
    dropped: { total: droppedTotal, alreadyPushed, tombstoned, byMethod },
    legacy: {
      existsBefore: legacyExistsBefore,
      existsAfter: legacyExistsAfter,
      bytesBefore: legacyBytesBefore,
      bytesAfter: apply ? legacyBytesAfter : legacyBytesBefore
    },
    segments: {
      before: segmentFiles.length,
      after: afterSegmentCount,
      deleted: apply ? emptySegments.size : 0,
      ...(!apply ? { plannedAfter: projectedSegmentCount, wouldDelete: emptySegments.size } : {})
    },
    bytes: {
      before: bytesBefore,
      after: bytesAfter,
      ...(!apply ? { projectedAfter: projectedBytesAfter } : {})
    },
    ...(archivePlan ? { archivePath: archivePlan.finalPath } : {}),
    elapsedMs: Math.max(0, Date.now() - startedAt),
    humanLines: [
      `Outbox triage ${mode}: scanned ${scanned}, kept ${kept}, dropped ${droppedTotal}.`,
      apply
        ? `Segments: ${segmentFiles.length} before, ${afterSegmentCount} after; ${emptySegments.size} deleted.`
        : `Segments: ${segmentFiles.length} unchanged; apply would keep ${projectedSegmentCount} and delete ${emptySegments.size}.`,
      ...(legacyExistsBefore
        ? [apply
            ? `Legacy outbox: ${legacyBytesBefore} bytes before, ${legacyBytesAfter} after.`
            : `Legacy outbox: ${legacyBytesBefore} bytes unchanged; apply would keep ${legacyProjectedBytesAfter}.`]
        : []),
      ...(tombstoned > 0 ? [`Replaced ${tombstoned} dropped pending record(s) with drainable sequence tombstones.`] : []),
      ...(keptUnparseable > 0 ? [`Kept ${keptUnparseable} unparseable line(s) verbatim.`] : []),
      ...(archivePlan ? [`Dropped-line archive: ${archivePlan.finalPath}`] : [])
    ]
  };
}

export async function handleSyncTriageCommand(input: SyncTriageCommandInput): Promise<SyncTriageResult> {
  const startedAt = Date.now();
  const now = input.now ?? new Date();
  const cwd = input.cwd ?? process.cwd();
  const cacheDir = typeof input.flags.cacheDir === "string"
    ? input.flags.cacheDir
    : resolveSeraiCacheDir(cwd);
  if (!cacheDir) {
    throw new Error("Could not resolve a Serai cache directory; pass --cacheDir <dir> explicitly.");
  }

  const apply = input.flags.apply === true;
  const archive = input.flags.noArchive !== true && input.flags.archive !== false;
  const home = typeof input.flags.homeDir === "string" ? input.flags.homeDir : homedir();
  const pidPath = daemonPidfilePath(home);
  const daemonRecord = readDaemonPidRecord(pidPath);
  if (apply && input.flags.force !== true && daemonRecord && isDaemonLive(pidPath, now)) {
    throw new Error(
      `Refusing to apply outbox triage while the sync daemon is live (pid ${daemonRecord.pid}). Stop the daemon first, or rerun with --force.`
    );
  }

  const transaction = () => runTriageTransaction({
    command: input,
    apply,
    archive,
    cacheDir,
    dropMethods: parseDropMethods(input.flags.dropMethods),
    now,
    startedAt
  });
  if (!apply) return transaction();

  // Match the sync tick's lock order (sync -> outbox). This blocks a drain from
  // reading half a rewrite, while withOutboxMutationLock uses the exact append
  // lock and invalidates cached active-segment descriptors before replacement.
  const outcome = await tryWithPathLockAsync(syncLockPath(cacheDir), async () => ({
    value: await withOutboxMutationLock(cacheDir, transaction)
  }));
  if (!outcome) {
    throw new Error(`Refusing to apply outbox triage while a sync cycle is active: ${syncLockPath(cacheDir)}`);
  }
  return outcome.value;
}

export async function handleRedriveDlqCommand(input: RedriveDlqCommandInput): Promise<RedriveDlqResult> {
  const now = input.now ?? new Date();
  const cwd = input.cwd ?? process.cwd();
  const cacheDir = typeof input.flags.cacheDir === "string"
    ? input.flags.cacheDir
    : resolveSeraiCacheDir(cwd);
  if (!cacheDir) {
    throw new Error("Could not resolve a Serai cache directory; pass --cacheDir <dir> explicitly.");
  }
  const method = typeof input.flags.method === "string" && input.flags.method.trim()
    ? input.flags.method.trim()
    : undefined;
  if (method && !isOutboxWriteMethod(method)) {
    throw new Error(`Unknown or non-replayable outbox method: ${method}`);
  }
  const errorKind = typeof input.flags.errorKind === "string" && input.flags.errorKind.trim()
    ? input.flags.errorKind.trim()
    : undefined;
  if (errorKind && !REDRIVABLE_ERROR_KINDS.has(errorKind)) {
    throw new Error(
      `Unknown DLQ errorKind: ${errorKind}. Expected one of ${[...REDRIVABLE_ERROR_KINDS].join(", ")}.`
    );
  }
  const errorContains = typeof input.flags.errorContains === "string" && input.flags.errorContains.length > 0
    ? input.flags.errorContains
    : undefined;
  if (errorContains !== undefined && errorContains.length < MIN_REDRIVE_ERROR_CONTAINS_LENGTH) {
    throw new Error(
      `--errorContains must be at least ${MIN_REDRIVE_ERROR_CONTAINS_LENGTH} characters `
      + `(got ${errorContains.length}): a shorter needle would select unrelated dead letters.`
    );
  }
  // A `permanent` letter the SERVER refused was never written anywhere, so the acked-seq guard
  // says nothing about it — but replaying "everything permanent" would churn genuinely poisoned
  // records forever. The opt-in therefore only unlocks ONE named refusal of ONE method.
  const requeueRefused = input.flags.requeueRefused === true;
  if (requeueRefused) {
    if (errorKind !== REFUSED_REDRIVE_ERROR_KIND) {
      throw new Error(
        `--requeueRefused requires --errorKind ${REFUSED_REDRIVE_ERROR_KIND}: `
        + "a refused letter is re-driven only for the refusal kind it was recorded under."
      );
    }
    if (!method) {
      throw new Error(
        "--requeueRefused requires --method <outboxMethod>: "
        + "a refused letter is re-driven only for one named write method."
      );
    }
    if (!(REFUSED_REDRIVE_METHOD_ALLOWLIST as readonly string[]).includes(method)) {
      throw new Error(
        `--requeueRefused does not accept --method ${method}. `
        + `Eligible methods: ${REFUSED_REDRIVE_METHOD_ALLOWLIST.join(", ")}. `
        + "A refused letter is re-driven only for a method whose payload carries its own natural "
        + "identity and whose durable write is idempotent on that key, so neither identity dedupe "
        + "nor a second delivery can turn into a duplicate row."
      );
    }
    if (!errorContains) {
      throw new Error(
        "--requeueRefused requires --errorContains <text>: "
        + "a refused letter is re-driven only for a named server refusal, never for every permanent failure."
      );
    }
  }
  // Terminal letters that will never be deliverable otherwise accumulate forever, and the only
  // remaining removal is the DLQ retention cap, which UNLINKS a whole generation and writes a loss
  // receipt. This is the named, bounded way out: still archive-only, never a delete.
  const archiveRetained = input.flags.archiveRetained === true;
  if (archiveRetained) {
    if (requeueRefused) {
      throw new Error(
        "--archiveRetained cannot be combined with --requeueRefused: "
        + "one invocation either recovers letters or clears them, never both."
      );
    }
    if (!method || !errorKind) {
      throw new Error(
        "--archiveRetained requires --method <outboxMethod> and --errorKind <kind>: "
        + "clearing dead letters is never a whole-DLQ sweep."
      );
    }
    // Symmetric with recovery: without a named error, `--method X --errorKind permanent` clears
    // every terminal letter of that method — which is exactly the cohort `--requeueRefused` would
    // have recovered, one flag away from the recovery command.
    if (!errorContains) {
      throw new Error(
        "--archiveRetained requires --errorContains <text>: "
        + "clearing dead letters is always for a named error, never for a whole method."
      );
    }
  }
  /** Opt-in to archiving letters that `--requeueRefused` could still deliver. Destroys the only copy. */
  const discardRecoverable = input.flags.discardRecoverable === true;
  const argv = input.argv ?? [];
  const limitProvided = argv.some((arg) => arg === "--limit" || arg.startsWith("--limit="));
  let limit: number | undefined;
  if (limitProvided) {
    const requested = Number(input.flags.limit);
    if (!Number.isInteger(requested) || requested < 1) {
      throw new Error("cache redrive-dlq --limit must be a positive integer.");
    }
    limit = requested;
  }
  const apply = input.flags.apply === true;
  const home = typeof input.flags.homeDir === "string" ? input.flags.homeDir : homedir();
  const pidPath = daemonPidfilePath(home);
  const daemonRecord = readDaemonPidRecord(pidPath);
  // `--force` stays legitimate for capacity spills — the daemon re-drives those itself. It is NOT
  // legitimate here: a drain that acks the freshly appended records between the append and the DLQ
  // rewrite puts the operator straight into crash window (b), where a re-run delivers twice.
  if (apply && requeueRefused && daemonRecord && isDaemonLive(pidPath, now)) {
    throw new Error(
      `Refusing to re-drive server-refused dead letters while the sync daemon is live (pid ${daemonRecord.pid}). `
      + "Stop the daemon first; --force does not override this. "
      + `If no daemon is actually running, inspect or remove its pidfile: ${pidPath}`
    );
  }
  if (apply && input.flags.force !== true && daemonRecord && isDaemonLive(pidPath, now)) {
    throw new Error(
      `Refusing to apply DLQ re-drive while the sync daemon is live (pid ${daemonRecord.pid}). Stop the daemon first, or rerun with --force.`
    );
  }

  const execute = async (): Promise<RedriveDlqResult> => {
    const scanned = await scanDlqLines(cacheDir, method, errorKind, errorContains);
    const selected = scanned.lines.filter((line) => line.selected && line.letter && line.identity);
    const newestByIdentity = new Map<string, ScannedDlqLine>();
    for (const line of selected) {
      const previous = newestByIdentity.get(line.identity!);
      const previousAt = previous ? Date.parse(previous.updatedAt!) : Number.NEGATIVE_INFINITY;
      const nextAt = Date.parse(line.updatedAt!);
      if (!previous || !Number.isFinite(previousAt) || !Number.isFinite(nextAt) || nextAt >= previousAt) {
        newestByIdentity.set(line.identity!, line);
      }
    }
    const deduped = selected.length - newestByIdentity.size;
    const state = readSyncState(cacheDir);
    const pendingIdentities = new Set(
      readOutboxRecords(cacheDir, state.lastPushedSeq).map(naturalOperationIdentity)
    );
    // `seq <= lastPushedSeq` normally means "the drain already acked this", so replaying it would
    // double-write. That inference does NOT hold for a capacity letter: it was evicted at the
    // outbox cap *instead of* being enqueued, so it never reached the push path at all, while the
    // high-water mark kept advancing on the records that did. Applying the acked-seq guard to a
    // cap-spill is a category error that makes it permanently unrecoverable — and cap-spills are
    // precisely what the crit tells the operator to re-drive. Identity dedup below (plus natural-key
    // upserts at the store) still protects against a genuine duplicate.
    //
    // The same category error applies to a letter the SERVER refused: `drainOutbox` advances the
    // mark past every permanent dead letter, so the mark only records that the record left the
    // queue, never that anything was written remotely. Once the refusal is fixed server-side an
    // exact replay is a dedupe-keyed no-op, so `--requeueRefused` lifts the guard — but only for
    // the one named refusal the operator passed, never for permanent failures at large.
    const candidates = [...newestByIdentity.values()]
      // Oldest sequence first: `--limit` must take the head of the backlog, and a replay must
      // reproduce the original order. Scan order breaks ties, so a well-formed DLQ is unchanged.
      .sort((left, right) => left.letter!.seq - right.letter!.seq || left.order - right.order);
    const superseded = candidates.filter((line) => pendingIdentities.has(line.identity!));
    const eligible = candidates.filter((line) => !pendingIdentities.has(line.identity!)
      && (line.letter!.errorKind === "capacity"
        || (requeueRefused && line.letter!.errorKind === REFUSED_REDRIVE_ERROR_KIND)
        || line.letter!.seq > state.lastPushedSeq));
    const survivors = limit === undefined ? eligible : eligible.slice(0, limit);
    const skipped = newestByIdentity.size - survivors.length;

    const capBytes = outboxCapBytes();
    const usedBytes = outboxUsedBytes(cacheDir);
    const headroomBytes = Math.max(0, capBytes - usedBytes);
    const survivorBytes = survivors.map((line) => projectedOutboxLineBytes(line.letter!.record, now));
    const projectedBytes = survivorBytes.reduce((total, bytes) => total + bytes, 0);
    const wouldExceedHeadroomBy = Math.max(0, projectedBytes - headroomBytes);
    // The largest oldest-first prefix that fits, so both the dry-run warning and the apply refusal
    // can name an actionable `--limit` instead of only reporting that the plan is too big.
    let headroomFits = 0;
    let headroomRunning = 0;
    for (const bytes of survivorBytes) {
      if (headroomRunning + bytes > headroomBytes) break;
      headroomRunning += bytes;
      headroomFits += 1;
    }
    const matchedErrorTexts = errorContains ? summariseMatchedErrorTexts(selected) : undefined;

    // Everything a FURTHER invocation could still deliver under these filters. `--archiveRetained`
    // must never bury any of it silently. Two disjoint sources:
    //   1. letters this run found eligible and only `--limit` held back — capacity spills and
    //      permanent letters above the high-water mark, which an ordinary re-drive delivers. Gating
    //      this on the `--requeueRefused` allowlist reported `recoverableLetters: 0` while archiving
    //      four of five cap-spills (reviewer probe P6);
    //   2. letters below the mark that `--requeueRefused` would lift — the refused cohort, which is
    //      not `eligible` in this mode at all.
    const recoverableIdentities = new Set<string>();
    if (archiveRetained) {
      for (const line of eligible.slice(survivors.length)) recoverableIdentities.add(line.identity!);
      if (
        method !== undefined
        && (REFUSED_REDRIVE_METHOD_ALLOWLIST as readonly string[]).includes(method)
        && errorKind === REFUSED_REDRIVE_ERROR_KIND
      ) {
        for (const line of candidates) {
          if (!pendingIdentities.has(line.identity!)) recoverableIdentities.add(line.identity!);
        }
      }
    }
    const recoverableLetters = selected.filter((line) => recoverableIdentities.has(line.identity!)).length;
    const refusedCohortRecoverable = method !== undefined
      && (REFUSED_REDRIVE_METHOD_ALLOWLIST as readonly string[]).includes(method)
      && errorKind === REFUSED_REDRIVE_ERROR_KIND;
    const recoverableRemedy = refusedCohortRecoverable
      ? `Recover them first with --requeueRefused --errorKind ${REFUSED_REDRIVE_ERROR_KIND} --method ${method} `
        + `--errorContains '${errorContains}'`
      : "Deliver them first by re-running this command without --archiveRetained and without --limit";
    if (archiveRetained && apply && recoverableLetters > 0 && !discardRecoverable) {
      throw new Error(
        `Refusing to archive ${recoverableLetters} RECOVERABLE letter(s): a further re-drive would still deliver them. `
        + `${recoverableRemedy}, or pass --discardRecoverable to destroy the only copy on purpose.`
      );
    }

    // A line leaves the live DLQ only when its work is genuinely resolved: re-queued now, an
    // older duplicate of a letter re-queued now, or superseded by a pending record of the same
    // identity. Anything skipped for any other reason — below the mark, over `--limit` — stays.
    const consumedIdentities = new Set([
      ...survivors.map((line) => line.identity!),
      ...superseded.map((line) => line.identity!)
    ]);
    const survivorIdentities = new Set(survivors.map((line) => line.identity!));
    const supersededIdentities = new Set(superseded.map((line) => line.identity!));
    const consumedLines = selected.filter((line) => consumedIdentities.has(line.identity!));
    const resolvedOrders = new Set(consumedLines.map((line) => line.order));
    // `--archiveRetained` sweeps the rest of the SELECTED lines into the same archive. Unselected
    // lines — malformed, or outside the method/kind/text filters — are never touched.
    const retainedLines = selected.filter((line) => !resolvedOrders.has(line.order));
    const archivedRetainedLines = archiveRetained ? retainedLines : [];
    const consumedOrders = new Set([
      ...resolvedOrders,
      ...archivedRetainedLines.map((line) => line.order)
    ]);
    const consumedGenerations = new Set(
      [...consumedLines, ...archivedRetainedLines].map((line) => line.sourcePath)
    ).size;
    const retainable = selected.length - consumedOrders.size;
    // Letter-unit counters. `requeued`/`skipped` count IDENTITIES (one per deduped natural key),
    // which does not add up against the line-unit counters; these two let the operator reconcile
    // in letters: archived === requeuedLetters + supersededLetters (+ archivedRetained).
    const requeuedLetters = consumedLines.filter((line) => survivorIdentities.has(line.identity!)).length;
    const supersededLetters = consumedLines.filter((line) => supersededIdentities.has(line.identity!)).length;

    if (requeueRefused && apply && projectedBytes > headroomBytes) {
      // Re-queuing past the cap makes `appendOutboxRecord` spill the oldest closed segments back
      // into the DLQ as `capacity` letters — the recovery would manufacture the very failure it
      // is undoing. Refuse before writing anything and name a batch size that fits.
      const fits = headroomFits;
      throw new Error(
        `Refusing to re-queue ${survivors.length} refused letter(s): ${projectedBytes} byte(s) needed `
        + `but only ${headroomBytes} byte(s) of outbox headroom (cap ${capBytes}, used ${usedBytes}). `
        + "Re-queuing past the cap would spill these records straight back to the DLQ. "
        + (fits > 0
          ? `Re-run with --limit ${fits} or fewer.`
          : "Drain the outbox before re-driving; not one letter fits.")
      );
    }

    let archived = 0;
    let archivedGenerations = 0;
    let snapshots: PreRedriveSnapshot[] = [];
    if (apply) {
      // Order is deliberate and must not be inverted: append to the outbox FIRST, rewrite the DLQ
      // second. A crash between the two leaves records queued with the letters still on disk —
      // recoverable. The reverse would delete the only copy before it was queued — not recoverable.
      // Re-running the identical command BEFORE any drain is the correct recovery: the
      // pending-identity guard sees the queued records and archives the letters as superseded
      // (`requeued: 0` with `archived: N`). Re-running AFTER a drain queues them a second time,
      // which is why REFUSED_REDRIVE_METHOD_ALLOWLIST and the non-overridable live-daemon refusal
      // exist — the second delivery must be a server-side no-op.
      const rewrittenPaths = [...new Set(
        scanned.lines.filter((line) => consumedOrders.has(line.order)).map((line) => line.sourcePath)
      )];
      // Clear crash leftovers before snapshotting, so they cannot occupy a keep-3 slot.
      sweepRedriveStagingFiles(rewrittenPaths);
      // Snapshot before the FIRST mutation of the run, so any later failure is reversible.
      snapshots = snapshotDlqGenerations(rewrittenPaths, now);
      try {
        for (const line of survivors) {
          appendOutboxRecord(cacheDir, line.letter!.record.method as OutboxWriteMethod, line.letter!.record.args);
        }
        input.afterRequeue?.();
        const outcome = archiveConsumedDlqLines(scanned.lines, consumedOrders, now, input.afterRewriteStep);
        archived = outcome.archived;
        archivedGenerations = outcome.generations;
      } catch (error) {
        // Put every generation back exactly as it was found, attempting ALL of them. The queued
        // outbox records stay: they are the documented consistent remainder, settled by re-running
        // before the next drain. Snapshots of a failed run are deliberately left unmarked, so no
        // later run can prune the operator's manual rollback copy.
        const outcome = restoreDlqGenerations(snapshots);
        if (outcome.failed.length > 0) throw new RedriveRollbackError(error, snapshots, outcome);
        const failure = error instanceof Error ? error : new Error(String(error));
        // `--json` callers still need a machine-readable pointer at the rollback files.
        Object.defineProperty(failure, "snapshots", {
          value: snapshots.map((entry) => entry.snapshotPath),
          enumerable: true,
          configurable: true
        });
        throw failure;
      }
      markDlqSnapshotsSucceeded(snapshots, now);
      pruneDlqSnapshots(rewrittenPaths);
    }
    const retained = apply ? retainable : 0;
    const mode = apply ? "apply" : "dry-run";
    return {
      mode,
      cacheDir,
      ...(method ? { method } : {}),
      ...(errorKind ? { errorKind } : {}),
      ...(errorContains ? { errorContains } : {}),
      ...(requeueRefused ? { requeueRefused: true as const } : {}),
      ...(limit !== undefined ? { limit } : {}),
      scanned: scanned.scanned,
      malformed: scanned.malformed,
      filteredOut: scanned.filteredOut,
      deduped,
      ...(errorContains ? { eligibleByErrorText: selected.length } : {}),
      ...(matchedErrorTexts ? { matchedErrorTexts } : {}),
      requeued: survivors.length,
      skipped,
      requeuedLetters,
      supersededLetters,
      archived,
      archivedRetained: apply ? archivedRetainedLines.length : 0,
      ...(archiveRetained ? { recoverableLetters } : {}),
      ...(archiveRetained && apply ? { archivedRecoverableLetters: recoverableLetters } : {}),
      retained,
      archivedGenerations,
      ...(apply && snapshots.length > 0 ? { snapshots: snapshots.map((entry) => entry.snapshotPath) } : {}),
      ...(!apply
        ? {
            wouldRequeue: survivors.length,
            wouldArchive: consumedOrders.size,
            wouldArchiveGenerations: consumedGenerations,
            wouldArchiveRetained: archivedRetainedLines.length,
            wouldRetain: retainable
          }
        : {}),
      outbox: { capBytes, usedBytes, headroomBytes, projectedBytes, wouldExceedHeadroomBy },
      humanLines: [
        apply
          ? `DLQ re-drive apply: scanned ${scanned.scanned} letter(s), deduped ${deduped}, requeued ${survivors.length} identity(ies), skipped ${skipped}, archived ${archived} letter(s), retained ${retained}.`
          : `DLQ re-drive dry-run: scanned ${scanned.scanned} letter(s), deduped ${deduped}, skipped ${skipped} identity(ies) — nothing was changed.`,
        ...(!apply
          ? [
              `Would re-queue ${survivors.length} record(s) with fresh outbox sequences.`,
              `Would archive ${resolvedOrders.size} consumed line(s) from ${consumedGenerations} DLQ generation(s).`,
              ...(archiveRetained
                ? [`Would archive ${archivedRetainedLines.length} retained line(s) as undeliverable (--archiveRetained).`]
                : []),
              `Would retain ${retainable} selected line(s) in the live DLQ.`
            ]
          : []),
        ...(apply && archivedRetainedLines.length > 0
          ? [`Cleared ${archivedRetainedLines.length} undeliverable line(s) to the archive (--archiveRetained).`]
          : []),
        ...(archiveRetained && recoverableLetters > 0
          ? [
              `! ${recoverableLetters} of the selected letter(s) are RECOVERABLE: a further re-drive would still deliver them.`
              + (apply
                ? " They were destroyed on purpose (--discardRecoverable)."
                : ` ${recoverableRemedy}, or pass --discardRecoverable to destroy the only copy.`)
            ]
          : []),
        ...(errorContains
          ? [
              `Matched ${selected.length} letter(s) whose recorded error contains "${errorContains}", across ${matchedErrorTexts!.length} distinct error text(s):`,
              ...matchedErrorTexts!.slice(0, MATCHED_ERROR_TEXT_LIMIT)
                .map((entry) => `  ${entry.letters}x ${entry.error}`),
              ...(matchedErrorTexts!.length > MATCHED_ERROR_TEXT_LIMIT
                ? [`  … and ${matchedErrorTexts!.length - MATCHED_ERROR_TEXT_LIMIT} more distinct text(s).`]
                : [])
            ]
          : []),
        ...(limit !== undefined
          ? [`Batch ceiling: ${limit} record(s) per invocation, oldest sequence first.`]
          : []),
        `Outbox headroom: ${headroomBytes} byte(s) free of a ${capBytes}-byte cap (${usedBytes} used); this re-drive adds ${projectedBytes} byte(s).`,
        ...(wouldExceedHeadroomBy > 0
          ? [
              `! Outbox headroom shortfall: this re-drive needs ${wouldExceedHeadroomBy} more byte(s) than the cap allows; `
              + (headroomFits > 0
                ? `re-run with --limit ${headroomFits} or fewer.`
                : "drain the outbox first; not one letter fits.")
            ]
          : []),
        ...(scanned.malformed > 0 ? [`Left ${scanned.malformed} malformed or non-replayable line(s) in the DLQ.`] : []),
        ...(scanned.filteredOut > 0 ? [`Left ${scanned.filteredOut} line(s) outside the method filter in the DLQ.`] : [])
      ]
    };
  };

  if (!apply) return execute();
  const outcome = await tryWithPathLockAsync(syncLockPath(cacheDir), async () => ({ value: await execute() }));
  if (!outcome) {
    throw new Error(`Refusing to apply DLQ re-drive while a sync cycle is active: ${syncLockPath(cacheDir)}`);
  }
  return outcome.value;
}
