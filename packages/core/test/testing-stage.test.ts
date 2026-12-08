import { describe, expect, it } from "vitest";
import {
  countTestingStageNotesForSession,
  effectiveTestingStageMinimum,
  DEFAULT_TESTING_STAGE_MIN_NOTES,
  DEFAULT_TESTING_STAGE_NUDGE_EVERY_N,
  DEFAULT_TESTING_STAGE_SESSIONLESS_LOOKBACK_MS,
  nextTestingStageReinforcementBucket,
  parseTestingStageOverride,
  renderTestingStageBriefing,
  renderTestingStageCloseout,
  renderTestingStageFrictionNudge,
  renderTestingStageReinforcement,
  renderTestingStageSessionStartLine,
  resolveTestingStage,
  testingStageActivityForSession,
  testingStageFromEnv,
  testingStageTransportForSurface,
  TESTING_STAGE_ENV,
  TESTING_STAGE_OFF,
  TESTING_STAGE_REINFORCEMENT_BUCKET_KEY,
  type TestingStageConfig
} from "../src/testing-stage.js";
import { countTokens } from "../src/tokenizer.js";
import type { AgentHarnessProfile, HookEventRecord, ScratchpadNote, ToolCallReceipt } from "../src/types.js";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const OTHER_WORKSPACE = "22222222-2222-4222-8222-222222222222";
const SESSION = "session-a";
const ACTOR = "44444444-4444-4444-8444-444444444444";

function profileWith(testingStage: AgentHarnessProfile["rules"]["testingStage"]): Pick<AgentHarnessProfile, "rules"> {
  return {
    rules: {
      requireHubForTools: true,
      requireReceipts: true,
      blockRawCredentials: true,
      ...(testingStage ? { testingStage } : {})
    }
  };
}

function stageOn(overrides: Partial<TestingStageConfig> = {}): TestingStageConfig {
  return {
    enabled: true,
    minNotesPerSession: DEFAULT_TESTING_STAGE_MIN_NOTES,
    nudgeEveryNToolCalls: DEFAULT_TESTING_STAGE_NUDGE_EVERY_N,
    source: "profile",
    ...overrides
  };
}

function note(overrides: Partial<ScratchpadNote> = {}): ScratchpadNote {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    workspaceId: WORKSPACE,
    scope: "global",
    ownerId: "44444444-4444-4444-8444-444444444444",
    createdBy: "44444444-4444-4444-8444-444444444444",
    surface: "claude-code",
    runtimeFamily: "coding-agent",
    sessionId: SESSION,
    kind: "friction",
    status: "open",
    title: "t",
    body: "b",
    sourceReceiptIds: [],
    createdAt: "2026-07-26T00:00:00.000Z",
    updatedAt: "2026-07-26T00:00:00.000Z",
    ...overrides
  } as ScratchpadNote;
}

function hookEvent(overrides: Partial<HookEventRecord> = {}): HookEventRecord {
  return {
    id: "55555555-5555-4555-8555-555555555555",
    workspaceId: WORKSPACE,
    scope: "global",
    actorId: "44444444-4444-4444-8444-444444444444",
    surface: "claude-code",
    sessionId: SESSION as HookEventRecord["sessionId"],
    eventName: "PostToolUse",
    decision: "record",
    reason: "r",
    createdAt: "2026-07-26T00:00:00.000Z",
    ...overrides
  } as HookEventRecord;
}

function receipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  return {
    id: "66666666-6666-4666-8666-666666666666",
    workspaceId: WORKSPACE,
    actorId: "44444444-4444-4444-8444-444444444444",
    sessionId: SESSION,
    toolName: "test.write",
    riskLevel: "write",
    inputHash: "input",
    status: "executed",
    startedAt: "2026-07-26T00:00:00.000Z",
    ...overrides
  } as ToolCallReceipt;
}

describe("parseTestingStageOverride", () => {
  it.each(["1", "true", "on", "yes", "ON", "  True  "])("reads %s as on", (raw) => {
    expect(parseTestingStageOverride(raw)).toBe(true);
  });

  it.each(["0", "false", "off", "no", "OFF", " No "])("reads %s as off", (raw) => {
    expect(parseTestingStageOverride(raw)).toBe(false);
  });

  it.each([undefined, null, "", "   ", "opne", "maybe", "2"])(
    "treats %s as unset rather than on, so a typo cannot switch the stage on",
    (raw) => {
      expect(parseTestingStageOverride(raw as string | null | undefined)).toBeUndefined();
    }
  );
});

