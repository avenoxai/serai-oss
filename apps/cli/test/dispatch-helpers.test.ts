import { warRoomPollingConfig } from "@serai/core";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commands } from "../src/cli-help.js";
import { validateCliCommand } from "../src/cli-problem.js";
import {
  commandVariantFor,
  compactSkillForgeAggregatePayload,
  compactSkillForgeEvaluation,
  createPollWaiter,
  flagWasProvided,
  hydrationEventNameForCliCommand,
  argvRequestsJson,
  cliDispatchHydrationOptionsForLabel,
  invocationEnvelopeExitStatus,
  manifestValidationExitStatus,
  invokeToolExitStatus,
  nestedInvocationExitStatus,
  isArgvParseError,
  isNonexistentFlagError,
  MAX_TIMER_DELAY_MS,
  parseErrorMessage,
  positionalAfterVerb,
  redactArgvParseError,
  resolveModeScopeFlag,
  setLongTimeout
} from "../src/dispatch/helpers.js";

describe("shared dispatch timer bound", () => {
  it("is declared once: the delegation handler uses the bound without redeclaring it", () => {
    const source = readFileSync(new URL("../src/handlers/delegation.ts", import.meta.url), "utf8");

    expect(source).toMatch(/\bMAX_TIMER_DELAY_MS\b/);
    expect(source).not.toMatch(/(?:const|let|var) MAX_TIMER_DELAY_MS\s*=/);
  });
});

describe("resolveModeScopeFlag", () => {
  it.each([
    [undefined, undefined, "workspace"],
    [null, undefined, "workspace"],
    ["", undefined, "workspace"],
    [undefined, "proj_serai", "project"],
    ["workspace", "proj_serai", "workspace"],
    ["project", undefined, "project"],
    ["session", "proj_serai", "session"]
  ] as const)("resolves value=%j projectId=%j to %s", (value, projectId, expected) => {
    expect(resolveModeScopeFlag(value, projectId)).toBe(expected);
  });

  it.each(["global", "Workspace", " project ", ""])("rejects invalid explicit scope %j", (value) => {
    if (value === "") {
      expect(resolveModeScopeFlag(value)).toBe("workspace");
      return;
    }
    expect(() => resolveModeScopeFlag(value, "proj_serai")).toThrow(
      new RegExp(`--scope must be one of: workspace, project, session \\(got "${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\)\\.`)
    );
  });
});

// `positionalFor(command, argv, nestedIndex, flatIndex)` read a FIXED index chosen by command
// prefix; it is replaced by the token-locating `positionalAfterVerb` (full matrix in
// verb-positional.test.ts). The same rows still hold through the dispatcher's re-export, except the
// flat-index quirk that returned the sub-verb `import` itself as the positional.
describe("positionalAfterVerb (re-exported from dispatch helpers)", () => {
  it.each([
    ["task:answer", ["task", "answer", "msg_1"], "msg_1"],
    ["fleet:status", ["fleet", "status", "manifest.json"], "manifest.json"],
    ["lane:note", ["lane", "note", "checked in"], "checked in"],
    ["vault:set", ["vault", "set", "api-key"], "api-key"],
    ["recipes:import", ["recipes", "import", "--json", "recipe.yaml"], undefined],
    ["context", ["context", "--json", "ignored"], undefined]
  ] as const)("selects the positional for %s", (command, argv, expected) => {
    expect(positionalAfterVerb([...argv], command)).toBe(expected);
  });
});

