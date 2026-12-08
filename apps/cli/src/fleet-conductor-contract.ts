import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import {
  replayConductorJournal,
  rankAttentionItems,
  type ConductorAttentionItem,
  type ConductorHaltDisposition,
  type ConductorJournalEntry,
  type ConductorJournalReplay,
  type ConductorState,
  type AgentSurface,
  encodeConductorJournalEntry
} from "@serai/core";
import { assertSurface } from "./cli-validators.js";
import { writeFileDurably } from "./durable-file.js";

// ---------------------------------------------------------------------------
// Fleet-conductor host contract (ADR codex-fleet-conductor.v2 P0).
//
// The shared seam between the conductor daemon (fleet-conductor.ts) and the
// operator verbs (fleet run/attend/resume/halt): per-group file layout, the
// control-file codec, journal fs primitives, and the attention snapshot the
// `attend` verb blocks on. Everything here is local supervision state under
// the fleet's cache dir — same doctrine as the manifest: git-ignored,
// disposable, reconstructable in principle from hub rows + process metadata.
// Pure state semantics (reducer, replay) live in @serai/core; this file owns
// only host IO shapes so the daemon and the verbs never import each other.
// ---------------------------------------------------------------------------

export interface ConductorGroupPaths {
  dir: string;
  manifestPath: string;
  journalPath: string;
  controlPath: string;
  pidPath: string;
  cleanupPidPath: string;
  programRunPath: string;
}

/** File layout beside the fleet manifest: `.serai/cache/fleets/<group>/`. */
export function conductorPathsForGroup(input: { cacheDir?: string; fanOutGroupId: string }): ConductorGroupPaths {
  const cacheDir = input.cacheDir ? resolve(input.cacheDir) : resolve(".serai", "cache");
  const group = input.fanOutGroupId.trim();
  if (group.length === 0) throw new Error("Conductor paths require a fanOutGroupId.");
  const dir = join(cacheDir, "fleets", group);
  return {
    dir,
    manifestPath: join(dir, "manifest.json"),
    journalPath: join(dir, "conductor.journal.jsonl"),
    controlPath: join(dir, "conductor.control.json"),
    pidPath: join(dir, "conductor.pid"),
    cleanupPidPath: join(dir, "conductor.cleanup.pid"),
    programRunPath: join(dir, "conductor.program.json")
  };
}

/**
 * Same layout derived from wherever the manifest actually lives (fleet launch
 * accepts custom --manifest paths): conductor artifacts always sit BESIDE the
 * manifest so one directory holds the whole group's supervision state.
 */
export function conductorPathsForManifest(manifestPath: string): ConductorGroupPaths {
  const absolute = resolve(manifestPath);
  const dir = dirname(absolute);
  return {
    dir,
    manifestPath: absolute,
    journalPath: join(dir, "conductor.journal.jsonl"),
    controlPath: join(dir, "conductor.control.json"),
    pidPath: join(dir, "conductor.pid"),
    cleanupPidPath: join(dir, "conductor.cleanup.pid"),
    programRunPath: join(dir, "conductor.program.json")
  };
}

/**
 * The detached daemon's log, beside the manifest like every other conductor artifact. Built with
 * the path module rather than by gluing `/` onto the directory: on Windows the directory is a
 * native path, and a glued name came back as `C:\\...\\fleet/conductor.log`.
 */
export function conductorLogPath(dir: string, pathApi: Pick<typeof import("node:path"), "join"> = { join }): string {
  return pathApi.join(dir, "conductor.log");
}

// --- program run artifact ---------------------------------------------------
// Program-mode daemon config lives beside the manifest so `fleet resume` only
// needs the manifest path. Reads are intentionally lenient, like the control
// file: a malformed artifact fails later at the daemon boundary with context.

export interface ConductorProgramRun {
  programPath: string;
  argsJson?: string;
  baseCommit: string;
  repoRoot: string;
  defaultModel?: string;
  defaultTier?: string;
  fleetDir?: string;
  spawnTemplate?: string;
  category?: string;
  assignedActor?: string;
}

const FULL_COMMIT_SHA = /^[a-f0-9]{40}$/i;

