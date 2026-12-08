import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HOOK_EVENT_BUDGETS, hookBudgetLedgerPath, readHookBudgetExceeded, recordHookBudgetExceeded, recordLifecycleHydrationFailure } from "../src/hook-budgets.js";
import {
  claudeProjectTranscriptDir,
  collectHookLatency,
  HOOK_LATENCY_BUDGET_EXCEEDED_METRIC,
  HOOK_LATENCY_WALL_METRIC,
  hookLatencyMetricRows,
  renderHookLatencyLines,
  type HookLatencyReport,
  type HookLatencyRow
} from "../src/hook-latency.js";

// HUBREV-P4 / GPT0916-36-D1: doctor publishes real per-hook wall time from the host's own
// transcripts, and the readout must be able to go red.

const NOW = Date.parse("2026-09-24T12:00:00.000Z");
const PROJECT = "/Users/dev/serai";

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "serai-hook-latency-")));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function hookLine(input: { event: string; durationMs?: number; type?: string; command?: string; at?: string }): string {
  return JSON.stringify({
    type: "attachment",
    timestamp: input.at ?? "2026-09-23T10:00:00.000Z",
    attachment: {
      type: input.type ?? "hook_success",
      hookName: input.event,
      hookEvent: input.event,
      command: input.command ?? (input.event === "SessionStart" ? "hub session-start --surface claude-code --harness" : "hub-hook hook-prompt --surface claude-code --harness"),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      stdout: "{}",
      exitCode: 0
    }
  });
}

