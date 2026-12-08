import { describe, expect, it } from "vitest";

import {
  buildHarnessContextInjectionResult,
  INJECTION_SECTION_RECOVERY,
  INJECTION_TRIM_MARKER_PREFIX
} from "../src/harness-hook.js";
import {
  buildContextBundle,
  countTokens,
  createDemoDataset,
  scratchpadSessionStartNote
} from "@serai/core";
import type { ContextBundle } from "@serai/core";

type MemoryFixture = { id?: string; subject: string; content: string };

function admittedMemoryItems(memories: readonly MemoryFixture[], prefix: string) {
  return memories.map((memory, index) => {
    const sourceId = memory.id ?? `${prefix}_${index}`;
    return {
      id: `retr_${prefix}_${index}`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      sourceKind: "memories",
      sourceId,
      citationId: `cite_${sourceId}`,
      title: memory.subject,
      content: memory.content,
      score: 1,
      tokenCount: 10,
      scopePath: `memories/${sourceId}`,
      semanticPath: "project.fact",
      redactedForEmbedding: false
    };
  });
}

const DROP_SET_MEMORY = { subject: "deploy", content: "single lane" };
const DROP_SET_MEMORY_ITEM = {
  id: "retr_drop_set_memory",
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  scope: "project",
  sourceKind: "memories",
  sourceId: "memory_drop_set",
  citationId: "cite_memory_drop_set",
  title: DROP_SET_MEMORY.subject,
  content: DROP_SET_MEMORY.content,
  score: 1,
  tokenCount: 10,
  scopePath: "memories/memory_drop_set",
  semanticPath: "project.fact",
  redactedForEmbedding: false
};

/**
 * FW-F6 — what the near-permanent trim marker is allowed to cost.
 *
 * Under the operator's real posture (`rules.testingStage` on since 2026-07-26, a coach spotlight
 * card, assigned tasks, project-about text, the frame spine) the 600-token SessionStart budget
 * trims on EVERY boot: measured on this tree the always-reserved copy alone is 472 mixed tokens
 * (scope 23 + internal-testing briefing 329 + governance 120), leaving 128 for enrichment against
 * 9 offered sections. The marker is therefore not an exceptional notice — it is copy the operator
 * pays for at every session start, so its FIXED half (the framing that says nothing about this
 * particular render) is budgeted like recurring copy rather than like an alarm.
 *
 * These tests pin the compaction and, more importantly, pin what the compaction was NOT allowed to
 * buy tokens with: the dropped-id list stays complete and the recovery commands stay per-kind
 * exact, because an abbreviated id list or a generic frame pointer for a section the frame cannot
 * carry re-creates the exact false conclusion ("the section must have been empty") this marker
 * exists to prevent.
 */

const TESTING_STAGE = {
  enabled: true,
  minNotesPerSession: 2,
  nudgeEveryNToolCalls: 12,
  source: "profile"
} as const;

const COACH_SUGGESTIONS = [
  {
    signalClass: "capability-unused",
    title: "Checkpoint before destructive work",
    reason: "Before risky changes, record a version so a rollback is one command.",
    howTo: { durablePath: "hub_create_checkpoint", cli: "hub checkpoint --name <name>" }
  }
];

function markerBlock(text: string): string | undefined {
  return text.split("\n\n").find((block) => block.startsWith(INJECTION_TRIM_MARKER_PREFIX));
}

/**
 * The operator's real posture, built on the demo dataset so soul/memories/skills are the shapes the
 * production bundle actually produces rather than hand-tuned strings.
 */
function realPostureContext(taskCount = 3): ContextBundle {
  const bundle = buildContextBundle(createDemoDataset(), {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex"
  });
  const items = bundle.items ?? [];
  const hasAdmittedMemory = items.some((item) =>
    item.sourceKind === "memories" && item.metadata?.structuredPrimary !== true
  );
  return {
    ...bundle,
    items: hasAdmittedMemory
      ? items
      : [...items, ...admittedMemoryItems(bundle.memories ?? [], "real_posture_memory")],
    testingStage: TESTING_STAGE,
    project: {
      ...bundle.project,
      about:
        "Serai is an AI Agent Hub: a neutral control plane that external agents plug into for shared memory, workflow state, receipts, approvals, business context, and tool routing."
    },
    intent: { ...bundle.intent, active: true, text: "reduce the SessionStart trim marker cost", redacted: false },
    worklogDigest: [
      "moved the injection budget onto a tuning knob",
      "landed the in-band trim marker",
      "keyset-paged the orphan walk"
    ],
    coachSuggestions: COACH_SUGGESTIONS,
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
    }
  } as unknown as ContextBundle;
}