/**
 * Record how a program-mode fleet was launched. A resumed conductor has no other source for the
 * program path, its arguments or the base commit, and refuses to resume without them, so the
 * record is flushed before it is published: it is absent or whole, never present but cut short.
 */
export function writeConductorProgramRun(path: string, run: ConductorProgramRun): void {
  if (!FULL_COMMIT_SHA.test(run.baseCommit)) {
    throw new Error("conductor program baseCommit must be a full commit SHA");
  }
  writeFileDurably(path, `${JSON.stringify(run, null, 2)}\n`);
}

export function readConductorProgramRun(path: string): ConductorProgramRun | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.programPath !== "string" ||
    typeof record.baseCommit !== "string" ||
    !FULL_COMMIT_SHA.test(record.baseCommit) ||
    typeof record.repoRoot !== "string"
  ) {
    return undefined;
  }
  const optionalString = (key: string): string | undefined => {
    const value = record[key];
    return typeof value === "string" ? value : undefined;
  };
  return {
    programPath: record.programPath,
    baseCommit: record.baseCommit,
    repoRoot: record.repoRoot,
    ...(optionalString("argsJson") !== undefined ? { argsJson: optionalString("argsJson") } : {}),
    ...(optionalString("defaultModel") !== undefined ? { defaultModel: optionalString("defaultModel") } : {}),
    ...(optionalString("defaultTier") !== undefined ? { defaultTier: optionalString("defaultTier") } : {}),
    ...(optionalString("fleetDir") !== undefined ? { fleetDir: optionalString("fleetDir") } : {}),
    ...(optionalString("spawnTemplate") !== undefined ? { spawnTemplate: optionalString("spawnTemplate") } : {}),
    ...(optionalString("category") !== undefined ? { category: optionalString("category") } : {}),
    ...(optionalString("assignedActor") !== undefined ? { assignedActor: optionalString("assignedActor") } : {})
  };
}

// --- control file ------------------------------------------------------------
// The one-way operator→daemon channel: `fleet halt` writes it, the daemon polls
// it each cycle. Atomic write (temp + rename) so the daemon never reads a torn
// document; absent file means "no control requests".

export interface ConductorControlConsumer {
  pid: number;
  startedAt: string;
  generation?: number;
}

export interface ConductorControlHalt {
  reason: string;
  requestedAt: string;
  consumedAt?: string;
  consumedBy?: ConductorControlConsumer;
  disposition?: ConductorHaltDisposition;
}

export interface ConductorControl {
  /** Absent on v1 documents in the wild; readers normalize those to v2. */
  v?: 2;
  halt?: ConductorControlHalt;
}

export interface ConductorHaltConsumptionStamp {
  requestedAt: string;
  consumedAt: string;
  consumedBy: ConductorControlConsumer;
  disposition: ConductorHaltDisposition;
}

export type StampHaltConsumedResult = "consumed" | "already-consumed" | "request-changed" | "absent";

function readControlConsumer(value: unknown): ConductorControlConsumer | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (!Number.isSafeInteger(record.pid) || (record.pid as number) <= 0 || typeof record.startedAt !== "string") {
    return undefined;
  }
  return {
    pid: record.pid as number,
    startedAt: record.startedAt,
    ...(typeof record.generation === "number" && Number.isSafeInteger(record.generation) && record.generation > 0
      ? { generation: record.generation }
      : {})
  };
}

function readHaltDisposition(value: unknown): ConductorHaltDisposition | undefined {
  return value === "obeyed" || value === "ignored:predates-generation" || value === "ignored:unparseable"
    ? value
    : undefined;
}