describe("commandVariantFor", () => {
  it.each([
    ["approval", ["approval", "decide", "approval_1"], "approval:decide"],
    ["runs", ["runs", "reap", "--json"], "runs:reap"],
    ["fleet", ["fleet", "plan", "--file", "lanes.json"], "fleet:plan"],
    ["cache", ["cache", "doctor", "--json"], "cache:doctor"],
    ["lane", ["lane", "note", "checked in"], "lane:note"],
    ["tool", ["tool", "register", "--name", "hub.test"], "tool:register"],
    ["task", ["task", "answer", "msg_1"], "task:answer"],
    ["task", ["task", "complete", "--taskId", "task_1"], "task-complete"],
    ["task", ["task", "status", "--taskId", "task_1"], "task-status"],
    ["task", ["task", "claim", "--taskId", "task_1"], "task-claim"],
    ["task", ["task", "cancel", "--taskId", "task_1"], "task-cancel"],
    ["extensions", ["extensions", "install", "github"], "extensions:install"],
    ["recipes", ["recipes", "validate", "--json"], "recipes:validate"],
    ["templates", ["templates", "plan-install", "--json"], "templates:plan-install"],
    ["schedules", ["schedules", "pause", "sched_1"], "schedules:pause"],
    ["acp", ["acp", "open", "--json"], "acp:open"],
    ["seat-template", ["seat-template", "create", "--key", "operator"], "seat-template:create"],
    ["mode", ["mode", "apply", "--name", "standard"], "mode:apply"],
    ["coach", ["coach", "status"], "coach:status"],
    ["skill-improvements", ["skill-improvements", "aggregate"], "skill-improvements:aggregate"],
    ["vault", ["vault", "set", "api-key"], "vault:set"],
    ["tuning", ["tuning", "set", "retrieval.rrfK"], "tuning:set"],
    ["bench-l2", ["bench-l2", "run", "--json"], "bench-l2:run"],
    ["docs", ["docs", "write", "--path", "notes.md"], "docs:write"],
    ["mcp", ["mcp", "serve"], "mcp:serve"],
    ["worklog", ["worklog", "append", "--kind", "decision", "--title", "t", "--summary", "s"], "log"],
    ["worklog", ["worklog", "entries", "--json"], "worklog:entries"],
    ["tasks", ["tasks", "list", "--json"], "tasks:list"]
  ] as const)("routes %s argv %j to %s", (command, argv, expected) => {
    expect(commandVariantFor(command, [...argv])).toBe(expected);
  });

  it.each([
    ["task", ["task"], "task"],
    ["task", ["task", "--json"], "task"],
    ["fleet", ["fleet"], "fleet"],
    ["lane", ["lane", "--json"], "lane"],
    ["templates", ["templates", "--json"], "templates"],
    ["worklog", ["worklog", "--json"], "worklog"],
    ["tasks", ["tasks"], "tasks"],
    ["tasks", ["tasks", "--json"], "tasks"],
    ["unknown", ["unknown", "sub"], "unknown"]
  ] as const)("keeps %s argv %j as %s when no nested command is present", (command, argv, expected) => {
    expect(commandVariantFor(command, [...argv])).toBe(expected);
  });

  // G037 (triage-0821): `hub tasks list` minted the variant `tasks`, which is absent from the
  // registry, so validateCliCommand raised `Command "tasks" needs a subcommand.` with the hint
  // `Try: hub tasks list.` — the dispatcher recommending the exact invocation it had just
  // rejected. The invariant is not the literal mapping but that every remediation the topic
  // hint prints actually resolves to a registered, dispatchable variant.
  describe("topic remediation hints are executable (G037)", () => {
    it("resolves `hub tasks list` to a registered command variant instead of looping", () => {
      const argv = ["tasks", "list"];
      const variant = commandVariantFor("tasks", argv);
      expect(commands).toContain(variant);
      expect(validateCliCommand("tasks", variant, argv, commands)).toBeUndefined();
    });

    it("keeps rejecting a bare `hub tasks` and every subcommand it suggests is dispatchable", () => {
      const problem = validateCliCommand("tasks", commandVariantFor("tasks", ["tasks"]), ["tasks"], commands);
      expect(problem?.code).toBe("unknown_command");
      const suggested = [...(problem?.hint ?? "").matchAll(/hub tasks ([a-z0-9:-]+)/g)].map((match) => match[1]!);
      expect(suggested.length).toBeGreaterThan(0);
      for (const sub of suggested) {
        const argv = ["tasks", sub];
        expect(validateCliCommand("tasks", commandVariantFor("tasks", argv), argv, commands)).toBeUndefined();
      }
    });
  });
});

describe("hydrationEventNameForCliCommand", () => {
  it.each([
    ["hook-start", "SessionStart"],
    ["hook-pretool", "PreToolUse"],
    ["hook-postcompact", "PostCompact"]
  ] as const)("maps %s to %s", (command, expected) => {
    expect(hydrationEventNameForCliCommand(command, {})).toBe(expected);
  });

  it("uses the explicit event flag for hook commands that are not in the canonical map", () => {
    expect(hydrationEventNameForCliCommand("hook-custom", { event: "PermissionRequest" })).toBe("PermissionRequest");
  });

  it.each([
    ["context", { event: "SessionStart" }],
    ["hook-custom", { event: 123 }],
    ["hook-custom", {}]
  ] as const)("returns undefined for command=%s flags=%j", (command, flags) => {
    expect(hydrationEventNameForCliCommand(command, flags)).toBeUndefined();
  });
});

describe("isNonexistentFlagError", () => {
  it("accepts oclif nonexistent-flag errors with an optional exit code", () => {
    const error = Object.assign(new Error("Nonexistent flag: --wat"), { oclif: { exit: 2 } });
    expect(isNonexistentFlagError(error)).toBe(true);
  });

  it.each([
    new Error("Different parse error"),
    "Nonexistent flag: --wat",
    { message: "Nonexistent flag: --wat" }
  ])("rejects non-matching values: %j", (error) => {
    expect(isNonexistentFlagError(error)).toBe(false);
  });
});

describe("flagWasProvided", () => {
  const originalArgv = process.argv;

  afterEach(() => {
    process.argv = originalArgv;
  });

  it.each([
    [["node", "hub", "--surface", "codex"], "surface", true],
    [["node", "hub", "--surface=codex"], "surface", true],
    [["node", "hub", "--surface-mode", "codex"], "surface", false],
    [["node", "hub", "--project", "proj_serai"], "workspace", false]
  ] as const)("checks argv %j for --%s", (argv, flagName, expected) => {
    process.argv = [...argv];
    expect(flagWasProvided(flagName)).toBe(expected);
  });
});

