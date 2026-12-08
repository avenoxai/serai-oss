import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { loadedSkillNamesFromToolCall } from "@serai/core/hook";

/**
 * Transcript-derived skill-load capture (skills adoption run, 2026-07-11).
 *
 * History: on Claude Code 2.1.206 (2026-07-11) the native `Skill` tool did not fire PostToolUse
 * (its transcript tool_use entries carried no hook attachment while Bash/Edit did), so every
 * in-conversation skill load on the claude-code surface was invisible to the P4a capture
 * (`loadedSkillNamesFromToolCall` over PostToolUse) and the adoption funnel showed 27/27
 * claude-code offers permanently "undecided". That is no longer true: the Skill tool fires
 * PostToolUse (proven live 2026-09-25 03:12:54Z, LOAD-REGRESSION-REPORT §7) and the installed
 * PostToolUse matcher includes `Skill`, so the per-call capture stamps the load as it happens.
 *
 * This scan stays load-bearing anyway: it is what gives a UserPromptSubmit/Stop/PreCompact
 * boundary the session's complete loaded set (the honesty contract below licenses closeout
 * ignore-scoring), and it still records a load whose PostToolUse fire was missed (hook timeout,
 * an older Claude Code, a matcher drift).
 *
 * The hook payload DOES carry `transcript_path` on every fire, and the transcript records
 * each native Skill invocation as an assistant-message `tool_use` entry. This module parses
 * that JSONL incrementally (persisted byte offset per transcript, so per-prompt fires cost
 * only the new bytes) and returns the cumulative set of successfully-loaded skill slugs.
 *
 * Honesty semantics mirror F-SKILL-HINT-EMPTY-LOADED-REPORT-DROPPED-001: a readable
 * transcript with zero Skill calls reports an EMPTY array (`reported: true`) — that is a
 * real "nothing was loaded" observation and licenses closeout ignore-scoring. An absent or
 * unreadable transcript reports `reported: false` and must leave `loadedSkillNames`
 * undefined (unobservable sessions never score ignores).
 *
 * Boundaries (accepted, documented):
 * - Tool uses remain optimistic while their result is pending, but the bounded cache keeps
 *   the tool-use id correlation so a later error retracts the provisional load. A later
 *   non-error result promotes it to confirmed evidence.
 * - A single JSONL line larger than one chunk (giant embedded tool_result payloads) is
 *   skipped whole rather than reassembled — Skill tool_use lines are tiny, so a skipped
 *   giant line can only lose an error-result match, never a load.
 */

export interface TranscriptSkillLoads {
  /** Cumulative successfully-loaded skill slugs observed in the transcript so far. */
  slugs: string[];
  /** True when the transcript existed and was readable — the "a report happened" license. */
  reported: boolean;
}

interface TranscriptScanState {
  path: string;
  offset: number;
  slugs: string[];
  confirmedSlugs: string[];
  pending: Record<string, string[]>;
  identity: TranscriptIdentity;
  updatedAt: string;
}

interface TranscriptIdentity {
  device: string;
  inode: string;
  headBytes: number;
  headHash: string;
}

interface TranscriptScanStateFile {
  version: 2;
  entries: Record<string, TranscriptScanState>;
}

const STATE_FILE_NAME = "transcript-skill-loads.json";
const DEFAULT_MAX_BYTES_PER_PASS = 4 * 1024 * 1024;
const DEFAULT_MAX_PASSES = 32;
/** LRU cap on tracked transcripts — one laptop's concurrent sessions, not a history. */
const MAX_STATE_ENTRIES = 32;
/** Defensive cap: a session that somehow loads more distinct skills than this is noise. */
const MAX_TRACKED_SLUGS = 64;
const TRANSCRIPT_IDENTITY_HEAD_BYTES = 4 * 1024;

function stateKeyForPath(transcriptPath: string): string {
  return createHash("sha256").update(transcriptPath).digest("hex").slice(0, 16);
}

function loadStateFile(stateDir: string): TranscriptScanStateFile {
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, STATE_FILE_NAME), "utf8")) as TranscriptScanStateFile;
    if (parsed && parsed.version === 2 && parsed.entries && typeof parsed.entries === "object") return parsed;
  } catch {
    // Missing/corrupt state degrades to a fresh full scan — never crash the hook.
  }
  return { version: 2, entries: {} };
}

