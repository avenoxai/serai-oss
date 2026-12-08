import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { resolveSessionSkillCloseoutFacts, CLOSEOUT_OBSERVED_FACTS_METADATA_KEY, CLOSEOUT_ENFORCEMENT_METADATA_KEY } from "../src/skill-closeout-enforcement.js";
import { datasetWithSessionCloseoutOverlay, emptySessionCloseoutOverlay } from "../src/session-closeout-overlay.js";
import { sha256 } from "../src/receipt.js";
import { applySkillOutcomesToDataset } from "../src/skill-forge/usage.js";
import { normalizeText } from "../src/skill-forge/internal.js";
import { coalesceRecentSkillForgeObservation } from "../src/skill-forge/observation-ingest.js";
import { createSkillForgeObservation } from "../src/skill-forge/evaluate.js";
import { InMemoryHubStore } from "../src/store.js";
import type {
  HookEventRecord,
  HubDataset,
  SkillCandidate,
  SkillForgeObservation,
  ToolCallReceipt
} from "../src/types.js";

/**
 * autoskill-0912 W3-A — the correction detector.
 *
 * `correction_hash` was NULL on 146,630 of 146,630 live observation rows because nothing ever
 * supplied a `correction`: `observationForHook` is the only production caller of
 * `createSkillForgeObservation`, and every `correction` in the tree fed the DECISION path instead.
 * These tests pin the two hook-side suppliers, the rating-side supplier, the caps that must survive
 * a corpus that now contains corrections, and the cluster identity that must NOT move because of
 * one (DESIGN §13 N15/N16/N22).
 */

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const NOW = "2026-09-12T08:00:00.000Z";