/** Bundles that offer exactly 1, 2 and 5 optional sections, so a cap of 1 drops exactly that many. */
const DROP_SET_FIXTURES: Record<"one" | "two" | "five", { context: ContextBundle; ids: string[] }> = {
  one: {
    context: {
      workspace: { id: "ws_demo", name: "Northwind" },
      goal: { active: true, profile: { name: "Ship the ops layer" } }
    } as unknown as ContextBundle,
    ids: ["active-goal"]
  },
  two: {
    context: {
      workspace: { id: "ws_demo", name: "Northwind" },
      goal: { active: true, profile: { name: "Ship the ops layer" } },
      coachSuggestions: COACH_SUGGESTIONS
    } as unknown as ContextBundle,
    ids: ["active-goal", "coach-spotlight"]
  },
  five: {
    context: {
      workspace: { id: "ws_demo", name: "Northwind" },
      project: { id: "proj_serai", name: "Serai", about: "Agent-neutral control plane for external agents." },
      goal: { active: true, profile: { name: "Ship the ops layer" } },
      memories: [DROP_SET_MEMORY],
      items: [DROP_SET_MEMORY_ITEM],
      coachSuggestions: COACH_SUGGESTIONS,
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
    } as unknown as ContextBundle,
    ids: ["pending-work", "memories", "active-goal", "project-about", "coach-spotlight"]
  }
};

/**
 * Ratchets, not descriptions. Measured on this tree after the FW-F6 compaction: 40 / 54 / 68 mixed
 * tokens for the 1-, 2- and 5-id shapes below (before: 54 / 68 / 82 — the framing sentence alone
 * was 39 mixed tokens and is now 25). Each ceiling is the measured value plus a couple of tokens of
 * slack, so ordinary wording work stays green while a re-inflation of the copy — or an id list that
 * quietly grew a per-id explanation — goes red.
 *
 * W0.2 raised each ceiling by 8: the marker now reports `required=N optional=M/cap` instead of a
 * bare cap. That is a deliberate purchase, not re-inflation — one number could not distinguish
 * "the enrichment budget is too small" from "the required transport copy is enormous", and the
 * second is the case that was actually starving this injection (~459 required mixed tokens under
 * the internal-testing-stage posture, against a 600 cap the knob claimed was all enrichment). The
 * framing sentence is untouched at 25 mixed tokens; the growth is entirely the two new figures.
 * Measured after the change: 48 / 62 / 75.
 */
const MARKER_TOKEN_CEILING: Record<"one" | "two" | "five", number> = { one: 50, two: 64, five: 78 };

describe("SessionStart trim marker — compact grammar", () => {
  it.each(["one", "two", "five"] as const)("renders one compact line for a %s-id drop set", (shape) => {
    const { context, ids } = DROP_SET_FIXTURES[shape];
    const result = buildHarnessContextInjectionResult(context, { injectionTokenCap: 1 });
    const marker = markerBlock(result.text);

    expect(result.droppedSections).toEqual(ids);
    expect(marker, "any drop must produce a marker").toBeDefined();
    // ONE line: the marker is a block in a `\n\n`-joined message, and a multi-line marker would
    // read as several blocks to anything that splits the injection.
    expect(marker).not.toContain("\n");
    // The whole grammar, in one shape: cap, the comma-joined ids, the not-empty claim, and the
    // backticked recovery command(s). Anchored at both ends so extra copy cannot slip in.
    expect(marker).toMatch(
      /^Serai: injection trimmed at required=\d+ optional=\d+\/\d+ tokens? — dropped, NOT empty: [a-z-]+(?:, [a-z-]+)*\. Rehydrate: `[^`]+`(?:, `[^`]+`)*\.$/
    );
    // Ids are comma-joined and complete — no "and 3 more".
    expect(marker).toContain(`dropped, NOT empty: ${ids.join(", ")}.`);
    expect(marker).not.toMatch(/\bmore\b/);
  });

  it("says token, not tokens, when the cap is exactly one", () => {
    const marker = markerBlock(
      buildHarnessContextInjectionResult(DROP_SET_FIXTURES.one.context, { injectionTokenCap: 1 }).text
    );
    expect(marker).toContain("optional=0/1 token —");
  });

  it("names the caller-resolved cap rather than a hardcoded default", () => {
    const result = buildHarnessContextInjectionResult(DROP_SET_FIXTURES.five.context, { injectionTokenCap: 137 });
    const marker = markerBlock(result.text);
    expect(marker).toContain(`optional=${result.optionalTokens}/137 tokens —`);
  });

  // W0.2: the marker's two figures are the accounting, not decoration. `required` is the copy that
  // rides OUTSIDE the cap (so it explains a starved render the cap alone cannot), and `optional` is
  // the only spend `frame.sessionStartInjectionMaxTokens` governs.
  it("reports the required and optional spend the result itself reports", () => {
    const result = buildHarnessContextInjectionResult(DROP_SET_FIXTURES.five.context, { injectionTokenCap: 137 });
    const marker = markerBlock(result.text)!;

    expect(marker).toContain(`required=${result.requiredTokens} optional=${result.optionalTokens}/137`);
    expect(result.optionalTokens).toBeLessThanOrEqual(137);
    expect(result.requiredTokens).toBeGreaterThan(0);
    // The required half is genuinely outside the cap: it may exceed it without dropping anything.
    expect(result.tokensConsumed).toBeGreaterThan(result.optionalTokens);
  });

  it.each(["one", "two", "five"] as const)("keeps the %s-id marker under its measured ceiling", (shape) => {
    const marker = markerBlock(
      buildHarnessContextInjectionResult(DROP_SET_FIXTURES[shape].context, { injectionTokenCap: 1 }).text
    )!;
    expect(countTokens(marker, "mixed")).toBeLessThanOrEqual(MARKER_TOKEN_CEILING[shape]);
  });

  it("still grows with the drop set, so the marker never buys tokens by abbreviating", () => {
    const cost = (shape: "one" | "two" | "five") =>
      countTokens(
        markerBlock(buildHarnessContextInjectionResult(DROP_SET_FIXTURES[shape].context, { injectionTokenCap: 1 }).text)!,
        "mixed"
      );
    expect(cost("one")).toBeLessThan(cost("two"));
    expect(cost("two")).toBeLessThan(cost("five"));
  });
});