describe("resolveTestingStage", () => {
  it("defaults to off with no profile and no env", () => {
    const config = resolveTestingStage();
    expect(config.enabled).toBe(false);
    expect(config.source).toBe("default");
  });

  it("stays off for a profile that carries no testingStage rules", () => {
    expect(resolveTestingStage({ profile: profileWith(undefined) }).enabled).toBe(false);
  });

  it("turns on from the durable profile flag", () => {
    const config = resolveTestingStage({ profile: profileWith({ enabled: true }) });
    expect(config).toMatchObject({
      enabled: true,
      source: "profile",
      minNotesPerSession: DEFAULT_TESTING_STAGE_MIN_NOTES,
      nudgeEveryNToolCalls: DEFAULT_TESTING_STAGE_NUDGE_EVERY_N
    });
  });

  it("lets the env override turn the stage on when the hub flag is absent", () => {
    const config = resolveTestingStage({ env: { [TESTING_STAGE_ENV]: "on" } });
    expect(config.enabled).toBe(true);
    expect(config.source).toBe("env");
  });

  it("lets the env override turn the stage OFF while the hub flag is on", () => {
    const config = resolveTestingStage({
      profile: profileWith({ enabled: true }),
      env: { [TESTING_STAGE_ENV]: "off" }
    });
    expect(config.enabled).toBe(false);
    expect(config.source).toBe("env");
  });

  it("keeps the profile's tuning when the env override switches the stage on", () => {
    const config = resolveTestingStage({
      profile: profileWith({ enabled: false, label: "hub v1", minNotesPerSession: 5, nudgeEveryNToolCalls: 4 }),
      env: { [TESTING_STAGE_ENV]: "on" }
    });
    expect(config).toMatchObject({ enabled: true, label: "hub v1", minNotesPerSession: 5, nudgeEveryNToolCalls: 4 });
  });

  it("ignores an unrecognized env value and falls back to the hub flag", () => {
    const config = resolveTestingStage({
      profile: profileWith({ enabled: true }),
      env: { [TESTING_STAGE_ENV]: "opne" }
    });
    expect(config.enabled).toBe(true);
    expect(config.source).toBe("profile");
  });

  it.each([
    [-3, 0],
    [0, 0],
    [7, 7],
    [99, 10],
    [Number.NaN, DEFAULT_TESTING_STAGE_MIN_NOTES]
  ])("clamps minNotesPerSession %s to %s", (raw, expected) => {
    const config = resolveTestingStage({ profile: profileWith({ enabled: true, minNotesPerSession: raw }) });
    expect(config.minNotesPerSession).toBe(expected);
  });

  it.each([
    [0, 1],
    [1, 1],
    [500, 100],
    [Number.POSITIVE_INFINITY, DEFAULT_TESTING_STAGE_NUDGE_EVERY_N]
  ])("clamps nudgeEveryNToolCalls %s to %s", (raw, expected) => {
    const config = resolveTestingStage({ profile: profileWith({ enabled: true, nudgeEveryNToolCalls: raw }) });
    expect(config.nudgeEveryNToolCalls).toBe(expected);
  });

  it("normalizes whitespace in the label and drops a blank one", () => {
    expect(resolveTestingStage({ profile: profileWith({ enabled: true, label: "  hub   v1  " }) }).label).toBe("hub v1");
    expect(resolveTestingStage({ profile: profileWith({ enabled: true, label: "   " }) }).label).toBeUndefined();
  });

  it("truncates an over-long label rather than injecting it whole", () => {
    const label = resolveTestingStage({ profile: profileWith({ enabled: true, label: "x".repeat(400) }) }).label;
    expect(label).toHaveLength(120);
  });

  it("reads process.env through testingStageFromEnv", () => {
    expect(testingStageFromEnv({ [TESTING_STAGE_ENV]: "1" }).enabled).toBe(true);
    expect(testingStageFromEnv({}).enabled).toBe(false);
  });

  it("uses process.env when runtime callers resolve a profile without passing an env bag", () => {
    const previous = process.env[TESTING_STAGE_ENV];
    try {
      process.env[TESTING_STAGE_ENV] = "on";
      expect(resolveTestingStage({ profile: profileWith({ enabled: false }) })).toMatchObject({
        enabled: true,
        source: "env"
      });
      process.env[TESTING_STAGE_ENV] = "off";
      expect(resolveTestingStage({ profile: profileWith({ enabled: true }) })).toMatchObject({
        enabled: false,
        source: "env"
      });
    } finally {
      if (previous === undefined) delete process.env[TESTING_STAGE_ENV];
      else process.env[TESTING_STAGE_ENV] = previous;
    }
  });
});