/** A skill body naming a dotted tool, so W2-C's `linkedFailure` predicate can bite. */
function seedSkill(store: InMemoryHubStore, overrides: Partial<SkillCandidate> = {}): SkillCandidate {
  const skill: SkillCandidate = {
    id: "skill_w3a_push",
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    scope: "project",
    name: "lane push runbook",
    description: "How to push a lane branch.",
    triggerReason: "Pushing a lane branch",
    status: "active",
    origin: "agent",
    sourceReceiptIds: [],
    evidence: {},
    draftContent: "Run github.push_branch after the gate is green.",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
  store.snapshot().skills.push(skill);
  return skill;
}

function seedLoadEvent(store: InMemoryHubStore, sessionId: string, slug: string, createdAt: string): HookEventRecord {
  const event: HookEventRecord = {
    id: `hook_${sessionId}_load`,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    scope: "project",
    actorId: SCOPE.actorId,
    surface: SCOPE.surface,
    sessionId,
    eventName: "SessionStart",
    decision: "record",
    reason: "seeded load",
    createdAt,
    metadata: { loadedSkillNames: [slug] }
  };
  store.snapshot().hookEvents.push(event);
  return event;
}

function seedFailedReceipt(
  store: InMemoryHubStore,
  sessionId: string,
  toolName: string,
  completedAt: string
): ToolCallReceipt {
  const receipt = {
    id: `receipt_${sessionId}_${toolName}`,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    scope: "project",
    actorId: SCOPE.actorId,
    sessionId,
    toolName,
    riskLevel: "write",
    status: "failed",
    startedAt: completedAt,
    completedAt,
    createdAt: completedAt
  } as unknown as ToolCallReceipt;
  store.snapshot().receipts.push(receipt);
  return receipt;
}

describe("observationForHook correction supply (N15)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const SKILL_READ_INPUT = { file_path: ".agents/skills/serai-codex-fleet/SKILL.md" };

  it.each([
    {
      label: "failed tool call that also loaded a skill",
      failed: true,
      loaded: true,
      expectCorrection: true,
      expectedSignalKinds: ["tool-sequence", "workflow-correction"]
    },
    {
      label: "failed tool call with an empty loaded set",
      failed: true,
      loaded: false,
      expectCorrection: false,
      expectedSignalKinds: ["tool-sequence"]
    },
    {
      label: "successful tool call that loaded a skill",
      failed: false,
      loaded: true,
      expectCorrection: false,
      expectedSignalKinds: ["tool-sequence"]
    },
    {
      label: "successful tool call with an empty loaded set",
      failed: false,
      loaded: false,
      expectCorrection: false,
      expectedSignalKinds: ["tool-sequence"]
    }
  ])("PostToolUse: $label", ({ failed, loaded, expectCorrection, expectedSignalKinds }) => {
    const evaluation = evaluateHookEvent(createDemoDataset(), {
      ...SCOPE,
      sessionId: "session_w3a_posttool",
      eventName: "PostToolUse",
      toolName: "Read",
      toolInput: loaded ? SKILL_READ_INPUT : { file_path: "packages/core/src/harness.ts" },
      toolOutput: failed ? { ok: false, error: "ENOENT" } : { ok: true }
    });

    const observation = evaluation.skillForgeObservation;
    expect(observation).toBeDefined();
    expect(observation?.eventName).toBe("PostToolUse");
    expect(observation?.signalKinds).toEqual(expectedSignalKinds);
    if (expectCorrection) {
      // The canonical tool name, hashed the same way `createSkillForgeObservation` hashes it.
      expect(observation?.correctionHash).toBe(sha256("tool-failure:read"));
    } else {
      expect(observation?.correctionHash).toBeUndefined();
    }
  });

  it("Stop supplies a correction from W2-C's linkedFailure fact", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_w3a_linked";
    const skill = seedSkill(store);
    seedLoadEvent(store, sessionId, skill.name, "2026-09-12T07:00:00.000Z");
    seedFailedReceipt(store, sessionId, "github.push_branch", "2026-09-12T07:30:00.000Z");

    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...SCOPE,
      sessionId,
      eventName: "Stop",
      noSkillReason: "The push failure is local to this branch and generalizes to nothing."
    });

    const observation = evaluation.skillForgeObservation;
    expect(observation?.eventName).toBe("Stop");
    expect(observation?.correctionHash).toBe(sha256("linked-failure:lane-push-runbook:github.push_branch"));
    expect(observation?.signalKinds).toEqual(["receipt-threshold", "workflow-correction"]);
  });

  it.each(["ordinary", "no-work", "declared", "genuine-end", "incomplete-overlay", "complete-overlay"] as const)(
    "preserves the facts, correction and stamp for %s", (mode) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const sessionId = "session_w3a_facts_equivalence";
      const skill = seedSkill(store);
      seedLoadEvent(store, sessionId, skill.name, "2026-09-12T07:00:00.000Z");
      const work = seedFailedReceipt(store, sessionId, "github.push_branch", "2026-09-12T07:30:00.000Z");
      const dataset = store.snapshot();
      if (mode === "no-work") dataset.receipts = dataset.receipts.filter((row) => row.id !== work.id);
      if (!mode.includes("overlay")) work.status = "executed";
      if (mode === "genuine-end") dataset.hookEvents = dataset.hookEvents.filter((row) => row.sessionId !== sessionId);
      const overlay = mode.includes("overlay")
        ? { ...emptySessionCloseoutOverlay(mode === "complete-overlay"), receipts: [work] } : undefined;
      if (overlay) dataset.receipts = dataset.receipts.filter((row) => row.id !== work.id);
      const declared = mode === "declared";
      const input = { ...SCOPE, sessionId, eventName: "Stop" as const,
        ...(declared ? { noSkillReason: "Fixture has no reusable procedure." } : {}),
        ...(mode === "genuine-end" ? { loadedSkillNames: [skill.name] } : {})
      };
      const options = { sessionCloseoutOverlay: overlay, genuineSessionEnd: mode === "genuine-end" };
      const expected = resolveSessionSkillCloseoutFacts({
        dataset: datasetWithSessionCloseoutOverlay(dataset, overlay), scope: { ...SCOPE, sessionId },
        payloadLoadedSkillNames: input.loadedSkillNames, genuineSessionEnd: options.genuineSessionEnd
      });
      const evaluation = evaluateHookEvent(dataset, input, options);
      const stamped = evaluation.receipt?.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY] as Record<string, unknown>;
      expect(stamped.facts).toEqual(expected.facts);
      expect(stamped).toEqual({ basis: declared ? "declared" : "observed", eligible: expected.eligible, facts: expected.facts,
        ...(overlay ? { observedEvidenceCoverage: overlay.complete ? "complete" : "incomplete" } : {}) });
      // The correction keeps the snapshot view; overlay-only failures still appear in the stamp.
      expect(evaluation.skillForgeObservation?.correctionHash).toBeUndefined();
      if (overlay) expect(expected.facts[0]?.linkedFailure).toMatchObject({ receiptId: work.id, toolName: "github.push_branch" });
      expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe(
        mode === "ordinary" || mode === "genuine-end" ? "satisfied" : undefined
      );
      if (mode === "incomplete-overlay") expect(evaluation.observedSkillEvidence).toBeUndefined();
    }
  );

  it("Stop supplies nothing when the failing tool is not named by any loaded skill", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_w3a_unlinked";
    const skill = seedSkill(store);
    seedLoadEvent(store, sessionId, skill.name, "2026-09-12T07:00:00.000Z");
    // A failure the skill body never mentions: W2-C refuses to link it, so there is no correction.
    seedFailedReceipt(store, sessionId, "vercel.deploy_project", "2026-09-12T07:30:00.000Z");

    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...SCOPE,
      sessionId,
      eventName: "Stop",
      noSkillReason: "Nothing durable came out of this session beyond the receipts."
    });

    expect(evaluation.skillForgeObservation?.correctionHash).toBeUndefined();
    expect(evaluation.skillForgeObservation?.signalKinds).toEqual(["receipt-threshold"]);
  });

  it("Stop supplies nothing when the failure precedes the load boundary", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_w3a_before_load";
    const skill = seedSkill(store);
    seedFailedReceipt(store, sessionId, "github.push_branch", "2026-09-12T06:30:00.000Z");
    seedLoadEvent(store, sessionId, skill.name, "2026-09-12T07:00:00.000Z");

    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...SCOPE,
      sessionId,
      eventName: "Stop",
      noSkillReason: "The failure happened before the skill was even opened; nothing reusable."
    });

    expect(evaluation.skillForgeObservation?.correctionHash).toBeUndefined();
  });

  it("PreCompact and UserPromptSubmit are not correction suppliers", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_w3a_precompact";
    const skill = seedSkill(store);
    seedLoadEvent(store, sessionId, skill.name, "2026-09-12T07:00:00.000Z");
    seedFailedReceipt(store, sessionId, "github.push_branch", "2026-09-12T07:30:00.000Z");

    const precompact = evaluateHookEvent(store.snapshot(), {
      ...SCOPE,
      sessionId,
      eventName: "PreCompact",
      noSkillReason: "Context offload only; the session produced no reusable procedure."
    });
    expect(precompact.skillForgeObservation?.eventName).toBe("PreCompact");
    expect(precompact.skillForgeObservation?.correctionHash).toBeUndefined();
    expect(precompact.skillForgeObservation?.signalKinds).toEqual(["receipt-threshold"]);

    const prompt = evaluateHookEvent(store.snapshot(), {
      ...SCOPE,
      sessionId,
      eventName: "UserPromptSubmit",
      task: "rebase the lane branch"
    });
    expect(prompt.skillForgeObservation?.correctionHash).toBeUndefined();
    // UserPromptSubmit was already LABELLED a correction and never carried one — the label is
    // unchanged, and the absence of a hash is the point.
    expect(prompt.skillForgeObservation?.signalKinds).toEqual(["workflow-correction"]);
  });

  it("keeps a corrected PostToolUse row out of the persisted-embedding class", async () => {
    const { persistsSkillForgeObservationEmbedding } = await import("../src/supabase/repositories/skills.js");
    const evaluation = evaluateHookEvent(createDemoDataset(), {
      ...SCOPE,
      sessionId: "session_w3a_embedding",
      eventName: "PostToolUse",
      toolName: "Read",
      toolInput: SKILL_READ_INPUT,
      toolOutput: { ok: false, error: "boom" }
    });

    const observation = evaluation.skillForgeObservation as SkillForgeObservation;
    expect(observation.correctionHash).toBeDefined();
    // OD3 cap: a correction does not buy a PostToolUse row a persisted vector.
    expect(persistsSkillForgeObservationEmbedding(observation.eventName)).toBe(false);
  });
});

