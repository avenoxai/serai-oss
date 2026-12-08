import { describe, expect, it } from "vitest";
import type { L2CellOutcome, L2TaskSpec } from "../../src/l2/types.js";
import {
  parseClaudeStreamJsonUsage,
  parseCodexExecUsage,
  sumAgentUsage
} from "../../src/l2/cost.js";
import { buildL2ExperimentEvent } from "../../src/l2/collect.js";
import { buildL2RunReport } from "../../src/l2/report.js";

function cell(overrides: Partial<L2CellOutcome> = {}): L2CellOutcome {
  return {
    cellId: "run:task:hub-off:r0",
    taskId: "task",
    family: "fact-recall",
    stratum: "presence",
    arm: "hub-off",
    rep: 0,
    outcome: "success",
    success: true,
    durationMs: 1,
    retried: false,
    evidence: [],
    ...overrides,
    groundTruthReadObserved: overrides.groundTruthReadObserved ?? null
  };
}

function task(): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId: "task",
    title: "task",
    family: "fact-recall",
    stratum: "presence",
    parity: "hub-only",
    prompt: "Complete the task",
    timeoutMinutes: 1,
    markers: ["MARKER_TASK"],
    provenance: {
      kind: "synthetic",
      sourceRefs: ["test"],
      adjudicatedBy: "echo",
      createdAt: "2026-07-09T00:00:00Z"
    },
    expected: { summary: "test", checkerModule: "checker.ts" },
    hubSeed: {}
  };
}

describe("parseClaudeStreamJsonUsage", () => {
  it("parses the final result event and preserves cache and dollar usage", () => {
    const events = [
      { type: "system", subtype: "init" },
      {
        type: "result",
        subtype: "success",
        total_cost_usd: 0.1842,
        usage: {
          input_tokens: 120,
          output_tokens: 45,
          cache_read_input_tokens: 3_000,
          cache_creation_input_tokens: 80
        }
      }
    ];

    expect(parseClaudeStreamJsonUsage(events)).toEqual({
      inputTokens: 200,
      outputTokens: 45,
      cachedInputTokens: 3_000,
      costUsd: 0.1842,
      source: "claude-stream-json"
    });
  });

  it("parses newline-delimited output when the cost field is absent", () => {
    const raw = [
      '{"type":"assistant","message":{"content":[]}}',
      '{"type":"result","usage":{"input_tokens":9,"output_tokens":4,"cache_read_input_tokens":30,"cache_creation_input_tokens":2}}'
    ].join("\n");

    expect(parseClaudeStreamJsonUsage(raw)).toEqual({
      inputTokens: 11,
      outputTokens: 4,
      cachedInputTokens: 30,
      source: "claude-stream-json"
    });
  });

  it("returns unavailable instead of throwing on malformed output", () => {
    expect(parseClaudeStreamJsonUsage("not json\n{broken")).toEqual({ source: "unavailable" });
  });
});

describe("parseCodexExecUsage", () => {
  it("parses the structured turn.completed usage emitted by current codex exec --json", () => {
    const raw = [
      '{"type":"thread.started","thread_id":"thread-test"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"OK"}}',
      '{"type":"turn.completed","usage":{"input_tokens":17731,"cached_input_tokens":9984,"output_tokens":5,"reasoning_output_tokens":0}}'
    ].join("\n");

    expect(parseCodexExecUsage(raw)).toEqual({
      inputTokens: 7_747,
      outputTokens: 5,
      cachedInputTokens: 9_984,
      totalTokens: 17_736,
      source: "codex-jsonl"
    });
  });

  it("parses the aggregate token summary emitted by codex exec", () => {
    const raw = "codex\nfinal answer\n\ntokens used\n322,905\n";

    expect(parseCodexExecUsage(raw)).toEqual({
      totalTokens: 322_905,
      source: "codex-stdout"
    });
  });

  it("accepts labeled component summaries without requiring every field", () => {
    const raw = "Token usage\ninput tokens: 1,200\noutput tokens: 340\ncached input tokens: 800\n";

    expect(parseCodexExecUsage(raw)).toEqual({
      inputTokens: 1_200,
      outputTokens: 340,
      cachedInputTokens: 800,
      totalTokens: 2_340,
      source: "codex-stdout"
    });
  });

  it("returns unavailable for garbage input", () => {
    expect(parseCodexExecUsage("completed without a usage footer")).toEqual({ source: "unavailable" });
  });
});

