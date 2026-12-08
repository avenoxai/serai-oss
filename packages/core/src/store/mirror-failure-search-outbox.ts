import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentSurface } from "../types.js";
import { withPathLock } from "./file-lock.js";
import { writeDurableAtomicMirrorFile } from "./mirror-closeout-evidence.js";
import { isPermanentOutboxError, isRecord, outboxErrorMessage, outboxNeedsLeadingNewline } from "./mirror-outbox-primitives.js";

// The failure-search mini-outbox, split out of store/mirror.ts (A-STORE-4): its own JSONL file,
// seq sidecar, dead-letter file and drain. Queued failure signatures wait here until the sync
// daemon searches them. Bodies and constants moved verbatim; store/mirror.ts re-exports the
// public functions and types, so `@serai/core/hook` and every other importer keep their paths.

const FAILURE_SEARCH_OUTBOX_FILE = "failure-search.outbox.jsonl";
const FAILURE_SEARCH_OUTBOX_SEQ_FILE = "failure-search.outbox.seq.json";
const FAILURE_SEARCH_OUTBOX_DLQ_FILE = "failure-search.dlq.jsonl";
const FAILURE_SEARCH_OUTBOX_QUARANTINE_FILE = "failure-search.quarantine.jsonl";
const FAILURE_SEARCH_OUTBOX_SEQ_VERSION = 1;
const FAILURE_SEARCH_OUTBOX_RECORD_VERSION = 1;

// Mirror the main outbox's bound: after this many failed drain attempts a
// failure-search record is dead-lettered rather than poisoning the head forever.
const MAX_FAILURE_SEARCH_OUTBOX_ATTEMPTS = 5;
export const FAILURE_SEARCH_OUTBOX_QUARANTINE_MAX_BYTES = 64 * 1024;

export interface FailureSearchOutboxInput {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  surface: AgentSurface;
  toolName: string;
  task?: string;
  createdAt?: string;
}

export interface FailureSearchOutboxRecord extends FailureSearchOutboxInput {
  schemaVersion: number;
  seq: number;
  operationId: string;
  key: string;
  /** Failed drain attempts so far; bounded by MAX_FAILURE_SEARCH_OUTBOX_ATTEMPTS before dead-lettering. */
  attempts?: number;
}

export interface FailureSearchOutboxDeadLetterRecord {
  schemaVersion: number;
  failedAt: string;
  seq: number;
  operationId: string;
  key: string;
  toolName: string;
  errorKind: "permanent" | "attempts-exhausted";
  attempts: number;
  error: string;
  record: FailureSearchOutboxRecord;
}

export interface DrainFailureSearchOutboxResult {
  searched: number;
  merged: number;
  deferred: boolean;
  errors: Array<{ seq: number; toolName: string; error: string }>;
}

export interface FailureSearchOutboxDeadLetterSummary {
  count: number;
  byErrorKind: Partial<Record<FailureSearchOutboxDeadLetterRecord["errorKind"], number>>;
  malformed: number;
  unreadable: boolean;
}

export interface FailureSearchOutboxQuarantineSummary {
  count: number;
  unreadable: boolean;
}