describe("setLongTimeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // 40 days: above the 2_147_483_647 ms one timer honours.
  const FORTY_DAYS_MS = 40 * 24 * 60 * 60 * 1000;

  it("fires a delay longer than one timer can span when it is due, not after 1 ms", async () => {
    vi.useFakeTimers();
    const fired = vi.fn();
    setLongTimeout(fired, FORTY_DAYS_MS);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS);
    expect(fired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(FORTY_DAYS_MS - MAX_TIMER_DELAY_MS - 60_000 - 1);
    expect(fired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fired).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FORTY_DAYS_MS);
    expect(fired).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [0, 0],
    [250, 250],
    [MAX_TIMER_DELAY_MS, MAX_TIMER_DELAY_MS],
    [MAX_TIMER_DELAY_MS + 1, MAX_TIMER_DELAY_MS + 1],
    [-5, 0],
    [Number.NaN, 0]
  ])("fires a %j ms delay after exactly %j ms", async (delayMs, expectedMs) => {
    vi.useFakeTimers();
    const fired = vi.fn();
    setLongTimeout(fired, delayMs);

    if (expectedMs > 0) {
      await vi.advanceTimersByTimeAsync(expectedMs - 1);
      expect(fired).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(fired).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["before the first slice ends", 1_000],
    ["after the first slice was re-armed", MAX_TIMER_DELAY_MS + 1_000]
  ])("never fires once cleared %s and leaves no timer behind", async (_label, clearAfterMs) => {
    vi.useFakeTimers();
    const fired = vi.fn();
    const handle = setLongTimeout(fired, FORTY_DAYS_MS);

    await vi.advanceTimersByTimeAsync(clearAfterMs);
    handle.clear();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(FORTY_DAYS_MS);
    expect(fired).not.toHaveBeenCalled();
  });

  it("does not depend on the wall clock moving with the timers", async () => {
    // A caller that fakes only Date still gets its real timer: slices are counted, not re-read
    // from a clock that may be frozen.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-10-04T12:00:00.000Z");
    const fired = await new Promise<boolean>((resolveFired) => {
      setLongTimeout(() => resolveFired(true), 5);
    });
    expect(fired).toBe(true);
  });
});

describe("createPollWaiter", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    [0.05, 100],
    ["0.05", 100],
    [2, 2_000],
    ["2.5", 2_500]
  ])("uses explicit --pollSeconds=%j with a 100ms floor", (pollSeconds, expectedMs) => {
    const waiter = createPollWaiter(pollSeconds);
    try {
      expect(waiter.intervalMs(Date.now())).toBe(expectedMs);
    } finally {
      waiter.done();
    }
  });

  it.each([0, -1, Number.NaN, "abc", Number.POSITIVE_INFINITY])(
    "rejects invalid --pollSeconds=%j",
    (pollSeconds) => {
      const waiter = createPollWaiter(pollSeconds);
      try {
        expect(() => waiter.intervalMs(Date.now())).toThrow(/--pollSeconds must be a positive number of seconds\./);
      } finally {
        waiter.done();
      }
    }
  );

  it("uses fast polling before the war-room fast window and slow polling after it", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const start = new Date("2026-06-21T12:00:00.000Z");
    vi.setSystemTime(start);

    const waiter = createPollWaiter(undefined);
    try {
      expect(waiter.intervalMs(start.getTime())).toBe(warRoomPollingConfig.fastIntervalMs);

      vi.setSystemTime(new Date(start.getTime() + warRoomPollingConfig.fastWindowMs + 1));
      expect(waiter.intervalMs(start.getTime())).toBe(warRoomPollingConfig.slowIntervalMs);
    } finally {
      waiter.done();
    }
  });

  it("resolves sleep after the requested duration", async () => {
    vi.useFakeTimers();
    const waiter = createPollWaiter(undefined);
    try {
      const slept = waiter.sleep(250);
      await vi.advanceTimersByTimeAsync(249);
      let resolved = false;
      slept.then(() => {
        resolved = true;
      });
      expect(resolved).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await slept;
      expect(resolved).toBe(true);
    } finally {
      waiter.done();
    }
  });

  it("marks interrupted and wakes a pending sleep on SIGINT", async () => {
    vi.useFakeTimers();
    const waiter = createPollWaiter(undefined);
    try {
      const slept = waiter.sleep(60_000);
      expect(waiter.isInterrupted()).toBe(false);

      process.emit("SIGINT");

      await slept;
      expect(waiter.isInterrupted()).toBe(true);
    } finally {
      waiter.done();
    }
  });
});

describe("compactSkillForgeAggregatePayload", () => {
  it("compacts aggregate payload with standard cluster arrays", () => {
    const payload = {
      persisted: 3,
      clusters: [
        {
          id: "cluster_1",
          recommendedAction: "promote",
          observationCount: 5,
          sessionCount: 2,
          actorIds: ["actor_1", "actor_2"],
          observationIds: ["obs_1", "obs_2", "obs_3"]
        }
      ],
      crossActorArtifacts: [{ id: "art_1" }],
      policy: {
        cadence: "weekly",
        noGenerativeModel: false
      }
    };

    const compacted = compactSkillForgeAggregatePayload(payload);

    expect(compacted).toEqual({
      persisted: 3,
      clusterCount: 1,
      clusters: [
        {
          id: "cluster_1",
          recommendedAction: "promote",
          observationCount: 5,
          sessionCount: 2,
          actorCount: 2,
          observationIds: {
            count: 3,
            sample: ["obs_1", "obs_2", "obs_3"],
            truncated: false
          }
        }
      ],
      crossActorArtifactCount: 1,
      crossActorArtifacts: [{ id: "art_1" }],
      policy: {
        cadence: "weekly",
        noGenerativeModel: false
      }
    });
  });

  it("truncates observationIds sample when count exceeds default limit (8)", () => {
    const obsIds = Array.from({ length: 12 }, (_, i) => `obs_${i + 1}`);
    const payload = {
      persisted: 1,
      clusters: [
        {
          id: "cluster_large",
          recommendedAction: "review",
          observationCount: 12,
          sessionCount: 4,
          actorIds: ["actor_1"],
          observationIds: obsIds
        }
      ],
      crossActorArtifacts: [],
      policy: {
        cadence: "daily",
        noGenerativeModel: true
      }
    };

    const compacted = compactSkillForgeAggregatePayload(payload);

    expect(compacted.clusters[0]?.observationIds).toEqual({
      count: 12,
      sample: obsIds.slice(0, 8),
      truncated: true
    });
  });

  it("handles empty cluster list and edge case non-array properties defensively", () => {
    const payload = {
      persisted: 0,
      clusters: [
        {
          id: "cluster_malformed",
          recommendedAction: "ignore",
          observationCount: 0,
          sessionCount: 0,
          actorIds: undefined as unknown as readonly string[],
          observationIds: null as unknown as readonly string[]
        }
      ],
      crossActorArtifacts: [],
      policy: {
        cadence: "manual",
        noGenerativeModel: false
      }
    };

    const compacted = compactSkillForgeAggregatePayload(payload);

    expect(compacted.clusterCount).toBe(1);
    expect(compacted.clusters[0]?.actorCount).toBeUndefined();
    expect(compacted.clusters[0]?.observationIds).toEqual({
      count: 0,
      sample: [],
      truncated: false
    });
  });
});

