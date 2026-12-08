import { describe, expect, it } from "vitest";

import {
  buildHarnessContextInjectionResult,
  INJECTION_SECTION_RECOVERY,
  INJECTION_TRIM_MARKER_PREFIX,
  type HarnessContextInjectionBudgetedSectionId
} from "../src/harness-hook.js";
import { handleCoachCommand } from "../src/handlers/coach.js";
import { handleMetricsCommand } from "../src/handlers/metrics.js";
import {
  buildContextBundle,
  buildContextFrameFromBundle,
  contextFrameSectionResourceRels,
  countTokens,
  createDemoDataset,
  InMemoryHubStore,
  resolveSessionStartInjectionMaxTokens
} from "@serai/core";
import type { ContextBundle, ContextFrameInclude, ContextFrameV1 } from "@serai/core";

type MemoryFixture = { subject: string; content: string };

function admittedMemoryItems(memories: readonly MemoryFixture[]) {
  return memories.map((memory, index) => ({
    id: `retr_trim_${index}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    sourceKind: "memories",
    sourceId: `memory_trim_${index}`,
    citationId: `cite_memory_trim_${index}`,
    title: memory.subject,
    content: memory.content,
    score: 1,
    tokenCount: 10,
    scopePath: `memories/memory_trim_${index}`,
    semanticPath: "project.fact",
    redactedForEmbedding: false
  }));
}

/**
 * C11 honest truncation on the filesystem SessionStart injection.
 *
 * The structured frame has always recorded a budget-evicted spine block in
 * `diagnostics.trimmed.spineBlocks` so "absence never silently reads as 'empty queue'"
 * (packages/core/src/types/context.ts, `pendingWork`). The filesystem injection — the path
 * Claude Code, Codex, Hermes and OpenClaw actually consume — used to drop sections into a
 * `droppedSections` array no caller read, while still stamping `bootstrap=complete` (which the
 * router skill defines as "do not call SessionStart again"). These tests pin the other half of
 * that contract: whatever the budget drops is named in-band, with the command that brings it back.
 */
// The renderer's own prefix constant, never a pasted copy of it: FW-F6 compacted this copy
// once already, and a duplicated literal is what made that a multi-file edit.
const MARKER_PREFIX = INJECTION_TRIM_MARKER_PREFIX;

function markerBlock(text: string): string | undefined {
  return text.split("\n\n").find((block) => block.startsWith(MARKER_PREFIX));
}

/** The ids the marker itself claims were dropped, read back out of the rendered line. */
function markerDroppedIds(text: string): string[] {
  const match = /dropped, NOT empty: ([^.]+)\./.exec(markerBlock(text) ?? "");
  return match ? match[1]!.split(", ") : [];
}

const TESTING_STAGE = {
  enabled: true,
  minNotesPerSession: 2,
  nudgeEveryNToolCalls: 12,
  source: "profile"
} as const;

function pendingWorkContext(taskCount: number, overrides: Record<string, unknown> = {}): ContextBundle {
  const memories = overrides.memories as MemoryFixture[] | undefined;
  return {
    workspace: { id: "ws_demo", name: "Northwind" },
    project: { id: "proj_serai", name: "Serai" },
    goal: { active: true, profile: { name: "Ship the ops layer" } },
    contextSnapshotId: "snap_abc123",
    pendingWork: {
      taskCount,
      tasksTruncated: false,
      cyclesTruncated: false,
      cycles: [],
      tasks: Array.from({ length: taskCount }, (_, index) => ({
        id: `01997bf4-0f0a-7c3d-9a6b-4f8e2b1c${String(index).padStart(4, "0")}`,
        kind: "review",
        title: `Verify the nightly orphan-repair sweep finished cleanly for shard ${index}`,
        ageBucket: "2d"
      }))
    },
    ...(memories ? { items: admittedMemoryItems(memories) } : {}),
    ...overrides
  } as unknown as ContextBundle;
}

/**
 * The smallest assigned-task count the optional-section budget cannot carry.
 *
 * COMPUTED, never pinned. Until W0.2 the builder seeded its running total with the required
 * transport copy (scope + testing-stage briefing + governance, ~459 mixed tokens against a 600
 * cap), so a handful of tasks starved the queue. Required copy is now charged outside the cap —
 * the contract `frame.sessionStartInjectionMaxTokens` always documented — so the count that
 * starves the queue is set by the queue itself and moves whenever the task-line copy changes.
 */
const STARVING_TASK_COUNT = (() => {
  for (let taskCount = 1; taskCount <= 128; taskCount += 1) {
    const probe = buildHarnessContextInjectionResult(pendingWorkContext(taskCount, { testingStage: TESTING_STAGE }));
    if (probe.droppedSections.includes("pending-work")) return taskCount;
  }
  throw new Error("no assigned-task count exceeds the SessionStart optional-section budget");
})();

describe("SessionStart injection trim marker — the drop is named in-band", () => {
  it("names the evicted pending-work queue and the command that rehydrates it", () => {
    const result = buildHarnessContextInjectionResult(
      pendingWorkContext(STARVING_TASK_COUNT, { testingStage: TESTING_STAGE })
    );

    expect(result.droppedSections).toContain("pending-work");
    expect(result.text).not.toContain("Pending work assigned to you");

    const marker = markerBlock(result.text);
    expect(marker, "a dropped section must produce a trim marker").toBeDefined();
    expect(marker).toContain("pending-work");
    expect(marker).toContain("hub context-frame --json");
    // The compacted grammar still makes both load-bearing claims: a dropped section is not an
    // empty one, and the cap that dropped it is named — now alongside the required spend that
    // rides outside that cap, so "600 was not enough" and "459 of the message was not optional"
    // are distinguishable.
    expect(marker).toMatch(/dropped, NOT empty:/);
    expect(marker).toContain(`optional=${result.optionalTokens}/600 tokens`);
    expect(marker).toContain(`required=${result.requiredTokens}`);
  });

  it("names the queue at whatever task count the budget starves it, without pinning that count", () => {
    // Boundary computed, not pinned. Before W0.2 the exact count was set by the SHARED
    // internal-testing briefing copy, because that copy was charged against the same cap; it is
    // now set by the queue's own per-task line. Either way a literal "one survives, two are
    // trimmed" would flip red on an unrelated wording edit with no behavior regression. The
    // invariants that matter are monotonic: there IS a first count the budget cannot carry, the
    // count below it renders the queue with nothing said about it being trimmed, and the count at
    // it drops the queue AND says so.
    let boundary: number | undefined;
    for (let taskCount = 1; taskCount <= 128 && boundary === undefined; taskCount += 1) {
      const probe = buildHarnessContextInjectionResult(
        pendingWorkContext(taskCount, { testingStage: TESTING_STAGE })
      );
      if (probe.droppedSections.includes("pending-work")) boundary = taskCount;
    }
    expect(boundary, "some task count must exceed the injection budget").toBeDefined();
    // A real invariant rather than a fixture literal: the budget must still fit at least ONE
    // assigned task under the internal-testing briefing. If it stops fitting one, something has
    // eaten the whole enrichment budget and that IS the regression.
    expect(boundary).toBeGreaterThan(1);

    const below = buildHarnessContextInjectionResult(
      pendingWorkContext(boundary! - 1, { testingStage: TESTING_STAGE })
    );
    expect(below.droppedSections).not.toContain("pending-work");
    expect(below.text).toContain("Pending work assigned to you");
    // Scoped to the queue deliberately. Demanding that NOTHING was dropped here would re-couple
    // the test to the same shared briefing copy the computed boundary just removed: measured on
    // this tree the boundary-1 render leaves 25 tokens of headroom while the `Context handle:`
    // block costs 24, so a ~26-token wording growth in renderTestingStageBriefing evicts that
    // block. The queue would still render, the invariant this test names would still hold, and a
    // selector that changed nothing would go red.
    expect(markerBlock(below.text) ?? "").not.toContain("pending-work");

    const at = buildHarnessContextInjectionResult(
      pendingWorkContext(boundary!, { testingStage: TESTING_STAGE })
    );
    expect(at.droppedSections).toContain("pending-work");
    expect(at.text).not.toContain("Pending work assigned to you");
    expect(markerBlock(at.text)).toContain("pending-work");
  });

  it("keeps bootstrap=complete alongside the marker so the contract reads 'complete but trimmed'", () => {
    const result = buildHarnessContextInjectionResult(
      pendingWorkContext(STARVING_TASK_COUNT, { testingStage: TESTING_STAGE })
    );

    // The one-bootstrap rule must survive: the agent is told the session IS bootstrapped, and in
    // the same message told exactly what that bootstrap could not carry.
    expect(result.text.split("\n\n")[0]).toBe("Serai scope: Northwind / Serai bootstrap=complete");
    expect(markerBlock(result.text)).toBeDefined();
  });

  it("adds no marker and no extra block when every section fits", () => {
    const memories = [{ subject: "deploy", content: "single lane" }];
    const context = {
      workspace: { id: "ws_demo", name: "Northwind" },
      project: { id: "proj_serai", name: "Serai", about: "Agent-neutral control plane." },
      goal: { active: true, profile: { name: "Ship the ops layer" } },
      intent: { active: true, text: "harden the injection" },
      contextSnapshotId: "snap_abc123",
      skills: [],
      memories,
      items: admittedMemoryItems(memories),
      worklogDigest: ["moved the budget", "landed the marker"],
      pendingWork: {
        taskCount: 1,
        tasksTruncated: false,
        cyclesTruncated: false,
        cycles: [],
        tasks: [{
          id: "01997bf4-0f0a-7c3d-9a6b-4f8e2b1c0000",
          kind: "review",
          title: "Check the sweep",
          ageBucket: "2d"
        }]
      }
    } as unknown as ContextBundle;

    const result = buildHarnessContextInjectionResult(context);
    const blocks = result.text.split("\n\n");

    expect(result.droppedSections).toEqual([]);
    expect(blocks.some((block) => block.startsWith(MARKER_PREFIX))).toBe(false);
    // Byte-shape guard: a no-drop render is exactly scope + every selected section + the
    // scratchpad note + governance. Anything the honesty layer adds here would show up as an
    // extra block and change the incumbent bytes.
    expect(blocks).toHaveLength(1 + result.selectedCount + 2);
    expect(result.selectedCount).toBe(result.candidateCount);
    expect(blocks[0]).toBe("Serai scope: Northwind / Serai bootstrap=complete");
    expect(blocks[1]).toContain("Tool calls are governed by Serai");
  });

  it("emits no marker for a context-free injection", () => {
    const result = buildHarnessContextInjectionResult(undefined);
    expect(result.droppedSections).toEqual([]);
    expect(markerBlock(result.text)).toBeUndefined();
  });
});

describe("SessionStart injection trim marker — the marker itself is never the thing that drops", () => {
  it.each([1, 5, 20])("still renders the marker under a cap of %i token(s)", (injectionTokenCap) => {
    const result = buildHarnessContextInjectionResult(
      pendingWorkContext(STARVING_TASK_COUNT, { testingStage: TESTING_STAGE }),
      { injectionTokenCap }
    );

    // Accounting closes at every cap: nothing is silently neither selected nor named as dropped.
    // (The old assertion here was `selectedCount === 0`, which held only because required copy was
    // charged against the same cap — at 20 optional tokens a one-line section legitimately fits
    // now, and the invariant this test is named for is the marker, not an empty render.)
    expect(result.selectedCount + result.droppedSections.length).toBe(result.candidateCount);
    expect(result.optionalTokens).toBeLessThanOrEqual(injectionTokenCap);
    const marker = markerBlock(result.text);
    expect(marker, "a starved budget must still say what it starved").toBeDefined();
    expect(marker).toContain("pending-work");
    // Identity survives too: a cap this small must not evict the scope line either.
    expect(result.text).toContain("bootstrap=complete");
  });

  it("renders nothing optional, and still the marker, at a cap of one token", () => {
    const result = buildHarnessContextInjectionResult(
      pendingWorkContext(STARVING_TASK_COUNT, { testingStage: TESTING_STAGE }),
      { injectionTokenCap: 1 }
    );

    expect(result.selectedCount).toBe(0);
    expect(result.optionalTokens).toBe(0);
    expect(result.droppedSections.length).toBe(result.candidateCount);
    expect(markerBlock(result.text)).toBeDefined();
    // Required copy is charged outside the cap, so it survives a cap that admits no section.
    expect(result.requiredTokens).toBeGreaterThan(1);
    expect(result.text).toContain("bootstrap=complete");
  });

  it("names every dropped id, so the marker's cost scales with the drop set instead of abbreviating it", () => {
    // docs/ARCHITECTURE.md budgets this marker as overflow that GROWS with the drop count. That
    // accounting is only honest while every dropped id is actually named: an abbreviated marker
    // ("pending-work and 4 more") would be cheaper and would leave the unnamed sections with no
    // recovery pointer at all — the exact silence the marker exists to break.
    const starved = buildHarnessContextInjectionResult(
      pendingWorkContext(STARVING_TASK_COUNT, { testingStage: TESTING_STAGE }),
      { injectionTokenCap: 1 }
    );
    expect(starved.droppedSections.length).toBeGreaterThan(1);
    expect(markerDroppedIds(starved.text)).toEqual([...starved.droppedSections]);

    // Monotonic rather than a pinned token count: a wider drop set must render a strictly longer
    // marker. Pinning the measured numbers instead would rot on any copy edit.
    const narrow = buildHarnessContextInjectionResult(
      pendingWorkContext(STARVING_TASK_COUNT, { testingStage: TESTING_STAGE })
    );
    expect(markerDroppedIds(narrow.text)).toEqual([...narrow.droppedSections]);
    expect(narrow.droppedSections.length).toBeLessThan(starved.droppedSections.length);
    expect(countTokens(markerBlock(starved.text)!, "mixed")).toBeGreaterThan(
      countTokens(markerBlock(narrow.text)!, "mixed")
    );
  });

  it("charges the emitted marker to tokensConsumed instead of hiding its cost", () => {
    const trimmed = buildHarnessContextInjectionResult(
      pendingWorkContext(STARVING_TASK_COUNT, { testingStage: TESTING_STAGE })
    );
    const marker = markerBlock(trimmed.text);
    expect(marker).toBeDefined();

    // Accounting invariant, true with and without a marker: tokensConsumed is exactly the sum of
    // the per-block costs of everything actually emitted.
    const blockSum = (text: string) =>
      text.split("\n\n").reduce((sum, block) => sum + countTokens(block, "mixed"), 0);
    expect(trimmed.tokensConsumed).toBe(blockSum(trimmed.text));

    const untrimmed = buildHarnessContextInjectionResult(pendingWorkContext(1));
    expect(untrimmed.droppedSections).toEqual([]);
    expect(untrimmed.tokensConsumed).toBe(blockSum(untrimmed.text));
  });
});

const SPOTLIGHT_CONTEXT = {
  workspace: { id: "ws_demo", name: "Northwind" },
  coachSuggestions: [
    {
      signalClass: "capability-unused",
      title: "Checkpoint before destructive work",
      reason: "Before risky changes, record a version so a rollback is one command.",
      howTo: { durablePath: "hub_create_checkpoint", cli: "hub checkpoint --name <name>" }
    }
  ]
} as unknown as ContextBundle;

const ADOPTION_CONTEXT = {
  workspace: { id: "ws_demo", name: "Northwind" },
  hubAdoption: {
    windowDays: 7,
    total: {
      hubRoutedCalls: 3,
      bypassEvents: 1,
      routedRate: null,
      declinedRate: null,
      bypassRate: 0.25,
      bypassByKind: { "egress-bash": 1, "external-mcp": 0, "destructive-bash": 0, "credential-bash": 0 }
    },
    coverage: { complete: false },
    measurementGaps: ["adoptionRatio: the ledger window was not counted"]
  }
} as unknown as ContextBundle;

describe("SessionStart injection trim marker — the recovery pointer", () => {
  it("asks for exactly the frame includes it lost", () => {
    const memories = [{ subject: "oversized memory subject ".repeat(200), content: "c".repeat(120) }];
    const allMappable = buildHarnessContextInjectionResult({
      workspace: { id: "ws_demo", name: "Northwind" },
      memories,
      items: admittedMemoryItems(memories),
      goal: { active: true, profile: { name: "oversized goal name ".repeat(200) } }
    } as unknown as ContextBundle);

    expect(allMappable.droppedSections).toEqual(["memories", "active-goal"]);
    expect(markerBlock(allMappable.text)).toContain("hub context-frame --include goals,memories --json");
  });

  it("keeps the targeted --include ask when a spine section is dropped beside it", () => {
    // Regression guard for the amplification half of the recovery defect: a single unrecoverable
    // or spine-only id must not degrade the whole command back to a bare full frame and throw away
    // the targeted ask for the ids sitting next to it. `--include` is additive on the frame
    // (spine blocks ride along), so ONE command covers both kinds.
    const result = buildHarnessContextInjectionResult(
      pendingWorkContext(4, {
        memories: [{ subject: "deploy", content: "single lane" }]
      }),
      { injectionTokenCap: 1 }
    );

    expect(result.droppedSections).toContain("pending-work");
    expect(result.droppedSections).toContain("memories");
    const marker = markerBlock(result.text);
    expect(marker).toContain("--include goals,memories --json");
    // One frame command, not two: the include form already returns every spine block.
    expect(marker!.match(/hub context-frame/g)).toHaveLength(1);
  });

  it("falls back to the full frame when every dropped section is a spine block", () => {
    const result = buildHarnessContextInjectionResult(
      pendingWorkContext(STARVING_TASK_COUNT, { testingStage: TESTING_STAGE })
    );

    // pendingWork is a frame SPINE block, not a ContextFrameInclude — `--include pendingWork`
    // would be rejected by the resolver, so the marker must point at the whole frame.
    expect(result.droppedSections).toContain("pending-work");
    expect(markerBlock(result.text)).toContain("hub context-frame --json");
    expect(markerBlock(result.text)).not.toContain("--include");
  });

  it("points a dropped coach spotlight at hub coach, never at a frame that cannot carry it", () => {
    // `coachSuggestions` is a ContextBundle-only field: buildContextFrameFromBundle never copies
    // it onto ContextFrameV1. Telling the agent to run `hub context-frame` here would hand it a
    // command whose payload CANNOT contain the section, and the empty result would read as "the
    // section was empty" — the exact false conclusion this marker exists to prevent.
    const result = buildHarnessContextInjectionResult(SPOTLIGHT_CONTEXT, { injectionTokenCap: 1 });

    expect(result.droppedSections).toEqual(["coach-spotlight"]);
    const marker = markerBlock(result.text);
    expect(marker).toContain("hub coach --json");
    expect(marker).not.toContain("hub context-frame");
  });

  it("points a dropped hub-adoption readout at hub adoption, never at the frame", () => {
    const result = buildHarnessContextInjectionResult(ADOPTION_CONTEXT, { injectionTokenCap: 1 });

    expect(result.droppedSections).toEqual(["hub-adoption"]);
    const marker = markerBlock(result.text);
    expect(marker).toContain("hub adoption --json");
    expect(marker).not.toContain("hub context-frame");
  });

  it("emits the frame command and the dedicated verb when both kinds were dropped", () => {
    const result = buildHarnessContextInjectionResult(
      pendingWorkContext(4, {
        coachSuggestions: SPOTLIGHT_CONTEXT.coachSuggestions
      }),
      { injectionTokenCap: 1 }
    );

    expect(result.droppedSections).toContain("pending-work");
    expect(result.droppedSections).toContain("coach-spotlight");
    const marker = markerBlock(result.text);
    expect(marker).toContain("hub coach --json");
    // active-goal is in this fixture, so the frame half is the targeted include ask.
    expect(marker).toContain("hub context-frame --contextSnapshotId snap_abc123 --include goals --json");
  });

  it("spends the carried handle on the one command form that accepts it", () => {
    // `--contextSnapshotId` is refused without `--include` (apps/cli/src/handlers/session.ts), so
    // the handle rides INSIDE the include command rather than as a bare id beside a command that
    // would ignore it.
    const result = buildHarnessContextInjectionResult(
      {
        workspace: { id: "ws_demo", name: "Northwind" },
        contextSnapshotId: "snap_recover_me",
        goal: { active: true, profile: { name: "Ship the ops layer" } }
      } as unknown as ContextBundle,
      { injectionTokenCap: 1 }
    );

    expect(result.droppedSections).toEqual(["context-handle", "active-goal"]);
    const marker = markerBlock(result.text);
    expect(marker).toContain("hub context-frame --contextSnapshotId snap_recover_me --include goals --json");
    expect(marker).not.toContain("(this frame:");
  });

  it("names the flag the handle belongs to when there is no include ask to fold it into", () => {
    // `context-handle` is the ONLY optional section this bundle offers, so the drop below is
    // unambiguously the hydration pointer — the one block whose silent eviction (reproduced on
    // the pre-fix builder at five assigned tasks) deleted the escape hatch for everything else
    // the budget deleted. Nothing maps to an include rel here, so the id is printed with the flag
    // that consumes it instead of dangling next to a command that does not.
    const result = buildHarnessContextInjectionResult(
      {
        workspace: { id: "ws_demo", name: "Northwind" },
        contextSnapshotId: "snap_recover_me"
      } as unknown as ContextBundle,
      { injectionTokenCap: 1 }
    );

    expect(result.droppedSections).toEqual(["context-handle"]);
    expect(result.text).not.toContain("Context handle: snap_recover_me (run hub context-frame --json");
    // The escape hatch cannot be silently deleted along with everything else it would recover.
    expect(markerBlock(result.text)).toContain("hub context-frame --json");
    expect(markerBlock(result.text)).toContain("(this frame: --contextSnapshotId snap_recover_me)");
  });

  it("omits a handle it does not have, rather than rendering an empty pointer", () => {
    const result = buildHarnessContextInjectionResult(
      {
        workspace: { id: "ws_demo", name: "Northwind" },
        goal: { active: true, profile: { name: "Ship the ops layer" } }
      } as unknown as ContextBundle,
      { injectionTokenCap: 1 }
    );

    expect(result.droppedSections).toEqual(["active-goal"]);
    expect(markerBlock(result.text)).not.toContain("contextSnapshotId");
    expect(markerBlock(result.text)).toContain("hub context-frame --include goals --json");
  });

  it("omits the handle when the context-handle section survived and already carries it", () => {
    const result = buildHarnessContextInjectionResult(
      pendingWorkContext(STARVING_TASK_COUNT, { testingStage: TESTING_STAGE })
    );

    expect(result.droppedSections).not.toContain("context-handle");
    expect(result.text).toContain("Context handle: snap_abc123");
    expect(markerBlock(result.text)).not.toContain("snap_abc123");
  });
});

/**
 * The recovery map is the marker's only load-bearing claim: "rehydrate with `<cmd>`" is an
 * absolute statement that running `<cmd>` returns the named section. A wrong entry is worse than
 * silence — an agent that runs the command, sees nothing, and concludes the section was empty has
 * been actively misled. So every id is checked against the REAL payload of its command, not
 * against the map that produced it.
 */
describe("SessionStart injection trim marker — every recovery command can actually return its section", () => {
  const SCOPE = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const
  };

  /** A bundle with every spine-backed injection section populated, so "the frame carries it" is testable. */
  function populatedBundle(): ContextBundle {
    const bundle = buildContextBundle(createDemoDataset(), SCOPE);
    return {
      ...bundle,
      contextSnapshotId: bundle.contextSnapshotId,
      intent: { ...bundle.intent, active: true, text: "harden the session-start injection", redacted: false },
      worklogDigest: ["moved the injection budget onto a knob", "landed the trim marker"],
      retrieval: {
        ...bundle.retrieval,
        externalMemory: { status: "degraded", reason: "external memory boot deadline exceeded" }
      },
      pendingWork: {
        taskCount: 1,
        tasksTruncated: false,
        cyclesTruncated: false,
        tasks: [{
          id: "01997bf4-0f0a-7c3d-9a6b-4f8e2b1c0000",
          kind: "review",
          title: "Check the sweep",
          ageBucket: "2d"
        }],
        cycles: [{
          id: "01997bf4-0f0a-7c3d-9a6b-4f8e2b1c9999",
          title: "Weekly growth pulse",
          ageBucket: "1d",
          cycleNumber: 3,
          operationId: "01997bf4-0f0a-7c3d-9a6b-4f8e2b1c8888"
        }]
      }
    } as unknown as ContextBundle;
  }

  const bundle = populatedBundle();
  const frame: ContextFrameV1 = buildContextFrameFromBundle(bundle, {
    include: ["goals", "memories", "skills"]
  });

  /** What a bare/targeted `hub context-frame` must actually hand back for each spine-backed id. */
  const SPINE_PAYLOAD: Record<string, (built: ContextFrameV1) => unknown> = {
    "external-memory-degradation": (built) => built.diagnostics.externalMemoryPending,
    "project-about": (built) => built.projectAbout,
    "pending-work": (built) => built.pendingWork?.tasks?.length,
    "operation-cycles": (built) => built.pendingWork?.cycles?.length,
    soul: (built) => built.soul,
    "worklog-digest": (built) => built.worklogDigest?.length,
    "session-intent": (built) => built.intent.text,
    "context-handle": (built) => built.contextSnapshotId
  };

  /**
   * For `frame-include` ids: WHICH rel the section must be asked for by name.
   *
   * Existence checks alone cannot catch a mis-pointed rel. The probe frame above is built with
   * three includes, so "is a real rel" plus "the frame returned that rel" is satisfied by all
   * three of them no matter which id they are attached to: mutating `soul` to `rel: "skills"` or
   * `active-goal` to `rel: "memories"` would pass green and ship a false pointer — the same defect
   * class the verb branch exists to prevent. Pinning the correspondence makes a mis-mapping a
   * deliberate edit in this file, exactly as SPINE_PAYLOAD and VERB_ONLY_BUNDLE_FIELD already do.
   */
  const INCLUDE_REL: Record<string, ContextFrameInclude> = {
    memories: "memories",
    "skill-prewarm": "skills",
    "active-goal": "goals"
  };

  /**
   * For `verb` ids: the ContextBundle-only field the section renders from, which no frame carries.
   *
   * `skills-state` is a step further out than the others — it renders from a BUILDER OPTION
   * (`options.skillsState`, the collapsed local drift/provenance/auto-update verdict the caller
   * probes off disk), so there is no bundle field for it either and certainly no frame payload.
   * Naming `skillsState` here keeps the same guard honest: if that ever lands on ContextFrameV1,
   * this fails and the recovery decision should move rather than keep pointing at a verb.
   */
  const VERB_ONLY_BUNDLE_FIELD: Record<string, string> = {
    "coach-spotlight": "coachSuggestions",
    "hub-adoption": "hubAdoption",
    "pending-approvals": "approvals",
    "skills-state": "skillsState"
  };
  const RECOVERY_VERBS = [
    "hub coach --json",
    "hub adoption --json",
    "hub approvals --json",
    "hub doctor --json"
  ];

  const ids = Object.keys(INJECTION_SECTION_RECOVERY) as HarnessContextInjectionBudgetedSectionId[];

  it("covers every budgeted section id exactly once", () => {
    // The `Record<...>` type in src makes a missing id a compile error; this pins the runtime half
    // (no stray keys, no id mapped twice) and that the map is frozen against mutation.
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.isFrozen(INJECTION_SECTION_RECOVERY)).toBe(true);
  });

  it.each(ids)("%s maps to a command whose payload really carries it", (id) => {
    const recovery = INJECTION_SECTION_RECOVERY[id];
    if (recovery.kind === "frame-include") {
      // The rel must be the one that CORRESPONDS to this id, must be one the resolver accepts, and
      // the frame must actually return that section.
      const expectedRel = INCLUDE_REL[id];
      expect(expectedRel, `${id} is asked for by name; say which rel carries it`).toBeDefined();
      expect(recovery.rel, `${id} must be recovered by its own frame rel`).toBe(expectedRel);
      expect(contextFrameSectionResourceRels as readonly string[]).toContain(recovery.rel);
      expect(frame.included?.[recovery.rel]).toBeDefined();
      return;
    }
    if (recovery.kind === "frame-spine") {
      const probe = SPINE_PAYLOAD[id];
      expect(probe, `${id} claims the frame spine carries it; say which field`).toBeDefined();
      expect(probe!(frame), `hub context-frame must return the ${id} payload`).toBeTruthy();
      return;
    }
    // `verb` ids are the ones the frame provably cannot serve: name the exact ContextBundle field
    // the section renders from and assert the built frame does NOT carry it. If one of these ever
    // starts appearing on ContextFrameV1, this fails and the recovery decision should move to
    // `frame-spine` rather than keep pointing at a verb.
    const absentFrameField = VERB_ONLY_BUNDLE_FIELD[id];
    expect(absentFrameField, `${id} claims no frame call can serve it; name the bundle-only field`).toBeDefined();
    expect(frame).not.toHaveProperty(absentFrameField!);
    expect(RECOVERY_VERBS).toContain(recovery.command);
  });

  it("routes coach-spotlight at the verb that returns context.coachSuggestions", async () => {
    expect(INJECTION_SECTION_RECOVERY["coach-spotlight"]).toEqual({ kind: "verb", command: "hub coach --json" });

    const store = new InMemoryHubStore(createDemoDataset());
    const payload = handleCoachCommand({
      command: "coach",
      flags: {},
      runtimeStore: store,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId
    }) as { suggestions: ContextBundle["coachSuggestions"] };

    // Type-level proof that the verb's payload IS the field the spotlight renders from, plus the
    // runtime round trip: pipe the command's own output back through the injection and the
    // spotlight the budget dropped comes back.
    const suggestions: ContextBundle["coachSuggestions"] = payload.suggestions;
    expect(Array.isArray(suggestions)).toBe(true);
    const rendered = buildHarnessContextInjectionResult({
      ...SPOTLIGHT_CONTEXT,
      coachSuggestions: [...suggestions, ...SPOTLIGHT_CONTEXT.coachSuggestions]
    } as unknown as ContextBundle);
    expect(rendered.droppedSections).not.toContain("coach-spotlight");
    expect(rendered.text).toContain("Coach: Checkpoint before destructive work");
  });

  it("routes hub-adoption at the verb that returns context.hubAdoption", async () => {
    expect(INJECTION_SECTION_RECOVERY["hub-adoption"]).toEqual({ kind: "verb", command: "hub adoption --json" });

    const store = new InMemoryHubStore(createDemoDataset());
    const payload = await handleMetricsCommand({
      command: "adoption",
      flags: {},
      runtimeStore: store,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId
    });

    // `hub adoption` spreads a HubAdoptionReadout at the top level — the exact shape
    // context.hubAdoption holds and renderHubAdoptionLine reads.
    const readout = payload as unknown as NonNullable<ContextBundle["hubAdoption"]>;
    expect(readout.total).toBeDefined();
    expect(readout.coverage).toBeDefined();
    expect(readout.windowDays).toBeGreaterThan(0);
    const rendered = buildHarnessContextInjectionResult({
      workspace: { id: "ws_demo", name: "Northwind" },
      hubAdoption: { ...readout, total: { ...readout.total, hubRoutedCalls: 3, bypassEvents: 1 } }
    } as unknown as ContextBundle);
    expect(rendered.droppedSections).not.toContain("hub-adoption");
    expect(rendered.text).toContain("hub adoption");
  });
});

describe("SessionStart injection budget knob", () => {
  it("defaults to the frame.sessionStartInjectionMaxTokens registry value", () => {
    const result = buildHarnessContextInjectionResult(pendingWorkContext(1));
    expect(result.tokenBudget).toBe(resolveSessionStartInjectionMaxTokens());
    expect(result.tokenBudget).toBe(result.tokenCap);
  });

  it("reports the caller-resolved cap on both the legacy and AX-8 accounting fields", () => {
    const result = buildHarnessContextInjectionResult(pendingWorkContext(1), { injectionTokenCap: 1_600 });
    expect(result.tokenBudget).toBe(1_600);
    expect(result.tokenCap).toBe(1_600);
    const contextFree = buildHarnessContextInjectionResult(undefined, { injectionTokenCap: 1_600 });
    expect(contextFree.tokenBudget).toBe(1_600);
  });

  it("lets a raised budget keep the queue that the default budget trims", () => {
    const context = pendingWorkContext(STARVING_TASK_COUNT, { testingStage: TESTING_STAGE });

    const atDefault = buildHarnessContextInjectionResult(context);
    expect(atDefault.droppedSections).toContain("pending-work");

    const raised = buildHarnessContextInjectionResult(context, {
      injectionTokenCap: resolveSessionStartInjectionMaxTokens() * 3
    });
    expect(raised.droppedSections).toEqual([]);
    expect(raised.text).toContain(`Pending work assigned to you (${STARVING_TASK_COUNT}; claim via hub_list_workflow_tasks):`);
    expect(markerBlock(raised.text)).toBeUndefined();
  });
});