function parseFailureSearchOutboxLine(line: string): FailureSearchOutboxRecord | undefined {
  try {
    const parsed = JSON.parse(line) as FailureSearchOutboxRecord;
    return typeof parsed?.seq === "number" &&
      typeof parsed?.workspaceId === "string" &&
      typeof parsed?.actorId === "string" &&
      typeof parsed?.toolName === "string"
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function failureSearchOutboxSeqPath(dir: string): string {
  return join(dir, FAILURE_SEARCH_OUTBOX_SEQ_FILE);
}

function readFailureSearchOutboxSeqState(dir: string): { schemaVersion: number; nextSeq: number } | undefined {
  const path = failureSearchOutboxSeqPath(dir);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<{ schemaVersion: number; nextSeq: number }>;
    if (parsed.schemaVersion !== FAILURE_SEARCH_OUTBOX_SEQ_VERSION) return undefined;
    if (!Number.isSafeInteger(parsed.nextSeq) || parsed.nextSeq! < 1) return undefined;
    return { schemaVersion: FAILURE_SEARCH_OUTBOX_SEQ_VERSION, nextSeq: parsed.nextSeq! };
  } catch {
    return undefined;
  }
}

function writeFailureSearchOutboxSeqState(dir: string, state: { nextSeq: number }): void {
  // Durable for the reason the reservation comment in appendFailureSearchOutboxRecord gives: this
  // sidecar is the ONLY thing that stops the sequence from being reissued. A lost write falls back
  // to recoverFailureSearchOutboxSeq, which scans the body — and compactFailureSearchOutbox has
  // already drained the body, so the scan returns 1 and a sequence that was already handed out goes
  // out a second time. `writeDurableAtomicMirrorFile` is the sibling writer that already stages on
  // <pid>.<uuid>.tmp, opens wx, and flushes before the rename; `force` because the durability of the
  // CURRENT bytes is the point, not the difference.
  writeDurableAtomicMirrorFile(
    dir,
    FAILURE_SEARCH_OUTBOX_SEQ_FILE,
    JSON.stringify({ schemaVersion: FAILURE_SEARCH_OUTBOX_SEQ_VERSION, nextSeq: state.nextSeq }),
    { force: true }
  );
}

// Cold-path fallback when the sidecar is missing (legacy file written before the
// sidecar, or a torn sidecar write): scan the body once to recover the high-water seq.
function recoverFailureSearchOutboxSeq(path: string): number {
  if (!existsSync(path)) return 1;
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const last = parseFailureSearchOutboxLine(lines[index]!);
    if (last) return last.seq + 1;
  }
  return 1;
}

export function appendFailureSearchOutboxRecord(dir: string, input: FailureSearchOutboxInput): FailureSearchOutboxRecord {
  const path = join(dir, FAILURE_SEARCH_OUTBOX_FILE);
  return withPathLock(path, () => {
    mkdirSync(dir, { recursive: true });
    // O(1) hot path: the seq comes from the sidecar, not a full re-scan of the
    // unbounded outbox body. Only a missing sidecar pays the one-time recovery scan.
    const seq = readFailureSearchOutboxSeqState(dir)?.nextSeq ?? recoverFailureSearchOutboxSeq(path);
    const operationId = randomUUID();
    const record: FailureSearchOutboxRecord = {
      schemaVersion: FAILURE_SEARCH_OUTBOX_RECORD_VERSION,
      seq,
      operationId,
      key: operationId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      toolName: input.toolName,
      task: input.task,
      createdAt: input.createdAt ?? new Date().toISOString()
    };
    // Reserve the sequence before publishing the record. If the process stops
    // between these writes, a gap is harmless; publishing first can leave the
    // sidecar stale, let a concurrent append reuse `seq`, and let compaction
    // discard that append as though it belonged to the drain's earlier snapshot.
    writeFailureSearchOutboxSeqState(dir, { nextSeq: seq + 1 });
    appendFileSync(path, `${outboxNeedsLeadingNewline(path) ? "\n" : ""}${JSON.stringify(record)}\n`);
    return record;
  });
}

export function readFailureSearchOutboxRecords(dir: string): FailureSearchOutboxRecord[] {
  const path = join(dir, FAILURE_SEARCH_OUTBOX_FILE);
  if (!existsSync(path)) return [];
  const records: FailureSearchOutboxRecord[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    const record = parseFailureSearchOutboxLine(line);
    if (record) records.push(record);
  }
  return records;
}

