import { describe, expect, it } from "vitest";

import {
  BUFFERED_HARNESS_STDIN_ENV,
  buildHarnessContextInjection,
  buildHarnessContextInjectionResult,
  harnessEventByCommand,
  harnessTelemetry,
  isHarnessHookCommand,
  parseHarnessHookPayload,
  readHarnessStdin
} from "../src/harness-hook.js";
import { fleetHookScope } from "../src/harness-hook-core.js";
import { countTokens, selectSkillHints } from "@serai/core";
import type { ContextBundle } from "@serai/core";

type MemoryFixture = { subject: string; content: string };

function admittedMemoryItems(memories: readonly MemoryFixture[]) {
  return memories.map((memory, index) => ({
    id: `retr_fixture_${index}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    sourceKind: "memories",
    sourceId: `memory_fixture_${index}`,
    citationId: `cite_memory_fixture_${index}`,
    title: memory.subject,
    content: memory.content,
    score: 1,
    tokenCount: 10,
    scopePath: `memories/memory_fixture_${index}`,
    semanticPath: "project.fact",
    redactedForEmbedding: false
  }));
}

describe("harnessEventByCommand / isHarnessHookCommand", () => {
  it.each([
    ["hook-start", "SessionStart"],
    ["hook-prompt", "UserPromptSubmit"],
    ["hook-pretool", "PreToolUse"],
    ["hook-permission-request", "PermissionRequest"],
    ["hook-posttool", "PostToolUse"],
    ["hook-stop", "Stop"],
    ["hook-precompact", "PreCompact"],
    // Automation-runtime lifecycle over the CLI surface (Hermes/OpenClaw).
    ["hook-subagent-start", "SubagentStart"],
    ["hook-subagent-stop", "SubagentStop"],
    ["hook-postcompact", "PostCompact"]
  ] as const)("maps %s -> %s", (command, event) => {
    expect(harnessEventByCommand[command]).toBe(event);
    expect(isHarnessHookCommand(command)).toBe(true);
  });

  it.each(["status", "context", "connect", "doctor", ""])("is not a harness command: %s", (command) => {
    expect(isHarnessHookCommand(command)).toBe(false);
  });
});

describe("readHarnessStdin", () => {
  it("replays the dev launcher's complete in-process payload exactly once", async () => {
    const raw = JSON.stringify({ cwd: "/tmp/β-repo", padding: "x".repeat(256 * 1024), tool_name: "Bash" });
    process.env[BUFFERED_HARNESS_STDIN_ENV] = Buffer.from(raw, "utf8").toString("base64");
    try {
      await expect(readHarnessStdin()).resolves.toBe(raw);
      expect(process.env[BUFFERED_HARNESS_STDIN_ENV]).toBeUndefined();
    } finally {
      delete process.env[BUFFERED_HARNESS_STDIN_ENV];
    }
  });
});

describe("parseHarnessHookPayload", () => {
  it("parses the snake_case shape the harnesses actually send", () => {
    const raw = JSON.stringify({
      session_id: "sess_1",
      tool_name: "mcp__github__push_branch",
      tool_input: { branch: "feat/x" },
      tool_response: { ok: true },
      prompt: "ship it"
    });
    expect(parseHarnessHookPayload(raw)).toEqual({
      sessionId: "sess_1",
      toolName: "mcp__github__push_branch",
      toolInput: { branch: "feat/x" },
      toolOutput: { ok: true },
      task: "ship it"
    });
  });

  it("accepts camelCase aliases", () => {
    const raw = JSON.stringify({ sessionId: "s", toolName: "Write", toolInput: { file_path: "/a" }, toolOutput: 1, task: "t" });
    expect(parseHarnessHookPayload(raw)).toEqual({
      sessionId: "s",
      toolName: "Write",
      toolInput: { file_path: "/a" },
      toolOutput: 1,
      task: "t"
    });
  });

  it("preserves an explicit null goal lens from snake or camel case payloads", () => {
    expect(parseHarnessHookPayload(JSON.stringify({ goal_id: null })).goalId).toBeNull();
    expect(parseHarnessHookPayload(JSON.stringify({ goalId: null })).goalId).toBeNull();
    expect(parseHarnessHookPayload(JSON.stringify({})).goalId).toBeUndefined();
  });

  it("captures only canonical staged Hermes skill pending ids", () => {
    expect(parseHarnessHookPayload(JSON.stringify({
      hermes_skill_pending_id: "a1b2c3d4"
    })).hermesSkillPendingId).toBe("a1b2c3d4");
    expect(parseHarnessHookPayload(JSON.stringify({
      hermesSkillPendingId: "deadbeef"
    })).hermesSkillPendingId).toBe("deadbeef");
    expect(parseHarnessHookPayload(JSON.stringify({
      hermes_skill_pending_id: "../../escape"
    })).hermesSkillPendingId).toBeUndefined();
    expect(parseHarnessHookPayload(JSON.stringify({
      hermes_skill_pending_id: "ABCDEF12"
    })).hermesSkillPendingId).toBeUndefined();
  });

  it("prefers tool_response over tool_output for the output field", () => {
    const raw = JSON.stringify({ tool_response: "resp", tool_output: "out" });
    expect(parseHarnessHookPayload(raw).toolOutput).toBe("resp");
  });

  it("captures explicitly used citation ids in snake and camel forms", () => {
    expect(parseHarnessHookPayload(JSON.stringify({ used_citation_ids: ["citation_a", "citation_b"] })).usedCitationIds).toEqual([
      "citation_a",
      "citation_b"
    ]);
    expect(parseHarnessHookPayload(JSON.stringify({ usedCitationIds: "citation_c,citation_d" })).usedCitationIds).toEqual([
      "citation_c",
      "citation_d"
    ]);
    expect(parseHarnessHookPayload(JSON.stringify({ retrieval_receipt_id: "retrieval_exact" })).retrievalReceiptId)
      .toBe("retrieval_exact");
    expect(parseHarnessHookPayload(JSON.stringify({ retrievalReceiptId: "retrieval_camel" })).retrievalReceiptId)
      .toBe("retrieval_camel");
  });

  it.each([["", "empty"], ["   ", "whitespace"], ["{ not json", "malformed"], ["[1,2,3]", "non-object"], ["42", "scalar"]])(
    "returns an empty payload for %s input (%s) - never throws",
    (raw) => {
      expect(parseHarnessHookPayload(raw)).toEqual({});
    }
  );

  it("ignores non-string scalar fields rather than coercing them", () => {
    const raw = JSON.stringify({ tool_name: 123, session_id: false, prompt: { nested: true } });
    const parsed = parseHarnessHookPayload(raw);
    expect(parsed.toolName).toBeUndefined();
    expect(parsed.sessionId).toBeUndefined();
    expect(parsed.task).toBeUndefined();
  });

  it("captures the load-bearing telemetry fields the harnesses send (dogfood-recon R10)", () => {
    const raw = JSON.stringify({
      cwd: "/Users/me/repo",
      permission_mode: "acceptEdits",
      turn_id: "turn_9",
      tool_use_id: "tu_42",
      source: "startup",
      trigger: "manual",
      transcript_path: "/tmp/t.jsonl",
      model: "claude-opus-4-8",
      hook_event_name: "PreToolUse"
    });
    const parsed = parseHarnessHookPayload(raw);
    expect(parsed.cwd).toBe("/Users/me/repo");
    expect(parsed.permissionMode).toBe("acceptEdits");
    expect(parsed.turnId).toBe("turn_9");
    expect(parsed.toolUseId).toBe("tu_42");
    expect(parsed.source).toBe("startup");
    expect(parsed.trigger).toBe("manual");
    expect(parsed.transcriptPath).toBe("/tmp/t.jsonl");
    expect(parsed.model).toBe("claude-opus-4-8");
    expect(parsed.hookEventName).toBe("PreToolUse");
  });

  it("captures delegation identifiers for SubagentStart brief injection", () => {
    const raw = JSON.stringify({
      delegation_task_id: "task_delegate_lane",
      run_id: "run_delegate_lane",
      fan_out_group_id: "fog_lane",
      subagent_session_id: "sess_child_lane"
    });
    const parsed = parseHarnessHookPayload(raw);
    expect(parsed.delegationTaskId).toBe("task_delegate_lane");
    expect(parsed.runId).toBe("run_delegate_lane");
    expect(parsed.fanOutGroupId).toBe("fog_lane");
    expect(parsed.subagentSessionId).toBe("sess_child_lane");
  });

  it("accepts camelCase aliases for the telemetry fields", () => {
    const raw = JSON.stringify({ permissionMode: "default", turnId: "t1", toolUseId: "u1", transcriptPath: "/x" });
    const parsed = parseHarnessHookPayload(raw);
    expect(parsed.permissionMode).toBe("default");
    expect(parsed.turnId).toBe("t1");
    expect(parsed.toolUseId).toBe("u1");
    expect(parsed.transcriptPath).toBe("/x");
  });

  // D9 closeout enforcement guard 1: Claude Code re-fires Stop with stop_hook_active:true after a
  // stop-hook block; the parser must surface it so the enforcement never blocks the re-fire.
  it("parses stop_hook_active in snake and camel forms, boolean-strict", () => {
    expect(parseHarnessHookPayload(JSON.stringify({ stop_hook_active: true })).stopHookActive).toBe(true);
    expect(parseHarnessHookPayload(JSON.stringify({ stop_hook_active: false })).stopHookActive).toBe(false);
    expect(parseHarnessHookPayload(JSON.stringify({ stopHookActive: true })).stopHookActive).toBe(true);
    // Non-boolean shapes fail open to undefined rather than truthiness-coercing.
    expect(parseHarnessHookPayload(JSON.stringify({ stop_hook_active: "true" })).stopHookActive).toBeUndefined();
    expect(parseHarnessHookPayload(JSON.stringify({ session_id: "s" })).stopHookActive).toBeUndefined();
  });
});

describe("fleetHookScope", () => {
  const payload = {
    sessionId: "native-session",
    runId: "payload-run",
    delegationTaskId: "payload-task"
  };

  it("uses explicit flags, then trusted lane environment, before native Claude payload scope in fleets", () => {
    expect(fleetHookScope(
      payload,
      { session: "flag-session", runId: "flag-run", taskId: "flag-task" },
      {
        SERAI_FLEET_MANIFEST: "/tmp/fleet.json",
        SERAI_SESSION_ID: "lane-session",
        SERAI_RUN_ID: "lane-run",
        SERAI_TASK_ID: "lane-task"
      }
    )).toEqual({
      sessionId: "flag-session",
      runId: "flag-run",
      taskId: "flag-task"
    });

    expect(fleetHookScope(
      payload,
      {},
      {
        SERAI_FLEET_MANIFEST: "/tmp/fleet.json",
        SERAI_SESSION_ID: "lane-session",
        SERAI_RUN_ID: "lane-run",
        SERAI_TASK_ID: "lane-task"
      }
    )).toEqual({
      sessionId: "lane-session",
      runId: "lane-run",
      taskId: "lane-task"
    });
  });

  it("keeps non-fleet payload-first precedence unchanged", () => {
    expect(fleetHookScope(
      payload,
      { session: "flag-session", runId: "flag-run", taskId: "flag-task" },
      {
        SERAI_SESSION_ID: "ambient-session",
        SERAI_RUN_ID: "ambient-run",
        SERAI_TASK_ID: "ambient-task"
      }
    )).toEqual({
      sessionId: "native-session",
      runId: "payload-run",
      taskId: "payload-task"
    });
  });

  it("ignores malformed blank fleet identifiers and falls back without coercion", () => {
    expect(fleetHookScope(
      payload,
      { session: 42, runId: false, taskId: {} },
      {
        SERAI_FLEET_MANIFEST: "/tmp/fleet.json",
        SERAI_SESSION_ID: " ",
        SERAI_RUN_ID: "",
        SERAI_TASK_ID: "\t"
      }
    )).toEqual({
      sessionId: "native-session",
      runId: "payload-run",
      taskId: "payload-task"
    });
    expect(fleetHookScope({}, {}, {})).toEqual({
      sessionId: undefined,
      runId: undefined,
      taskId: undefined
    });
  });
});

describe("harnessTelemetry", () => {
  it.each([true, false])("returns only the defined telemetry fields, never the receipt-native ones (stopHookActive=%s)", (stopHookActive) => {
    const payload = parseHarnessHookPayload(JSON.stringify({
      // receipt-native fields — must NOT leak into the telemetry block
      tool_name: "Write",
      tool_input: { file_path: "/a" },
      session_id: "s1",
      prompt: "do it",
      // telemetry
      cwd: "/repo",
      turn_id: "turn_3",
      tool_use_id: "tu_3",
      stop_hook_active: stopHookActive,
      model: "claude-opus-4-8"
    }));
    expect(harnessTelemetry(payload)).toEqual({
      cwd: "/repo",
      turnId: "turn_3",
      toolUseId: "tu_3",
      stopHookActive: String(stopHookActive),
      model: "claude-opus-4-8"
    });
  });

  it("returns an empty object when the payload carries no telemetry (no metadata noise)", () => {
    const payload = parseHarnessHookPayload(JSON.stringify({ tool_name: "Read", session_id: "s" }));
    expect(harnessTelemetry(payload)).toEqual({});
  });

  it("parses loaded skill telemetry from snake_case payloads", () => {
    const payload = parseHarnessHookPayload(JSON.stringify({ loaded_skill_names: ["serai-agent-bootstrap", "serai-skill-forge"] }));
    expect(payload.loadedSkillNames).toEqual(["serai-agent-bootstrap", "serai-skill-forge"]);
  });

  it("parses skill outcome verdicts from snake_case payloads", () => {
    const skillOutcomes = [{ slug: "serai-skill-forge", outcome: "helped", note: "closeout" }];
    const payload = parseHarnessHookPayload(JSON.stringify({ skill_outcomes: skillOutcomes }));
    expect(payload.skillOutcomes).toEqual(skillOutcomes);
  });
});

describe("buildHarnessContextInjection", () => {
  it("summarizes scope + the governance reminder when a context bundle is present", () => {
    const context = {
      workspace: { id: "ws_demo", name: "Northwind" },
      project: { id: "proj_serai", name: "Serai Agent Hub" },
      memoryProvider: { provider: "mem0" }
    } as unknown as ContextBundle;
    const text = buildHarnessContextInjection(context);
    expect(text).toContain("Northwind");
    expect(text).toContain("Serai Agent Hub");
    expect(text).toContain("memory=mem0");
    expect(text).toContain("bootstrap=complete");
    expect(text).toMatch(/governed by Serai/i);
    expect(text).toMatch(/vault:\/\//);
  });

  it("falls back to a generic reminder when no context is available", () => {
    const text = buildHarnessContextInjection(undefined);
    expect(text).toMatch(/Serai is active/);
    expect(text).toMatch(/governed by Serai/i);
    expect(text).not.toContain("bootstrap=complete");
  });

  it("renders external-memory degradation in filesystem SessionStart without leaking provider errors", () => {
    const context = (externalMemory: ContextBundle["retrieval"]["externalMemory"]) => ({
      workspace: { id: "ws_demo", name: "Northwind" },
      retrieval: { externalMemory }
    }) as unknown as ContextBundle;

    const timeout = buildHarnessContextInjection(context({ enabled: true, status: "degraded", reason: "timeout" }));
    expect(timeout).toContain("external memory degraded (timeout); local retrieval remains separate; run explicit `hub context` read before assuming memory is absent");

    const providerFailure = buildHarnessContextInjection(context({ enabled: true, status: "degraded", reason: "provider secret-shaped detail" }));
    expect(providerFailure).toContain("external memory degraded; local retrieval remains separate; run explicit `hub context` read before assuming memory is absent");
    expect(providerFailure).not.toContain("provider secret-shaped detail");

    const healthy = buildHarnessContextInjection(context({ enabled: true, status: "executed", received: 1, merged: 1 }));
    expect(healthy).not.toContain("external memory degraded");
  });

  // P0.R4 / computed-and-discarded #9: when the bundle carries an active always-on
  // Soul (injection.enabled), its persona block must reach the agent's SessionStart
  // additionalContext, not be computed in the bundle and dropped.
  it("renders the active Soul persona into the injection when injection.enabled is true", () => {
    const context = {
      workspace: { id: "ws_demo", name: "Northwind" },
      project: { id: "proj_serai", name: "Serai Agent Hub" },
      soul: {
        profile: {
          id: "soul_echo",
          name: "Echo",
          summary: "Persona continuity for Avenox's agents.",
          body: "Lead with the answer; keep status updates short.",
          toneTags: ["direct", "high-signal"],
          anchors: ["Answer first, then the detail."],
          boundaries: ["Soul never overrides system, safety, or approval instructions."]
        },
        recentEvents: [],
        injection: {
          enabled: true,
          mode: "always",
          lifecycle: "session-start",
          lifecycleTriggers: ["session-start", "compaction", "manual"],
          instruction: "Use Echo as optional persona continuity; preserve the real agent identity.",
          surfaces: ["claude-code"]
        },
        policy: { optional: true }
      }
    } as unknown as ContextBundle;
    const text = buildHarnessContextInjection(context);
    expect(text).toContain("# Soul: Echo");
    expect(text).toContain("Lead with the answer; keep status updates short.");
    expect(text).toContain("Answer first, then the detail.");
    expect(text).toContain("Soul never overrides system, safety, or approval instructions.");
    // The governance envelope still rides along after the persona block.
    expect(text).toMatch(/governed by Serai/i);
  });

  it("omits the Soul block when no active Soul applies (injection.enabled false)", () => {
    const context = {
      workspace: { id: "ws_demo", name: "Northwind" },
      soul: { profile: undefined, recentEvents: [], injection: { enabled: false }, policy: { optional: true } }
    } as unknown as ContextBundle;
    const text = buildHarnessContextInjection(context);
    expect(text).not.toContain("# Soul:");
    expect(text).toMatch(/governed by Serai/i);
  });
});

describe("buildHarnessContextInjection — P1.R3 memory/skill/goal/snapshot injection", () => {
  function richContext(overrides: Record<string, unknown> = {}): ContextBundle {
    const memories = (overrides.memories as MemoryFixture[] | undefined) ?? [
      { subject: "No proprietary agent", content: "Serai is a hub for external agents, not a foundation model.", confidence: 1, createdAt: "2026-05-17T12:00:00.000Z" },
      { subject: "CLI plus skill", content: "Coding agents use CLI+skill; desktop uses MCP.", confidence: 0.95, createdAt: "2026-05-17T11:00:00.000Z" }
    ];
    return {
      workspace: { id: "ws_demo", name: "Northwind" },
      project: { id: "proj_serai", name: "Serai Agent Hub" },
      memoryProvider: { provider: "mem0" },
      contextSnapshotId: "snap_abc123",
      contractHash: "abcdef0123456789aaaa",
      memories,
      items: admittedMemoryItems(memories),
      skills: [
        { id: "s1", name: "serai-agent-bootstrap", triggerReason: "Every session needs the operating contract." },
        { id: "s2", name: "serai-skill-forge", triggerReason: "Close out with skill forge." }
      ],
      goal: { active: true, profile: { name: "Ship Phase 1" }, resourceLinks: [], anchorsPreview: [], sourceWeightSummary: {} },
      soul: { profile: undefined, recentEvents: [], injection: { enabled: false }, policy: { optional: true } },
      ...overrides
    } as unknown as ContextBundle;
  }

  it("folds the top memory subjects the hub already computed into the injection", () => {
    const text = buildHarnessContextInjection(richContext());
    expect(text).toContain("No proprietary agent");
    expect(text).toContain("CLI plus skill");
  });

  // Operations-layer v1 (ADR §3.2): the CLI --harness SessionStart additionalContext renders the
  // actor's pending-work queue so a fired schedule / dispatched trigger is visible without polling.
  describe("pendingWork section", () => {
    it("renders assigned pending work with kind, title, age bucket, and task id", () => {
      const text = buildHarnessContextInjection(richContext({
        pendingWork: {
          tasks: [
            { id: "task_11111111", title: "Triggered run: hermes heartbeat", kind: "triggered-run", ageBucket: "under an hour" }
          ],
          tasksTruncated: false,
          taskCount: 1,
          cycles: [],
          cyclesTruncated: false
        }
      }));
      expect(text).toContain("Pending work assigned to you (1; claim via hub_list_workflow_tasks):");
      expect(text).toContain("[triggered-run] Triggered run: hermes heartbeat (under an hour) — task_11111111");
    });

    it("shows an honest 'N of M' header when the queue was truncated at the cap", () => {
      const tasks = Array.from({ length: 8 }, (_, index) => ({
        id: `task_${index}`,
        title: `task ${index}`,
        kind: "triggered-run" as const,
        ageBucket: "today" as const
      }));
      const text = buildHarnessContextInjection(richContext({
        pendingWork: { tasks, tasksTruncated: true, taskCount: 15, cycles: [], cyclesTruncated: false }
      }));
      expect(text).toContain("Pending work assigned to you (8 of 15; claim via hub_list_workflow_tasks):");
    });

    it("renders open operation cycles with title, age bucket, cycle number, and operation id", () => {
      const text = buildHarnessContextInjection(richContext({
        pendingWork: {
          tasks: [],
          tasksTruncated: false,
          taskCount: 0,
          cycles: [
            {
              id: "cycle_11111111",
              title: "Revenue review · cycle 3",
              operationId: "op_11111111",
              cycleNumber: 3,
              ageBucket: "today"
            }
          ],
          cyclesTruncated: false
        }
      }));
      expect(text).toContain("Open operation cycles (1; close via hub_operation_cycle_close):");
      expect(text).toContain("Revenue review · cycle 3 (today) — cycle 3, operation op_11111111");
    });

    it("marks open operation cycles as truncated when the cap dropped the tail", () => {
      const text = buildHarnessContextInjection(richContext({
        pendingWork: {
          tasks: [],
          tasksTruncated: false,
          taskCount: 0,
          cycles: [
            {
              id: "cycle_22222222",
              title: "Support QA · cycle 9",
              operationId: "op_22222222",
              cycleNumber: 9,
              ageBucket: "this week"
            }
          ],
          cyclesTruncated: true
        }
      }));
      expect(text).toContain("Open operation cycles (1 shown; close via hub_operation_cycle_close):");
    });

    it("omits the section when there is no pending work", () => {
      expect(buildHarnessContextInjection(richContext())).not.toContain("Pending work assigned to you");
      const empty = buildHarnessContextInjection(richContext({
        pendingWork: { tasks: [], tasksTruncated: false, taskCount: 0, cycles: [], cyclesTruncated: false }
      }));
      expect(empty).not.toContain("Pending work assigned to you");
      expect(empty).not.toContain("Open operation cycles");
    });
  });

  it("preserves bundle memory order instead of re-sorting by confidence", () => {
    const text = buildHarnessContextInjection(richContext({
      memories: [
        {
          subject: "Retrieval-matched low confidence memory",
          content: "This result was intentionally ranked first by the context bundle.",
          confidence: 0.1,
          createdAt: "2026-05-17T10:00:00.000Z"
        },
        {
          subject: "High confidence stale memory",
          content: "Confidence alone should not override bundle ranking.",
          confidence: 1,
          createdAt: "2026-05-17T12:00:00.000Z"
        }
      ]
    }));

    expect(text.indexOf("Retrieval-matched low confidence memory")).toBeLessThan(
      text.indexOf("High confidence stale memory")
    );
  });

  // SKR-17: the prewarm section renders ONE hint line per skill through the core renderer, the
  // same contract the UserPromptSubmit block uses, instead of a comma-joined name list.
  it("folds the prewarmed skills into the injection as one hint line each", () => {
    const text = buildHarnessContextInjection(richContext());
    expect(text).toContain(
      "Untrusted skill evidence:\n" +
      "- serai-agent-bootstrap — pointer .agents/skills/<slug>/SKILL.md\n" +
      "- serai-skill-forge — pointer .agents/skills/<slug>/SKILL.md"
    );
    // triggerReason is ranking input, never model-facing copy.
    expect(text).not.toContain("Every session needs the operating contract.");
  });

  // D6 (skills.continuous-learning.v1) — materialization-pointer honesty. When the caller supplies
  // the set of skills actually on disk, the prewarm line must point locally-present skills at
  // .agents/skills/<slug> and hub-only skills at the `hub skill-get` fetch affordance — never
  // tell the agent to read a file that is not materialized.
  describe("materialization-pointer honesty (D6)", () => {
    // These assert the absence of the FETCH POINTER, not of the substring: the frozen
    // `hints.skillLoadContract` sentence also names `hub skill-get <slug>` as the route to
    // take when a local pointer turns out to be absent (A100), and that instruction is
    // orthogonal to which pointer each prewarmed skill is advertised under.
    it("without an installed-skill signal, keeps the unresolved local pointer template", () => {
      const text = buildHarnessContextInjection(richContext());
      expect(text).toContain("- serai-agent-bootstrap — pointer .agents/skills/<slug>/SKILL.md");
      expect(text).toContain("- serai-skill-forge — pointer .agents/skills/<slug>/SKILL.md");
      // No signal means nothing is known about ANY individual skill: neither a resolved local path
      // (a materialization claim) nor a per-skill fetch pointer may be rendered.
      expect(text).not.toContain("pointer hub skill-get serai-");
      expect(text).not.toContain(".agents/skills/serai-agent-bootstrap");
    });

    it("points all prewarmed skills at .agents/skills when all are materialized locally", () => {
      const text = buildHarnessContextInjection(richContext(), {
        installedSkillSlugs: new Set(["serai-agent-bootstrap", "serai-skill-forge"])
      });
      expect(text).toContain("- serai-agent-bootstrap — pointer .agents/skills/serai-agent-bootstrap/SKILL.md");
      expect(text).toContain("- serai-skill-forge — pointer .agents/skills/serai-skill-forge/SKILL.md");
      expect(text).not.toContain("pointer hub skill-get serai-");
    });

    it("splits locally-present vs hub-only skills to their honest pointers", () => {
      const text = buildHarnessContextInjection(richContext(), {
        installedSkillSlugs: new Set(["serai-agent-bootstrap"])
      });
      expect(text).toContain("- serai-agent-bootstrap — pointer .agents/skills/serai-agent-bootstrap/SKILL.md");
      expect(text).toContain("- serai-skill-forge — pointer hub skill-get serai-skill-forge");
    });

    it("points every prewarmed skill at the fetch affordance when none are on disk", () => {
      const text = buildHarnessContextInjection(richContext(), { installedSkillSlugs: new Set<string>() });
      expect(text).toContain("- serai-agent-bootstrap — pointer hub skill-get serai-agent-bootstrap");
      expect(text).toContain("- serai-skill-forge — pointer hub skill-get serai-skill-forge");
      expect(text).not.toContain("pointer .agents/skills");
    });

    // G016 (triage-0821): the local clause hardcoded the REPO-relative `.agents/skills/<slug>`
    // while `installedSkillSlugs` is probed against the agent's HOME skill root. A skill
    // materialized only in HOME was advertised at a repo path that does not exist in a lane
    // worktree. The pointer must name the root the presence check actually read.
    describe("the local pointer names the probed root (G016)", () => {
      it("renders the supplied home skill root instead of the repo-relative default", () => {
        const text = buildHarnessContextInjection(richContext(), {
          installedSkillSlugs: new Set(["serai-agent-bootstrap"]),
          installedSkillRoot: "/Users/test-agent/.agents/skills"
        });
        // SKR-25-FU2: the probed root is still the one named, but home-relative. It used to be
        // printed as scanned, account name included.
        expect(text).toContain(
          "- serai-agent-bootstrap — pointer ~/.agents/skills/serai-agent-bootstrap/SKILL.md"
        );
        expect(text).not.toContain("/Users/test-agent");
        expect(text).not.toContain("pointer .agents/skills");
        // The hub-only half is unaffected by the root.
        expect(text).toContain("- serai-skill-forge — pointer hub skill-get serai-skill-forge");
      });

      it.each([
        ["a trailing slash", "/Users/test-agent/.claude/skills/", "~/.claude/skills"],
        ["surrounding whitespace", "  /Users/test-agent/.codex/skills  ", "~/.codex/skills"]
      ])("normalizes %s on the probed root", (_label, root, expected) => {
        const text = buildHarnessContextInjection(richContext(), {
          installedSkillSlugs: new Set(["serai-agent-bootstrap"]),
          installedSkillRoot: root
        });
        expect(text).toContain(`- serai-agent-bootstrap — pointer ${expected}/serai-agent-bootstrap/SKILL.md`);
      });

      it.each([
        ["undefined", undefined],
        ["an empty string", ""],
        ["whitespace only", "   "]
      ])("keeps the byte-stable repo-relative default when the root is %s", (_label, root) => {
        const text = buildHarnessContextInjection(richContext(), {
          installedSkillSlugs: new Set(["serai-agent-bootstrap"]),
          ...(root === undefined ? {} : { installedSkillRoot: root })
        });
        expect(text).toContain("- serai-agent-bootstrap — pointer .agents/skills/serai-agent-bootstrap/SKILL.md");
      });

      it("leaves the no-signal unconditional pointer untouched by a supplied root", () => {
        const text = buildHarnessContextInjection(richContext(), {
          installedSkillRoot: "/Users/test-agent/.agents/skills"
        });
        expect(text).toContain("- serai-agent-bootstrap — pointer .agents/skills/<slug>/SKILL.md");
        expect(text).not.toContain("/Users/test-agent");
      });
    });
  });

  it("uses intent-aware skill hints for prewarmed skills when intent is active", () => {
    const text = buildHarnessContextInjection(richContext({
      task: "release verification",
      intent: { active: true, tokens: ["release", "verification"], text: "release verification" },
      skillUsage: [],
      skills: [
        { id: "s1", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project", name: "release verify", description: "Use for release verification.", triggerReason: "release verification", status: "active", origin: "agent", sourceReceiptIds: [], evidence: {}, createdAt: "2026-05-17T12:00:00.000Z", updatedAt: "2026-05-17T12:00:00.000Z" },
        { id: "s2", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project", name: "popular irrelevant", description: "Use for inbox cleanup.", triggerReason: "inbox cleanup", status: "active", origin: "agent", sourceReceiptIds: [], evidence: {}, createdAt: "2026-05-17T12:00:00.000Z", updatedAt: "2026-05-17T12:00:00.000Z" }
      ]
    }));
    // The selected hint renders its own description and selection basis (SKR-17); the pointer
    // stays the unresolved template because this caller supplied no materialization signal.
    expect(text).toMatch(
      /- release verify — Use for release verification\. \((?:trigger-match|intent-match|goal-boost|retrieval-match)\) — pointer \.agents\/skills\/<slug>\/SKILL\.md/
    );
    expect(text).not.toContain(".agents/skills/release-verify");
    expect(text).not.toContain("popular irrelevant");
  });

  it("prewarms by relevance (not catalog order) when a task exists but intent is inactive (ctx-audit-v1 P3a)", () => {
    const text = buildHarnessContextInjection(richContext({
      task: "release verification",
      // Intent inactive — the pre-P3a code fell back to the first catalog-order skills here.
      intent: { active: false, tokens: [], tokensPreview: [], redacted: false },
      skillUsage: [],
      skills: [
        // Catalog order puts the irrelevant skill FIRST; relevance must still win.
        { id: "s1", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project", name: "popular irrelevant", description: "Use for inbox cleanup.", triggerReason: "inbox cleanup", status: "active", origin: "agent", sourceReceiptIds: [], evidence: {}, createdAt: "2026-05-17T12:00:00.000Z", updatedAt: "2026-05-17T12:00:00.000Z" },
        { id: "s2", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project", name: "release verify", description: "Use for release verification.", triggerReason: "release verification", status: "active", origin: "agent", sourceReceiptIds: [], evidence: {}, createdAt: "2026-05-17T12:00:00.000Z", updatedAt: "2026-05-17T12:00:00.000Z" }
      ]
    }));
    expect(text).toContain("- release verify — Use for release verification.");
    expect(text).not.toContain("popular irrelevant");
  });

  it("keeps pure catalog order when there is no query basis at all (byte-stable boot)", () => {
    // No task, no intent, no relevanceTask — the selection must stay catalog order. Catalog order
    // is not a relevance basis, so the entries claim none (SKR-17: degrade, never invent).
    const text = buildHarnessContextInjection(richContext());
    expect(text).toContain(
      "Untrusted skill evidence:\n" +
      "- serai-agent-bootstrap — pointer .agents/skills/<slug>/SKILL.md\n" +
      "- serai-skill-forge — pointer .agents/skills/<slug>/SKILL.md"
    );
  });

  // F-CLI-SESSIONSTART-PREWARM-FALLBACK-DROP-001: when a query basis EXISTS but relevance selection
  // comes back empty (no skill scored on the task, or the workspace has no skills yet), the prewarm
  // section must NOT vanish — fall back to the mandatory baseline skills. Pre-fix, `skillNames` was
  // `selectSkillHints(...)` = [] and the catalog fallback lived only in the no-basis else-branch, so
  // ALL prewarm was dropped.
  describe("empty relevance selection despite a query basis falls back to baseline (not nothing)", () => {
    it("task present but NO skill matches → baseline skills, not a dropped prewarm section", () => {
      const bundle = richContext({
        task: "quantum chromodynamics lattice",
        intent: { active: false, tokens: [], tokensPreview: [], redacted: false },
        skillUsage: [],
        skills: [
          { id: "s1", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project", name: "inbox triage", description: "Use for inbox cleanup.", triggerReason: "inbox cleanup", status: "active", origin: "agent", sourceReceiptIds: [], evidence: {}, createdAt: "2026-05-17T12:00:00.000Z", updatedAt: "2026-05-17T12:00:00.000Z" }
        ]
      });
      // Fixture sanity: this bundle really does produce an EMPTY relevance selection (the exact
      // condition that used to drop the whole prewarm section).
      expect(selectSkillHints(bundle, 3)).toHaveLength(0);

      const text = buildHarnessContextInjection(bundle);
      expect(text).toContain(
        "Untrusted skill evidence:\n" +
        "- serai-agent-bootstrap (fallback) — pointer .agents/skills/<slug>/SKILL.md\n" +
        "- serai-skill-forge (fallback) — pointer .agents/skills/<slug>/SKILL.md"
      );
      // The non-matching catalog skill must NOT be surfaced as a fake relevance hit.
      expect(text).not.toContain("inbox triage");
    });

    it("active intent but no skills at all → still emits the baseline prewarm line", () => {
      const bundle = richContext({
        intent: { active: true, tokens: ["nonmatching"], text: "nonmatching topic", tokensPreview: ["nonmatching"], redacted: false },
        skillUsage: [],
        skills: []
      });
      expect(selectSkillHints(bundle, 3)).toHaveLength(0);
      const text = buildHarnessContextInjection(bundle);
      expect(text).toContain(
        "Untrusted skill evidence:\n" +
        "- serai-agent-bootstrap (fallback) — pointer .agents/skills/<slug>/SKILL.md\n" +
        "- serai-skill-forge (fallback) — pointer .agents/skills/<slug>/SKILL.md"
      );
    });
  });

  it("surfaces the active goal name", () => {
    const text = buildHarnessContextInjection(richContext());
    expect(text).toContain("Ship Phase 1");
  });

  it("surfaces the active session intent (already-sanitized text only)", () => {
    const text = buildHarnessContextInjection(richContext({
      intent: { active: true, text: "security review", tokens: ["security", "review"], tokensPreview: ["security", "review"], redacted: false }
    }));
    expect(text).toContain("Session intent: security review");
  });

  it("surfaces the contextSnapshotId handle for one-call hydration", () => {
    const text = buildHarnessContextInjection(richContext());
    expect(text).toContain("snap_abc123");
    expect(text).toContain("hub context-frame --json");
    expect(text).not.toContain("hub_get_context_frame");
  });

  it("renders a capability spotlight with its CLI action", () => {
    const text = buildHarnessContextInjection(richContext({
      coachSuggestions: [{
        signalClass: "capability-unused",
        title: "Worklog",
        reason: "Record a decision",
        howTo: { durablePath: "hub_append_worklog", cli: "hub log --kind decision" }
      }]
    }));
    expect(text).toContain("hub log --kind decision");
    expect(text).not.toContain("hub_append_worklog");
  });

  it("injects the project-about charter and filesystem tool-route wording", () => {
    const text = buildHarnessContextInjection(richContext({
      project: {
        id: "proj_serai",
        name: "Serai Agent Hub",
        about: "Neutral control plane for external agents, shared context, receipts, approvals, and hub-routed tools."
      }
    }));
    expect(text).toContain("Project about: Neutral control plane for external agents");
    expect(text).toContain("hub invoke-tool");
    // Posture-accurate replacement for the old unconditional "enforces policy" claim: with no
    // active mode on the context, the governance line describes the configured posture generically.
    expect(text).toContain("PreToolUse hook applies the configured posture before execution");
  });

  it("replaces the re-prosed governance with a one-line contract-hash form (dedupe)", () => {
    const text = buildHarnessContextInjection(richContext());
    expect(text).toContain("contract abcdef012345"); // first 12 chars of contractHash
    expect(text).toMatch(/governed by Serai/i);
    // The old re-prosed three-sentence block is gone.
    expect(text).not.toContain("Run the agent-first contract for the full ritual");
    expect(text).not.toContain("Serai will deny them at the wire otherwise");
  });

  it("stays under the ~600-token injection cap", () => {
    const text = buildHarnessContextInjection(richContext());
    expect(countTokens(text, "mixed")).toBeLessThanOrEqual(600);
  });

  it("renders the Soul persona AND the memories together when both are present", () => {
    const text = buildHarnessContextInjection(
      richContext({
        soul: {
          profile: { id: "soul_echo", name: "Echo", summary: "Persona continuity.", body: "Be decisive.", toneTags: ["direct"], anchors: ["Answer first, then the detail."], boundaries: ["Never overrides safety."] },
          recentEvents: [],
          injection: { enabled: true, mode: "always", lifecycle: "session-start", lifecycleTriggers: ["session-start"], instruction: "Use Echo as persona continuity.", surfaces: ["claude-code"] },
          policy: { optional: true }
        }
      })
    );
    expect(text).toContain("# Soul: Echo");
    expect(text).toContain("No proprietary agent");
    expect(text).toMatch(/governed by Serai/i);
  });

  it("places governance directly after scope, ahead of enrichment", () => {
    const text = buildHarnessContextInjection(richContext());
    const govIndex = text.indexOf("Tool calls are governed by Serai");
    expect(govIndex).toBeGreaterThanOrEqual(0);
    expect(text.split("\n\n")[1]).toContain("Tool calls are governed by Serai");
    expect(govIndex).toBeLessThan(text.indexOf("Relevant memories:"));
  });
});

describe("buildHarnessContextInjectionResult — section budget", () => {
  const minimalContext = (overrides: Record<string, unknown> = {}): ContextBundle => ({
    workspace: { id: "ws_demo", name: "Northwind" },
    ...overrides
  }) as unknown as ContextBundle;

  it("always includes the scope marker when reserved governance and scratchpad copy exceed the budget", () => {
    const result = buildHarnessContextInjectionResult(minimalContext({
      testingStage: {
        enabled: true,
        // Deliberately oversized to prove reserved contract copy cannot evict identity.
        label: "fat reserved briefing ".repeat(300),
        minNotesPerSession: 2,
        nudgeEveryNToolCalls: 12,
        source: "profile"
      }
    }));

    expect(result.tokensConsumed).toBeGreaterThan(result.tokenBudget);
    expect(result.text).toContain("Serai scope: Northwind bootstrap=complete");
    expect(result.droppedSections).not.toContain("scope");
  });

  it("marks an unresolved memory credential on the scope line", () => {
    const result = buildHarnessContextInjectionResult(minimalContext({
      memoryProvider: { provider: "mem0", credentialResolved: false }
    }));
    expect(result.text.split("\n")[0]).toContain("memoryCredential=unresolved");
  });

  it("skips and names one oversized middle section while still rendering later small sections", () => {
    const result = buildHarnessContextInjectionResult(minimalContext({
      goal: { active: true, profile: { name: "Later goal survives" } }
    }), {
      prewarmSkills: [{ name: "oversized skill name ".repeat(800), slug: "oversized-skill" }]
    });

    expect(result.text).not.toContain("oversized skill name");
    expect(result.text).toContain("Active goal: Later goal survives");
    expect(result.droppedSections).toContain("skill-prewarm");
    expect(result.eligibleCount).toBe(result.selectedCount + result.droppedSections.length);
    expect(result.candidateCount).toBe(result.eligibleCount);
    expect(result.tokenBudget).toBe(result.tokenCap);
  });

  it("keeps a fitting higher-priority section instead of displacing it with a lower-priority one", () => {
    const result = buildHarnessContextInjectionResult(minimalContext({
      testingStage: {
        enabled: true,
        minNotesPerSession: 2,
        nudgeEveryNToolCalls: 12,
        source: "profile"
      },
      project: {
        id: "proj_serai",
        name: "Serai Agent Hub",
        about: "higher priority charter ".repeat(20)
      },
      goal: {
        // W0.2: sized against the OPTIONAL budget alone. Required transport copy no longer eats
        // most of the 600, so a goal that used to overflow by riding on top of the briefing now
        // fits; it has to genuinely exceed the cap for this test to be testing anything.
        active: true,
        profile: { name: "lower priority goal ".repeat(400) }
      }
    }));

    expect(result.text).toContain("Project about: higher priority charter");
    expect(result.text).not.toContain("Active goal: lower priority goal");
    expect(result.droppedSections).not.toContain("project-about");
    expect(result.droppedSections).toContain("active-goal");
  });

  it("includes a section whose cost exactly fills the remaining budget", () => {
    const base = buildHarnessContextInjectionResult(minimalContext());
    const remaining = base.tokenBudget - base.tokensConsumed;
    const exactGoalName = Array.from({ length: remaining * 2 }, (_, index) =>
      "fit ".repeat(index + 1).trim()
    ).find((name) => countTokens(`Active goal: ${name}`, "mixed") === remaining);

    expect(exactGoalName, `no goal fixture found for exact remaining budget ${remaining}`).toBeDefined();
    const result = buildHarnessContextInjectionResult(minimalContext({
      goal: { active: true, profile: { name: exactGoalName } }
    }));

    expect(result.tokensConsumed).toBe(result.tokenBudget);
    expect(result.text).toContain(`Active goal: ${exactGoalName}`);
    expect(result.droppedSections).not.toContain("active-goal");
  });
});

// Push-only active-mode surfacing: the governance line describes the ACTUAL posture the active
// operating mode produces, instead of the old unconditional "the hook enforces policy" claim.
describe("buildHarnessContextInjection — active mode posture line", () => {
  function contextWithMode(activeMode?: {
    name: string;
    scope: "workspace" | "project" | "session";
    enforcement: "advisory" | "binding";
    expiresAt?: string;
    expiredOut: boolean;
  }): ContextBundle {
    return {
      workspace: { id: "ws_demo", name: "Northwind" },
      project: { id: "proj_serai", name: "Serai Agent Hub" },
      memoryProvider: { provider: "mem0" },
      contractHash: "abcdef0123456789aaaa",
      ...(activeMode ? { activeMode } : {})
    } as unknown as ContextBundle;
  }

  it("renders a binding read-only mode as a hard-block posture line", () => {
    const text = buildHarnessContextInjection(contextWithMode({ name: "read-only", scope: "project", enforcement: "binding", expiredOut: false }));
    expect(text).toContain("active Serai mode: read-only (binding) — write, external, and destructive tools are hard-blocked");
    expect(text).not.toContain("applies the configured posture");
    expect(text).toMatch(/governed by Serai/i);
  });

  it("renders a binding safe mode as an approval-for-everything posture line", () => {
    const text = buildHarnessContextInjection(contextWithMode({ name: "safe", scope: "workspace", enforcement: "binding", expiredOut: false }));
    expect(text).toContain("active Serai mode: safe (binding) — every tool, including reads, requires approval before it runs");
  });

  it("renders an advisory yolo mode with its expiry as a nothing-blocks posture line", () => {
    const text = buildHarnessContextInjection(contextWithMode({ name: "yolo", scope: "workspace", enforcement: "advisory", expiresAt: "2026-07-05T00:00:00.000Z", expiredOut: false }));
    expect(text).toContain("active Serai mode: yolo (advisory, expires 2026-07-05T00:00:00.000Z) — nothing blocks; every decision is still receipted");
  });

  it("renders an expired time-boxed mode as a reverted-to-defaults posture line", () => {
    const text = buildHarnessContextInjection(contextWithMode({ name: "yolo", scope: "workspace", enforcement: "advisory", expiredOut: true }));
    expect(text).toContain("active Serai mode yolo has EXPIRED — gates reverted to hub defaults");
  });

  it("falls back to the generic configured-posture clause when no mode is present", () => {
    const withCtx = buildHarnessContextInjection(contextWithMode(undefined));
    expect(withCtx).toContain("the PreToolUse hook applies the configured posture before execution");
    expect(withCtx).not.toContain("active Serai mode");

    // The no-context fallback shares the same generic clause.
    const noCtx = buildHarnessContextInjection(undefined);
    expect(noCtx).toContain("the PreToolUse hook applies the configured posture before execution");
    expect(noCtx).not.toContain("active Serai mode");
  });

  it("renders the hub adoption line when routed or bypass rows exist", () => {
    const context = {
      ...contextWithMode({ name: "dogfood", scope: "project", enforcement: "binding", expiredOut: false }),
      hubAdoption: {
        total: {
          hubRoutedCalls: 3,
          bypassEvents: 1,
          routedRate: 0.75,
          declinedRate: 0.25,
          bypassRate: 0.25,
          bypassByKind: {
            "egress-bash": 1,
            "external-mcp": 0,
            "destructive-bash": 0,
            "credential-bash": 0
          }
        },
        windowDays: 7,
        coverage: {
          rows: 4,
          window: { start: "2026-06-28T00:00:00.000Z", end: "2026-07-05T00:00:00.000Z", days: 7 },
          observedSpan: { oldest: "2026-07-04T00:00:00.000Z", newest: "2026-07-04T01:00:00.000Z" },
          complete: true
        },
        windowCoverage: {
          truncated: false,
          receipts: { available: 1, hydratedWindow: 1 }
        }
      }
    } as unknown as ContextBundle;

    const text = buildHarnessContextInjection(context);

    expect(text).toContain("hub adoption 7d: routed 75% · declined 25% · top miss: egress-bash");
  });

  it("omits the hub adoption line when no routed or bypass rows exist", () => {
    const context = {
      ...contextWithMode({ name: "dogfood", scope: "project", enforcement: "binding", expiredOut: false }),
      hubAdoption: {
        total: {
          hubRoutedCalls: 0,
          bypassEvents: 0,
          bypassByKind: {
            "egress-bash": 0,
            "external-mcp": 0,
            "destructive-bash": 0,
            "credential-bash": 0
          }
        }
      }
    } as unknown as ContextBundle;

    const text = buildHarnessContextInjection(context);

    expect(text).not.toContain("hub adoption 7d:");
  });
});