describe("applySkillOutcomesToDataset rating detector (N15)", () => {
  const SLUG = "serai-skill-forge";

  function rate(input: {
    dataset: HubDataset;
    outcome: "helped" | "neutral" | "misled" | "stale";
    note?: string;
    sessionId?: string;
    sourceReceiptId?: string;
  }) {
    return applySkillOutcomesToDataset({
      dataset: input.dataset,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      skillOutcomes: [{ slug: SLUG, outcome: input.outcome, ...(input.note ? { note: input.note } : {}) }],
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.sourceReceiptId ? { sourceReceiptId: input.sourceReceiptId } : {}),
      now: NOW
    });
  }

  it.each([
    { outcome: "misled" as const, note: "Named a conductor flag that no longer exists." },
    { outcome: "stale" as const, note: "The MCP verb table predates the save verb." }
  ])("mints exactly one correction observation for $outcome", ({ outcome, note }) => {
    const dataset = createDemoDataset();
    const before = dataset.skillForgeObservations.length;

    const summary = rate({ dataset, outcome, note, sessionId: "session_rate_1", sourceReceiptId: "receipt_rate_1" });

    expect(summary?.applied).toHaveLength(1);
    expect(summary?.observations).toHaveLength(1);
    expect(dataset.skillForgeObservations.length).toBe(before);

    const observation = summary!.observations[0]!;
    expect(observation.correctionHash).toBe(sha256(normalizeText(note)));
    expect(observation.eventName).toBe("Stop");
    expect(observation.signalKinds).toEqual(["workflow-correction"]);
    expect(observation.sourceReceiptIds).toEqual(["receipt_rate_1"]);
    expect(observation.sessionId).toBe("session_rate_1");
  });

  it.each([{ outcome: "helped" as const }, { outcome: "neutral" as const }])(
    "mints nothing for $outcome",
    ({ outcome }) => {
      const dataset = createDemoDataset();
      const before = dataset.skillForgeObservations.length;

      const summary = rate({ dataset, outcome, note: "Worked exactly as written.", sessionId: "session_rate_2" });

      expect(summary?.applied).toHaveLength(1);
      expect(summary?.observations).toEqual([]);
      expect(dataset.skillForgeObservations.length).toBe(before);
    }
  );

  it("falls back to <outcome>:<slug> when the rating carries no note", () => {
    const dataset = createDemoDataset();
    const summary = rate({ dataset, outcome: "stale", sessionId: "session_rate_3" });
    expect(summary?.observations[0]?.correctionHash).toBe(sha256(normalizeText(`stale:${SLUG}`)));
  });

  it("emits the same correction observation identity and bytes on a deterministic rating replay", () => {
    const first = rate({
      dataset: createDemoDataset(),
      outcome: "misled",
      note: "The command was wrong.",
      sessionId: "session_rate_replay",
      sourceReceiptId: "receipt_rate_replay"
    });
    const replay = rate({
      dataset: createDemoDataset(),
      outcome: "misled",
      note: "The command was wrong.",
      sessionId: "session_rate_replay",
      sourceReceiptId: "receipt_rate_replay"
    });

    expect(replay?.observations[0]).toEqual(first?.observations[0]);
    expect(first?.observations[0]?.createdAt).toBe(NOW);
    expect((first?.observations[0] as SkillForgeObservation & { sourceObservationId?: string })?.sourceObservationId)
      .toBe(first?.observations[0]?.id);
  });

  it("records the rating and mints nothing when the note trips the secret scan", () => {
    const dataset = createDemoDataset();
    const before = dataset.skillForgeObservations.length;

    const summary = rate({
      dataset,
      outcome: "misled",
      note: "Told me to paste sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx into the config.",
      sessionId: "session_rate_secret"
    });

    // The governed write survives; only the evidence row degrades.
    expect(summary?.applied).toHaveLength(1);
    expect(summary?.observations).toEqual([]);
    expect(dataset.skillForgeObservations.length).toBe(before);
  });

  it("leaves replay dedupe to the store and keeps distinct corrections apart", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const before = store.snapshot().skillForgeObservations.length;
    const note = "Named a conductor flag that no longer exists.";

    const first = rate({ dataset: store.snapshot(), outcome: "misled", note, sessionId: "session_rate_fold" });
    const firstStored = store.appendSkillForgeObservation(first!.observations[0]!);
    const repeat = rate({ dataset: store.snapshot(), outcome: "misled", note, sessionId: "session_rate_fold" });
    const repeatStored = store.appendSkillForgeObservation(repeat!.observations[0]!);
    expect(store.snapshot().skillForgeObservations.length).toBe(before + 1);
    expect(repeatStored.id).toBe(firstStored.id);
    expect(repeatStored).toEqual(firstStored);

    const different = rate({
      dataset: store.snapshot(),
      outcome: "misled",
      note: "A completely different complaint about the same skill.",
      sessionId: "session_rate_fold"
    });
    const differentStored = store.appendSkillForgeObservation(different!.observations[0]!);
    expect(store.snapshot().skillForgeObservations.length).toBe(before + 2);
    expect(differentStored.id).not.toBe(firstStored.id);
  });

  it("dedupes an identical sessionless rating replay by source identity", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const before = store.snapshot().skillForgeObservations.length;
    const note = "Named a conductor flag that no longer exists.";

    for (const summary of [
      rate({ dataset: store.snapshot(), outcome: "misled", note }),
      rate({ dataset: store.snapshot(), outcome: "misled", note })
    ]) {
      store.appendSkillForgeObservation(summary!.observations[0]!);
    }

    // This is source-delivery idempotence, not session coalescing: the same deterministic outcome
    // event cannot be admitted twice merely because its session id is absent.
    expect(store.snapshot().skillForgeObservations.length).toBe(before + 1);
    expect(store.snapshot().skillForgeObservations.slice(before).every((observation) => observation.sessionId === undefined)).toBe(true);
  });

  it("reads the surface off the session's own hook events instead of inventing one", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_rate_surface";
    seedLoadEvent(store, sessionId, "serai-skill-forge", "2026-09-12T07:00:00.000Z");

    const summary = rate({ dataset: store.snapshot(), outcome: "misled", note: "Wrong verb.", sessionId });
    expect(summary?.observations[0]?.surface).toBe(SCOPE.surface);
  });

  it("keeps the provenance union ceiling on a coalesced correction (OD3)", () => {
    const observations: SkillForgeObservation[] = [];
    const build = (receiptOffset: number) =>
      createSkillForgeObservation({
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        sessionId: "session_ceiling",
        surface: SCOPE.surface,
        eventName: "Stop",
        summary: "Skill rated misled for serai-skill-forge",
        signalKinds: ["workflow-correction"],
        sourceReceiptIds: Array.from({ length: 40 }, (_, index) => `receipt_${receiptOffset + index}`),
        correction: "the same complaint twice"
      });

    const first = build(0);
    observations.push(first);
    const coalesced = coalesceRecentSkillForgeObservation(observations, build(100));

    expect(coalesced).toBeDefined();
    expect(observations).toHaveLength(1);
    expect(coalesced!.sourceReceiptIds.length).toBeLessThanOrEqual(50);
    expect(coalesced!.metadata?.sourceReceiptIdsDropped).toBe(30);
  });
});