describe("activity-scaled testing-stage minimum", () => {
  it.each([
    [{ governedToolCallCount: 0, writeRiskReceiptCount: 0 }, 0],
    [{ governedToolCallCount: 2, writeRiskReceiptCount: 0 }, 0],
    [{ governedToolCallCount: 3, writeRiskReceiptCount: 0 }, 1],
    [{ governedToolCallCount: 8, writeRiskReceiptCount: 0 }, 2],
    [{ governedToolCallCount: 13, writeRiskReceiptCount: 0 }, 3],
    [{ governedToolCallCount: 0, writeRiskReceiptCount: 1 }, 1],
    [{ governedToolCallCount: 0, writeRiskReceiptCount: 4 }, 3]
  ])("ramps configured target by governed activity %j", (activity, expected) => {
    expect(effectiveTestingStageMinimum(3, activity)).toBe(expected);
  });

  it("applies the effective minimum inside resolution while preserving config-only inspection", () => {
    const profile = profileWith({ enabled: true, minNotesPerSession: 3 });
    expect(resolveTestingStage({ profile }).minNotesPerSession).toBe(3);
    expect(resolveTestingStage({ profile, activity: { governedToolCallCount: 1, writeRiskReceiptCount: 0 } }).minNotesPerSession).toBe(0);
  });

  it("counts only same-session governed calls and write/destructive receipts", () => {
    const dataset = {
      hookEvents: [
      hookEvent({ eventName: "PostToolUse", workspaceId: WORKSPACE, sessionId: SESSION }),
      hookEvent({ eventName: "PreToolUse", workspaceId: WORKSPACE, sessionId: SESSION }),
      hookEvent({ eventName: "PostToolUse", workspaceId: WORKSPACE, sessionId: "other" })
      ],
      receipts: [
      receipt({ riskLevel: "write", workspaceId: WORKSPACE, sessionId: SESSION }),
      receipt({ riskLevel: "destructive", workspaceId: WORKSPACE, sessionId: SESSION }),
      receipt({ riskLevel: "read", workspaceId: WORKSPACE, sessionId: SESSION }),
      receipt({ riskLevel: "write", workspaceId: WORKSPACE, sessionId: "other" })
      ]
    };
    expect(testingStageActivityForSession(dataset, { workspaceId: WORKSPACE, sessionId: SESSION })).toEqual({
      governedToolCallCount: 1,
      writeRiskReceiptCount: 2
    });
  });
});