describe("SessionStart trim marker — precision the compaction was not allowed to spend", () => {
  it("keeps both recovery commands for a two-id drop set that spans two recovery kinds", () => {
    const marker = markerBlock(
      buildHarnessContextInjectionResult(DROP_SET_FIXTURES.two.context, { injectionTokenCap: 1 }).text
    );
    expect(marker).toContain("`hub context-frame --include goals --json`");
    expect(marker).toContain("`hub coach --json`");
  });

  it("does NOT collapse to one generic frame command once more than two ids drop", () => {
    // The cheap version of this compaction was "more than two ids -> one generic recovery command".
    // It is refused: `coach-spotlight` renders from `context.coachSuggestions`, a ContextBundle-only
    // field `buildContextFrameFromBundle` never copies onto ContextFrameV1, so a bare frame pointer
    // would hand the agent a command whose payload CANNOT contain the section — and the empty
    // result would then read as "the section was empty", the false conclusion this marker exists to
    // prevent. Five ids, still two commands, still the right two.
    const result = buildHarnessContextInjectionResult(DROP_SET_FIXTURES.five.context, { injectionTokenCap: 1 });
    const marker = markerBlock(result.text)!;

    expect(result.droppedSections.length).toBeGreaterThan(2);
    expect(marker).toContain("`hub coach --json`");
    expect(marker).toContain("--include goals,memories --json");
    // Deduplicated by KIND, never per id: five dropped ids must not produce five commands.
    expect(marker.match(/`/g)).toHaveLength(4);
  });

  it("keeps a recovery decision for every budgeted section id", () => {
    // The `Record<...>` in src makes a missing id a compile error. This pins the runtime half that
    // matters to the marker: whatever the render reports as dropped is an id the command builder
    // can actually route, so no drop set can produce a marker with no pointer for part of itself.
    const starved = buildHarnessContextInjectionResult(realPostureContext(), { injectionTokenCap: 1 });
    expect(starved.droppedSections.length).toBeGreaterThan(4);
    for (const id of starved.droppedSections) {
      expect(INJECTION_SECTION_RECOVERY[id], `${id} was dropped with no recovery decision`).toBeDefined();
    }
    const marker = markerBlock(starved.text)!;
    for (const id of starved.droppedSections) expect(marker).toContain(id);
  });
});

describe("SessionStart injection under the operator's real posture", () => {
  it("still delivers the internal-testing briefing verbatim while the budget trims six sections", () => {
    // The briefing is required transport copy, reserved ahead of the enrichment budget: it is the
    // reason the marker is near-permanent (329 of the 472 always-reserved mixed tokens), and the
    // compaction deliberately did NOT pay for itself out of it. Its actionable half must survive
    // intact on the same render that drops six enrichment sections.
    //
    // Four assigned tasks, not the default three. The drop COUNT is not monotone in budget pressure:
    // admission is greedy first-fit (`continue`, not `break`), so a few tokens more in a
    // higher-priority section can evict one mid-sized block and admit two small ones in its place.
    // With three tasks, the small sections share 600 - 50 (approvals) - 225 (pending work) - prewarm
    // tokens of slack. The bounded-read clause in `hints.skillLoadContract` grows prewarm 209 -> 222
    // mixed tokens (footer 62 -> 74), so the slack falls from 116 to 103. The 68-token context handle
    // then no longer fits, and session intent (13) plus project about (48) fill the gap: the render
    // spends MORE (597 vs 591 optional) yet drops FEWER sections (4 vs 5). The count was resting on
    // a 9-token margin. Four tasks (pending work 294) leave 34 tokens of slack, where at most one
    // small section fits. That holds six drops under both the old and the new footer, and the count
    // stays at five or more until the fixed sections shrink by about 50 tokens.
    const result = buildHarnessContextInjectionResult(realPostureContext(4));
    const briefing = scratchpadSessionStartNote({ transport: "cli", testingStage: TESTING_STAGE })!;

    expect(result.droppedSections.length).toBeGreaterThanOrEqual(5);
    // "Reserved ahead of the enrichment budget", measured rather than asserted by prose: the
    // briefing is charged to the required spend, the optional spend alone honours the cap, and the
    // delivered total therefore exceeds the cap without the briefing ever being a drop candidate.
    expect(result.requiredTokens).toBeGreaterThanOrEqual(countTokens(briefing, "mixed"));
    expect(result.optionalTokens).toBeLessThanOrEqual(result.tokenCap);
    expect(result.tokensConsumed).toBeGreaterThan(result.tokenCap);
    expect(result.text).toContain(briefing);
    expect(result.text).toContain('hub scratchpad write --kind <friction|bug|improvement|idea|praise>');
    expect(result.text).toContain("hub report-tool-issue --tool");
    expect(result.text).toContain("at least 2 notes per session");
    // Identity survives beside it, so the message reads "bootstrapped, and here is what it could
    // not carry" rather than "bootstrapped" alone.
    expect(result.text.split("\n\n")[0]).toContain("bootstrap=complete");
    expect(markerBlock(result.text)).toBeDefined();
  });

  it("costs less than the pre-compaction marker for the same drop set", () => {
    // Before/after on one render rather than a pinned literal: the incumbent framing is rebuilt
    // here from the ids and commands this render actually produced, so the assertion measures the
    // grammar change and nothing else. If the copy is ever re-inflated to the long form, this fails.
    const result = buildHarnessContextInjectionResult(realPostureContext());
    const marker = markerBlock(result.text)!;
    const [, ids, commands] =
      /^Serai: injection trimmed at required=\d+ optional=\d+\/\d+ tokens? — dropped, NOT empty: (.+)\. Rehydrate: (.+)\.$/.exec(marker) ?? [];
    expect(ids).toBeDefined();
    expect(commands).toBeDefined();

    const incumbent =
      `Serai: trimmed to fit the ${result.tokenBudget}-token injection budget — dropped: ${ids}. ` +
      `A section missing here is NOT proof it is empty; rehydrate with ${commands}.`;
    expect(countTokens(marker, "mixed")).toBeLessThan(countTokens(incumbent, "mixed"));
  });
});

describe("SessionStart injection — a render that drops nothing is untouched", () => {
  const NO_DROP_CONTEXT = {
    workspace: { id: "ws_demo", name: "Northwind" },
    contextSnapshotId: "snap_abc123",
    goal: { active: true, profile: { name: "Ship the ops layer" } }
  } as unknown as ContextBundle;

  it("keeps every no-drop block, with authority first and recovery ahead of optional goal", () => {
    const result = buildHarnessContextInjectionResult(NO_DROP_CONTEXT);
    const scratchpad = scratchpadSessionStartNote({ transport: "cli" })!;
    const blocks = result.text.split("\n\n");
    expect(result.droppedSections).toEqual([]);
    expect(blocks).toHaveLength(5);
    expect(blocks[0]).toBe("Serai scope: Northwind bootstrap=complete");
    expect(blocks[1]).toMatch(/^Tool calls are governed by Serai/);
    expect(blocks.slice(2)).toEqual([
      "Context handle: snap_abc123 (run hub context-frame --json to hydrate the full frame).",
      "Active goal: Ship the ops layer",
      scratchpad
    ]);
  });

  it("leaks no marker vocabulary into a render that dropped nothing", () => {
    const result = buildHarnessContextInjectionResult(NO_DROP_CONTEXT);
    expect(result.text).not.toContain(INJECTION_TRIM_MARKER_PREFIX);
    expect(result.text).not.toContain("NOT empty");
    expect(result.text).not.toContain("Rehydrate:");
  });
});