function writeTranscript(name: string, lines: string[], mtimeMs = NOW - 3_600_000): string {
  const dir = claudeProjectTranscriptDir(PROJECT, home);
  const path = join(dir, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${lines.join("\n")}\n`);
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  return path;
}

describe("claudeProjectTranscriptDir", () => {
  it("maps every non-alphanumeric byte to a dash, as Claude Code names project dirs", () => {
    expect(claudeProjectTranscriptDir("/Users/a/Desktop/serai", "/h")).toBe("/h/.claude/projects/-Users-a-Desktop-serai");
    expect(claudeProjectTranscriptDir("/tmp/wave-vq_0924/V4.x", "/h")).toBe("/h/.claude/projects/-tmp-wave-vq-0924-V4-x");
  });
});

describe("collectHookLatency", () => {
  it("round-trips hook overrun diagnostics while keeping legacy and malformed metadata safe", () => {
    recordHookBudgetExceeded(home, {
      at: "2026-09-24T01:00:00.000Z", event: "PostToolUse", command: "hook-posttool",
      budgetMs: 10_000, storeMode: "network", lastPhase: "store"
    });
    const path = hookBudgetLedgerPath(home);
    writeFileSync(path, `${readFileSync(path, "utf8")}${JSON.stringify({
      at: "2026-09-24T02:00:00.000Z", event: "Stop", command: "hook-stop", budgetMs: 50_000
    })}\n${JSON.stringify({
      at: "2026-09-24T03:00:00.000Z", event: "UserPromptSubmit", command: "hook-prompt", budgetMs: 5_000,
      storeMode: "sqlite", lastPhase: "x".repeat(65)
    })}\n`);

    expect(readHookBudgetExceeded(home)).toEqual([
      expect.objectContaining({ storeMode: "network", lastPhase: "store" }),
      { at: "2026-09-24T02:00:00.000Z", event: "Stop", command: "hook-stop", budgetMs: 50_000 },
      { at: "2026-09-24T03:00:00.000Z", event: "UserPromptSubmit", command: "hook-prompt", budgetMs: 5_000 }
    ]);
  });

  it("names a cold mirror when most real ledger overruns used the network fallback", () => {
    for (const [index, storeMode] of (["network", "network", "mirror"] as const).entries()) {
      recordHookBudgetExceeded(home, {
        at: `2026-09-24T0${index + 1}:00:00.000Z`, event: "PostToolUse", command: "hook-posttool",
        budgetMs: 10_000, storeMode, lastPhase: "store"
      });
    }
    const report = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW });
    expect(report.mirrorColdNote).toBe("mirror cold: 2 of 3 budget overruns hit the network fallback");
    expect(renderHookLatencyLines(report).at(-1)).toBe("  mirror cold: 2 of 3 budget overruns hit the network fallback");
  });

  it("reads Serai hook runs only, with nearest-rank p50/p95/max per event", () => {
    const prompts = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1_000].map((durationMs) => hookLine({ event: "UserPromptSubmit", durationMs }));
    writeTranscript("a.jsonl", [
      ...prompts,
      // A sibling hook in the same session is not Serai's and must not count.
      hookLine({ event: "UserPromptSubmit", durationMs: 99_000, command: "/bin/sh ~/.warp/hook.sh" }),
      // Not a hook attachment at all.
      JSON.stringify({ type: "user", message: { content: "\"type\":\"hook_success\" in prose" } })
    ]);
    const report = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW });
    expect(report.filesScanned).toBe(1);
    expect(report.rows).toEqual([
      expect.objectContaining({ event: "UserPromptSubmit", runs: 10, p50Ms: 500, p95Ms: 1_000, maxMs: 1_000, hostCancelled: 0, errors: 0, status: "ok", reasons: [] })
    ]);
    expect(report.status).toBe("ok");
  });

  it("goes red on host cancellations, a p95 over budget, and in-process deadline hits", () => {
    writeTranscript("b.jsonl", [
      hookLine({ event: "UserPromptSubmit", durationMs: 30_080, type: "hook_cancelled" }),
      hookLine({ event: "UserPromptSubmit", durationMs: 400 }),
      hookLine({ event: "SessionStart", durationMs: 20_000 }),
      hookLine({ event: "SessionStart", durationMs: 8_000 }),
      hookLine({ event: "PreToolUse", durationMs: 600, command: "hub-hook hook-pretool --surface claude-code --harness" }),
      hookLine({ event: "PreToolUse", durationMs: 700, type: "hook_non_blocking_error", command: "hub-hook hook-pretool --surface claude-code --harness" })
    ]);
    recordHookBudgetExceeded(home, { at: "2026-09-24T01:00:00.000Z", event: "PostToolUse", command: "hook-posttool", surface: "codex", budgetMs: 10_000 });
    const report = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW });
    const byEvent = Object.fromEntries(report.rows.map((row) => [row.event, row]));
    expect(byEvent.UserPromptSubmit).toMatchObject({ status: "red", hostCancelled: 1, reasons: ["1 run(s) cancelled by the host", `p95 30080ms over the ${HOOK_EVENT_BUDGETS.UserPromptSubmit.internalMs}ms budget`] });
    expect(byEvent.SessionStart).toMatchObject({ status: "red", p95Ms: 20_000, reasons: [`p95 20000ms over the ${HOOK_EVENT_BUDGETS.SessionStart.internalMs}ms budget`] });
    expect(byEvent.PreToolUse).toMatchObject({ status: "ok", errors: 1 });
    // A Codex-only deadline hit still produces a row: the ledger is the Codex signal.
    expect(byEvent.PostToolUse).toMatchObject({ status: "red", runs: 0, budgetExceeded: 1, reasons: ["1 in-process deadline hit(s)"] });
    expect(report.status).toBe("red");
    const lines = renderHookLatencyLines(report);
    expect(lines[0]).toMatch(/^Hook latency \(RED; host wall time from Claude Code transcripts, last 7d, 1 file\(s\)\):$/);
    expect(lines.some((line) => /^ {2}\[red\] UserPromptSubmit .*cancelled by the host/.test(line))).toBe(true);
    expect(lines.some((line) => /^ {2}\[ok\] {2}PreToolUse /.test(line))).toBe(true);
    expect(lines.at(-1)).toContain("Codex persists no hook durations");
  });

  it("counts deferred overruns apart from deadline hits, turns the row red, and names both (D3)", () => {
    recordHookBudgetExceeded(home, { at: "2026-09-24T01:00:00.000Z", event: "PreToolUse", command: "hook-pretool", surface: "codex", budgetMs: 20_000, deferred: true });
    recordHookBudgetExceeded(home, { at: "2026-09-24T02:00:00.000Z", event: "PreToolUse", command: "hook-pretool", surface: "codex", budgetMs: 20_000, deferred: true });
    recordHookBudgetExceeded(home, { at: "2026-09-24T03:00:00.000Z", event: "PreToolUse", command: "hook-pretool", surface: "claude-code", budgetMs: 20_000 });
    recordHookBudgetExceeded(home, { at: "2026-09-24T04:00:00.000Z", event: "Stop", command: "hook-stop", surface: "codex", budgetMs: 50_000, deferred: true });
    const report = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW });
    const byEvent = Object.fromEntries(report.rows.map((row) => [row.event, row]));
    expect(byEvent.PreToolUse).toMatchObject({
      status: "red",
      runs: 0,
      budgetExceeded: 1,
      budgetDeferred: 2,
      reasons: ["1 in-process deadline hit(s)", "2 deferred overrun(s) past the deadline (governed side effect in flight)"]
    });
    // A deferred-only row still exists (Codex has no transcript durations) and is red.
    expect(byEvent.Stop).toMatchObject({ status: "red", budgetExceeded: 0, budgetDeferred: 1, reasons: ["1 deferred overrun(s) past the deadline (governed side effect in flight)"] });
    expect(report.status).toBe("red");
    const lines = renderHookLatencyLines(report);
    expect(lines.some((line) => /^ {2}\[red\] PreToolUse .*1 in-process deadline hit\(s\); 2 deferred overrun\(s\) past the deadline/.test(line))).toBe(true);
  });

  it("reports zero deferred overruns on a row with ordinary deadline hits only", () => {
    recordHookBudgetExceeded(home, { at: "2026-09-24T01:00:00.000Z", event: "PostToolUse", command: "hook-posttool", surface: "codex", budgetMs: 10_000 });
    const row = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW }).rows.find((entry) => entry.event === "PostToolUse");
    expect(row).toMatchObject({ budgetExceeded: 1, budgetDeferred: 0, reasons: ["1 in-process deadline hit(s)"] });
  });

  it("counts lifecycle hydration degradations per event beside deadline hits", () => {
    recordHookBudgetExceeded(home, { at: "2026-09-24T01:00:00.000Z", event: "Stop", command: "hook-stop", budgetMs: 50_000 });
    recordLifecycleHydrationFailure(home, { at: "2026-09-24T02:00:00.000Z", event: "Stop", command: "hook-stop", surface: "codex" });
    recordLifecycleHydrationFailure(home, { at: "2026-09-24T03:00:00.000Z", event: "Stop", command: "hook-stop", surface: "codex" });

    const row = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW }).rows.find((entry) => entry.event === "Stop");

    expect(row).toMatchObject({
      budgetExceeded: 1,
      hydrationFailures: 2,
      reasons: ["1 in-process deadline hit(s)", "2 lifecycle hydration failure degradation(s)"]
    });
    expect(renderHookLatencyLines(collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW })))
      .toContainEqual(expect.stringMatching(/Stop .*1 in-process deadline hit\(s\); 2 lifecycle hydration failure degradation\(s\)$/));
  });

  it("ignores malformed, unknown-event, future, and out-of-window hydration ledger lines", () => {
    const path = join(home, ".serai", "lifecycle-hydration-failures.jsonl");
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, [
      "not-json",
      JSON.stringify({ at: "2026-09-24T02:00:00.000Z", event: "NoSuchEvent", command: "hook-stop" }),
      JSON.stringify({ at: "2026-09-01T02:00:00.000Z", event: "Stop", command: "hook-stop" }),
      JSON.stringify({ at: "malformed", event: "Stop", command: "hook-stop" }),
      JSON.stringify({ at: "2026-09-25T02:00:00.000Z", event: "Stop", command: "hook-stop" })
    ].join("\n"));

    expect(collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW }).rows).toEqual([]);
  });

  it("ignores runs and transcripts outside the window", () => {
    writeTranscript("old.jsonl", [hookLine({ event: "Stop", durationMs: 90_000 })], NOW - 30 * 86_400_000);
    writeTranscript("mixed.jsonl", [
      hookLine({ event: "Stop", durationMs: 90_000, at: "2026-09-01T00:00:00.000Z" }),
      hookLine({ event: "Stop", durationMs: 300 })
    ]);
    const report = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW });
    expect(report.rows).toEqual([expect.objectContaining({ event: "Stop", runs: 1, maxMs: 300, status: "ok" })]);
  });

  it("reads subagent transcripts one level down and stops at the byte cap, newest first", () => {
    writeTranscript(join("session-1", "subagents", "agent-1.jsonl"), [hookLine({ event: "PostCompact", durationMs: 100 })], NOW - 1_000);
    writeTranscript("older.jsonl", [hookLine({ event: "PostCompact", durationMs: 200 })], NOW - 2_000);
    const capped = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW, maxFiles: 1 });
    expect(capped).toMatchObject({ filesScanned: 1, truncated: true });
    expect(capped.rows[0]).toMatchObject({ event: "PostCompact", runs: 1, maxMs: 100 });
    const full = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW });
    expect(full).toMatchObject({ filesScanned: 2, truncated: false });
    const byteCapped = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW, maxBytes: 10 });
    expect(byteCapped).toMatchObject({ filesScanned: 0, truncated: true, rows: [], status: "no-data" });
  });

  it("reports no-data (never red) for a repository with no transcripts", () => {
    const report = collectHookLatency({ projectRoot: "/nowhere/at/all", homeDir: home, nowMs: NOW });
    expect(report).toMatchObject({ status: "no-data", rows: [], filesScanned: 0 });
    expect(renderHookLatencyLines(report)).toEqual([
      "Hook latency (no-data; host wall time from Claude Code transcripts, last 7d, 0 file(s)):",
      "  no Serai hook runs recorded for this repository in the window."
    ]);
  });

  it("skips an oversized newest transcript instead of blanking the scan (review F10)", () => {
    writeTranscript("huge-newest.jsonl", [hookLine({ event: "Stop", durationMs: 100 }), "x".repeat(4_000)], NOW - 1_000);
    writeTranscript("small-older.jsonl", [hookLine({ event: "Stop", durationMs: 200 })], NOW - 2_000);
    const report = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW, maxBytes: 1_000 });
    expect(report).toMatchObject({ filesScanned: 1, truncated: true, status: "ok" });
    expect(report.rows).toEqual([expect.objectContaining({ event: "Stop", runs: 1, maxMs: 200 })]);
  });

  it("skips torn lines without losing the rest of the file", () => {
    writeTranscript("torn.jsonl", [
      hookLine({ event: "SubagentStart", durationMs: 50 }).slice(0, 110),
      hookLine({ event: "SubagentStart", durationMs: 60 })
    ]);
    expect(collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW }).rows).toEqual([
      expect.objectContaining({ event: "SubagentStart", runs: 1, p50Ms: 60 })
    ]);
  });
});

// Review F3: Claude Code records durationMs only for failed Serai prompt runs; a success is a
// `hook_additional_context` record with no duration. Successes are timed from the prompt record
// to that context through the parentUuid chain, and an all-failure row is marked censored.
function promptLine(uuid: string, at: string): string {
  return JSON.stringify({ parentUuid: null, isSidechain: false, promptId: `prompt-${uuid}`, type: "user", message: { role: "user", content: "do the thing" }, uuid, timestamp: at });
}

function chainedAttachment(uuid: string, parentUuid: string, at: string, attachment: Record<string, unknown>): string {
  return JSON.stringify({ parentUuid, isSidechain: false, attachment, type: "attachment", uuid, timestamp: at });
}

const OTHER_PROMPT_HOOK = { type: "hook_success", hookName: "UserPromptSubmit", hookEvent: "UserPromptSubmit", command: "/bin/sh ~/.mem0/hook.sh", durationMs: 30, stdout: "", exitCode: 0 };
const PROMPT_CONTEXT = { type: "hook_additional_context", hookName: "UserPromptSubmit", hookEvent: "UserPromptSubmit", content: ["Serai: context"] };
const SERAI_PROMPT_COMMAND = "hub-hook hook-prompt --surface claude-code --harness";

describe("collectHookLatency — UserPromptSubmit successes and censoring", () => {
  it("times a successful prompt run from the prompt record to its injected context, through the parent chain", () => {
    writeTranscript("prompt.jsonl", [
      promptLine("u1", "2026-09-23T10:00:00.000Z"),
      chainedAttachment("a1", "u1", "2026-09-23T10:00:00.030Z", OTHER_PROMPT_HOOK),
      chainedAttachment("a2", "a1", "2026-09-23T10:00:06.200Z", PROMPT_CONTEXT),
      // A tool result is a user record too; it must never be taken for a prompt.
      JSON.stringify({ parentUuid: "a2", type: "user", promptId: "x", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }, uuid: "t1", timestamp: "2026-09-23T10:00:09.000Z" })
    ]);
    const row = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW }).rows.find((entry) => entry.event === "UserPromptSubmit");
    expect(row).toMatchObject({ runs: 1, timedFromPrompt: 1, p50Ms: 6_200, censored: false, status: "ok", reasons: [] });
  });

  it("keeps the slowest context per prompt and caps a queued-prompt gap at the old 30 s kill", () => {
    writeTranscript("prompt-cap.jsonl", [
      promptLine("u1", "2026-09-23T10:00:00.000Z"),
      chainedAttachment("a1", "u1", "2026-09-23T10:00:01.000Z", PROMPT_CONTEXT),
      chainedAttachment("a2", "a1", "2026-09-23T10:00:03.000Z", PROMPT_CONTEXT),
      promptLine("u2", "2026-09-23T11:00:00.000Z"),
      chainedAttachment("b1", "u2", "2026-09-23T11:00:45.000Z", PROMPT_CONTEXT)
    ]);
    const row = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW }).rows.find((entry) => entry.event === "UserPromptSubmit");
    expect(row).toMatchObject({ runs: 2, timedFromPrompt: 2, p50Ms: 3_000, maxMs: 30_000, status: "red" });
    expect(row?.reasons).toEqual([`p95 30000ms over the ${HOOK_EVENT_BUDGETS.UserPromptSubmit.internalMs}ms budget`]);
  });

  it("labels a timed prompt row as prompt-to-context wall time, not Serai's hook time (D4)", () => {
    writeTranscript("prompt-label.jsonl", [
      promptLine("u1", "2026-09-23T10:00:00.000Z"),
      chainedAttachment("a1", "u1", "2026-09-23T10:00:02.000Z", PROMPT_CONTEXT),
      hookLine({ event: "PostToolUse", durationMs: 300, command: "hub-hook hook-posttool --surface claude-code --harness" })
    ]);
    const lines = renderHookLatencyLines(collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW }));
    const prompt = lines.find((line) => line.includes("UserPromptSubmit"));
    expect(prompt).toMatch(/ — prompt-to-context wall time: 1 success\(es\) timed from the prompt to its injected context$/);
    // Only the prompt row is relabelled; a hook-duration row carries no such note.
    expect(lines.find((line) => line.includes("PostToolUse"))).not.toContain("prompt-to-context");
  });

  it("uses a failed Serai run's own duration and does not also time that prompt's context", () => {
    writeTranscript("prompt-failed.jsonl", [
      promptLine("u1", "2026-09-23T10:00:00.000Z"),
      chainedAttachment("a1", "u1", "2026-09-23T10:00:00.030Z", OTHER_PROMPT_HOOK),
      chainedAttachment("a2", "a1", "2026-09-23T10:00:02.000Z", PROMPT_CONTEXT),
      chainedAttachment("a3", "a2", "2026-09-23T10:00:04.100Z", { type: "hook_non_blocking_error", hookName: "UserPromptSubmit", hookEvent: "UserPromptSubmit", command: SERAI_PROMPT_COMMAND, durationMs: 4_100, stderr: "boom", exitCode: 1 }),
      promptLine("u2", "2026-09-23T11:00:00.000Z"),
      chainedAttachment("b1", "u2", "2026-09-23T11:00:02.500Z", PROMPT_CONTEXT)
    ]);
    const row = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW }).rows.find((entry) => entry.event === "UserPromptSubmit");
    // u1 contributes its failure (4.1 s) only; u2 contributes its timed success (2.5 s).
    expect(row).toMatchObject({ runs: 2, errors: 1, timedFromPrompt: 1, maxMs: 4_100, p50Ms: 2_500, censored: false, status: "ok" });
  });

  it("marks a row censored when only failed runs carry durations, and does not judge its p95", () => {
    writeTranscript("censored.jsonl", [
      hookLine({ event: "UserPromptSubmit", durationMs: 30_080, type: "hook_cancelled" }),
      hookLine({ event: "UserPromptSubmit", durationMs: 400_898, type: "hook_non_blocking_error" }),
      hookLine({ event: "PostCompact", durationMs: 90_000, type: "hook_non_blocking_error", command: "hub-hook hook-postcompact --surface claude-code --harness" })
    ]);
    const report = collectHookLatency({ projectRoot: PROJECT, homeDir: home, nowMs: NOW });
    const byEvent = Object.fromEntries(report.rows.map((row) => [row.event, row]));
    // Still red for the host kill, but the censored p95 is not a reason.
    expect(byEvent.UserPromptSubmit).toMatchObject({ censored: true, status: "red", reasons: ["1 run(s) cancelled by the host"] });
    expect(byEvent.PostCompact).toMatchObject({ censored: true, status: "no-data", reasons: [], errors: 1 });
    const lines = renderHookLatencyLines(report);
    expect(lines.some((line) => /^ {2}\[--\] +PostCompact .*only failed runs carry durations; p95 not judged$/.test(line))).toBe(true);
  });
});

describe("hookLatencyMetricRows", () => {
  const base: Omit<HookLatencyRow, "event"> = {
    runs: 0, hostCancelled: 0, errors: 0, budgetExceeded: 0, budgetDeferred: 0, hydrationFailures: 0, timedFromPrompt: 0, censored: false,
    budgetMs: 1_000, hostTimeoutSec: 10, status: "no-data", reasons: []
  };
  const report = (rows: HookLatencyRow[], windowDays = 7): HookLatencyReport => ({
    source: "claude-code-transcripts", windowDays, since: "2026-09-17T12:00:00.000Z", transcriptDir: "/t",
    filesScanned: 1, bytesScanned: 1, truncated: false, rows, status: "ok", codexNote: ""
  });

  it("returns nothing for a readout without rows", () => {
    expect(hookLatencyMetricRows(report([]))).toEqual([]);
  });

  it("publishes p50 and p95 per measured event plus a deadline-hit count, labelled with the scan window", () => {
    expect(hookLatencyMetricRows(report([{ ...base, event: "PreToolUse", runs: 4, p50Ms: 300, p95Ms: 900, maxMs: 900, budgetExceeded: 2, status: "red" }], 30))).toEqual([
      { metricKey: HOOK_LATENCY_WALL_METRIC, dims: { event: "PreToolUse", quantile: "p50", surface: "claude-code", censored: false }, value: 300, window: "30d", source: "bench" },
      { metricKey: HOOK_LATENCY_WALL_METRIC, dims: { event: "PreToolUse", quantile: "p95", surface: "claude-code", censored: false }, value: 900, window: "30d", source: "bench" },
      { metricKey: HOOK_LATENCY_BUDGET_EXCEEDED_METRIC, dims: { event: "PreToolUse", surface: "all" }, value: 2, window: "30d", source: "bench" }
    ]);
  });

  it("keeps a censored p50 flagged and drops its unjudged p95", () => {
    const rows = hookLatencyMetricRows(report([{ ...base, event: "UserPromptSubmit", runs: 2, p50Ms: 1_000, p95Ms: 4_000, censored: true }]));
    expect(rows.map((row) => [row.metricKey, row.dims.quantile ?? null, row.dims.censored ?? null])).toEqual([
      [HOOK_LATENCY_WALL_METRIC, "p50", true],
      [HOOK_LATENCY_BUDGET_EXCEEDED_METRIC, null, null]
    ]);
  });

  it("publishes only the deadline count for an event with ledger hits but no timed runs", () => {
    expect(hookLatencyMetricRows(report([{ ...base, event: "Stop", budgetExceeded: 3, status: "red" }]))).toEqual([
      { metricKey: HOOK_LATENCY_BUDGET_EXCEEDED_METRIC, dims: { event: "Stop", surface: "all" }, value: 3, window: "7d", source: "bench" }
    ]);
  });

  it("skips wall rows for runs that carried no duration at all", () => {
    expect(hookLatencyMetricRows(report([{ ...base, event: "SessionStart", runs: 3 }])).map((row) => row.metricKey))
      .toEqual([HOOK_LATENCY_BUDGET_EXCEEDED_METRIC]);
  });
});