/**
 * Persist the scan offsets. Best-effort and not flushed: this runs inside a hook, and the state is
 * re-derived from the transcripts themselves. When the file is lost or cut short, every tracked
 * transcript degrades to a fresh scan from byte 0 on its next fire, which rebuilds the same slug
 * set and rewrites the file. What that costs is hook time, plus one boundary: a fire reads at most
 * maxPasses x maxBytesPerPass, so a transcript larger than that catches up over several fires and
 * reports only the loads it has reached so far in the meantime.
 *
 * The staging name is unique per write and created exclusively, so a leftover from an earlier
 * hook process with the same process id is never reopened.
 */
function saveStateFile(stateDir: string, state: TranscriptScanStateFile): void {
  try {
    mkdirSync(stateDir, { recursive: true });
    const keys = Object.keys(state.entries);
    if (keys.length > MAX_STATE_ENTRIES) {
      const byAge = keys.sort((left, right) =>
        String(state.entries[left]?.updatedAt ?? "").localeCompare(String(state.entries[right]?.updatedAt ?? ""))
      );
      for (const stale of byAge.slice(0, keys.length - MAX_STATE_ENTRIES)) delete state.entries[stale];
    }
    const tmpPath = join(stateDir, `${STATE_FILE_NAME}.tmp-${process.pid}-${randomUUID()}`);
    try {
      writeFileSync(tmpPath, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      renameSync(tmpPath, join(stateDir, STATE_FILE_NAME));
    } finally {
      // A no-op after a successful rename; otherwise it removes only this write's own file.
      rmSync(tmpPath, { force: true });
    }
  } catch {
    // Best-effort cache: losing it only costs a re-scan.
  }
}

function transcriptIdentity(
  transcriptPath: string,
  stat: Stats,
  priorHeadBytes?: number
): TranscriptIdentity | undefined {
  const headBytes = Math.min(stat.size, priorHeadBytes && priorHeadBytes > 0 ? priorHeadBytes : TRANSCRIPT_IDENTITY_HEAD_BYTES);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(transcriptPath, "r");
    const buffer = Buffer.alloc(headBytes);
    const bytesRead = headBytes > 0 ? readSync(descriptor, buffer, 0, headBytes, 0) : 0;
    return {
      device: String(stat.dev),
      inode: String(stat.ino),
      headBytes: bytesRead,
      headHash: createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex").slice(0, 16)
    };
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function sameTranscriptIdentity(left: TranscriptIdentity | undefined, right: TranscriptIdentity | undefined): boolean {
  return Boolean(
    left && right &&
    left.device === right.device &&
    left.inode === right.inode &&
    left.headBytes === right.headBytes &&
    left.headHash === right.headHash
  );
}

/**
 * Extract loaded-skill slugs and errored tool_use ids from one complete JSONL line.
 * Prefilters with cheap `includes` checks before paying for JSON.parse; verifies
 * structurally after parsing so payload text that merely mentions "Skill" never counts.
 */
function scanTranscriptLine(
  line: string,
  pending: Map<string, string[]>,
  erroredIds: Set<string>,
  succeededIds: Set<string>
): void {
  const mightBeSkillUse = line.includes("\"Skill\"");
  const mightBeToolResult = line.includes("\"tool_result\"");
  if (!mightBeSkillUse && !mightBeToolResult) return;
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return;
  }
  if (!json || typeof json !== "object") return;
  const message = (json as { message?: unknown }).message;
  const content = message && typeof message === "object" ? (message as { content?: unknown }).content : undefined;
  if (!Array.isArray(content)) return;
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (mightBeSkillUse && entry.type === "tool_use" && typeof entry.name === "string") {
      const names = loadedSkillNamesFromToolCall(entry.name, entry.input);
      if (names.length > 0 && typeof entry.id === "string") pending.set(entry.id, names);
      else if (names.length > 0) pending.set(`anonymous-${pending.size}`, names);
    }
    if (mightBeToolResult && entry.type === "tool_result" && typeof entry.tool_use_id === "string") {
      if (entry.is_error === true) erroredIds.add(entry.tool_use_id);
      else succeededIds.add(entry.tool_use_id);
    }
  }
}

/**
 * Incrementally scan a harness transcript (Claude Code session JSONL) for native skill
 * loads. Persists a per-transcript byte offset + cumulative slug set under
 * `<cacheDir>/transcript-skill-loads.json` when `cacheDir` is given; without a cache dir
 * every call rescans from the start (bounded by maxPasses × maxBytesPerPass).
 */