describe("compactSkillForgeEvaluation", () => {
  it("compacts evaluation payload including recommendation", () => {
    const evaluation = {
      generatedAt: "2026-03-30T00:00:00Z",
      workspaceId: "ws_123",
      projectId: "proj_456",
      actorId: "act_789",
      surface: "cli",
      task: "test task",
      decision: {
        action: "candidate_created",
        shouldCreateCandidate: true,
        confidence: 0.95,
        rationale: "solid pattern",
        noSkillReason: undefined,
        targetSkillId: "skill_1",
        targetSkillName: "my-skill",
        candidateName: "cand_1",
        signals: [{ kind: "repeating_pattern" }],
        sourceReceiptIds: ["rcpt_1", "rcpt_2"],
        supportFiles: ["file1.txt"]
      },
      recommendation: {
        suggestedAction: "create_skill",
        tier: "tier_1",
        confidence: 0.9,
        noSkillReason: undefined,
        evidence: {
          sourceReceiptIds: ["rcpt_1"]
        }
      },
      receipt: {
        id: "rcpt_eval_1",
        toolName: "skill_forge",
        status: "success"
      },
      policy: {
        allowed: true
      }
    };

    const compacted = compactSkillForgeEvaluation(evaluation as any);

    expect(compacted).toEqual({
      generatedAt: "2026-03-30T00:00:00Z",
      workspaceId: "ws_123",
      projectId: "proj_456",
      actorId: "act_789",
      surface: "cli",
      task: "test task",
      decision: {
        action: "candidate_created",
        shouldCreateCandidate: true,
        confidence: 0.95,
        rationale: "solid pattern",
        noSkillReason: undefined,
        targetSkillId: "skill_1",
        targetSkillName: "my-skill",
        candidateName: "cand_1",
        signalKinds: ["repeating_pattern"],
        sourceReceiptIds: {
          count: 2,
          sample: ["rcpt_1", "rcpt_2"],
          truncated: false
        },
        supportFileCount: 1
      },
      recommendation: {
        suggestedAction: "create_skill",
        tier: "tier_1",
        confidence: 0.9,
        noSkillReason: undefined,
        sourceReceiptIds: {
          count: 1,
          sample: ["rcpt_1"],
          truncated: false
        }
      },
      receipt: {
        id: "rcpt_eval_1",
        toolName: "skill_forge",
        status: "success"
      },
      policy: {
        allowed: true
      }
    });
  });

  it("compacts evaluation payload when recommendation is undefined", () => {
    const evaluation = {
      generatedAt: "2026-03-30T00:00:00Z",
      workspaceId: "ws_123",
      decision: {
        action: "none",
        shouldCreateCandidate: false,
        confidence: 0.2,
        rationale: "insufficient data",
        signals: [],
        supportFiles: []
      },
      recommendation: undefined,
      receipt: {
        id: "rcpt_eval_2",
        toolName: "skill_forge",
        status: "skipped"
      },
      policy: { allowed: true }
    };

    const compacted = compactSkillForgeEvaluation(evaluation as any);

    expect(compacted.recommendation).toBeUndefined();
    expect(compacted.decision.signalKinds).toEqual([]);
    expect(compacted.decision.sourceReceiptIds).toEqual({
      count: 0,
      sample: [],
      truncated: false
    });
  });
});

