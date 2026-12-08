import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent, findHarnessProfile } from "../src/harness.js";
import { renderClaudeCodeStop } from "../src/harness-enforcement.js";
import { persistHookEvaluationOnHostStore, skillOutcomesReminderForCloseout } from "../src/host-integration.js";
import {
  CLOSEOUT_ENFORCEMENT_BLOCKED,
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  isAwaitingRepairConfirmation,
  SKILL_REPAIR_CONFIRMATION_ASKS_USAGE_KEY,
  SKILL_REPAIR_CONFIRMATION_MAX_IGNORED_ASKS,
  skillRepairAskHistory,
  skillRepairConfirmationKey,
  renderSkillRepairConfirmationLines,
  resolveSkillRepairConfirmationAsks,
  SKILL_CLOSEOUT_CORRECTION_LINE,
  SKILL_CLOSEOUT_LINE_MAX_CHARS,
  SKILL_REPAIR_CONFIRMATION_MAX_ASKS_PER_STOP,
  SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY,
  type SessionSkillCloseoutFact
} from "../src/skill-closeout-enforcement.js";
import { SKILL_REPAIR_CONFIRMATION_ASK_SDK_IMPACT } from "../src/sdk-evolution.js";
import { applySkillOutcomesToDataset } from "../src/skill-forge.js";
import { InMemoryHubStore } from "../src/store.js";
import type {
  HookEvaluation,
  HookEvaluationInput,
  HookEventRecord,
  HubDataset,
  SkillAttributionEvent,
  SkillCandidate,
  SkillImprovementRecommendation,
  SkillOutcomeEvent,
  SkillUsageRecord,
  ToolCallReceipt
} from "../src/types.js";

/**
 * FU1 (wave-vq-0924, operator decision GO): the Stop closeout asks for ONE verdict, and only for a
 * skill the gardener repaired and is waiting on ratings to confirm. Everything else keeps the
 * "you owe no ratings call" contract. Guard rails pinned here:
 *
 *   - only a skill the hub observed being loaded AND followed by governed work;
 *   - at most one ask per session (a marker on the Stop event that delivered it);
 *   - never a block, never under enforcement `off`, never for a skill that is not awaiting a
 *     repair confirmation, never for a skill the session already rated.
 */

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SESSION = "sess-repair-confirmation";
const SKILL_ID = "skill_repair_confirmation_delegation";
const SKILL_NAME = "Repair Confirmation Delegation";
const SKILL_SLUG = "repair-confirmation-delegation";
const LOAD_AT = "2026-07-06T00:00:00.000Z";
const WORK_AT = "2026-07-06T00:01:00.000Z";
const STOP_AT = "2026-07-06T00:02:00.000Z";
const REPAIRED_AT = "2026-07-01T00:00:00.000Z";
const ASK_LINE = `repaired skill awaits a verdict (only if you used it): hub skill rate ${SKILL_SLUG} helped|neutral|misled|stale`;

const baseStopInput: HookEvaluationInput = {
  workspaceId: WS,
  projectId: PROJECT,
  actorId: ACTOR,
  sessionId: SESSION,
  surface: "claude-code",
  eventName: "Stop",
  task: "closeout"
};

let counter = 0;

function hookEvent(overrides: Partial<HookEventRecord> = {}): HookEventRecord {
  counter += 1;
  return {
    id: `hook_evt_repair_confirmation_${counter}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId: ACTOR,
    surface: "claude-code",
    sessionId: SESSION,
    eventName: "UserPromptSubmit",
    decision: "record",
    reason: "prompt recorded",
    createdAt: LOAD_AT,
    ...overrides
  } as HookEventRecord;
}

function workReceipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  counter += 1;
  return {
    id: `rcpt_repair_confirmation_${counter}`,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    sessionId: SESSION,
    toolName: "github.push_branch",
    riskLevel: "write",
    inputHash: `hash_repair_confirmation_${counter}`,
    status: "executed",
    startedAt: WORK_AT,
    completedAt: WORK_AT,
    ...overrides
  } as ToolCallReceipt;
}

function skill(overrides: Partial<SkillCandidate> = {}): SkillCandidate {
  return {
    id: SKILL_ID,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    name: SKILL_NAME,
    description: "Delegate a lane, then github.push_branch the result.",
    triggerReason: "delegation lanes",
    status: "active",
    origin: "human",
    sourceReceiptIds: [],
    evidence: {},
    draftContent: "Run github.push_branch once the lane reports green.",
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides
  } as SkillCandidate;
}

/** The row the gardener's resolve leaves behind for a repaired low-effectiveness skill. */
function awaitingRow(overrides: Partial<SkillImprovementRecommendation> = {}): SkillImprovementRecommendation {
  return {
    id: `skill_improve_${overrides.skillId ?? SKILL_ID}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: SKILL_ID,
    skillName: SKILL_NAME,
    sources: [{
      kind: "low-effectiveness",
      detail: "recorded outcomes indicate review is needed (misled 3, stale 1)",
      verification: {
        checkedAt: REPAIRED_AT,
        result: "pending-outcome-window",
        detail: "Low-effectiveness needs future outcome data after the repair before it can be confirmed.",
        pendingUntil: "2026-07-15T00:00:00.000Z"
      }
    }],
    verdict: null,
    status: "resolved",
    resolvedAt: REPAIRED_AT,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: REPAIRED_AT,
    ...overrides
  };
}

type Surface = "claude-code" | "codex" | "hermes";

function stopProfile(dataset: HubDataset, surface: Surface = "claude-code"): HubDataset["harnessProfiles"][number] {
  const template = dataset.harnessProfiles.find((profile) => profile.id === "harness_project_agents");
  if (!template) throw new Error("expected the demo project harness profile as the fixture template");
  return {
    ...template,
    id: `harness_repair_confirmation_${surface}`,
    surface,
    enabled: true,
    events: [...template.events.filter((event) => event !== "Stop"), "Stop"]
  };
}