export function collectTranscriptSkillLoads(
  transcriptPath: string,
  options: { cacheDir?: string; maxBytesPerPass?: number; maxPasses?: number } = {}
): TranscriptSkillLoads {
  const maxBytesPerPass = Math.max(64 * 1024, options.maxBytesPerPass ?? DEFAULT_MAX_BYTES_PER_PASS);
  const maxPasses = Math.max(1, options.maxPasses ?? DEFAULT_MAX_PASSES);

  let transcriptStat: Stats;
  try {
    transcriptStat = statSync(transcriptPath);
  } catch {
    return { slugs: [], reported: false };
  }
  const size = transcriptStat.size;

  const stateFile = options.cacheDir ? loadStateFile(options.cacheDir) : undefined;
  const stateKey = stateKeyForPath(transcriptPath);
  const prior = stateFile?.entries[stateKey];
  const identity = transcriptIdentity(transcriptPath, transcriptStat, prior?.identity?.headBytes);
  // Rotation/replacement honesty: length alone cannot identify a transcript. Device+inode catches
  // rename-based rotation; the stable original-prefix hash catches truncate-and-rewrite at the same
  // path even when the replacement is equal or larger. Legacy cache entries reset once.
  const sameIdentity = prior?.path === transcriptPath && sameTranscriptIdentity(prior.identity, identity);
  let offset = sameIdentity && prior.offset <= size ? prior.offset : 0;
  const confirmedSlugs = new Set<string>(
    offset > 0 ? prior?.confirmedSlugs ?? [] : []
  );
  const pending = new Map<string, string[]>(
    offset > 0 && prior?.pending ? Object.entries(prior.pending) : []
  );
  const erroredIds = new Set<string>();
  const succeededIds = new Set<string>();

  let descriptor: number;
  try {
    descriptor = openSync(transcriptPath, "r");
  } catch {
    return {
      slugs: [...new Set([...confirmedSlugs, ...[...pending.values()].flat()])],
      reported: false
    };
  }
  try {
    for (let pass = 0; pass < maxPasses && offset < size; pass += 1) {
      const windowBytes = Math.min(maxBytesPerPass, size - offset);
      const buffer = Buffer.allocUnsafe(windowBytes);
      const bytesRead = readSync(descriptor, buffer, 0, windowBytes, offset);
      if (bytesRead <= 0) break;
      const chunk = buffer.toString("utf8", 0, bytesRead);
      const lastNewline = chunk.lastIndexOf("\n");
      if (lastNewline === -1) {
        // No newline in the window. Two distinct cases:
        // - the window was budget-sized: a single line larger than one pass — skip it
        //   whole (see module doc boundary);
        // - the window was clamped by EOF: a partial tail still being written — leave
        //   the offset alone so the next fire picks the line up complete.
        if (windowBytes === maxBytesPerPass && bytesRead === windowBytes) offset += bytesRead;
        break;
      }
      for (const line of chunk.slice(0, lastNewline).split("\n")) {
        if (line.length > 2) scanTranscriptLine(line, pending, erroredIds, succeededIds);
      }
      offset += Buffer.byteLength(chunk.slice(0, lastNewline + 1), "utf8");
    }
  } finally {
    closeSync(descriptor);
  }

  for (const id of erroredIds) pending.delete(id);
  for (const id of succeededIds) {
    const names = pending.get(id) ?? [];
    for (const name of names) {
      if (confirmedSlugs.size >= MAX_TRACKED_SLUGS) break;
      confirmedSlugs.add(name);
    }
    pending.delete(id);
  }
  const slugs = new Set(confirmedSlugs);
  for (const names of pending.values()) {
    for (const name of names) {
      if (slugs.size >= MAX_TRACKED_SLUGS) break;
      slugs.add(name);
    }
  }

  if (stateFile && options.cacheDir) {
    stateFile.entries[stateKey] = {
      path: transcriptPath,
      offset,
      slugs: [...slugs],
      confirmedSlugs: [...confirmedSlugs],
      pending: Object.fromEntries([...pending.entries()].slice(-MAX_TRACKED_SLUGS)),
      identity: identity ?? {
        device: String(transcriptStat.dev),
        inode: String(transcriptStat.ino),
        headBytes: 0,
        headHash: createHash("sha256").digest("hex").slice(0, 16)
      },
      updatedAt: new Date().toISOString()
    };
    saveStateFile(options.cacheDir, stateFile);
  }

  return { slugs: [...slugs], reported: true };
}