// Drop records up to and including `throughSeq` (drained, dead-lettered, or
// otherwise advanced past) and persist any bumped attempt counts back onto the
// records that survive, so a retry budget carries across ticks.
function compactFailureSearchOutbox(dir: string, throughSeq: number, attemptUpdates?: Map<number, number>): void {
  const path = join(dir, FAILURE_SEARCH_OUTBOX_FILE);
  if (!existsSync(path)) return;
  withPathLock(path, () => {
    const remaining: string[] = [];
    const unclassifiable: string[] = [];
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line) continue;
      const record = parseFailureSearchOutboxLine(line);
      // An unparseable line may be a torn or otherwise recoverable pending write. Compaction may
      // discard acknowledged records, but it must retain evidence it cannot classify.
      if (!record) {
        unclassifiable.push(line);
        continue;
      }
      if (record.seq <= throughSeq) continue;
      const attempts = attemptUpdates?.get(record.seq);
      remaining.push(JSON.stringify(attempts === undefined ? record : { ...record, attempts }));
    }
    // Nothing acknowledged, no attempt to persist and nothing to quarantine: the file is already
    // what it would be rewritten to, so a quiet tick costs a read and no write.
    if (throughSeq <= 0 && (attemptUpdates?.size ?? 0) === 0 && unclassifiable.length === 0) return;
    if (!appendFailureSearchOutboxQuarantine(dir, unclassifiable)) remaining.push(...unclassifiable);
    writeFileSync(path, remaining.length ? `${remaining.join("\n")}\n` : "");
  });
}

function appendFailureSearchOutboxQuarantine(dir: string, lines: readonly string[]): boolean {
  if (lines.length === 0) return true;
  const path = join(dir, FAILURE_SEARCH_OUTBOX_QUARANTINE_FILE);
  let candidates: string[] = [];
  try {
    if (existsSync(path)) candidates = readFileSync(path, "utf8").split("\n").filter(Boolean);
  } catch {
    // A quarantine that cannot be read is surfaced by its summary. Do not overwrite it.
    return false;
  }
  candidates.push(...lines);
  const retained: string[] = [];
  let bytes = 0;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const line = candidates[index]!;
    const lineBytes = Buffer.byteLength(line) + 1;
    if (lineBytes > FAILURE_SEARCH_OUTBOX_QUARANTINE_MAX_BYTES) continue;
    if (bytes + lineBytes > FAILURE_SEARCH_OUTBOX_QUARANTINE_MAX_BYTES) break;
    retained.unshift(line);
    bytes += lineBytes;
  }
  writeDurableAtomicMirrorFile(dir, FAILURE_SEARCH_OUTBOX_QUARANTINE_FILE, retained.length ? `${retained.join("\n")}\n` : "", { force: true });
  return true;
}

function appendFailureSearchOutboxDeadLetter(
  dir: string,
  record: FailureSearchOutboxRecord,
  errorKind: FailureSearchOutboxDeadLetterRecord["errorKind"],
  attempts: number,
  error: unknown
): FailureSearchOutboxDeadLetterRecord {
  const path = join(dir, FAILURE_SEARCH_OUTBOX_DLQ_FILE);
  mkdirSync(dir, { recursive: true });
  const letter: FailureSearchOutboxDeadLetterRecord = {
    schemaVersion: FAILURE_SEARCH_OUTBOX_RECORD_VERSION,
    failedAt: new Date().toISOString(),
    seq: record.seq,
    operationId: record.operationId,
    key: record.key,
    toolName: record.toolName,
    errorKind,
    attempts,
    error: outboxErrorMessage(error),
    record
  };
  appendFileSync(path, `${JSON.stringify(letter)}\n`);
  return letter;
}

export function readFailureSearchOutboxDeadLetters(dir: string): FailureSearchOutboxDeadLetterRecord[] {
  const path = join(dir, FAILURE_SEARCH_OUTBOX_DLQ_FILE);
  if (!existsSync(path)) return [];
  const records: FailureSearchOutboxDeadLetterRecord[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as FailureSearchOutboxDeadLetterRecord;
      if (typeof parsed?.seq === "number" && typeof parsed?.toolName === "string") records.push(parsed);
    } catch {
      // Skip a torn DLQ line rather than failing the whole read.
    }
  }
  return records;
}