describe("countTestingStageNotesForSession", () => {
  it("counts only this workspace's notes for this session", () => {
    const dataset = {
      scratchpadNotes: [
        note({ id: "a1111111-1111-4111-8111-111111111111" }),
        note({ id: "a2222222-2222-4222-8222-222222222222" }),
        note({ id: "a3333333-3333-4333-8333-333333333333", sessionId: "other-session" }),
        note({ id: "a4444444-4444-4444-8444-444444444444", workspaceId: OTHER_WORKSPACE })
      ]
    };
    expect(countTestingStageNotesForSession(dataset, { workspaceId: WORKSPACE, sessionId: SESSION })).toBe(2);
  });

  it("returns 0 for a sessionless or blank-session call", () => {
    const dataset = { scratchpadNotes: [note()] };
    expect(countTestingStageNotesForSession(dataset, { workspaceId: WORKSPACE })).toBe(0);
    expect(countTestingStageNotesForSession(dataset, { workspaceId: WORKSPACE, sessionId: "   " })).toBe(0);
  });

  it("falls back to recent notes from the same actor and workspace when the caller is sessionless", () => {
    const now = "2026-07-26T06:00:00.000Z";
    const recent = "2026-07-26T01:00:00.000Z";
    const stale = new Date(Date.parse(now) - DEFAULT_TESTING_STAGE_SESSIONLESS_LOOKBACK_MS - 1).toISOString();
    const dataset = {
      scratchpadNotes: [
        note({ id: "a1111111-1111-4111-8111-111111111111", sessionId: "minted-a", createdAt: recent }),
        note({ id: "a2222222-2222-4222-8222-222222222222", sessionId: undefined, createdAt: recent }),
        note({ id: "a3333333-3333-4333-8333-333333333333", createdBy: "other-actor", createdAt: recent }),
        note({ id: "a4444444-4444-4444-8444-444444444444", workspaceId: OTHER_WORKSPACE, createdAt: recent }),
        note({ id: "a5555555-5555-4555-8555-555555555555", createdAt: stale })
      ]
    };

    expect(countTestingStageNotesForSession(dataset, {
      workspaceId: WORKSPACE,
      actorId: ACTOR,
      now
    })).toBe(2);
  });

  it("tolerates a dataset with no scratchpad notes at all", () => {
    expect(
      countTestingStageNotesForSession({ scratchpadNotes: undefined as unknown as ScratchpadNote[] }, {
        workspaceId: WORKSPACE,
        sessionId: SESSION
      })
    ).toBe(0);
  });
});

describe("nextTestingStageReinforcementBucket", () => {
  const config = stageOn({ nudgeEveryNToolCalls: 3, minNotesPerSession: 2 });

  function datasetWithToolCalls(count: number, extra: HookEventRecord[] = []) {
    return {
      hookEvents: [
        ...Array.from({ length: count }, (_, index) =>
          hookEvent({ id: `b${index}`.padEnd(36, "0") as HookEventRecord["id"] })
        ),
        ...extra
      ]
    };
  }

  it("stays silent below the first threshold", () => {
    expect(
      nextTestingStageReinforcementBucket(datasetWithToolCalls(2), {
        config,
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        notesThisSession: 0
      })
    ).toBeUndefined();
  });

  it("fires bucket 1 once the tool-call threshold is crossed", () => {
    expect(
      nextTestingStageReinforcementBucket(datasetWithToolCalls(3), {
        config,
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        notesThisSession: 0
      })
    ).toBe(1);
  });

  it("does not re-fire a bucket already spent by an earlier prompt", () => {
    const spent = hookEvent({
      id: "c1111111-1111-4111-8111-111111111111",
      eventName: "UserPromptSubmit",
      metadata: { [TESTING_STAGE_REINFORCEMENT_BUCKET_KEY]: 1 }
    });
    expect(
      nextTestingStageReinforcementBucket(datasetWithToolCalls(4, [spent]), {
        config,
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        notesThisSession: 0
      })
    ).toBeUndefined();
  });

  it("advances to the next bucket after more tool calls", () => {
    const spent = hookEvent({
      id: "c2222222-2222-4222-8222-222222222222",
      eventName: "UserPromptSubmit",
      metadata: { [TESTING_STAGE_REINFORCEMENT_BUCKET_KEY]: 1 }
    });
    expect(
      nextTestingStageReinforcementBucket(datasetWithToolCalls(6, [spent]), {
        config,
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        notesThisSession: 0
      })
    ).toBe(2);
  });

  it("stays silent once the session hit its note target", () => {
    expect(
      nextTestingStageReinforcementBucket(datasetWithToolCalls(9), {
        config,
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        notesThisSession: 2
      })
    ).toBeUndefined();
  });

  it("stays silent when the stage is off", () => {
    expect(
      nextTestingStageReinforcementBucket(datasetWithToolCalls(9), {
        config: TESTING_STAGE_OFF,
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        notesThisSession: 0
      })
    ).toBeUndefined();
  });

  it("stays silent without a session id — there is no bucket budget to spend", () => {
    expect(
      nextTestingStageReinforcementBucket(datasetWithToolCalls(9), {
        config,
        workspaceId: WORKSPACE,
        notesThisSession: 0
      })
    ).toBeUndefined();
  });

  it("ignores tool calls from a different session and workspace", () => {
    const foreign = [
      hookEvent({ id: "d1111111-1111-4111-8111-111111111111", sessionId: "other" as HookEventRecord["sessionId"] }),
      hookEvent({ id: "d2222222-2222-4222-8222-222222222222", workspaceId: OTHER_WORKSPACE })
    ];
    expect(
      nextTestingStageReinforcementBucket({ hookEvents: foreign }, {
        config,
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        notesThisSession: 0
      })
    ).toBeUndefined();
  });
});