describe("cluster identity is correction-independent (N16)", () => {
  /**
   * The id this fixture produced BEFORE the N16 change, when the bucket key and the id seed both
   * carried `correctionHash ?? "none"`. Every live cluster id was computed with `"none"` in that
   * slot (correction_hash was NULL on all 146,630 rows), so pinning the literal is what proves the
   * change orphans nothing.
   */
  const CLUSTER_ID_BEFORE = "b86ab96a-23b6-41eb-9b6f-68826fd391ec";
  const WS = "ws_w3a";
  const PROJECT = "proj_w3a";
  const ACTOR = "agent_w3a";

  function observation(index: number, correction?: string): SkillForgeObservation {
    return createSkillForgeObservation({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: `session_${index % 2}`,
      surface: "cli",
      eventName: "PostToolUse",
      task: "rebase the lane branch onto origin main",
      toolName: "git.rebase",
      summary: "rebase the lane branch onto origin main",
      signalKinds: ["tool-sequence"],
      ...(correction ? { correction } : {})
    });
  }

  function datasetWith(observations: SkillForgeObservation[]): HubDataset {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = observations;
    dataset.skillForgeClusters = [];
    dataset.skills = [];
    return dataset;
  }

  it("keeps an existing cluster id byte-identical", async () => {
    const { aggregateSkillForgeObservations } = await import("../src/skill-forge-aggregation.js");
    const clusters = aggregateSkillForgeObservations({
      dataset: datasetWith([0, 1, 2].map((index) => observation(index))),
      workspaceId: WS,
      projectId: PROJECT,
      now: NOW
    });

    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.id).toBe(CLUSTER_ID_BEFORE);
  });

  it("lands a corrected and an uncorrected observation of one workflow in ONE cluster", async () => {
    const { aggregateSkillForgeObservations } = await import("../src/skill-forge-aggregation.js");
    const corrected = observation(0, "the rebase step is wrong");
    const clusters = aggregateSkillForgeObservations({
      dataset: datasetWith([corrected, observation(1), observation(2)]),
      workspaceId: WS,
      projectId: PROJECT,
      now: NOW
    });

    expect(clusters).toHaveLength(1);
    // Same id as the all-uncorrected run: a correction is evidence ABOUT a workflow, never a
    // different workflow, so no open `skill_improvements` row keyed on this id is orphaned.
    expect(clusters[0]!.id).toBe(CLUSTER_ID_BEFORE);
    expect(clusters[0]!.observationCount).toBe(3);
    expect(clusters[0]!.metadata?.corrections).toEqual({
      count: 1,
      hashes: [corrected.correctionHash],
      latestAt: corrected.createdAt
    });
    // The representative column stays a REAL observation hash, joinable against the row it came from.
    expect(clusters[0]!.correctionHash).toBe(corrected.correctionHash);
  });

  it("reports distinct sorted correction hashes and counts corrected rows, not distinct hashes", async () => {
    const { aggregateSkillForgeObservations } = await import("../src/skill-forge-aggregation.js");
    const repeated = "the rebase step is wrong";
    const observations = [
      observation(0, repeated),
      observation(1, repeated),
      observation(2, "the gate command is piped"),
      observation(3)
    ];
    const clusters = aggregateSkillForgeObservations({
      dataset: datasetWith(observations),
      workspaceId: WS,
      projectId: PROJECT,
      now: NOW
    });

    const corrections = clusters[0]!.metadata?.corrections as { count: number; hashes: string[]; latestAt?: string };
    expect(clusters).toHaveLength(1);
    expect(corrections.count).toBe(3);
    expect(corrections.hashes).toHaveLength(2);
    expect(corrections.hashes).toEqual([...corrections.hashes].sort());
    expect(clusters[0]!.correctionHash).toBe(corrections.hashes[0]);
  });

  it("caps the distinct correction hashes at 20", async () => {
    const { aggregateSkillForgeObservations } = await import("../src/skill-forge-aggregation.js");
    const observations = Array.from({ length: 25 }, (_, index) => observation(index, `distinct complaint ${index}`));
    const clusters = aggregateSkillForgeObservations({
      dataset: datasetWith(observations),
      workspaceId: WS,
      projectId: PROJECT,
      now: NOW
    });

    const corrections = clusters[0]!.metadata?.corrections as { count: number; hashes: string[] };
    expect(corrections.count).toBe(25);
    expect(corrections.hashes).toHaveLength(20);
  });

  it("moves the improvement row's evidence hash when a correction joins the cluster", async () => {
    const { aggregateSkillForgeObservations } = await import("../src/skill-forge-aggregation.js");
    const { buildSkillForgeImprovementQueue } = await import("../src/skill-gardener.js");

    const evidenceFor = (observations: SkillForgeObservation[]) => {
      const dataset = datasetWith(observations);
      dataset.skillForgeClusters = [...aggregateSkillForgeObservations({
        dataset,
        workspaceId: WS,
        projectId: PROJECT,
        now: NOW
      })];
      const queue = buildSkillForgeImprovementQueue(dataset, { workspaceId: WS, projectId: PROJECT, now: NOW });
      expect(queue).toHaveLength(1);
      return JSON.parse(queue[0]!.sources[0]!.evidence!) as { evidenceHash: string; clusterId: string };
    };

    const plain = evidenceFor([0, 1, 2].map((index) => observation(index)));
    const corrected = evidenceFor([observation(0, "the rebase step is wrong"), observation(1), observation(2)]);

    expect(corrected.clusterId).toBe(plain.clusterId);
    expect(corrected.evidenceHash).not.toBe(plain.evidenceHash);
  });
});