export function summarizeFailureSearchOutboxDeadLetters(dir: string): FailureSearchOutboxDeadLetterSummary {
  const path = join(dir, FAILURE_SEARCH_OUTBOX_DLQ_FILE);
  if (!existsSync(path)) return { count: 0, byErrorKind: {}, malformed: 0, unreadable: false };
  const summary: FailureSearchOutboxDeadLetterSummary = { count: 0, byErrorKind: {}, malformed: 0, unreadable: false };
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as Partial<FailureSearchOutboxDeadLetterRecord>;
        if (typeof parsed.seq !== "number" || (parsed.errorKind !== "permanent" && parsed.errorKind !== "attempts-exhausted")) {
          summary.malformed += 1;
          continue;
        }
        summary.count += 1;
        summary.byErrorKind[parsed.errorKind] = (summary.byErrorKind[parsed.errorKind] ?? 0) + 1;
      } catch {
        summary.malformed += 1;
      }
    }
  } catch {
    summary.unreadable = true;
  }
  return summary;
}

export function summarizeFailureSearchOutboxQuarantine(dir: string): FailureSearchOutboxQuarantineSummary {
  const path = join(dir, FAILURE_SEARCH_OUTBOX_QUARANTINE_FILE);
  if (!existsSync(path)) return { count: 0, unreadable: false };
  try {
    return { count: readFileSync(path, "utf8").split("\n").filter(Boolean).length, unreadable: false };
  } catch {
    return { count: 0, unreadable: true };
  }
}

// A failure-search drain error is permanent when it is an explicit PermanentOutboxError
// (reusing the main outbox's classifier), a normalized Mem0ProviderError whose REASON cannot
// change on a retry (a refused credential: HTTP 401/403; refused filters), or a known-permanent
// HTTP status from an unnormalized search host.
//
// The reason decides, not `retryable`: that flag is the write-replay policy and is also false
// for a timeout or a 5xx whose delivery is unknown, which is how the CLI search host reports
// every failure. Reading it here would dead-letter a search on the first network blip. Rate
// limits, quota, timeouts, 5xx and malformed bodies stay transient and spend the attempt budget.
// Matched by name so this passive store module does not import the provider host.
const PERMANENT_MEM0_SEARCH_REASONS: ReadonlySet<unknown> = new Set(["missing-credential", "invalid-filters"]);

function isPermanentFailureSearchError(error: unknown): boolean {
  if (isPermanentOutboxError(error)) return true;
  if (isRecord(error) && error.name === "Mem0ProviderError") return PERMANENT_MEM0_SEARCH_REASONS.has(error.reason);
  return /\bHTTP\s+(?:401|403|404)\b/.test(outboxErrorMessage(error));
}

export async function drainFailureSearchOutbox(
  dir: string,
  search: (record: FailureSearchOutboxRecord) => Promise<{ merged?: number } | void>
): Promise<DrainFailureSearchOutboxResult> {
  const records = readFailureSearchOutboxRecords(dir).sort((a, b) => a.seq - b.seq);
  const result: DrainFailureSearchOutboxResult = { searched: 0, merged: 0, deferred: false, errors: [] };
  let ackedThrough = 0;
  // Persist bumped attempt counts back onto records that survive this tick so the
  // retry budget carries across drains (a single in-process counter would reset).
  const attemptUpdates = new Map<number, number>();
  for (const record of records) {
    try {
      const outcome = await search(record);
      result.searched += 1;
      result.merged += outcome?.merged ?? 0;
      ackedThrough = record.seq;
    } catch (error) {
      result.errors.push({ seq: record.seq, toolName: record.toolName, error: outboxErrorMessage(error) });
      const attempts = (record.attempts ?? 0) + 1;
      const permanent = isPermanentFailureSearchError(error);
      if (permanent || attempts >= MAX_FAILURE_SEARCH_OUTBOX_ATTEMPTS) {
        // Poison pill: dead-letter it and advance past so later records still drain
        // instead of stalling at the head forever.
        appendFailureSearchOutboxDeadLetter(
          dir,
          record,
          permanent ? "permanent" : "attempts-exhausted",
          attempts,
          error
        );
        attemptUpdates.delete(record.seq);
        ackedThrough = record.seq;
        continue;
      }
      // Transient: record the bumped attempt and defer the unACKed suffix.
      attemptUpdates.set(record.seq, attempts);
      result.deferred = true;
      break;
    }
  }
  // Compact on every tick so unclassifiable lines cannot live forever even when no valid record
  // was available to advance the high-water mark.
  compactFailureSearchOutbox(dir, ackedThrough, attemptUpdates);
  return result;
}