function sessionDataset(options: {
  work?: boolean;
  rows?: SkillImprovementRecommendation[];
  mode?: "off" | "remind" | "block_once";
  surface?: Surface;
} = {}): HubDataset {
  const dataset = createDemoDataset();
  dataset.harnessProfiles = [...dataset.harnessProfiles, stopProfile(dataset, options.surface)];
  dataset.skills.push(skill());
  dataset.skillImprovements = [...(dataset.skillImprovements ?? []), ...(options.rows ?? [awaitingRow()])];
  dataset.hookEvents.push(hookEvent({
    eventName: "SessionStart",
    createdAt: LOAD_AT,
    surface: options.surface ?? "claude-code",
    metadata: { loadedSkillNames: [SKILL_NAME] }
  }));
  if (options.work !== false) dataset.receipts.push(workReceipt());
  if (options.mode) {
    dataset.workspaces = dataset.workspaces.map((workspace) => workspace.id === WS
      ? { ...workspace, settings: { ...(workspace.settings ?? {}), skillForge: { closeoutEnforcement: options.mode } } }
      : workspace);
  }
  return dataset;
}

function runStop(
  store: InMemoryHubStore,
  options: {
    transport?: "cli" | "mcp";
    surface?: Surface;
    /** What the installed harness hook passes at a turn-boundary Stop (never the explicit closeouts). */
    deferSkillCloseoutUntilWork?: boolean;
    before?: (evaluation: HookEvaluation) => void;
  } = {}
): HookEvaluation {
  const surface = options.surface ?? "claude-code";
  const evaluation = evaluateHookEvent(store.snapshot(), { ...baseStopInput, surface });
  options.before?.(evaluation);
  return persistHookEvaluationOnHostStore({
    store,
    evaluation,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    sessionId: SESSION,
    surface,
    transport: options.transport ?? "cli",
    ...(options.deferSkillCloseoutUntilWork ? { deferSkillCloseoutUntilWork: true } : {})
  });
}

/** The harness telemetry the installed hook stamps on a lifecycle receipt before persisting it. */
function withHarnessTelemetry(evaluation: HookEvaluation): void {
  if (!evaluation.receipt) throw new Error("expected a Stop receipt");
  evaluation.receipt.metadata = { ...(evaluation.receipt.metadata ?? {}), harness: { cwd: "/tmp/fixture-repo", hookEventName: "Stop" } };
}