describe("recommendation howTo names the verbs that exist (N22)", () => {
  it("hands back the shipped save/get/forge path, not the MCP-era propose verbs", async () => {
    const { evaluateSkillForge } = await import("../src/skill-forge.js");
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      ...SCOPE,
      correction: "preserve the receipt evidence"
    });

    expect(result.recommendation?.howTo).toMatchObject({
      readFirst: "hub skill get <slug>",
      ifSimilar: "hub skill save <slug> --contentFile -  (existing slug updates in place as the next revision)",
      ifNew: "hub skill save <new-slug> --contentFile -  (frontmatter supplies name/description/trigger)",
      tool: "hub_skill_save",
      noSkill: "hub skill forge --noSkillReason \"<why>\""
    });
    // The validation contract the agent is held to is unchanged; only the verbs moved.
    expect(result.recommendation?.howTo.requiredFields).toEqual([
      "name",
      "description",
      "triggerReason",
      "sourceReceiptIds",
      "draftContent"
    ]);
    expect(result.recommendation?.howTo.slug).toBe(".agents/skills/<slug>");
    expect(result.recommendation?.howTo.scope).toBe("omit projectId for global, include it for project-scoped");
    expect(result.recommendation?.howTo.validationRules).toContain("kebab-case name <=64");
  });

  it("copies the same literal into the recommendation cluster's durable metadata", async () => {
    const { evaluateSkillForge, materializeSkillForgeRecommendationCluster } = await import("../src/skill-forge.js");
    const result = evaluateSkillForge({
      dataset: createDemoDataset(),
      ...SCOPE,
      correction: "preserve the receipt evidence"
    });
    const cluster = materializeSkillForgeRecommendationCluster(result);

    // This is WHY the stale copy mattered: the literal is persisted, not merely rendered.
    expect(cluster?.metadata?.howTo).toEqual(result.recommendation?.howTo);
  });
});