describe("renderTestingStageBriefing", () => {
  it("renders nothing while the stage is off", () => {
    expect(renderTestingStageBriefing(TESTING_STAGE_OFF)).toBeUndefined();
  });

  it("names the CLI verbs on a filesystem surface", () => {
    const text = renderTestingStageBriefing(stageOn(), "cli")!;
    expect(text).toContain("hub scratchpad write --kind");
    expect(text).toContain("hub report-tool-issue --tool");
    expect(text).not.toContain("hub_scratchpad_write");
  });

  it("names the MCP tools on a desktop surface", () => {
    const text = renderTestingStageBriefing(stageOn(), "mcp")!;
    expect(text).toContain("hub_scratchpad_write");
    expect(text).toContain("hub_report_tool_issue");
    expect(text).not.toContain("hub scratchpad write --kind");
  });

  it("states the per-session target", () => {
    expect(renderTestingStageBriefing(stageOn({ minNotesPerSession: 3 }))).toContain("at least 3 notes per session");
    expect(renderTestingStageBriefing(stageOn({ minNotesPerSession: 1 }))).toContain("at least 1 note per session");
  });

  it("drops the target sentence when the target is zero", () => {
    const text = renderTestingStageBriefing(stageOn({ minNotesPerSession: 0 }))!;
    expect(text).toContain("no per-session target");
    expect(text).not.toContain("at least 0");
  });

  it("surfaces the configured label in the heading", () => {
    expect(renderTestingStageBriefing(stageOn({ label: "hub v1" }))).toContain("hub v1 — internal testing stage");
    expect(renderTestingStageBriefing(stageOn())).toContain("INTERNAL TESTING STAGE");
  });

  it("lists praise as a reportable outcome so the signal is not failure-only", () => {
    expect(renderTestingStageBriefing(stageOn())).toContain("praise is signal too");
  });
});

/**
 * W0.2 (brief contract 5): the briefing is ~337 mixed tokens of REQUIRED session-start copy, which
 * is the largest single reason the optional sections had ~141 tokens to share. It earns that on the
 * first turn; on a resume/clear/compact SessionStart the agent has already read it, so the fold
 * keeps the actionable half and gives the rest back.
 */
describe("renderTestingStageSessionStartLine", () => {
  it("renders nothing while the stage is off", () => {
    expect(renderTestingStageSessionStartLine(TESTING_STAGE_OFF)).toBeUndefined();
  });

  it("is one line, and materially cheaper than the briefing it folds", () => {
    const folded = renderTestingStageSessionStartLine(stageOn())!;
    const briefing = renderTestingStageBriefing(stageOn())!;

    expect(folded.split("\n")).toHaveLength(1);
    expect(briefing.split("\n").length).toBeGreaterThan(1);
    // Not a cosmetic trim: the fold must actually buy back the room the prewarm floor needs.
    expect(countTokens(briefing, "mixed") - countTokens(folded, "mixed")).toBeGreaterThan(150);
  });

  it("keeps every ACTIONABLE fact the briefing carries", () => {
    const folded = renderTestingStageSessionStartLine(stageOn({ minNotesPerSession: 2 }), "cli")!;

    expect(folded.toLowerCase()).toContain("internal testing stage");
    expect(folded).toContain("hub scratchpad write --kind");
    expect(folded).toContain("hub report-tool-issue --tool");
    expect(folded).toContain("Target: 2 notes this session.");
  });

  it("names the MCP tools on a desktop surface", () => {
    const folded = renderTestingStageSessionStartLine(stageOn(), "mcp")!;

    expect(folded).toContain("hub_scratchpad_write");
    expect(folded).toContain("hub_report_tool_issue");
    expect(folded).not.toContain("hub scratchpad write --kind");
  });

  it("drops the target clause when there is no per-session target", () => {
    const folded = renderTestingStageSessionStartLine(stageOn({ minNotesPerSession: 0 }))!;

    expect(folded).not.toContain("Target:");
    expect(folded).not.toContain("0 note");
  });

  it("singularises a one-note target", () => {
    expect(renderTestingStageSessionStartLine(stageOn({ minNotesPerSession: 1 })))
      .toContain("Target: 1 note this session.");
  });

  it("surfaces the configured label the same way the briefing does", () => {
    expect(renderTestingStageSessionStartLine(stageOn({ label: "hub v1" })))
      .toContain("hub v1 — internal testing stage");
    expect(renderTestingStageSessionStartLine(stageOn())).toContain("Internal testing stage");
  });
});