function verdictRow(evidenceKind: "self_reported" | "explicit_rating" | "observed"): SkillAttributionEvent {
  return {
    id: `skill_attr_repair_confirmation_${evidenceKind}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: SKILL_ID,
    eventKind: "verified_outcome",
    sessionId: SESSION,
    occurredAt: WORK_AT,
    metadata: { evidenceKind }
  } as unknown as SkillAttributionEvent;
}

function stopEvents(store: InMemoryHubStore): HookEventRecord[] {
  return store.snapshot().hookEvents.filter((event) => event.sessionId === SESSION && event.eventName === "Stop");
}

function askedSlugs(store: InMemoryHubStore): unknown[] {
  return stopEvents(store).flatMap((event) => {
    const asked = event.metadata?.[SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY];
    return Array.isArray(asked) ? asked : [];
  });
}

function observedFact(overrides: Partial<SessionSkillCloseoutFact> = {}): SessionSkillCloseoutFact {
  return {
    slug: SKILL_SLUG,
    source: "observed",
    loadedCount: 1,
    firstLoadAt: LOAD_AT,
    workAfterLoadCount: 2,
    firstWorkAfterLoadAt: WORK_AT,
    ...overrides
  };
}

function rating(overrides: Partial<SkillOutcomeEvent> = {}): SkillOutcomeEvent {
  return {
    id: "skill_outcome_repair_confirmation",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: SKILL_ID,
    outcome: "neutral",
    recordedAt: WORK_AT,
    sessionId: SESSION,
    inferred: false,
    createdAt: WORK_AT,
    ...overrides
  } as SkillOutcomeEvent;
}

describe("isAwaitingRepairConfirmation", () => {
  it("is true for a resolved, skill-targeted row whose low-effectiveness source waits on its outcome window", () => {
    expect(isAwaitingRepairConfirmation(awaitingRow())).toBe(true);
  });

  it.each([
    ["an open row", awaitingRow({ status: "open" })],
    ["an in-progress row", awaitingRow({ status: "in-progress" })],
    ["a dismissed row", awaitingRow({ status: "dismissed" })],
    ["a confirmed repair", awaitingRow({
      sources: [{ kind: "low-effectiveness", detail: "confirmed", verification: { checkedAt: REPAIRED_AT, result: "passed", detail: "confirmed" } }]
    })],
    ["a repair of some other signal", awaitingRow({
      sources: [{ kind: "staleness", detail: "missing-path: docs/x.md", verification: { checkedAt: REPAIRED_AT, result: "pending-outcome-window", detail: "x" } }]
    })],
    ["a Forge cluster row", awaitingRow({ clusterId: "cluster_repair_confirmation" })],
    ["a targetless row", awaitingRow({ skillId: undefined })]
  ])("is false for %s", (_label, row) => {
    expect(isAwaitingRepairConfirmation(row)).toBe(false);
  });
});

describe("resolveSkillRepairConfirmationAsks", () => {
  const baseInput = () => ({
    facts: [observedFact()],
    skills: [skill()],
    skillImprovements: [awaitingRow()],
    skillOutcomeEvents: [] as SkillOutcomeEvent[],
    priorHookEvents: [] as HookEventRecord[],
    scope: { workspaceId: WS, projectId: PROJECT, sessionId: SESSION }
  });

  it("asks about an awaiting skill the hub saw loaded and followed by governed work", () => {
    expect(resolveSkillRepairConfirmationAsks(baseInput())).toEqual([{ slug: SKILL_SLUG, skillId: SKILL_ID }]);
  });

  it.each([
    ["no session to bound the ask with", { scope: { workspaceId: WS, projectId: PROJECT } }],
    ["a load the hub only has the agent's word for", { facts: [observedFact({ source: "declared" })] }],
    ["a load with no work after it", { facts: [observedFact({ workAfterLoadCount: 0 })] }],
    ["a load whose work the hub never scanned", { facts: [observedFact({ workAfterLoadCount: undefined })] }],
    ["a skill the agent already contradicted", { facts: [observedFact({ contradicted: "stale" })] }],
    ["a skill the session already rated", { skillOutcomeEvents: [rating()] }],
    ["a skill rated only in the attribution ledger (outcome events not hydrated)", { skillAttributionEvents: [verdictRow("explicit_rating")] }],
    ["a skill self-reported only in the attribution ledger", { skillAttributionEvents: [verdictRow("self_reported")] }],
    ["a skill whose repair is not awaiting confirmation", { skillImprovements: [awaitingRow({ status: "open" })] }],
    ["no improvement row at all", { skillImprovements: [] }],
    ["a row in another project", { skillImprovements: [awaitingRow({ projectId: "proj_other" })] }],
    ["a row in another workspace", { skillImprovements: [awaitingRow({ workspaceId: "ws_other" })] }],
    ["an archived skill", { skills: [skill({ status: "archived" })] }],
    ["a local-only skill with no hub row", { skills: [] }],
    ["a skill this session was already asked about", {
      priorHookEvents: [hookEvent({ eventName: "Stop", metadata: { [SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY]: ["some-other-skill", SKILL_SLUG] } })]
    }]
  ])("asks nothing for %s", (_label, overrides) => {
    expect(resolveSkillRepairConfirmationAsks({ ...baseInput(), ...overrides })).toEqual([]);
  });

  it("still asks when the session's only ledger row for the skill is the hub's own observed row", () => {
    expect(resolveSkillRepairConfirmationAsks({ ...baseInput(), skillAttributionEvents: [verdictRow("observed")] })[0]?.slug).toBe(SKILL_SLUG);
  });

  it("still asks about a skill the session's earlier asks did not name (once per session and skill)", () => {
    const input = baseInput();
    input.priorHookEvents = [hookEvent({ eventName: "Stop", metadata: { [SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY]: ["some-other-skill"] } })];

    expect(resolveSkillRepairConfirmationAsks(input).map((ask) => ask.slug)).toEqual([SKILL_SLUG]);
  });

  it("still asks when the earlier marker belongs to another session or is empty", () => {
    const input = baseInput();
    input.priorHookEvents = [
      hookEvent({ eventName: "Stop", sessionId: "sess-other", metadata: { [SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY]: [SKILL_SLUG] } }),
      hookEvent({ eventName: "Stop", metadata: { [SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY]: [] } })
    ];
    input.skillOutcomeEvents = [rating({ sessionId: "sess-other" })];

    expect(resolveSkillRepairConfirmationAsks(input)[0]?.slug).toBe(SKILL_SLUG);
  });

  it("asks about a workspace-global row from any project", () => {
    const input = baseInput();
    input.skillImprovements = [awaitingRow({ projectId: undefined, scope: "global" })];
    input.skills = [skill({ projectId: undefined, scope: "global" })];

    expect(resolveSkillRepairConfirmationAsks(input)[0]?.skillId).toBe(SKILL_ID);
  });

  it("asks about every qualifying skill once, ordered by slug", () => {
    const input = baseInput();
    input.skills = [skill(), skill({ id: "skill_repair_confirmation_alpha", name: "Alpha Repaired" })];
    input.skillImprovements = [awaitingRow(), awaitingRow({ skillId: "skill_repair_confirmation_alpha", skillName: "Alpha Repaired" })];
    input.facts = [observedFact(), observedFact({ slug: "alpha-repaired" })];

    expect(resolveSkillRepairConfirmationAsks(input)).toEqual([
      { slug: "alpha-repaired", skillId: "skill_repair_confirmation_alpha" },
      { slug: SKILL_SLUG, skillId: SKILL_ID }
    ]);
  });

  it("caps one Stop at the per-Stop maximum, leaving the rest for a later Stop", () => {
    const input = baseInput();
    const extra = Array.from({ length: SKILL_REPAIR_CONFIRMATION_MAX_ASKS_PER_STOP + 1 }, (_, index) => ({
      id: `skill_repair_confirmation_extra_${index}`,
      name: `Extra Repaired ${index}`,
      slug: `extra-repaired-${index}`
    }));
    input.skills = extra.map((item) => skill({ id: item.id, name: item.name }));
    input.skillImprovements = extra.map((item) => awaitingRow({ skillId: item.id, skillName: item.name }));
    input.facts = extra.map((item) => observedFact({ slug: item.slug }));

    const asks = resolveSkillRepairConfirmationAsks(input);

    expect(asks.map((ask) => ask.slug)).toEqual(extra.slice(0, SKILL_REPAIR_CONFIRMATION_MAX_ASKS_PER_STOP).map((item) => item.slug));
  });

  it("skips a worked skill that is not awaiting and asks about the one that is", () => {
    const input = baseInput();
    input.skills = [skill(), skill({ id: "skill_repair_confirmation_alpha", name: "Alpha Repaired" })];
    input.facts = [observedFact({ slug: "alpha-repaired" }), observedFact()];

    expect(resolveSkillRepairConfirmationAsks(input).map((ask) => ask.slug)).toEqual([SKILL_SLUG]);
  });
});

describe("renderSkillRepairConfirmationLines", () => {
  it("renders the one-verb CLI ask with every verdict, and no flag", () => {
    expect(renderSkillRepairConfirmationLines(SKILL_SLUG)).toEqual([ASK_LINE]);
    expect(ASK_LINE).not.toMatch(/--[A-Za-z]/);
  });

  it("renders the MCP form with the tool name instead of a shell command", () => {
    const [line] = renderSkillRepairConfirmationLines(SKILL_SLUG, { transport: "mcp" });
    expect(line).toContain(`hub_skill_rate slug ${SKILL_SLUG}`);
    expect(line).toContain("helped|neutral|misled|stale");
    expect(line).not.toContain("hub skill rate");
  });

  it("renders nothing rather than a truncated command for a slug that would break the budget", () => {
    const slug = "x".repeat(SKILL_CLOSEOUT_LINE_MAX_CHARS);
    expect(renderSkillRepairConfirmationLines(slug)).toEqual([]);
    expect(renderSkillRepairConfirmationLines(slug, { transport: "mcp" })).toEqual([]);
  });
});

describe("skillOutcomesReminderForCloseout places the ask", () => {
  const reminderInput = {
    eventName: "Stop",
    loadedSkillNames: [SKILL_NAME],
    transport: "cli" as const,
    sessionId: SESSION,
    facts: [observedFact()],
    repairConfirmationLines: [ASK_LINE]
  };

  it("slots the ask in front of the correction sentence, which stays last", () => {
    const lines = skillOutcomesReminderForCloseout(reminderInput)?.lines ?? [];
    expect(lines.slice(-2)).toEqual([ASK_LINE, SKILL_CLOSEOUT_CORRECTION_LINE]);
  });

  it("renders the ask on its own when the session's report is suppressed (review D4)", () => {
    // A session whose closeout was already satisfied, that loaded and used a repaired skill later.
    expect(skillOutcomesReminderForCloseout({ ...reminderInput, suppressCloseoutReport: true })?.lines).toEqual([ASK_LINE]);
  });

  it("renders nothing when there is neither a report nor an ask", () => {
    expect(skillOutcomesReminderForCloseout({ ...reminderInput, repairConfirmationLines: [], suppressCloseoutReport: true })).toBeUndefined();
  });

  it("renders no ask on a Stop that already carries the agent's own ratings", () => {
    expect(skillOutcomesReminderForCloseout({
      ...reminderInput,
      skillOutcomes: [{ slug: SKILL_SLUG, outcome: "neutral" }]
    })).toBeUndefined();
  });

  it("puts the ask ahead of the inbox line when no report renders", () => {
    const reminder = skillOutcomesReminderForCloseout({
      ...reminderInput,
      suppressCloseoutReport: true,
      inboxScope: { workspaceId: WS, projectId: PROJECT },
      skillImprovements: [{
        ...awaitingRow({ id: "skill_improve_inbox_cluster", skillId: undefined, clusterId: "cluster_inbox", status: "open" }),
        skillName: "Inbox Cluster"
      }]
    });
    expect(reminder?.lines?.[0]).toBe(ASK_LINE);
    expect(reminder?.lines?.[1]).toMatch(/cluster\(s\) ready/);
    expect(reminder?.lines).toHaveLength(2);
  });
});

describe("the Stop closeout asks for a repair confirmation (FU1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(STOP_AT));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks once, before the correction sentence, and marks the Stop that delivered it", () => {
    const dataset = sessionDataset();
    expect(findHarnessProfile(dataset, baseStopInput)?.enabled).toBe(true);
    const store = new InMemoryHubStore(dataset);

    const evaluation = runStop(store);

    const lines = evaluation.skillOutcomesReminder?.lines ?? [];
    expect(lines).toContain(ASK_LINE);
    // The correction sentence is still the last line, and the report still leads.
    expect(lines[lines.length - 1]).toBe(SKILL_CLOSEOUT_CORRECTION_LINE);
    expect(lines[0]).toMatch(new RegExp(`^skills: ${SKILL_SLUG} loaded`));
    expect(lines.indexOf(ASK_LINE)).toBe(lines.length - 2);
    expect(askedSlugs(store)).toEqual([SKILL_SLUG]);
    // Never a block, and never a rating written on the agent's behalf.
    expect(evaluation.decision).toBe("record");
    expect(store.snapshot().skillOutcomeEvents.filter((event) => event.sessionId === SESSION)).toEqual([]);

    // What Claude Code actually renders on this Stop carries the ask.
    const rendered = renderClaudeCodeStop(false, evaluation.reason, evaluation);
    const body = JSON.parse(rendered.stdout) as { decision?: string; hookSpecificOutput?: { additionalContext?: string } };
    expect(body.decision).toBeUndefined();
    expect(body.hookSpecificOutput?.additionalContext).toContain(ASK_LINE);
  });

  it("uses the MCP form on the MCP transport", () => {
    const store = new InMemoryHubStore(sessionDataset());

    const evaluation = runStop(store, { transport: "mcp" });

    expect(evaluation.skillOutcomesReminder?.lines).toEqual(
      expect.arrayContaining(renderSkillRepairConfirmationLines(SKILL_SLUG, { transport: "mcp" }))
    );
    expect(evaluation.skillOutcomesReminder?.lines).not.toContain(ASK_LINE);
  });

  it("does not ask again in a session whose earlier Stop already asked, while the report still renders", () => {
    const dataset = sessionDataset();
    dataset.hookEvents.push(hookEvent({
      eventName: "Stop",
      createdAt: "2026-07-06T00:00:30.000Z",
      metadata: { [SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY]: [SKILL_SLUG] }
    }));
    const store = new InMemoryHubStore(dataset);

    const evaluation = runStop(store);

    const lines = evaluation.skillOutcomesReminder?.lines ?? [];
    expect(lines[0]).toMatch(new RegExp(`^skills: ${SKILL_SLUG} loaded`));
    expect(lines.join("\n")).not.toContain("helped");
    expect(stopEvents(store).at(-1)?.metadata).not.toHaveProperty(SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY);
  });

  it("does not ask again on the next Stop of the same session", () => {
    const store = new InMemoryHubStore(sessionDataset());
    runStop(store);
    store.appendReceipt(workReceipt({ startedAt: "2026-07-06T00:03:00.000Z", completedAt: "2026-07-06T00:03:00.000Z" }));
    vi.setSystemTime(new Date("2026-07-06T00:04:00.000Z"));

    const second = runStop(store);

    expect((second.skillOutcomesReminder?.lines ?? []).join("\n")).not.toContain("helped");
    expect(askedSlugs(store)).toEqual([SKILL_SLUG]);
  });

  it("asks about a repaired skill loaded after the session's first closeout, at its first qualifying Stop (review D4)", () => {
    // The session opens with a skill that awaits nothing; the repaired one loads mid-session.
    const dataset = sessionDataset();
    dataset.skills.push(skill({ id: "skill_repair_confirmation_plain", name: "Plain Helper" }));
    dataset.hookEvents = dataset.hookEvents.map((event) => event.sessionId === SESSION && event.eventName === "SessionStart"
      ? { ...event, metadata: { loadedSkillNames: ["Plain Helper"] } }
      : event);
    const store = new InMemoryHubStore(dataset);

    const first = runStop(store);
    expect(first.skillOutcomesReminder?.lines?.[0]).toMatch(/^skills: plain-helper loaded/);
    expect((first.skillOutcomesReminder?.lines ?? []).join("\n")).not.toContain("helped");
    expect(askedSlugs(store)).toEqual([]);

    store.appendHookEvent(hookEvent({ eventName: "PostToolUse", createdAt: "2026-07-06T00:03:00.000Z", metadata: { loadedSkillNames: [SKILL_NAME] } }));
    store.appendReceipt(workReceipt({ startedAt: "2026-07-06T00:04:00.000Z", completedAt: "2026-07-06T00:04:00.000Z" }));
    vi.setSystemTime(new Date("2026-07-06T00:05:00.000Z"));
    const second = runStop(store);

    // The session's closeout is already satisfied, so the ask stands alone — and never blocks.
    expect(second.skillOutcomesReminder?.lines).toEqual([ASK_LINE]);
    expect(second.decision).toBe("record");
    expect(askedSlugs(store)).toEqual([SKILL_SLUG]);
    const rendered = JSON.parse(renderClaudeCodeStop(false, second.reason, second).stdout) as { decision?: string; hookSpecificOutput?: { additionalContext?: string } };
    expect(rendered.decision).toBeUndefined();
    expect(rendered.hookSpecificOutput?.additionalContext?.split("\n").slice(0, 2)).toEqual(["Serai closeout reminder:", ASK_LINE]);

    store.appendReceipt(workReceipt({ startedAt: "2026-07-06T00:06:00.000Z", completedAt: "2026-07-06T00:06:00.000Z" }));
    vi.setSystemTime(new Date("2026-07-06T00:07:00.000Z"));
    const third = runStop(store);

    expect(third.skillOutcomesReminder).toBeUndefined();
    expect(askedSlugs(store)).toEqual([SKILL_SLUG]);
  });

  it("does not ask about a skill that was loaded but not followed by work", () => {
    const store = new InMemoryHubStore(sessionDataset({ work: false }));

    const evaluation = runStop(store);

    expect((evaluation.skillOutcomesReminder?.lines ?? []).join("\n")).not.toContain("helped");
    expect(askedSlugs(store)).toEqual([]);
  });

  it("does not ask about a worked skill whose repair is not awaiting confirmation", () => {
    const store = new InMemoryHubStore(sessionDataset({
      rows: [awaitingRow({
        sources: [{ kind: "low-effectiveness", detail: "confirmed", verification: { checkedAt: REPAIRED_AT, result: "passed", detail: "confirmed" } }]
      })]
    }));

    const evaluation = runStop(store);

    expect(evaluation.skillOutcomesReminder?.lines?.[0]).toMatch(new RegExp(`^skills: ${SKILL_SLUG} loaded`));
    expect((evaluation.skillOutcomesReminder?.lines ?? []).join("\n")).not.toContain("helped");
    expect(askedSlugs(store)).toEqual([]);
  });

  it("does not ask about a skill the session already rated", () => {
    const dataset = sessionDataset();
    const summary = applySkillOutcomesToDataset({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      skillOutcomes: [{ slug: SKILL_SLUG, outcome: "neutral" }],
      evidenceKind: "explicit_rating",
      now: WORK_AT
    });
    expect(summary?.events).toHaveLength(1);
    dataset.skillOutcomeEvents.push(...summary!.events);
    const store = new InMemoryHubStore(dataset);

    const evaluation = runStop(store);

    expect((evaluation.skillOutcomesReminder?.lines ?? []).join("\n")).not.toContain("helped");
    expect(askedSlugs(store)).toEqual([]);
  });

  it("asks nothing and marks nothing under enforcement off", () => {
    const store = new InMemoryHubStore(sessionDataset({ mode: "off" }));

    const evaluation = runStop(store);

    expect(evaluation.skillOutcomesReminder).toBeUndefined();
    expect(askedSlugs(store)).toEqual([]);
  });

  it.each([
    ["a Stop that spent the session's block", (evaluation: HookEvaluation) => {
      evaluation.event.metadata = { ...(evaluation.event.metadata ?? {}), [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED };
    }],
    ["a Stop Claude Code re-fired (stop_hook_active)", (evaluation: HookEvaluation) => {
      if (!evaluation.receipt) throw new Error("expected a Stop receipt");
      evaluation.receipt.metadata = { ...(evaluation.receipt.metadata ?? {}), harness: { stopHookActive: "true" } };
    }]
  ])("does not spend the ask on %s, which renders no reminder", (_label, before) => {
    const store = new InMemoryHubStore(sessionDataset());

    runStop(store, { before });

    expect(askedSlugs(store)).toEqual([]);
  });

  it("stays a record under every enforcement mode: the ask never blocks", () => {
    for (const mode of ["remind", "block_once"] as const) {
      const store = new InMemoryHubStore(sessionDataset({ mode }));
      const evaluation = runStop(store);
      expect(evaluation.decision, mode).toBe("record");
      expect(evaluation.skillOutcomesReminder?.lines, mode).toContain(ASK_LINE);
    }
  });
});

describe("SKILL_REPAIR_CONFIRMATION_ASK_SDK_IMPACT", () => {
  it("classifies the ask as runtime-only session history that needs no migration", () => {
    expect(SKILL_REPAIR_CONFIRMATION_ASK_SDK_IMPACT.ownerCapabilities).toEqual(["skills", "harness"]);
    expect(SKILL_REPAIR_CONFIRMATION_ASK_SDK_IMPACT.stopRepairConfirmationAsk.disposition).toBe("runtime-only");
    expect(SKILL_REPAIR_CONFIRMATION_ASK_SDK_IMPACT.stopRepairConfirmationAsk.reason).toMatch(/no table, column, enum value or migration/);
    expect(SKILL_REPAIR_CONFIRMATION_ASK_SDK_IMPACT.stopRepairConfirmationAsk.reason).toContain(SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY);
  });
});

describe("the ask is marked only where it is rendered (review D5)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(STOP_AT));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["a codex harness Stop (telemetry on the receipt)", "codex", { before: withHarnessTelemetry }],
    ["a hermes harness Stop (telemetry on the receipt)", "hermes", { before: withHarnessTelemetry }],
    ["a codex harness Stop with no telemetry (turn-boundary deferral only)", "codex", { deferSkillCloseoutUntilWork: true }]
  ] as const)("does not mark %s, which the CLI answers with empty output", (_label, surface, options) => {
    const store = new InMemoryHubStore(sessionDataset({ surface }));

    runStop(store, { surface, ...options });

    expect(askedSlugs(store)).toEqual([]);
  });

  it("still marks an explicit codex closeout, which returns the reminder to the agent", () => {
    const store = new InMemoryHubStore(sessionDataset({ surface: "codex" }));

    const evaluation = runStop(store, { surface: "codex" });

    expect(evaluation.skillOutcomesReminder?.lines).toContain(ASK_LINE);
    expect(askedSlugs(store)).toEqual([SKILL_SLUG]);
  });

  it("still marks a claude-code harness Stop, which renders the reminder", () => {
    const store = new InMemoryHubStore(sessionDataset());

    runStop(store, { before: withHarnessTelemetry, deferSkillCloseoutUntilWork: true });

    expect(askedSlugs(store)).toEqual([SKILL_SLUG]);
  });

  it("keeps the ask when the Claude Code reminder collapses to stay inside its token cap", () => {
    const rows = Array.from({ length: 60 }, (_, index) => `skills: bulky-loaded-skill-${index} loaded · work followed (rcpt_${index}…)`);
    const rendered = renderClaudeCodeStop(false, "", {
      skillOutcomesReminder: {
        loadedSkills: rows.map((_, index) => `bulky-loaded-skill-${index}`),
        howTo: "",
        lines: [...rows, ASK_LINE, SKILL_CLOSEOUT_CORRECTION_LINE]
      }
    });
    const context = (JSON.parse(rendered.stdout) as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? "";

    expect(context).toContain("skills: 60 loaded this session (rows omitted to stay in budget)");
    expect(context).not.toContain("bulky-loaded-skill-0 loaded");
    expect(context.split("\n").slice(-2)).toEqual([ASK_LINE, SKILL_CLOSEOUT_CORRECTION_LINE]);
  });
});

/**
 * B-SKILLEV-ASK-CAP (operator decision 2026-09-25, Coach rule 3): an actor who ignored two asks about
 * the same repair in other sessions is not asked again. Before this, a repaired skill was asked about
 * in every session that used it for as long as the row stayed pending-outcome-window.
 */
describe("the repair ask stops after two ignored asks per (actor, skill, repair)", () => {
  // `<row id>:<repairOpenedAt>`: the pending low-effectiveness verification's checkedAt.
  const REPAIR_KEY = `${awaitingRow().id}:${REPAIRED_AT}`;

  function usageWithAsks(asks: Array<{ actorId?: string; sessionId: string; repairKey?: string }>): SkillUsageRecord {
    const byActor: Record<string, { repairKey: string; asks: Array<{ sessionId: string; askedAt: string }> }> = {};
    for (const ask of asks) {
      const actorId = ask.actorId ?? ACTOR;
      const repairKey = ask.repairKey ?? REPAIR_KEY;
      const entry = byActor[actorId] ??= { repairKey, asks: [] };
      entry.asks.push({ sessionId: ask.sessionId, askedAt: "2026-07-03T00:00:00.000Z" });
    }
    return {
      id: `usage_${SKILL_ID}`,
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      skillId: SKILL_ID,
      name: SKILL_NAME,
      origin: "human",
      lifecycleState: "active",
      agentCreated: false,
      pinned: true,
      viewCount: 0,
      useCount: 0,
      patchCount: 0,
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-07-03T00:00:00.000Z",
      metadata: { hintOfferCount: 4, [SKILL_REPAIR_CONFIRMATION_ASKS_USAGE_KEY]: byActor }
    };
  }

  const resolverInput = (overrides: Record<string, unknown> = {}) => ({
    facts: [observedFact()],
    skills: [skill()],
    skillImprovements: [awaitingRow()],
    skillOutcomeEvents: [] as SkillOutcomeEvent[],
    priorHookEvents: [] as HookEventRecord[],
    scope: { workspaceId: WS, projectId: PROJECT, sessionId: SESSION },
    actorId: ACTOR,
    ...overrides
  });

  it("caps at two ignored asks, keyed by the row id and the repair's opening time", () => {
    expect(SKILL_REPAIR_CONFIRMATION_MAX_IGNORED_ASKS).toBe(2);
    expect(skillRepairConfirmationKey(awaitingRow())).toBe(REPAIR_KEY);
    expect(skillRepairConfirmationKey(awaitingRow({ sources: [], resolvedAt: "2026-07-02T00:00:00.000Z" })))
      .toBe(`${awaitingRow().id}:2026-07-02T00:00:00.000Z`);
  });

  it.each([
    ["no prior ask → asks", [], [], [], true],
    ["one ignored ask → asks", [{ sessionId: "sess-prior-1" }], [], [], true],
    ["two ignored asks → no ask", [{ sessionId: "sess-prior-1" }, { sessionId: "sess-prior-2" }], [], [], false],
    ["three ignored asks → no ask", [{ sessionId: "sess-prior-1" }, { sessionId: "sess-prior-2" }, { sessionId: "sess-prior-3" }], [], [], false],
    ["two asks, one answered with a rating → asks", [{ sessionId: "sess-prior-1" }, { sessionId: "sess-prior-2" }], [rating({ id: "rating_prior_2", sessionId: "sess-prior-2" })], [], true],
    ["two asks, one answered in the attribution ledger only → asks", [{ sessionId: "sess-prior-1" }, { sessionId: "sess-prior-2" }], [], [{ ...verdictRow("explicit_rating"), sessionId: "sess-prior-1" }], true],
    ["two asks, one 'answered' only by the hub's own observed row → no ask", [{ sessionId: "sess-prior-1" }, { sessionId: "sess-prior-2" }], [], [{ ...verdictRow("observed"), sessionId: "sess-prior-1" }], false],
    ["two asks, one in THIS session → asks", [{ sessionId: "sess-prior-1" }, { sessionId: SESSION }], [], [], true],
    ["two ignored asks by ANOTHER actor → asks", [{ actorId: "agent_readonly", sessionId: "sess-prior-1" }, { actorId: "agent_readonly", sessionId: "sess-prior-2" }], [], [], true],
    ["two ignored asks about an EARLIER repair → asks", [{ sessionId: "sess-prior-1", repairKey: "skill_improve_old:2026-06-01T00:00:00.000Z" }, { sessionId: "sess-prior-2", repairKey: "skill_improve_old:2026-06-01T00:00:00.000Z" }], [], [], true]
  ] as const)("%s", (_label, asks, ratings, ledger, asked) => {
    const result = resolveSkillRepairConfirmationAsks(resolverInput({
      skillUsage: [usageWithAsks([...asks])],
      skillOutcomeEvents: [...ratings],
      skillAttributionEvents: [...ledger]
    }));
    expect(result.map((ask) => ask.slug)).toEqual(asked ? [SKILL_SLUG] : []);
  });

  it("applies no cap when the caller passes no actor or no usage records", () => {
    const capped = [usageWithAsks([{ sessionId: "sess-prior-1" }, { sessionId: "sess-prior-2" }])];
    expect(resolveSkillRepairConfirmationAsks(resolverInput({ actorId: undefined, skillUsage: capped }))).toHaveLength(1);
    expect(resolveSkillRepairConfirmationAsks(resolverInput({ skillUsage: undefined }))).toHaveLength(1);
  });

  it("restarts the count when the same row is resolved again (its repair key moves)", () => {
    const reopened = awaitingRow({
      resolvedAt: "2026-07-05T00:00:00.000Z",
      updatedAt: "2026-07-05T00:00:00.000Z",
      sources: [{
        kind: "low-effectiveness",
        detail: "recorded outcomes indicate review is needed",
        verification: { checkedAt: "2026-07-05T00:00:00.000Z", result: "pending-outcome-window", detail: "pending" }
      }]
    });
    expect(skillRepairConfirmationKey(reopened)).not.toBe(REPAIR_KEY);
    const usage = [usageWithAsks([{ sessionId: "sess-prior-1" }, { sessionId: "sess-prior-2" }])];
    expect(resolveSkillRepairConfirmationAsks(resolverInput({ skillUsage: usage }))).toEqual([]);
    expect(resolveSkillRepairConfirmationAsks(resolverInput({ skillUsage: usage, skillImprovements: [reopened] }))).toEqual([
      { slug: SKILL_SLUG, skillId: SKILL_ID }
    ]);
  });

  describe("through the Stop closeout spine", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** One session that loads the repaired skill, works after it and Stops. */
    function stopInSession(store: InMemoryHubStore, sessionId: string, at: string, options: {
      actorId?: string;
      before?: (evaluation: HookEvaluation) => void;
      closeoutReminderDelivered?: boolean;
    } = {}): HookEvaluation {
      const actorId = options.actorId ?? ACTOR;
      const base = Date.parse(at);
      store.appendHookEvent(hookEvent({ sessionId, actorId, eventName: "SessionStart", createdAt: new Date(base - 120_000).toISOString(), metadata: { loadedSkillNames: [SKILL_NAME] } }));
      store.appendReceipt(workReceipt({ sessionId, actorId, startedAt: new Date(base - 60_000).toISOString(), completedAt: new Date(base - 60_000).toISOString() }));
      vi.setSystemTime(new Date(at));
      const evaluation = evaluateHookEvent(store.snapshot(), { ...baseStopInput, sessionId, actorId });
      options.before?.(evaluation);
      return persistHookEvaluationOnHostStore({
        store,
        evaluation,
        workspaceId: WS,
        projectId: PROJECT,
        actorId,
        sessionId,
        surface: "claude-code",
        transport: "cli",
        ...(options.closeoutReminderDelivered !== undefined ? { closeoutReminderDelivered: options.closeoutReminderDelivered } : {})
      });
    }

    function storeWithoutSessionLoads(): InMemoryHubStore {
      const dataset = sessionDataset({ work: false });
      dataset.hookEvents = dataset.hookEvents.filter((event) => event.sessionId !== SESSION);
      return new InMemoryHubStore(dataset);
    }

    const askHistory = (store: InMemoryHubStore, actorId = ACTOR) =>
      skillRepairAskHistory(store.snapshot().skillUsage.find((record) => record.skillId === SKILL_ID), actorId);

    it("asks in two sessions that give no verdict, then not in the third", () => {
      const store = storeWithoutSessionLoads();

      const first = stopInSession(store, "sess-cap-1", "2026-07-06T01:00:00.000Z");
      const second = stopInSession(store, "sess-cap-2", "2026-07-06T02:00:00.000Z");
      const third = stopInSession(store, "sess-cap-3", "2026-07-06T03:00:00.000Z");

      expect(first.skillOutcomesReminder?.lines).toContain(ASK_LINE);
      expect(second.skillOutcomesReminder?.lines).toContain(ASK_LINE);
      expect((third.skillOutcomesReminder?.lines ?? []).join("\n")).not.toContain("helped");
      expect(third.event.metadata).not.toHaveProperty(SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY);
      expect(askHistory(store)).toEqual({
        repairKey: REPAIR_KEY,
        asks: [
          { sessionId: "sess-cap-1", askedAt: first.event.createdAt },
          { sessionId: "sess-cap-2", askedAt: second.event.createdAt }
        ]
      });
    });

    it("keeps asking another actor whose own history is clean", () => {
      const store = storeWithoutSessionLoads();
      stopInSession(store, "sess-cap-a1", "2026-07-06T01:00:00.000Z");
      stopInSession(store, "sess-cap-a2", "2026-07-06T02:00:00.000Z");

      const other = stopInSession(store, "sess-cap-b1", "2026-07-06T03:00:00.000Z", { actorId: "agent_readonly" });

      expect(other.skillOutcomesReminder?.lines).toContain(ASK_LINE);
      expect(askHistory(store, "agent_readonly")?.asks.map((ask) => ask.sessionId)).toEqual(["sess-cap-b1"]);
      expect(askHistory(store)?.asks).toHaveLength(2);
    });

    it("keeps asking when an earlier asked session gave a verdict", () => {
      const store = storeWithoutSessionLoads();
      stopInSession(store, "sess-cap-1", "2026-07-06T01:00:00.000Z");
      stopInSession(store, "sess-cap-2", "2026-07-06T02:00:00.000Z");
      store.appendSkillOutcomeEvent(rating({ id: "rating_cap_2", sessionId: "sess-cap-2", recordedAt: "2026-07-06T02:00:30.000Z", createdAt: "2026-07-06T02:00:30.000Z" }));

      const third = stopInSession(store, "sess-cap-3", "2026-07-06T03:00:00.000Z");

      expect(third.skillOutcomesReminder?.lines).toContain(ASK_LINE);
      expect(askHistory(store)?.asks.map((ask) => ask.sessionId)).toEqual(["sess-cap-1", "sess-cap-2", "sess-cap-3"]);
    });

    it("appends exactly one entry per delivered ask, and keeps the record's other metadata", () => {
      const dataset = sessionDataset({ work: false });
      dataset.hookEvents = dataset.hookEvents.filter((event) => event.sessionId !== SESSION);
      dataset.skillUsage = [...dataset.skillUsage.filter((record) => record.skillId !== SKILL_ID), {
        ...usageWithAsks([]),
        metadata: { hintOfferCount: 4 }
      }];
      const store = new InMemoryHubStore(dataset);

      stopInSession(store, "sess-cap-once", "2026-07-06T01:00:00.000Z");
      // A second Stop of the same session asks nothing and records nothing more.
      store.appendReceipt(workReceipt({ sessionId: "sess-cap-once", startedAt: "2026-07-06T01:01:00.000Z", completedAt: "2026-07-06T01:01:00.000Z" }));
      vi.setSystemTime(new Date("2026-07-06T01:02:00.000Z"));
      const again = evaluateHookEvent(store.snapshot(), { ...baseStopInput, sessionId: "sess-cap-once" });
      persistHookEvaluationOnHostStore({ store, evaluation: again, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, sessionId: "sess-cap-once", surface: "claude-code", transport: "cli" });

      const record = store.snapshot().skillUsage.find((item) => item.skillId === SKILL_ID);
      expect(record?.metadata?.hintOfferCount).toBe(4);
      expect(skillRepairAskHistory(record, ACTOR)?.asks.map((ask) => ask.sessionId)).toEqual(["sess-cap-once"]);
    });

    it.each([
      ["a Stop that spent the session's block", { before: (evaluation: HookEvaluation) => {
        evaluation.event.metadata = { ...(evaluation.event.metadata ?? {}), [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED };
      } }],
      ["a Stop Claude Code re-fired", { before: (evaluation: HookEvaluation) => {
        if (!evaluation.receipt) throw new Error("expected a Stop receipt");
        evaluation.receipt.metadata = { ...(evaluation.receipt.metadata ?? {}), harness: { stopHookActive: "true" } };
      } }],
      ["a Stop whose caller does not render the reminder", { closeoutReminderDelivered: false }]
    ] as const)("records no ask entry for %s", (_label, options) => {
      const store = storeWithoutSessionLoads();

      const evaluation = stopInSession(store, "sess-cap-silent", "2026-07-06T01:00:00.000Z", options);

      expect(evaluation.event.metadata).not.toHaveProperty(SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY);
      expect(askHistory(store)).toBeUndefined();
    });
  });
});
