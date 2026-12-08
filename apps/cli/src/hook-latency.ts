/**
 * HUBREV-P4 / GPT0916-36-D1: real per-hook wall-clock latency, published in `hub doctor` and,
 * as `hook.latency.*` metric rows (`hookLatencyMetricRows`), by `hub metrics snapshot`.
 *
 * Source of truth is telemetry that already exists, measured by the host rather than by us:
 * Claude Code writes one transcript attachment per hook run (`attachment.type = hook_*`) with
 * the hook's `durationMs`, its `command`, its `hookEvent`, and whether the host cancelled it.
 * That is the wall time an agent actually waited, spawn and all — unlike the in-process latency
 * spans, which start after module load and are sampled off on the mirror store.
 *
 * The readout is allowed to be red: a row turns red when the host killed a run, when p95
 * exceeds the event's in-process budget, or when that budget's deadline fired (the local ledger
 * in `hook-budgets.ts` — a fail-open hook exits 0 silently, so the transcript alone cannot show it).
 *
 * Claude Code puts `durationMs` only on `hook_success`, `hook_non_blocking_error` and
 * `hook_cancelled` records. A successful Serai UserPromptSubmit run always injects context, and
 * that is logged as `hook_additional_context` with NO duration — so the recorded durations for
 * that event are failures only, a censored sample (review F3). Successful prompt runs are timed
 * instead from the prompt record to the context attachment that answers it (the attachment's
 * parentUuid chain leads back to the prompt), capped at Claude's 30 s prompt kill. A row whose
 * durations are all failures is marked `censored` and its p95 is not judged.
 *
 * Codex does not persist hook durations (its rollout files carry no hook-run records), so Codex
 * rows come only from the deadline ledger. Reads are bounded (newest transcripts first, capped
 * by bytes and file count; an oversized transcript is skipped, not a scan stopper) so doctor
 * stays fast on a machine with gigabytes of transcripts.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MetricSnapshotInput } from "@serai/core";
import { HOOK_EVENT_BUDGETS, readHookBudgetExceeded, readLifecycleHydrationFailures, type HookBudgetEvent } from "./hook-budgets.js";

export const HOOK_LATENCY_WINDOW_DAYS = 7;
export const HOOK_LATENCY_MAX_BYTES = 96 * 1024 * 1024;
export const HOOK_LATENCY_MAX_FILES = 400;

/** Claude Code's per-project transcript directory name: every non-alphanumeric byte becomes `-`. */
export function claudeProjectTranscriptDir(projectRoot: string, homeDir: string = homedir()): string {
  return join(homeDir, ".claude", "projects", projectRoot.replace(/[^A-Za-z0-9]/g, "-"));
}

/** Matches only Serai's installed hook commands, whatever launcher prefix precedes them. */
const SERAI_HOOK_COMMAND = /(?:^|\s)(?:session-start|hook-(?:start|prompt|pretool|posttool|stop|precompact|postcompact|permission-request|session-end|subagent-start|subagent-stop))\s+--surface\s/;

export interface HookLatencyRow {
  event: HookBudgetEvent;
  runs: number;
  p50Ms?: number;
  p95Ms?: number;
  maxMs?: number;
  /** Runs the host cancelled (Claude Code `hook_cancelled`: its timeout or an interrupt). */
  hostCancelled: number;
  /** Runs that finished with a non-zero, non-blocking exit. */
  errors: number;
  /** In-process deadline hits from the local ledger, every surface. */
  budgetExceeded: number;
  /**
   * Ledger overruns the deadline deferred to a governed side effect in flight (`deferred: true`):
   * the fire ran past its budget instead of degrading. Counted apart from `budgetExceeded`.
   */
  budgetDeferred: number;
  /** Lifecycle runs that continued fail-open after authoritative hydration failed. */
  hydrationFailures: number;
  /** Successful runs timed from the prompt record to the injected context (UserPromptSubmit). */
  timedFromPrompt: number;
  /** Every duration is a failed run: the host records none for successes, so p95 is not judged. */
  censored: boolean;
  budgetMs: number;
  hostTimeoutSec: number;
  status: "ok" | "red" | "no-data";
  reasons: string[];
}