describe("compactSkillForgeEvaluation", () => {
  it("compacts a full SkillForgeEvaluation with recommendation and bounded sourceReceiptIds", () => {
    const evaluation: any = {
      generatedAt: "2026-03-30T10:00:00Z",
      workspaceId: "ws_123",
      projectId: "proj_456",
      actorId: "actor_789",
      surface: "claude-code",
      task: "test task",
      decision: {
        action: "create",
        shouldCreateCandidate: true,
        confidence: 0.95,
        rationale: "solid evidence",
        noSkillReason: undefined,
        targetSkillId: "skill_1",
        targetSkillName: "test-skill",
        candidateName: "cand-1",
        signals: [{ kind: "repeat_tool_usage" }, { kind: "high_error_rate" }],
        sourceReceiptIds: ["rec_1", "rec_2", "rec_3"],
        supportFiles: ["file1.ts", "file2.ts"]
      },
      recommendation: {
        suggestedAction: "promote",
        tier: "core",
        confidence: 0.88,
        noSkillReason: undefined,
        evidence: {
          sourceReceiptIds: ["rec_1", "rec_2"]
        }
      },
      receipt: {
        id: "receipt_999",
        toolName: "hub.evaluate_skill_forge",
        status: "executed"
      },
      policy: {
        minConfidence: 0.8
      }
    };

    const compacted = compactSkillForgeEvaluation(evaluation);

    expect(compacted).toEqual({
      generatedAt: "2026-03-30T10:00:00Z",
      workspaceId: "ws_123",
      projectId: "proj_456",
      actorId: "actor_789",
      surface: "claude-code",
      task: "test task",
      decision: {
        action: "create",
        shouldCreateCandidate: true,
        confidence: 0.95,
        rationale: "solid evidence",
        noSkillReason: undefined,
        targetSkillId: "skill_1",
        targetSkillName: "test-skill",
        candidateName: "cand-1",
        signalKinds: ["repeat_tool_usage", "high_error_rate"],
        sourceReceiptIds: {
          count: 3,
          sample: ["rec_1", "rec_2", "rec_3"],
          truncated: false
        },
        supportFileCount: 2
      },
      recommendation: {
        suggestedAction: "promote",
        tier: "core",
        confidence: 0.88,
        noSkillReason: undefined,
        sourceReceiptIds: {
          count: 2,
          sample: ["rec_1", "rec_2"],
          truncated: false
        }
      },
      receipt: {
        id: "receipt_999",
        toolName: "hub.evaluate_skill_forge",
        status: "executed"
      },
      policy: {
        minConfidence: 0.8
      }
    });
  });

  it("handles undefined recommendation and sourceReceiptIds truncation (>8 items)", () => {
    const manyIds = Array.from({ length: 12 }, (_, i) => `rec_${i + 1}`);
    const evaluation: any = {
      generatedAt: "2026-03-30T10:00:00Z",
      workspaceId: "ws_123",
      projectId: undefined,
      actorId: "actor_789",
      surface: "cli",
      task: "another task",
      decision: {
        action: "no_action",
        shouldCreateCandidate: false,
        confidence: 0.2,
        rationale: "insufficient data",
        noSkillReason: "not_enough_trials",
        targetSkillId: undefined,
        targetSkillName: undefined,
        candidateName: undefined,
        signals: [],
        sourceReceiptIds: manyIds,
        supportFiles: []
      },
      recommendation: undefined,
      receipt: {
        id: "receipt_1000",
        toolName: "hub.evaluate_skill_forge",
        status: "executed"
      },
      policy: {}
    };

    const compacted = compactSkillForgeEvaluation(evaluation);

    expect(compacted.recommendation).toBeUndefined();
    expect(compacted.decision.sourceReceiptIds).toEqual({
      count: 12,
      sample: ["rec_1", "rec_2", "rec_3", "rec_4", "rec_5", "rec_6", "rec_7", "rec_8"],
      truncated: true
    });
  });

  it("handles undefined or empty sourceReceiptIds gracefully", () => {
    const evaluation: any = {
      generatedAt: "2026-03-30T10:00:00Z",
      workspaceId: "ws_123",
      projectId: undefined,
      actorId: "actor_789",
      surface: "cli",
      task: "task without receipts",
      decision: {
        action: "no_action",
        shouldCreateCandidate: false,
        confidence: 0.1,
        rationale: "none",
        signals: [],
        sourceReceiptIds: undefined,
        supportFiles: []
      },
      recommendation: {
        suggestedAction: "none",
        tier: "none",
        confidence: 0.1,
        evidence: {
          sourceReceiptIds: undefined
        }
      },
      receipt: {
        id: "receipt_1001",
        toolName: "hub.evaluate_skill_forge",
        status: "executed"
      },
      policy: {}
    };

    const compacted = compactSkillForgeEvaluation(evaluation);

    expect(compacted.decision.sourceReceiptIds).toEqual({
      count: 0,
      sample: [],
      truncated: false
    });
    expect(compacted.recommendation?.sourceReceiptIds).toEqual({
      count: 0,
      sample: [],
      truncated: false
    });
  });
});

describe("compactSkillForgeAggregatePayload", () => {
  it("compacts aggregate payload with clusters and cross-actor artifacts", () => {
    const payload = {
      clusters: [
        {
          id: "cluster_1",
          recommendedAction: "promote",
          observationCount: 5,
          sessionCount: 2,
          actorIds: ["actor_1", "actor_2"],
          observationIds: Array.from({ length: 10 }, (_, i) => `obs_${i + 1}`)
        }
      ],
      persisted: 1,
      crossActorArtifacts: [{ id: "artifact_1" }],
      policy: {
        cadence: "daily",
        noGenerativeModel: true
      }
    };

    const compacted = compactSkillForgeAggregatePayload(payload);

    expect(compacted).toEqual({
      persisted: 1,
      clusterCount: 1,
      clusters: [
        {
          id: "cluster_1",
          recommendedAction: "promote",
          observationCount: 5,
          sessionCount: 2,
          actorCount: 2,
          observationIds: {
            count: 10,
            sample: ["obs_1", "obs_2", "obs_3", "obs_4", "obs_5", "obs_6", "obs_7", "obs_8"],
            truncated: true
          }
        }
      ],
      crossActorArtifactCount: 1,
      crossActorArtifacts: [{ id: "artifact_1" }],
      policy: {
        cadence: "daily",
        noGenerativeModel: true
      }
    });
  });

  it("handles non-array actorIds / observationIds gracefully", () => {
    const payload = {
      clusters: [
        {
          id: "cluster_2",
          recommendedAction: "ignore",
          observationCount: 1,
          sessionCount: 1,
          actorIds: undefined as any,
          observationIds: undefined as any
        }
      ],
      persisted: 0,
      crossActorArtifacts: [],
      policy: {
        cadence: "weekly",
        noGenerativeModel: false
      }
    };

    const compacted = compactSkillForgeAggregatePayload(payload);

    expect(compacted.clusters[0]).toEqual({
      id: "cluster_2",
      recommendedAction: "ignore",
      observationCount: 1,
      sessionCount: 1,
      actorCount: undefined,
      observationIds: {
        count: 0,
        sample: [],
        truncated: false
      }
    });
  });
});