export function readConductorControl(controlPath: string): ConductorControl {
  if (!existsSync(controlPath)) return { v: 2 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(controlPath, "utf8"));
  } catch {
    return { v: 2 };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { v: 2 };
  const record = parsed as Record<string, unknown>;
  if (record.v !== undefined && record.v !== 2) {
    process.stderr.write(`[serai] fleet-conductor control version ${String(record.v)} is not v2; reading as a v1-compatible document\n`);
  }
  const halt = record.halt as Record<string, unknown> | undefined;
  if (!halt || typeof halt !== "object" || typeof halt.reason !== "string" || typeof halt.requestedAt !== "string") {
    return { v: 2 };
  }
  const consumedAt = typeof halt.consumedAt === "string" ? halt.consumedAt : undefined;
  const consumedBy = readControlConsumer(halt.consumedBy);
  if (consumedAt && !consumedBy) {
    process.stderr.write("[serai] fleet-conductor control halt is consumed but has no valid consumedBy; treating it as consumed\n");
  }
  const disposition = readHaltDisposition(halt.disposition);
  return {
    v: 2,
    halt: {
      reason: halt.reason,
      requestedAt: halt.requestedAt,
      ...(consumedAt ? { consumedAt } : {}),
      ...(consumedAt && consumedBy ? { consumedBy } : {}),
      ...(consumedAt && disposition ? { disposition } : {})
    }
  };
}

function writeConductorControlDurably(controlPath: string, control: ConductorControl): void {
  mkdirSync(dirname(controlPath), { recursive: true, mode: 0o700 });
  const tmp = `${controlPath}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`;
  const payload = Buffer.from(`${JSON.stringify({ ...control, v: 2 }, null, 2)}\n`, "utf8");
  let fd: number | undefined;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let written = 0;
    while (written < payload.length) {
      const bytesWritten = writeSync(fd, payload, written, payload.length - written, written);
      if (bytesWritten < 1) throw new Error("conductor control write made no progress");
      written += bytesWritten;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, controlPath);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(tmp, { force: true });
  }
}

export function writeConductorControl(controlPath: string, control: ConductorControl): void {
  writeConductorControlDurably(controlPath, control);
}

export function stampHaltConsumed(
  controlPath: string,
  stamp: ConductorHaltConsumptionStamp
): StampHaltConsumedResult {
  const control = readConductorControl(controlPath);
  if (!control.halt) return "absent";
  if (control.halt.consumedAt) return "already-consumed";
  if (control.halt.requestedAt !== stamp.requestedAt) return "request-changed";
  writeConductorControlDurably(controlPath, {
    v: 2,
    halt: {
      ...control.halt,
      consumedAt: stamp.consumedAt,
      consumedBy: stamp.consumedBy,
      disposition: stamp.disposition
    }
  });
  return "consumed";
}

// --- journal fs ----------------------------------------------------------------