export interface HookLatencyReport {
  source: "claude-code-transcripts";
  windowDays: number;
  since: string;
  transcriptDir: string;
  filesScanned: number;
  bytesScanned: number;
  /** True when the byte or file cap stopped the scan before the window was exhausted. */
  truncated: boolean;
  rows: HookLatencyRow[];
  status: "ok" | "red" | "no-data";
  codexNote: string;
  /** Present when most recorded overruns fell through the cold mirror to the durable runtime. */
  mirrorColdNote?: string;
}

interface Sample {
  event: HookBudgetEvent;
  durationMs?: number;
  type: string;
}

/** A prompt → injected-context gap is capped here: Claude's UserPromptSubmit kill before HUBREV-P4. */
const PROMPT_CONTEXT_GAP_CAP_MS = 30_000;
/** A chain longer than this is not a prompt's own hook fan-out. */
const MAX_PARENT_HOPS = 64;
const PROMPT_CONTEXT_SAMPLE = "prompt_context_gap";

function nearestRank(sorted: readonly number[], percentile: number): number | undefined {
  if (sorted.length === 0) return undefined;
  return sorted[Math.max(0, Math.ceil(percentile * sorted.length) - 1)];
}

function listTranscripts(dir: string, sinceMs: number): Array<{ path: string; mtimeMs: number; size: number }> {
  const found: Array<{ path: string; mtimeMs: number; size: number }> = [];
  const walk = (current: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < 3) walk(path, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      try {
        const stat = statSync(path);
        if (stat.mtimeMs >= sinceMs) found.push({ path, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // Vanished between readdir and stat: skip.
      }
    }
  };
  walk(dir, 0);
  return found.sort((left, right) => right.mtimeMs - left.mtimeMs);
}

const ATTACHMENT_NEEDLE = Buffer.from('"type":"attachment"');
const PROMPT_NEEDLE = Buffer.from('"promptId"');
const TOOL_RESULT_NEEDLE = Buffer.from('"tool_use_id"');
const NEWLINE = 0x0a;

function parseLine(line: Buffer): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(line.toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pull every Serai hook-run sample out of one transcript. Only hook attachments, other
 * attachments (the parent chain) and prompt records are parsed; tool results and assistant turns
 * are skipped by a byte search, never parsed.
 */
function scanTranscript(buffer: Buffer, sinceMs: number, into: Sample[]): void {
  const parentByUuid = new Map<string, string | undefined>();
  const promptAtByUuid = new Map<string, number>();
  const promptContexts: Array<{ parentUuid?: string; atMs: number }> = [];
  const seraiPromptFailureParents: Array<string | undefined> = [];
  let start = 0;
  while (start < buffer.length) {
    let end = buffer.indexOf(NEWLINE, start);
    if (end < 0) end = buffer.length;
    const line = buffer.subarray(start, end);
    start = end + 1;
    if (line.indexOf(ATTACHMENT_NEEDLE) >= 0) {
      const record = parseLine(line);
      if (!record || record.type !== "attachment") continue;
      const uuid = typeof record.uuid === "string" ? record.uuid : undefined;
      const parentUuid = typeof record.parentUuid === "string" ? record.parentUuid : undefined;
      if (uuid) parentByUuid.set(uuid, parentUuid);
      const attachment = record.attachment as Record<string, unknown> | undefined;
      if (!attachment || typeof attachment.type !== "string" || !attachment.type.startsWith("hook_")) continue;
      const event = attachment.hookEvent;
      if (typeof event !== "string" || !Object.prototype.hasOwnProperty.call(HOOK_EVENT_BUDGETS, event)) continue;
      const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
      if (Number.isFinite(at) && at < sinceMs) continue;
      if (attachment.type === "hook_additional_context") {
        // No command and no duration on this record; attributed and timed through its prompt.
        if (event === "UserPromptSubmit" && Number.isFinite(at)) promptContexts.push({ parentUuid, atMs: at });
        continue;
      }
      if (typeof attachment.command !== "string" || !SERAI_HOOK_COMMAND.test(attachment.command)) continue;
      if (event === "UserPromptSubmit" && attachment.type !== "hook_success") seraiPromptFailureParents.push(parentUuid);
      into.push({
        event: event as HookBudgetEvent,
        type: attachment.type,
        ...(typeof attachment.durationMs === "number" && Number.isFinite(attachment.durationMs) ? { durationMs: attachment.durationMs } : {})
      });
      continue;
    }
    if (line.indexOf(PROMPT_NEEDLE) >= 0 && line.indexOf(TOOL_RESULT_NEEDLE) < 0) {
      const record = parseLine(line);
      if (!record || record.type !== "user" || typeof record.uuid !== "string") continue;
      const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
      if (Number.isFinite(at)) promptAtByUuid.set(record.uuid, at);
    }
  }
  if (promptContexts.length === 0) return;
  const promptOf = (parentUuid: string | undefined): string | undefined => {
    let cursor = parentUuid;
    for (let hop = 0; cursor && hop < MAX_PARENT_HOPS; hop += 1) {
      if (promptAtByUuid.has(cursor)) return cursor;
      if (!parentByUuid.has(cursor)) return undefined;
      cursor = parentByUuid.get(cursor);
    }
    return undefined;
  };
  // A prompt whose Serai run failed already has its real duration; its context came from elsewhere.
  const failedPrompts = new Set(seraiPromptFailureParents.map(promptOf).filter((uuid): uuid is string => uuid !== undefined));
  const gapByPrompt = new Map<string, number>();
  for (const context of promptContexts) {
    const prompt = promptOf(context.parentUuid);
    if (!prompt || failedPrompts.has(prompt)) continue;
    const gap = context.atMs - promptAtByUuid.get(prompt)!;
    if (gap < 0) continue;
    gapByPrompt.set(prompt, Math.max(gapByPrompt.get(prompt) ?? 0, Math.min(gap, PROMPT_CONTEXT_GAP_CAP_MS)));
  }
  for (const gap of gapByPrompt.values()) into.push({ event: "UserPromptSubmit", type: PROMPT_CONTEXT_SAMPLE, durationMs: gap });
}

export function collectHookLatency(input: {
  projectRoot: string;
  homeDir?: string;
  nowMs?: number;
  windowDays?: number;
  maxBytes?: number;
  maxFiles?: number;
}): HookLatencyReport {
  const homeDir = input.homeDir ?? homedir();
  const windowDays = input.windowDays ?? HOOK_LATENCY_WINDOW_DAYS;
  const nowMs = input.nowMs ?? Date.now();
  const sinceMs = nowMs - windowDays * 86_400_000;
  const maxBytes = input.maxBytes ?? HOOK_LATENCY_MAX_BYTES;
  const maxFiles = input.maxFiles ?? HOOK_LATENCY_MAX_FILES;
  const transcriptDir = claudeProjectTranscriptDir(input.projectRoot, homeDir);
  const files = listTranscripts(transcriptDir, sinceMs);
  const samples: Sample[] = [];
  let bytesScanned = 0;
  let filesScanned = 0;
  let skipped = false;
  for (const file of files) {
    if (filesScanned >= maxFiles) break;
    // One oversized transcript must not blank the scan: skip it and keep reading older ones.
    if (bytesScanned + file.size > maxBytes) {
      skipped = true;
      continue;
    }
    try {
      scanTranscript(readFileSync(file.path), sinceMs, samples);
    } catch {
      skipped = true;
      continue;
    }
    filesScanned += 1;
    bytesScanned += file.size;
  }
  const ledger = readHookBudgetExceeded(homeDir, sinceMs);
  const hydrationLedger = readLifecycleHydrationFailures(homeDir, sinceMs).filter((entry) => Date.parse(entry.at) <= nowMs);
  const networkOverruns = ledger.filter((entry) => entry.storeMode === "network").length;
  const rows: HookLatencyRow[] = [];
  for (const event of Object.keys(HOOK_EVENT_BUDGETS) as HookBudgetEvent[]) {
    const budget = HOOK_EVENT_BUDGETS[event];
    const eventSamples = samples.filter((sample) => sample.event === event);
    const eventLedger = ledger.filter((entry) => entry.event === event);
    const budgetDeferred = eventLedger.filter((entry) => entry.deferred === true).length;
    const budgetExceeded = eventLedger.length - budgetDeferred;
    const hydrationFailures = hydrationLedger.filter((entry) => entry.event === event).length;
    if (eventSamples.length === 0 && eventLedger.length === 0 && hydrationFailures === 0) continue;
    const durations = eventSamples.map((sample) => sample.durationMs).filter((value): value is number => value !== undefined).sort((left, right) => left - right);
    const hostCancelled = eventSamples.filter((sample) => sample.type === "hook_cancelled").length;
    const errors = eventSamples.filter((sample) => sample.type.includes("error")).length;
    const timedFromPrompt = eventSamples.filter((sample) => sample.type === PROMPT_CONTEXT_SAMPLE).length;
    const successes = eventSamples.filter((sample) => sample.durationMs !== undefined && (sample.type === "hook_success" || sample.type === PROMPT_CONTEXT_SAMPLE)).length;
    const censored = durations.length > 0 && successes === 0;
    const p95Ms = nearestRank(durations, 0.95);
    const reasons: string[] = [];
    if (hostCancelled > 0) reasons.push(`${hostCancelled} run(s) cancelled by the host`);
    if (!censored && p95Ms !== undefined && p95Ms > budget.internalMs) reasons.push(`p95 ${Math.round(p95Ms)}ms over the ${budget.internalMs}ms budget`);
    if (budgetExceeded > 0) reasons.push(`${budgetExceeded} in-process deadline hit(s)`);
    if (budgetDeferred > 0) reasons.push(`${budgetDeferred} deferred overrun(s) past the deadline (governed side effect in flight)`);
    if (hydrationFailures > 0) reasons.push(`${hydrationFailures} lifecycle hydration failure degradation(s)`);
    rows.push({
      event,
      runs: eventSamples.length,
      ...(durations.length ? { p50Ms: Math.round(nearestRank(durations, 0.5)!), p95Ms: Math.round(p95Ms!), maxMs: Math.round(durations.at(-1)!) } : {}),
      hostCancelled,
      errors,
      budgetExceeded,
      budgetDeferred,
      hydrationFailures,
      timedFromPrompt,
      censored,
      budgetMs: budget.internalMs,
      hostTimeoutSec: budget.harnessTimeoutSec,
      status: reasons.length > 0 ? "red" : durations.length > 0 && !censored ? "ok" : "no-data",
      reasons
    });
  }
  const status = rows.some((row) => row.status === "red") ? "red" : rows.some((row) => row.status === "ok") ? "ok" : "no-data";
  return {
    source: "claude-code-transcripts",
    windowDays,
    since: new Date(sinceMs).toISOString(),
    transcriptDir,
    filesScanned,
    bytesScanned,
    truncated: skipped || filesScanned < files.length,
    rows,
    status,
    codexNote: "Codex persists no hook durations; Codex rows count in-process deadline hits only.",
    ...(ledger.length > 0 && networkOverruns > ledger.length / 2
      ? { mirrorColdNote: `mirror cold: ${networkOverruns} of ${ledger.length} budget overruns hit the network fallback` }
      : {})
  };
}

function seconds(ms: number | undefined): string {
  return ms === undefined ? "-" : `${(ms / 1000).toFixed(1)}s`;
}

/** Human doctor lines. Red rows lead with `[red]` and name why. */
export function renderHookLatencyLines(report: HookLatencyReport): string[] {
  const header = `Hook latency (${report.status === "red" ? "RED" : report.status}; host wall time from Claude Code transcripts, last ${report.windowDays}d, ${report.filesScanned} file(s)${report.truncated ? ", newest only" : ""}):`;
  if (report.rows.length === 0) return [header, "  no Serai hook runs recorded for this repository in the window."];
  const lines = [header];
  for (const row of report.rows) {
    const tag = row.status === "red" ? "[red]" : row.status === "ok" ? "[ok] " : "[--] ";
    const notes = [
      ...row.reasons,
      // Not Serai's own hook time: a success is timed from the prompt record to the context that
      // answers it, and any other context-injecting prompt hook shares that window (R8).
      ...(row.timedFromPrompt > 0 ? [`prompt-to-context wall time: ${row.timedFromPrompt} success(es) timed from the prompt to its injected context`] : []),
      ...(row.censored ? ["only failed runs carry durations; p95 not judged"] : [])
    ];
    lines.push(
      `  ${tag} ${row.event.padEnd(17)} n=${String(row.runs).padEnd(4)} p50 ${seconds(row.p50Ms).padStart(6)}  p95 ${seconds(row.p95Ms).padStart(6)}  max ${seconds(row.maxMs).padStart(6)}  budget ${seconds(row.budgetMs)} (host ${row.hostTimeoutSec}s)`
        + (notes.length ? ` — ${notes.join("; ")}` : "")
    );
  }
  lines.push(`  ${report.codexNote}`);
  if (report.mirrorColdNote) lines.push(`  ${report.mirrorColdNote}`);
  return lines;
}

/** Host wall time per Serai hook run, by event and quantile (HOOK-LATENCY-METRIC, GPT0916-36-D1). */
export const HOOK_LATENCY_WALL_METRIC = "hook.latency.wall_ms";
/** In-process deadline hits per event from the local ledger, every surface. */
export const HOOK_LATENCY_BUDGET_EXCEEDED_METRIC = "hook.latency.budget_exceeded";

export type HookLatencyMetricRow = Required<Pick<MetricSnapshotInput, "metricKey" | "dims" | "value" | "window" | "source">>;

/**
 * Map the doctor readout to durable metric rows so hook wall latency is a published series that
 * is allowed to go red, not just doctor text.
 *
 * Source is `bench`: these are measured samples, the same class as the in-process
 * `latency.*` span rows, not a projection of the ledger and not hand-entered (`manual`). The
 * window is the readout's own scan window. Wall time is Claude Code's: Codex persists no hook
 * durations, so the wall rows carry `surface: "claude-code"`, while the deadline ledger counts every
 * surface (`surface: "all"`). A censored row (only failed runs carry durations) keeps its p50,
 * flagged `censored: true`, but its p95 is not published, matching doctor, which does not judge it.
 * Budget hits are published for every event the readout lists, zero included, so the series can
 * return to green.
 */
export function hookLatencyMetricRows(report: HookLatencyReport): HookLatencyMetricRow[] {
  const window = `${report.windowDays}d`;
  const rows: HookLatencyMetricRow[] = [];
  for (const row of report.rows) {
    if (row.runs > 0) {
      const wall = (quantile: "p50" | "p95", value: number): HookLatencyMetricRow => ({
        metricKey: HOOK_LATENCY_WALL_METRIC,
        dims: { event: row.event, quantile, surface: "claude-code", censored: row.censored },
        value,
        window,
        source: "bench"
      });
      if (row.p50Ms !== undefined) rows.push(wall("p50", row.p50Ms));
      if (row.p95Ms !== undefined && !row.censored) rows.push(wall("p95", row.p95Ms));
    }
    rows.push({
      metricKey: HOOK_LATENCY_BUDGET_EXCEEDED_METRIC,
      dims: { event: row.event, surface: "all" },
      value: row.budgetExceeded,
      window,
      source: "bench"
    });
  }
  return rows;
}