describe("invokeToolExitStatus", () => {
  it.each([
    ["executed", 0],
    ["host_execution_ticket", 0],
    ["needs_approval", 1],
    ["blocked", 1],
    ["failed", 1]
  ] as const)("maps the %s decision to exit status %i", (decision, expected) => {
    expect(invokeToolExitStatus({ decision, receipt: { id: "receipt_fixture" } })).toBe(expected);
  });

  // Allowlist, not denylist: a decision this CLI does not recognise cannot prove the tool ran,
  // so a `hub invoke-tool ... && next` chain has to stop on it.
  it.each([
    ["a future decision value", { decision: "queued_for_review" }],
    ["a near-miss spelling", { decision: "Executed" }],
    ["a padded value", { decision: " executed " }],
    ["an empty decision", { decision: "" }],
    ["a missing decision", { receipt: { status: "executed" } }],
    ["a status field instead of a decision", { status: "executed" }],
    ["a null decision", { decision: null }],
    ["a non-string decision", { decision: true }],
    ["a decision nested one level down", { result: { decision: "executed" } }],
    ["an empty envelope", {}],
    ["an array", [{ decision: "executed" }]],
    ["a string", "executed"],
    ["null", null],
    ["undefined", undefined]
  ])("fails closed with exit status 1 for %s", (_label, payload) => {
    expect(invokeToolExitStatus(payload)).toBe(1);
  });

  it("keeps exit status 0 for an executed envelope carrying recovered-write fields", () => {
    // attachRecoveredWrite spreads the durable-write envelope over the invocation envelope; the
    // decision survives, and the tool did run.
    expect(invokeToolExitStatus({
      decision: "executed",
      durableWrite: "committed",
      warning: "Durable write committed, but a later persistence step failed: fixture"
    })).toBe(0);
  });

  it("does not mutate approval and recovery data", () => {
    const payload = {
      decision: "needs_approval",
      approval: { id: "approval_fixture" },
      resumeHandle: "resume_fixture",
      receipt: { status: "blocked" }
    };
    const snapshot = structuredClone(payload);
    expect(invokeToolExitStatus(payload)).toBe(1);
    expect(payload).toEqual(snapshot);
  });
});


describe("isArgvParseError", () => {
  it.each([
    ["an unknown flag", new Error("Nonexistent flag: --workspaceId\nSee more help with --help")],
    ["an unparseable flag value", new Error("Parsing --limit \n\tExpected an integer but received: abc\nSee more help with --help")],
    ["an oclif parse error carrying its parse output", Object.assign(new Error("Missing 1 required arg"), { parse: {} })]
  ])("recognises %s", (_label, error) => {
    expect(isArgvParseError(error)).toBe(true);
  });

  it.each([
    ["a handler failure", new Error("store hydrate failed")],
    ["a message that only mentions parsing", new Error("Failed while Parsing --limit")],
    ["a string", "Nonexistent flag: --x"],
    ["a plain object", { message: "Nonexistent flag: --x", parse: {} }],
    ["undefined", undefined],
    ["null", null]
  ])("does not claim %s", (_label, error) => {
    expect(isArgvParseError(error)).toBe(false);
  });
});

describe("parseErrorMessage", () => {
  it.each([
    ["Nonexistent flag: --workspaceId\nSee more help with --help", "Nonexistent flag: --workspaceId"],
    ["Parsing --limit \n\tExpected an integer but received: abc\nSee more help with --help", "Parsing --limit Expected an integer but received: abc"],
    ["  already one line  ", "already one line"],
    ["", ""]
  ])("flattens %j to %j", (message, expected) => {
    expect(parseErrorMessage(new Error(message))).toBe(expected);
  });
});

describe("redactArgvParseError", () => {
  const fakeToken = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");

  it("removes a credential-shaped value from the message in place", () => {
    const error = new Error(`Parsing --limit \n\tExpected an integer but received: ${fakeToken}\nSee more help with --help`);
    redactArgvParseError(error);
    expect(error.message).not.toContain(fakeToken);
    expect(error.message).not.toContain("FAKE_TEST_TOKEN");
    expect(error.message.length).toBeGreaterThan(0);
  });

  it.each([
    "Nonexistent flag: --workspaceId\nSee more help with --help",
    "Parsing --limit \n\tExpected an integer but received: abc\nSee more help with --help",
    ""
  ])("leaves a message without a secret byte-for-byte unchanged: %j", (message) => {
    const error = new Error(message);
    redactArgvParseError(error);
    expect(error.message).toBe(message);
  });
});