export function appendConductorJournalEntry(journalPath: string, entry: ConductorJournalEntry): void {
  mkdirSync(dirname(journalPath), { recursive: true, mode: 0o700 });
  let prefix = "";
  if (existsSync(journalPath)) {
    const fd = openSync(journalPath, "r");
    try {
      const size = fstatSync(fd).size;
      if (size > 0) {
        const lastByte = Buffer.allocUnsafe(1);
        readSync(fd, lastByte, 0, 1, size - 1);
        if (lastByte[0] !== 0x0a) prefix = "\n";
      }
    } finally {
      closeSync(fd);
    }
  }
  appendFileSync(journalPath, `${prefix}${encodeConductorJournalEntry(entry)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function readConductorJournalLines(journalPath: string): string[] {
  if (!existsSync(journalPath)) return [];
  return readFileSync(journalPath, "utf8").split("\n");
}

export interface ConductorJournalSnapshot {
  lines: string[];
  byteOffset: number;
  endsWithNewline: boolean;
}

export function readConductorJournalSnapshot(journalPath: string): ConductorJournalSnapshot {
  if (!existsSync(journalPath)) return { lines: [], byteOffset: 0, endsWithNewline: false };
  const payload = readFileSync(journalPath);
  return {
    lines: payload.toString("utf8").split("\n"),
    byteOffset: payload.length,
    endsWithNewline: payload.length > 0 && payload[payload.length - 1] === 0x0a
  };
}

export function readConductorJournalTail(
  journalPath: string,
  byteOffset: number
): { text: string; truncated: boolean } {
  if (!existsSync(journalPath)) return { text: "", truncated: byteOffset > 0 };
  const fd = openSync(journalPath, "r");
  try {
    const size = fstatSync(fd).size;
    if (size < byteOffset) return { text: "", truncated: true };
    if (size === byteOffset) return { text: "", truncated: false };
    const tail = Buffer.allocUnsafe(size - byteOffset);
    let read = 0;
    while (read < tail.length) {
      const bytesRead = readSync(fd, tail, read, tail.length - read, byteOffset + read);
      if (bytesRead < 1) break;
      read += bytesRead;
    }
    return { text: tail.subarray(0, read).toString("utf8"), truncated: false };
  } finally {
    closeSync(fd);
  }
}

export function mergeConductorJournalTail(snapshot: ConductorJournalSnapshot, tail: string): string[] {
  if (tail.length === 0) return snapshot.lines;
  const tailLines = tail.split("\n");
  if (snapshot.lines.length === 0) return tailLines;
  if (snapshot.endsWithNewline) return [...snapshot.lines.slice(0, -1), ...tailLines];
  if (tail.startsWith("\n")) return [...snapshot.lines, ...tail.slice(1).split("\n")];
  const last = snapshot.lines[snapshot.lines.length - 1] ?? "";
  return [...snapshot.lines.slice(0, -1), `${last}${tailLines[0] ?? ""}`, ...tailLines.slice(1)];
}

// --- attention snapshot ----------------------------------------------------------
// What `fleet attend` blocks on: the folded state plus its open attention queue.
// Derived purely from the journal so attend never needs the daemon alive — a
// crashed conductor's escalations stay readable.

export interface ConductorAttentionSnapshot {
  /** Undefined until the daemon has written its meta line. */
  state?: ConductorState;
  openAttention: ConductorAttentionItem[];
  resolvedAttention: ConductorAttentionItem[];
  eventCount: number;
  warnings: string[];
  finished: boolean;
}

export function readConductorAttentionSnapshot(journalPath: string): ConductorAttentionSnapshot {
  const replay: ConductorJournalReplay = replayConductorJournal(readConductorJournalLines(journalPath));
  const attention = replay.state?.attention ?? [];
  // A journal projection uses its newest valid observation as a fixed clock.
  const nowMs = attention.reduce((latest, item) => {
    const atMs = Date.parse(item.at);
    return Number.isFinite(atMs) ? Math.max(latest, atMs) : latest;
  }, 0);
  return {
    state: replay.state,
    openAttention: rankAttentionItems(attention.filter((item) => !item.resolvedAt), new Date(nowMs).toISOString()),
    resolvedAttention: attention.filter((item) => Boolean(item.resolvedAt)),
    eventCount: replay.eventCount,
    warnings: replay.warnings,
    finished: replay.state?.phase === "finished"
  };
}

// --- daemon spawn argv -----------------------------------------------------------
// `fleet run`/`fleet resume` spawn the daemon as a detached `hub` child (the
// sync-daemon pattern) instead of importing it — the verbs and the daemon stay
// decoupled behind this argv contract.

export interface ConductorDaemonArgvInput {
  manifestPath: string;
  policyPath?: string;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  surface: AgentSurface;
  resume?: boolean;
  cleanup?: boolean;
  /**
   * Program-mode trigger. Carries the program path as the flag VALUE because
   * `program` is a value flag in the global CLI table (fleet run --program
   * <path>) — a bare `--program` fails argv parsing at daemon startup. The
   * daemon reads the authoritative config from conductor.program.json; this
   * value is the mode trigger plus a human-legible breadcrumb in ps output.
   */
  programPath?: string;
}

export function buildConductorDaemonArgv(input: ConductorDaemonArgvInput): string[] {
  const actorId = input.actorId.trim();
  if (!actorId) throw new Error("Conductor daemon argv requires an authenticated actorId.");
  const surface = assertSurface(String(input.surface));
  const argv = ["fleet", "conductor-daemon", "--manifest", input.manifestPath, "--workspace", input.workspaceId];
  if (input.policyPath) argv.push("--policy", input.policyPath);
  if (input.projectId) argv.push("--project", input.projectId);
  argv.push("--actor", actorId, "--surface", surface);
  if (input.resume) argv.push("--resume");
  if (input.cleanup) argv.push("--cleanup");
  if (input.programPath) argv.push("--program", input.programPath);
  return argv;
}