describe("sumAgentUsage", () => {
  it("reports dollar cost unobserved when token usage is complete but no cost field exists", () => {
    const totals = sumAgentUsage([
      cell({ agentUsage: { totalTokens: 500, source: "codex-jsonl" } }),
      cell({ cellId: "run:task:hub-incumbent:r0", arm: "hub-incumbent", agentUsage: { totalTokens: 700, source: "codex-jsonl" } })
    ]);

    expect(totals).toMatchObject({
      totalTokens: 1_200,
      usageCoverage: { observed: 2, total: 2 },
      costCoverage: { observed: 0, total: 2 },
      costObserved: false,
      costStatus: "unobserved"
    });
    expect(totals.observedCostUsd).toBeUndefined();
  });

  it("sums split and aggregate usage while counting coverage gaps", () => {
    const totals = sumAgentUsage([
      cell({
        agentUsage: {
          inputTokens: 100,
          outputTokens: 20,
          cachedInputTokens: 40,
          costUsd: 0.05,
          source: "claude-stream-json"
        }
      }),
      cell({
        cellId: "run:task:hub-incumbent:r0",
        arm: "hub-incumbent",
        agentUsage: { totalTokens: 500, source: "codex-stdout" }
      }),
      cell({ cellId: "run:task:hub-candidate:r0", arm: "hub-candidate" }),
      cell({ cellId: "run:task:hub-candidate:r1", arm: "hub-candidate", agentUsage: { source: "unavailable" } })
    ]);

    expect(totals).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 40,
      totalTokens: 660,
      costUsd: 0.05,
      cellsWithUsage: 2,
      usageGapCells: 2,
      cellsWithCost: 1,
      totalCells: 4,
      usageCoverage: { observed: 2, total: 4 },
      costCoverage: { observed: 1, total: 4 },
      costObserved: true,
      costStatus: "partial",
      observedCostUsd: 0.05
    });
  });
});

describe("agent cost diagnostics", () => {
  it("persists cell usage and reports per-arm plus grand totals", () => {
    const outcome = cell({
      agentUsage: {
        inputTokens: 12,
        outputTokens: 3,
        cachedInputTokens: 5,
        costUsd: 0.01,
        source: "claude-stream-json"
      }
    });
    const event = buildL2ExperimentEvent({
      outcome,
      workspaceId: "ws_test",
      runId: "run",
      adapter: "codex",
      battery: "core-v1",
      seed: 1,
      scorerVersion: "checker-v1",
      codeVersion: "abc123",
      tuningVersion: "off",
      expectedArmCells: 1,
      at: "2026-07-09T00:00:00Z",
      completedAt: "2026-07-09T00:01:00Z",
      idFactory: () => "event-1"
    });
    const report = buildL2RunReport({
      runId: "run",
      seed: 1,
      reps: 1,
      arms: ["hub-off", "hub-incumbent"],
      scoredAt: "2026-07-09T00:00:00Z",
      tuningVersions: {},
      cells: [outcome, cell({ cellId: "run:task:hub-incumbent:r0", arm: "hub-incumbent" })],
      tasks: [task()]
    });

    expect(event.metadata?.agentUsage).toEqual(outcome.agentUsage);
    expect(report.agentCost).toEqual({
      role: "diagnostic-only",
      perArm: {
        "hub-off": {
          inputTokens: 12,
          outputTokens: 3,
          cachedInputTokens: 5,
          totalTokens: 20,
          costUsd: 0.01,
          cellsWithUsage: 1,
          usageGapCells: 0,
          cellsWithCost: 1,
          totalCells: 1,
          usageCoverage: { observed: 1, total: 1 },
          costCoverage: { observed: 1, total: 1 },
          costObserved: true,
          costStatus: "complete",
          observedCostUsd: 0.01
        },
        "hub-incumbent": {
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          cellsWithUsage: 0,
          usageGapCells: 1,
          cellsWithCost: 0,
          totalCells: 1,
          usageCoverage: { observed: 0, total: 1 },
          costCoverage: { observed: 0, total: 1 },
          costObserved: false,
          costStatus: "unobserved"
        }
      },
      total: {
        inputTokens: 12,
        outputTokens: 3,
        cachedInputTokens: 5,
        totalTokens: 20,
        costUsd: 0.01,
        cellsWithUsage: 1,
        usageGapCells: 1,
        cellsWithCost: 1,
        totalCells: 2,
        usageCoverage: { observed: 1, total: 2 },
        costCoverage: { observed: 1, total: 2 },
        costObserved: true,
        costStatus: "partial",
        observedCostUsd: 0.01
      }
    });
  });
});