describe("argvRequestsJson", () => {
  it.each([
    [["receipts", "--json"], true],
    [["--json", "receipts", "--limit", "abc"], true],
    [["receipts", "--limit", "abc", "--json", "--", "tail"], true],
    [["receipts"], false],
    [[], false],
    [["receipts", "--", "--json"], false],
    [["receipts", "--jsonl"], false],
    [["receipts", "--json=true"], false]
  ] as const)("argv %j -> %s", (argv, expected) => {
    expect(argvRequestsJson(argv)).toBe(expected);
  });
});

describe("nestedInvocationExitStatus", () => {
  // `hub acp invoke` prints { acpSession, capabilitySnapshot, invocation }: the decision that says
  // whether the tool ran sits one level down, under `invocation`.
  it.each([
    ["executed", 0],
    ["host_execution_ticket", 0],
    ["needs_approval", 1],
    ["blocked", 1],
    ["failed", 1],
    ["queued_for_review", 1],
    ["Executed", 1],
    ["", 1]
  ] as const)("maps a nested %s decision to exit status %i", (decision, expected) => {
    expect(nestedInvocationExitStatus({
      acpSession: { id: "acp_session_fixture" },
      invocation: { decision, receipt: { id: "receipt_fixture" } }
    })).toBe(expected);
  });

  it.each([
    ["a missing invocation", { acpSession: { id: "acp_session_fixture" } }],
    ["a null invocation", { invocation: null }],
    ["an array invocation", { invocation: [{ decision: "executed" }] }],
    ["a string invocation", { invocation: "executed" }],
    ["an invocation without a decision", { invocation: { receipt: { status: "executed" } } }],
    ["a non-string nested decision", { invocation: { decision: true } }],
    ["a decision only at the top level", { decision: "executed" }],
    ["a top-level executed beside a nested needs_approval", { decision: "executed", invocation: { decision: "needs_approval" } }],
    ["a decision nested two levels down", { invocation: { invocation: { decision: "executed" } } }],
    ["an empty payload", {}],
    ["an array payload", [{ invocation: { decision: "executed" } }]],
    ["a string payload", "executed"],
    ["null", null],
    ["undefined", undefined]
  ])("fails closed with exit status 1 for %s", (_label, payload) => {
    expect(nestedInvocationExitStatus(payload)).toBe(1);
  });

  it("does not mutate the payload it reads", () => {
    const payload = {
      acpSession: { id: "acp_session_fixture" },
      invocation: { decision: "needs_approval", approval: { id: "approval_fixture" }, resumeHandle: "resume_fixture" }
    };
    const snapshot = structuredClone(payload);
    expect(nestedInvocationExitStatus(payload)).toBe(1);
    expect(payload).toEqual(snapshot);
  });
});

describe("invocationEnvelopeExitStatus", () => {
  const executedNested = { invocation: { decision: "executed" } };
  const pendingNested = { invocation: { decision: "needs_approval" } };

  it.each([
    ["invoke-tool", { decision: "executed" }, 0],
    ["invoke-tool", { decision: "host_execution_ticket" }, 0],
    ["invoke-tool", { decision: "needs_approval" }, 1],
    ["invoke-tool", executedNested, 1],
    ["acp:invoke", executedNested, 0],
    ["acp-invoke", executedNested, 0],
    ["acp:invoke", pendingNested, 1],
    ["acp-invoke", pendingNested, 1],
    ["acp:invoke", { decision: "executed" }, 1],
    ["acp-invoke", {}, 1],
    ["acp:invoke", null, 1],
    // `invocation-resume` prints the resumed envelope, or a status envelope when nothing resumed.
    ["invocation-resume", { status: "resumed", decision: "executed" }, 0],
    ["invocation-resume", { decision: "host_execution_ticket" }, 0],
    ["invocation-resume", { decision: "needs_approval" }, 1],
    ["invocation-resume", { decision: "blocked", status: "binding_mismatch" }, 1],
    ["invocation-resume", { decision: "blocked", status: "unavailable" }, 1],
    ["invocation-resume", { decision: "failed" }, 1],
    ["invocation-resume", { status: "resume_pending" }, 1],
    ["invocation-resume", { status: "resume_denied" }, 1],
    ["invocation-resume", { status: "resume_expired" }, 1],
    ["invocation-resume", { status: "resume_unknown" }, 1],
    ["invocation-resume", { status: "resume_already_executed" }, 1],
    ["invocation-resume", { status: "executed" }, 1],
    ["invocation-resume", { invocation: { decision: "executed" } }, 1],
    ["invocation-resume", [], 1],
    ["invocation-resume", null, 1]
  ] as const)("reads the %s payload %j as exit status %i", (commandVariant, payload, expected) => {
    expect(invocationEnvelopeExitStatus(commandVariant, payload)).toBe(expected);
  });

  // Every other verb's payload is not an invocation envelope: a `decision` key there means something
  // else (`approval decide` prints the human decision), so this reader must stay out of the way.
  it.each([
    ["approval:decide", { decision: "approved" }],
    ["acp", { descriptor: { tools: [] } }],
    ["acp:descriptor", { descriptor: { tools: [] } }],
    ["acp:session", { acpSession: { id: "acp_session_fixture" } }],
    ["memory:record", { decision: "needs_approval" }],
    // A status read is not a governed call: whatever the status says, the read itself succeeded.
    ["invocation-status", { status: "resume_pending" }],
    ["invocation-status", { status: "resume_denied" }],
    ["invocation-status", { status: "resume_unknown" }],
    ["invocation-status", { decision: "blocked" }],
    ["receipts", []],
    ["", { invocation: { decision: "blocked" } }]
  ])("claims no exit status for the %s verb", (commandVariant, payload) => {
    expect(invocationEnvelopeExitStatus(commandVariant, payload)).toBeUndefined();
  });
});