describe("renderTestingStageReinforcement", () => {
  it("renders nothing while the stage is off", () => {
    expect(renderTestingStageReinforcement(TESTING_STAGE_OFF, { notesThisSession: 0 })).toBeUndefined();
  });

  it("renders nothing once the session reached its target", () => {
    expect(
      renderTestingStageReinforcement(stageOn({ minNotesPerSession: 2 }), { notesThisSession: 2 })
    ).toBeUndefined();
  });

  it("says nothing has been logged yet on a silent session", () => {
    const text = renderTestingStageReinforcement(stageOn(), { notesThisSession: 0 })!;
    expect(text).toContain("nothing logged yet this session");
  });

  it("reports progress toward the target on a partly-logged session", () => {
    const text = renderTestingStageReinforcement(stageOn({ minNotesPerSession: 3 }), { notesThisSession: 1 })!;
    expect(text).toContain("1 logged, 2 short of target");
  });

  it("stays a single line so it cannot crowd out real prompt context", () => {
    const text = renderTestingStageReinforcement(stageOn(), { notesThisSession: 0 })!;
    expect(text.split("\n")).toHaveLength(1);
  });
});

describe("renderTestingStageFrictionNudge", () => {
  it("renders nothing while the stage is off", () => {
    expect(renderTestingStageFrictionNudge(TESTING_STAGE_OFF, { toolName: "Bash" })).toBeUndefined();
  });

  it("names the tool that just failed on the CLI transport", () => {
    const text = renderTestingStageFrictionNudge(stageOn(), { toolName: "hub_invoke_tool", transport: "cli" })!;
    expect(text).toContain("hub_invoke_tool");
    expect(text).not.toContain("<native-or-MCP identifier>");
  });

  it("names the tool on the MCP transport too", () => {
    const text = renderTestingStageFrictionNudge(stageOn(), { toolName: "hub_scratchpad_list", transport: "mcp" })!;
    expect(text).toContain("hub_scratchpad_list");
  });

  it("falls back to the generic call when the tool name is unknown", () => {
    const text = renderTestingStageFrictionNudge(stageOn(), {})!;
    expect(text).toContain("hub report-tool-issue");
  });
});

describe("testingStageTransportForSurface", () => {
  it.each(["claude-code", "codex", "hermes", "openclaw", "cli", "skill"] as const)(
    "gives %s the CLI verbs it can actually run",
    (surface) => {
      expect(testingStageTransportForSurface(surface)).toBe("cli");
    }
  );

  it.each(["mcp", "claude-desktop", "chatgpt-desktop", "cursor", "web", "claude-managed-agent"] as const)(
    "gives %s the MCP tool names — a CLI verb it cannot run would be dead copy",
    (surface) => {
      expect(testingStageTransportForSurface(surface)).toBe("mcp");
    }
  );

  it("defaults an unknown surface to MCP rather than inventing a shell", () => {
    expect(testingStageTransportForSurface(undefined)).toBe("mcp");
  });
});

describe("renderTestingStageCloseout", () => {
  it("renders nothing while the stage is off", () => {
    expect(renderTestingStageCloseout(TESTING_STAGE_OFF, { notesThisSession: 0 })).toBeUndefined();
  });

  it("renders nothing when the session already logged something", () => {
    expect(renderTestingStageCloseout(stageOn(), { notesThisSession: 1 })).toBeUndefined();
  });

  it("asks for one note, with a praise fallback, on a silent session", () => {
    const text = renderTestingStageCloseout(stageOn(), { notesThisSession: 0 })!;
    expect(text).toContain("logged no hub feedback");
    expect(text).toContain("kind=praise");
  });
});