describe("manifestValidationExitStatus", () => {
  it.each(["recipes-validate", "recipes:validate", "templates-validate", "templates:validate", "skill-validate"])(
    "maps the %s validation result to its shell status",
    (commandVariant) => {
      expect(manifestValidationExitStatus(commandVariant, { valid: true, errors: [] })).toBe(0);
      expect(manifestValidationExitStatus(commandVariant, { valid: false, errors: ["invalid"] })).toBe(1);
    }
  );

  it("does not interpret unrelated payloads as manifest validation results", () => {
    expect(manifestValidationExitStatus("recipes-import", { valid: false })).toBeUndefined();
  });
});

// `hub trigger-register` is one governed `hub.register_trigger` call. Its core label diet
// (kernel/execution/receipts) names neither the tool catalog nor policy, so on a cold live store the
// router's phase-one decision would read an empty catalog. It borrows invoke-tool's diet instead.
describe("trigger-register hydration diet", () => {
  it("hydrates the governed invoke diet, including the tool catalog and policy", () => {
    const governed = cliDispatchHydrationOptionsForLabel("invoke-tool");
    const options = cliDispatchHydrationOptionsForLabel("trigger-register");

    expect(governed.sections?.length).toBeGreaterThan(0);
    expect(options.sections).toEqual(governed.sections);
    expect(options.requiredSections).toEqual(governed.requiredSections);
    expect(options.sections).toEqual(expect.arrayContaining(["kernel", "capabilities", "policy", "receipts"]));
  });

  it("leaves the read-only trigger verbs on their own diets", () => {
    const governed = cliDispatchHydrationOptionsForLabel("invoke-tool").sections;
    for (const command of ["triggers", "inbound-events"]) {
      expect(cliDispatchHydrationOptionsForLabel(command).sections, command).not.toEqual(governed);
    }
  });
});

// The three seat writes are one governed call each. Their core label diets (kernel/workspace/receipts)
// name neither the tool catalog nor policy, so they borrow invoke-tool's diet the same way.
describe("governed crew verb hydration diet", () => {
  it.each(["seat-profile-event", "bind-agent", "revoke-binding"])("%s hydrates the governed invoke diet", (command) => {
    const governed = cliDispatchHydrationOptionsForLabel("invoke-tool");
    const options = cliDispatchHydrationOptionsForLabel(command);

    expect(governed.sections?.length).toBeGreaterThan(0);
    expect(options.sections).toEqual(governed.sections);
    expect(options.requiredSections).toEqual(governed.requiredSections);
    // Catalog + policy for the decision, workspace for the seat rows the pre-check and the tool read.
    expect(options.sections).toEqual(expect.arrayContaining(["kernel", "workspace", "capabilities", "policy", "receipts"]));
  });

  // `seat-profile`, `create-crew` and `add-crew-member` became governed calls too. The crew rows
  // the resource-crew pre-check and tools read sit in resourceAudience, which the invoke diet carries.
  it.each(["seat-profile", "create-crew", "add-crew-member"])("%s hydrates the governed invoke diet", (command) => {
    const governed = cliDispatchHydrationOptionsForLabel("invoke-tool");
    const options = cliDispatchHydrationOptionsForLabel(command);

    expect(options.sections).toEqual(governed.sections);
    expect(options.requiredSections).toEqual(governed.requiredSections);
    expect(options.sections).toEqual(expect.arrayContaining(["kernel", "workspace", "capabilities", "policy", "resourceAudience", "receipts"]));
  });

  it.each(["crew", "seat-profiles"])("leaves %s on its own diet", (command) => {
    expect(cliDispatchHydrationOptionsForLabel(command).sections).not.toEqual(cliDispatchHydrationOptionsForLabel("invoke-tool").sections);
  });
});

describe("createPollWaiter sleep", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sleeps a --pollSeconds interval longer than one timer can span instead of waking after 1 ms", async () => {
    vi.useFakeTimers();
    // 3_000_000 s = 3_000_000_000 ms, above the 2_147_483_647 ms a timer honours.
    const waiter = createPollWaiter(3_000_000);
    try {
      const delay = waiter.intervalMs(Date.now());
      expect(delay).toBe(3_000_000_000);
      let woke = false;
      const sleeping = waiter.sleep(delay).then(() => { woke = true; });

      await vi.advanceTimersByTimeAsync(60_000);
      expect(woke).toBe(false);
      await vi.advanceTimersByTimeAsync(delay - 60_000 - 1);
      expect(woke).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await sleeping;
      expect(woke).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      waiter.done();
    }
  });

  it("wakes a long sleep on SIGINT and leaves no timer behind", async () => {
    vi.useFakeTimers();
    const waiter = createPollWaiter(3_000_000);
    try {
      const sleeping = waiter.sleep(waiter.intervalMs(Date.now()));
      // Past the first slice, so the timer SIGINT has to clear is a re-armed one.
      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS + 1_000);
      process.emit("SIGINT");
      await sleeping;
      expect(waiter.isInterrupted()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      waiter.done();
    }
  });
});
