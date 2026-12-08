import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER } from "../src/fleet-lanes.js";
import { createDemoDataset } from "../src/fixtures.js";
import {
  GARDENER_REPAIR_CAPTURE_POLICY,
  buildSkillDoctorFindings,
  gardenerConfigFromWorkspace,
  buildSkillForgeImprovementQueue,
  buildSkillImprovementQueue,
  isAutoCurationEligible,
  listSkillImprovements,
  resolveSkillImprovementOnStore,
  SkillImprovementRefusalError,
  runGardenerPassOnStore,
  type AttentionRankedRecommendation
} from "../src/skill-gardener.js";
import { applySkillOutcomesToDataset, createSkillForgeObservation, createSkillUsageRecord, planSkillUsageIncrement, recordSkillOutcomeOnRecord } from "../src/skill-forge.js";
import { CROSS_ACTOR_RECOMMENDATION_TOOL_NAME, emitCrossActorClusterRecommendationsOnStore } from "../src/skill-forge-aggregation.js";
import {
  createReceipt,
  createReceiptLinkedSkillApplicationCheckpoint,
  createReceiptUpgradedSkillOutcomeAttributionEvent,
  createSkillCandidate,
  createSkillLoadAttributionEvent,
  sha256,
  slugifySkillName
} from "../src/index.js";
import { planObservedCloseoutSkillEvidence } from "../src/skill-attribution.js";
import { isAwaitingRepairConfirmation } from "../src/skill-closeout-enforcement.js";
import { evaluateSkillBodyBudget } from "../src/skill-forge/validation.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { setDatasetHydrationDiagnostics } from "../src/store/hydration.js";
import type { SkillStalenessFindingKind } from "../src/skill-doctor.js";
import type { HubDataset, SkillCandidate, SkillImprovementRecommendation, SkillOrigin, SkillUsageRecord } from "../src/types.js";

const now = "2026-06-11T05:00:00.000Z";
const FAKE_SK_TOKEN = "sk-FAKE_TEST_TOKEN_FOR_REGEX_ONLY_xxxxxxxxxxxxxxxxxxxxxxx";

function activeSkill(dataset: HubDataset): SkillCandidate {
  const skill = dataset.skills.find((item) => item.status === "active" && item.workspaceId === "ws_demo" && item.projectId === "proj_serai");
  if (!skill) throw new Error("demo dataset missing active project skill");
  return skill;
}

/** A second active project skill, for fixtures that need two distinct improvement subjects. */
function otherActiveSkill(dataset: HubDataset, exclude: SkillCandidate): SkillCandidate {
  const skill = dataset.skills.find((item) =>
    item.status === "active" &&
    item.workspaceId === exclude.workspaceId &&
    item.projectId === exclude.projectId &&
    item.id !== exclude.id
  );
  if (!skill) throw new Error("demo dataset missing a second active project skill");
  return skill;
}

function enableGardener(dataset: HubDataset, settings: Record<string, unknown> = {}): void {
  const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
  if (!workspace) throw new Error("demo dataset missing workspace");
  workspace.settings = { ...(workspace.settings ?? {}), gardener: { enabled: true, intervalHours: 168, minIdleHours: 2, ...settings } };
}

function improvement(skill: SkillCandidate): SkillImprovementRecommendation {
  return {
    id: "skill_improve_roundtrip",
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    scope: skill.scope,
    skillId: skill.id,
    skillName: skill.name,
    sources: [{ kind: "staleness", detail: "missing-path: docs/missing.md", evidence: "docs/missing.md" }],
    verdict: null,
    status: "open",
    createdAt: now,
    updatedAt: now
  };
}

function recordContribution(store: InMemoryHubStore, skill: SkillCandidate): void {
  store.recordSkillContribution({
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    actorId: "agent_codex",
    proposedResourceId: skill.id,
    canonicalKey: `canonical:${skill.id}`,
    contentHash: `content:${skill.id}`
  });
}

/** One recorded skill outcome, the event `applySkillOutcomes` writes beside every counter bump. */
function lowEffectivenessOutcome(
  skill: Pick<SkillCandidate, "id" | "workspaceId" | "projectId" | "scope">,
  outcome: "helped" | "neutral" | "misled" | "stale",
  recordedAt: string,
  id: string
): HubDataset["skillOutcomeEvents"][number] {
  return {
    id,
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    scope: skill.scope,
    skillId: skill.id,
    outcome,
    recordedAt,
    inferred: false,
    createdAt: recordedAt
  };
}

type RatingOutcome = "helped" | "neutral" | "misled" | "stale";

/**
 * Record ratings through the real rating path (`applySkillOutcomesToDataset`): the usage counter
 * bump and the outcome event together, one minute apart from `startAt`, as a Stop closeout does.
 */
function rateSkill(
  store: InMemoryHubStore,
  skill: SkillCandidate,
  outcomes: readonly RatingOutcome[],
  startAt: string,
  // Each rating comes from its own session unless the test says otherwise.
  identity: (index: number, at: string) => { sessionId?: string; runId?: string } = (index, at) => ({ sessionId: `session_rate_${index}_${at}` })
): void {
  outcomes.forEach((outcome, index) => {
    const at = new Date(Date.parse(startAt) + index * 60_000).toISOString();
    const summary = applySkillOutcomesToDataset({
      dataset: store.snapshot(),
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: "agent_codex",
      skillOutcomes: [{ slug: slugifySkillName(skill.name), outcome }],
      ...identity(index, at),
      now: at
    });
    if (!summary || summary.events.length !== 1) throw new Error(`rating ${outcome} for ${skill.name} did not apply`);
    for (const record of summary.records) store.appendSkillUsage(record);
    for (const event of summary.events) store.appendSkillOutcomeEvent(event);
  });
}

/**
 * The counters move but no event is written or loaded: what a Supabase runtime without
 * `SERAI_SCHEMA_V2_WRITES` looks like to the gardener.
 */
function bumpCountersOnly(store: InMemoryHubStore, skill: SkillCandidate, outcomes: readonly RatingOutcome[], at: string): void {
  let usage = store.snapshot().skillUsage.find((item) => item.skillId === skill.id) ?? createSkillUsageRecord(skill, at);
  for (const outcome of outcomes) usage = recordSkillOutcomeOnRecord(usage, outcome, at);
  store.appendSkillUsage(usage);
}

/** The counters a resolve stamps as `metadata.outcomeBaseline`, computed the same way. */
function counterBaseline(store: InMemoryHubStore, skill: SkillCandidate, recordedAt: string) {
  const usage = store.snapshot().skillUsage.filter((item) => item.skillId === skill.id && item.workspaceId === skill.workspaceId);
  const sum = (key: RatingOutcome) => usage.reduce((total, item) => total + (item.outcomes?.[key] ?? 0), 0);
  return { recordedAt, helped: sum("helped"), neutral: sum("neutral"), misled: sum("misled"), stale: sum("stale") };
}

function withBaseline(row: SkillImprovementRecommendation, baseline: ReturnType<typeof counterBaseline>): SkillImprovementRecommendation {
  return { ...row, metadata: { outcomeBaseline: baseline } } as SkillImprovementRecommendation;
}

function appendContributionAt(store: InMemoryHubStore, skill: SkillCandidate, createdAt: string): void {
  store.appendResourceContributor({
    id: `contributor_${skill.id}_${createdAt.replace(/[^0-9]/g, "")}`,
    workspaceId: skill.workspaceId,
    resourceKind: "skill",
    resourceId: skill.id,
    canonicalKey: `canonical:${skill.id}`,
    contributorOwnerId: "user_avenox",
    contributorActorId: "agent_codex",
    contentHash: `content:${skill.id}:${createdAt}`,
    contributionKind: "author",
    sourceReceiptIds: [],
    createdAt
  });
}

describe("buildSkillImprovementQueue", () => {
  it("dedupes sources per skill across staleness, outcomes, curation, and sync conflicts", () => {
    const dataset = createDemoDataset();
    const skill = activeSkill(dataset);
    dataset.skillUsage.push({
      id: "usage_improve",
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      skillId: skill.id,
      name: skill.name,
      origin: skill.origin,
      lifecycleState: "active",
      agentCreated: true,
      pinned: false,
      viewCount: 0,
      useCount: 0,
      patchCount: 0,
      outcomes: { helped: 0, neutral: 0, misled: 2, stale: 0 },
      createdAt: now,
      updatedAt: now
    } satisfies SkillUsageRecord);
    dataset.skillSyncStates.push({
      id: "sync_conflict",
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      surface: "codex",
      rootPath: "/tmp/skills",
      slug: skill.name,
      contentSha: "sha",
      hubSkillId: skill.id,
      hubRevision: 1,
      lastSyncedAt: now,
      status: "conflict",
      createdAt: now,
      updatedAt: now
    });

    const queue = buildSkillImprovementQueue(dataset, {
      now,
      doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: "docs/missing.md", evidence: "docs/missing.md" }],
      curationPlans: [{
        generatedAt: now,
        workspaceId: skill.workspaceId,
        projectId: skill.projectId,
        actions: [{ type: "mark-stale", skillId: skill.id, skillName: skill.name, reason: "low-effectiveness reason", requiresApproval: true }],
        summary: { agentCreated: 1, pinned: 0, stale: 1, archive: 0, mergeCandidates: 0 },
        policy: { humanAuthoredSkillsUntouched: true, pinnedUntouched: true, deleteNeverAutomatic: true, staleAfterDays: 30, archiveAfterDays: 90, autoTransitionOrigins: ["background-review", "gardener"] }
      }]
    });

    expect(queue).toHaveLength(1);
    expect(queue[0]?.verdict).toBeNull();
    expect(queue[0]?.sources.map((source) => source.kind).sort()).toEqual(["curation", "low-effectiveness", "near-duplicate", "staleness"]);
  });

  it("resolves a hubSkillId-less sync conflict by slug, not by raw display name", () => {
    const dataset = createDemoDataset();
    const conflictSkill = createSkillCandidate({
      id: "skill_conflict_noid",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "My Conflict Skill",
      description: "conflict fixture",
      triggerReason: "gardener slug fixture",
      status: "active",
      origin: "imported",
      draftContent: "# body",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(conflictSkill);
    const slug = slugifySkillName(conflictSkill.name);
    expect(conflictSkill.name).not.toBe(slug); // fixture must exercise the name!=slug gap

    dataset.skillSyncStates.push({
      id: "sync_conflict_noid",
      workspaceId: conflictSkill.workspaceId,
      projectId: conflictSkill.projectId,
      scope: conflictSkill.scope,
      surface: "codex",
      rootPath: "/tmp/skills",
      slug,
      contentSha: "sha",
      hubSkillId: undefined,
      hubRevision: 1,
      lastSyncedAt: now,
      status: "conflict",
      createdAt: now,
      updatedAt: now
    });

    const queue = buildSkillImprovementQueue(dataset, { now });
    const entry = queue.find((item) => item.skillId === conflictSkill.id);
    // Before the fix the raw-name comparison never matched, so the conflict was dropped.
    expect(entry?.sources.map((source) => source.kind)).toContain("near-duplicate");
  });

  it("does not emit recommendations for skills outside the requested tenant scope", () => {
    const dataset = createDemoDataset();
    const inScopeSkill = activeSkill(dataset);
    const otherSkill = createSkillCandidate({
      id: "skill_other_workspace_leak",
      workspaceId: "ws_other",
      projectId: "proj_other",
      actorId: "agent_other",
      name: "Other Workspace Leak Fixture",
      description: "must never appear in a ws_demo gardener queue",
      triggerReason: "tenant isolation fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# Other Workspace Leak Fixture\n\nDo not run rm -rf /\n",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(otherSkill);
    dataset.skillUsage.push({
      id: "usage_other_workspace_leak",
      workspaceId: otherSkill.workspaceId,
      projectId: otherSkill.projectId,
      scope: otherSkill.scope,
      skillId: otherSkill.id,
      name: otherSkill.name,
      origin: otherSkill.origin,
      lifecycleState: "active",
      agentCreated: true,
      pinned: false,
      viewCount: 0,
      useCount: 0,
      patchCount: 0,
      outcomes: { helped: 0, neutral: 0, misled: 3, stale: 1 },
      createdAt: now,
      updatedAt: now
    } satisfies SkillUsageRecord);
    dataset.skillSyncStates.push({
      id: "sync_other_workspace_leak",
      workspaceId: otherSkill.workspaceId,
      projectId: otherSkill.projectId,
      scope: otherSkill.scope,
      surface: "codex",
      rootPath: "/tmp/other-skills",
      slug: slugifySkillName(otherSkill.name),
      contentSha: "sha",
      hubSkillId: otherSkill.id,
      hubRevision: 1,
      lastSyncedAt: now,
      status: "conflict",
      createdAt: now,
      updatedAt: now
    });

    const queue = buildSkillImprovementQueue(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now,
      doctorFindings: [
        { skillId: inScopeSkill.id, kind: "missing-path", detail: "docs/missing.md", evidence: "docs/missing.md" },
        { skillId: otherSkill.id, kind: "dead-command", detail: "hub old-command", evidence: "hub old-command" }
      ],
      curationPlans: [
        {
          generatedAt: now,
          workspaceId: otherSkill.workspaceId,
          projectId: otherSkill.projectId,
          actions: [{ type: "mark-stale", skillId: otherSkill.id, skillName: otherSkill.name, reason: "other tenant curation", requiresApproval: false }],
          summary: { agentCreated: 1, pinned: 0, stale: 1, archive: 0, mergeCandidates: 0 },
          policy: { humanAuthoredSkillsUntouched: true, pinnedUntouched: true, deleteNeverAutomatic: true, staleAfterDays: 30, archiveAfterDays: 90, autoTransitionOrigins: ["background-review", "gardener"] }
        }
      ]
    });

    expect(queue.map((item) => item.skillId)).toEqual([inScopeSkill.id]);
    expect(queue.every((item) => item.workspaceId === "ws_demo" && item.projectId === "proj_serai")).toBe(true);
  });

  it("queues active skills whose current package fails the evolution-time safety rescan", () => {
    const dataset = createDemoDataset();
    const unsafe = createSkillCandidate({
      id: "skill_safety_rescan",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Safety Rescan Fixture",
      description: "fixture",
      triggerReason: "gardener safety fixture",
      status: "active",
      origin: "imported",
      draftContent: `# Safety Rescan Fixture\n\nNever inline ${FAKE_SK_TOKEN}.\nDo not run rm -rf /\n`,
      draftManifest: { version: 1 }
    });
    dataset.skills.push(unsafe);

    const queue = buildSkillImprovementQueue(dataset, { now });
    const entry = queue.find((item) => item.skillId === unsafe.id);

    expect(entry?.sources.map((source) => source.kind)).toEqual(["safety-rescan", "safety-rescan"]);
    expect(entry?.sources.map((source) => source.detail).join("\n")).toContain("destructive-command");
    expect(entry?.sources.map((source) => source.detail).join("\n")).toContain("secret or credential");
    expect(entry?.sources.every((source) => source.evidence === "validation:safety-rescan-fixture")).toBe(true);
  });

  it("records warning-level trust findings during safety rescans instead of treating warnings as clean", () => {
    const dataset = createDemoDataset();
    const warningOnly = createSkillCandidate({
      id: "skill_safety_warning_rescan",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Safety Warning Fixture",
      description: "fixture",
      triggerReason: "gardener safety warning fixture",
      status: "active",
      origin: "human",
      draftContent: "# Safety Warning Fixture\n\nzero\u200Bwidth",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(warningOnly);

    const entry = buildSkillImprovementQueue(dataset, { now }).find((item) => item.skillId === warningOnly.id);

    expect(entry?.sources).toEqual([
      {
        kind: "safety-rescan",
        detail: "warn: invisible-unicode: contains U+200B",
        evidence: "validation:safety-warning-fixture"
      }
    ]);
  });
});

describe("buildSkillDoctorFindings", () => {
  it("uses conservative default probes for scheduled gardener runs", () => {
    const dataset = createDemoDataset();
    const skill = createSkillCandidate({
      id: "skill_doctor_default_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Doctor Default Probe",
      description: "fixture",
      triggerReason: "scheduled gardener probe fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# Doctor Default Probe\n\nRead `docs/missing.md`, run `hub old-command`, then call `hub_missing_tool`.",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(skill);

    const findings = buildSkillDoctorFindings(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    }).filter((item) => item.skillId === skill.id);

    expect(findings).toEqual([
      {
        skillId: skill.id,
        kind: "missing-tool",
        detail: "hub_missing_tool",
        evidence: "hub_missing_tool"
      }
    ]);
  });

  it("honors explicit filesystem and CLI probes when a caller can provide them", () => {
    const dataset = createDemoDataset();
    const skill = createSkillCandidate({
      id: "skill_doctor_explicit_probe",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Doctor Explicit Probe",
      description: "fixture",
      triggerReason: "manual gardener probe fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# Doctor Explicit Probe\n\nRead `docs/missing.md`, run `hub old-command`, then call `hub_missing_tool`.",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(skill);

    const findings = buildSkillDoctorFindings(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      fsProbe: () => false,
      cliVerbs: ["new-command"],
      toolNames: ["hub_known_tool"]
    }).filter((item) => item.skillId === skill.id);

    expect(findings.map((item) => item.kind).sort()).toEqual(["dead-command", "missing-path", "missing-tool"]);
  });

  it("does not flag the hub's own MCP tools on the scheduled default probe (DEC0924-C-NEW-1)", () => {
    // The scheduled gardener (scheduler.ts, triggers.ts) passes no probe, so the default tool
    // set is all it has. The 2026-09-23 live rows came from exactly this path.
    const dataset = createDemoDataset();
    expect(dataset.tools.length).toBeGreaterThan(0);
    const skill = createSkillCandidate({
      id: "skill_doctor_mcp_contract",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Doctor MCP Contract",
      description: "fixture",
      triggerReason: "scheduled gardener probe fixture",
      status: "active",
      origin: "gardener",
      draftContent: [
        "# Doctor MCP Contract",
        "",
        "Bootstrap with hub_session_start, route calls through hub_invoke_tool, load a domain with hub_load_tools,",
        "log with hub_append_worklog and hub_get_worklog, check hub_get_encryption_posture before hub_encrypt_payload",
        "or hub_decrypt_payload, and never call hub_fake_tool."
      ].join("\n"),
      draftManifest: { version: 1 }
    });
    dataset.skills.push(skill);

    const findings = buildSkillDoctorFindings(dataset, { workspaceId: "ws_demo", projectId: "proj_serai" })
      .filter((item) => item.skillId === skill.id);

    expect(findings).toEqual([
      { skillId: skill.id, kind: "missing-tool", detail: "hub_fake_tool", evidence: "hub_fake_tool" }
    ]);
  });
});

describe("runGardenerPassOnStore default doctor probe", () => {
  it("opens no staleness row for a skill that cites only the hub's own MCP tools (DEC0924-C-NEW-1)", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const skill = createSkillCandidate({
      id: "skill_gardener_mcp_contract",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Gardener MCP Contract",
      description: "fixture",
      triggerReason: "scheduled gardener pass fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# Gardener MCP Contract\n\nCall hub_session_start once, then route every governed call through hub_invoke_tool.",
      draftManifest: { version: 1 }
    });
    // Positive control in the same pass: proves the default probe ran and still flags a dead name.
    const control = createSkillCandidate({
      id: "skill_gardener_dead_tool",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Gardener Dead Tool",
      description: "fixture",
      triggerReason: "scheduled gardener pass fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# Gardener Dead Tool\n\nCall hub_session_start, then hub_fake_tool.",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(skill, control);
    const store = new InMemoryHubStore(dataset);

    // The scheduler's call shape: no doctorFindings, so the pass builds them with the default probe.
    const result = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      now
    });

    const stalenessFor = (skillId: string) => result.recommendations
      .filter((item) => item.skillId === skillId)
      .flatMap((item) => item.sources.filter((source) => source.kind === "staleness"));
    expect(stalenessFor(skill.id)).toEqual([]);
    expect(stalenessFor(control.id)).toEqual([
      { kind: "staleness", detail: "missing-tool: hub_fake_tool", evidence: "hub_fake_tool" }
    ]);
  });
});

describe("isAutoCurationEligible", () => {
  it.each<SkillOrigin>(["human", "agent", "background-review", "imported", "gardener", "hub-provided"])("enforces origin custody for %s", (origin) => {
    expect(isAutoCurationEligible({ origin })).toBe(origin === "background-review" || origin === "gardener");
    expect(isAutoCurationEligible({ origin }, { pinned: true })).toBe(false);
  });
});

describe("skill improvement persistence and resolution", () => {
  it("round-trips improvement status updates through JSONL reload", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-skill-improvements-"));
    const filePath = join(tempDir, "store.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const skill = activeSkill(first.snapshot());
      first.appendSkillImprovement(improvement(skill));
      const dismissed = resolveSkillImprovementOnStore(first, {
        id: "skill_improve_roundtrip",
        resolution: "dismissed",
        actorId: "agent_codex",
        reason: "not worth changing",
        now
      });
      expect(dismissed.status).toBe("dismissed");

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      expect(second.snapshot().skillImprovements.find((item) => item.id === "skill_improve_roundtrip")).toMatchObject({
        status: "dismissed",
        dismissReason: "not worth changing"
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("requires a reason for dismissal", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.appendSkillImprovement(improvement(activeSkill(store.snapshot())));
    expect(() => resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "dismissed",
      actorId: "agent_codex"
    })).toThrow(/Dismissal requires a reason/);
  });

  // PR #213: the deliberate refusals are a TYPE, so a surface answering an untrusted client
  // classifies by `instanceof` + `code` instead of by the wording of an exception.
  function refusalOf(run: () => unknown): unknown {
    try {
      run();
    } catch (error) {
      return error;
    }
    throw new Error("expected the resolution to refuse");
  }

  it("keeps the diagnostic text on message while publicMessage names no id and no source detail", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    const privateDetail = `table/${["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-")}.md`;
    store.appendSkillImprovement({
      ...improvement(skill),
      sources: [{ kind: "staleness", detail: `missing-path: ${privateDetail}`, evidence: privateDetail }]
    });
    recordContribution(store, skill);

    const refusal = refusalOf(() => resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "resolved",
      actorId: "agent_codex",
      doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: privateDetail, evidence: privateDetail }],
      now
    }));

    expect(refusal).toBeInstanceOf(SkillImprovementRefusalError);
    const typed = refusal as SkillImprovementRefusalError;
    expect(typed.code).toBe("source_signals_still_fire");
    expect(typed.name).toBe("SkillImprovementRefusalError");
    // CLI, MCP and the failed verification receipt keep the full diagnostic sentence.
    expect(typed.message).toContain("skill_improve_roundtrip");
    expect(typed.message).toContain(privateDetail);
    expect(typed.publicMessage).toMatch(/^Skill improvement is not verified: source signals still fire\. Repair/);
    expect(typed.publicMessage).not.toContain(privateDetail);
    expect(typed.publicMessage).not.toContain("skill_improve_roundtrip");
    expect(store.snapshot().skillImprovements.find((item) => item.id === "skill_improve_roundtrip")?.status).toBe("open");
  });

  it.each([
    {
      code: "improvement_not_found",
      arrange: () => undefined,
      input: { id: "skill_improve_absent", resolution: "dismissed" as const, reason: "n/a" },
      message: /^Skill improvement skill_improve_absent not found\.$/,
      publicMessage: "Skill improvement was not found in this scope."
    },
    {
      code: "dismissal_reason_required",
      arrange: () => undefined,
      input: { id: "skill_improve_roundtrip", resolution: "dismissed" as const, reason: "   " },
      message: /^Dismissal requires a reason\.$/,
      publicMessage: "Dismissal requires a reason."
    },
    {
      code: "contribution_required",
      arrange: () => undefined,
      input: { id: "skill_improve_roundtrip", resolution: "resolved" as const },
      message: /requires a recorded skill contribution by the acting agent\.$/,
      publicMessage: "Resolving a skill improvement requires a recorded skill contribution by the acting agent."
    },
    {
      code: "probe_context_required",
      arrange: (store: InMemoryHubStore, skill: SkillCandidate) => recordContribution(store, skill),
      input: { id: "skill_improve_roundtrip", resolution: "resolved" as const },
      message: /requires caller-supplied doctor findings with probe context\.$/,
      publicMessage: "Resolving a staleness skill improvement requires caller-supplied doctor findings with probe context."
    }
  ])("raises a typed $code refusal with a stable code", ({ code, arrange, input, message, publicMessage }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement(improvement(skill));
    arrange(store, skill);

    const refusal = refusalOf(() => resolveSkillImprovementOnStore(store, { ...input, actorId: "agent_codex", now }));

    expect(refusal).toBeInstanceOf(SkillImprovementRefusalError);
    expect(refusal).toBeInstanceOf(Error);
    const typed = refusal as SkillImprovementRefusalError;
    expect(typed.code).toBe(code);
    expect(typed.message).toMatch(message);
    expect(typed.publicMessage).toBe(publicMessage);
    expect(typed.publicMessage).not.toContain(input.id);
  });

  it("raises typed scope, cluster and target refusals before any store write", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement({ ...improvement(skill), id: "skill_improve_cluster", clusterId: "cluster_demo", skillId: undefined });
    store.appendSkillImprovement({ ...improvement(skill), id: "skill_improve_targetless", skillId: undefined });
    const before = store.snapshot().receipts.length;

    const codeOf = (input: Parameters<typeof resolveSkillImprovementOnStore>[1]) =>
      (refusalOf(() => resolveSkillImprovementOnStore(store, input)) as SkillImprovementRefusalError).code;

    expect(codeOf({ id: "skill_improve_cluster", resolution: "resolved", actorId: "agent_absent_from_dataset" }))
      .toBe("scope_required");
    expect(codeOf({ id: "skill_improve_cluster", resolution: "resolved", actorId: "agent_codex" }))
      .toBe("cluster_requires_skill");
    expect(codeOf({ id: "skill_improve_targetless", resolution: "resolved", actorId: "agent_codex" }))
      .toBe("skill_target_required");
    expect(store.snapshot().receipts).toHaveLength(before);
  });

  it("does not promote a store failure into a deliberate resolution refusal", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.appendSkillImprovement(improvement(activeSkill(store.snapshot())));
    const failure = new Error("opaque upstream failure");
    const failingStore = {
      snapshot: () => store.snapshot(),
      appendForgeActionEvent: store.appendForgeActionEvent.bind(store),
      appendSkillForgeCluster: store.appendSkillForgeCluster.bind(store),
      appendReceipt: store.appendReceipt.bind(store),
      appendSkillImprovement: () => { throw failure; }
    };

    const thrown = refusalOf(() => resolveSkillImprovementOnStore(failingStore, {
      id: "skill_improve_roundtrip",
      resolution: "dismissed",
      actorId: "agent_codex",
      reason: "No longer needed",
      now
    }));

    expect(thrown).toBe(failure);
    expect(thrown).not.toBeInstanceOf(SkillImprovementRefusalError);
    expect(store.snapshot().skillImprovements.find((item) => item.id === "skill_improve_roundtrip")?.status).toBe("open");
  });

  it("requires a recorded contribution for resolved", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement(improvement(skill));
    expect(() => resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "resolved",
      actorId: "agent_codex"
    })).toThrow(/requires a recorded skill contribution/);

    recordContribution(store, skill);
    expect(resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "resolved",
      actorId: "agent_codex",
      doctorFindings: [],
      curationPlans: []
    }).status).toBe("resolved");
  });

  it("fails closed for staleness resolution without caller-supplied doctor findings and records a failed verification receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement(improvement(skill));
    recordContribution(store, skill);

    expect(() => resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "resolved",
      actorId: "agent_codex",
      now
    })).toThrow(/requires caller-supplied doctor findings with probe context/);

    expect(store.snapshot().skillImprovements.find((item) => item.id === "skill_improve_roundtrip")?.status).toBe("open");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_verify_skill_improvement")).toEqual([
      expect.objectContaining({
        status: "failed",
        metadata: expect.objectContaining({
          improvementId: "skill_improve_roundtrip",
          verificationStatus: "failed",
          error: "Resolving a staleness skill improvement requires caller-supplied doctor findings with probe context."
        })
      })
    ]);
  });

  it("blocks resolved when the staleness source that opened the row still fires", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement(improvement(skill));
    recordContribution(store, skill);

    expect(() => resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "resolved",
      actorId: "agent_codex",
      doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: "docs/missing.md", evidence: "docs/missing.md" }],
      now
    })).toThrow(/not verified: source signals still fire.*staleness.*docs\/missing\.md/);
    expect(store.snapshot().skillImprovements.find((item) => item.id === "skill_improve_roundtrip")?.status).toBe("open");
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_verify_skill_improvement")).toEqual([
      expect.objectContaining({
        status: "failed",
        metadata: expect.objectContaining({
          verificationStatus: "failed",
          error: expect.stringMatching(/source signals still fire/)
        })
      })
    ]);
  });

  it("resolves and stores verification evidence after the staleness source is fixed", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement(improvement(skill));
    recordContribution(store, skill);

    const resolved = resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "resolved",
      actorId: "agent_codex",
      doctorFindings: [],
      curationPlans: [],
      now
    });

    expect(resolved).toMatchObject({
      status: "resolved",
      resolvedBy: "agent_codex",
      sources: [
        expect.objectContaining({
          kind: "staleness",
          verification: {
            checkedAt: now,
            result: "passed",
            detail: "The source signal that opened this improvement no longer fires."
          }
        })
      ]
    });
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_verify_skill_improvement")).toEqual([
      expect.objectContaining({
        status: "executed",
        metadata: expect.objectContaining({
          verificationStatus: "executed",
          resultSummary: ["staleness:passed"]
        })
      })
    ]);
  });

  it("blocks resolved when a safety rescan still reports findings", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const unsafe = createSkillCandidate({
      id: "skill_resolve_safety_rescan",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Resolve Safety Rescan",
      description: "fixture",
      triggerReason: "resolve safety fixture",
      status: "active",
      origin: "imported",
      draftContent: `# Resolve Safety Rescan\n\nNever inline ${FAKE_SK_TOKEN}.\nDo not run rm -rf /\n`,
      draftManifest: { version: 1 }
    });
    store.appendSkillCandidate(unsafe);
    store.appendSkillImprovement({
      ...improvement(unsafe),
      sources: [{ kind: "safety-rescan", detail: "block: destructive-command: rm -rf /", evidence: "validation:resolve-safety-rescan" }]
    });
    recordContribution(store, unsafe);

    expect(() => resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "resolved",
      actorId: "agent_codex",
      doctorFindings: [],
      curationPlans: [],
      now
    })).toThrow(/not verified: source signals still fire.*safety-rescan/);
  });

  it("blocks resolved when a near-duplicate signal still fires", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement({
      ...improvement(skill),
      sources: [{ kind: "near-duplicate", detail: `skill sync conflict for codex:${slugifySkillName(skill.name)}`, evidence: "/tmp/skills" }]
    });
    store.upsertSkillSyncState({
      id: "sync_resolve_duplicate",
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      surface: "codex",
      rootPath: "/tmp/skills",
      slug: slugifySkillName(skill.name),
      contentSha: "sha",
      hubSkillId: skill.id,
      hubRevision: 1,
      lastSyncedAt: now,
      status: "conflict",
      createdAt: now,
      updatedAt: now
    });
    recordContribution(store, skill);

    expect(() => resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "resolved",
      actorId: "agent_codex",
      doctorFindings: [],
      curationPlans: [],
      now
    })).toThrow(/not verified: source signals still fire.*near-duplicate/);
  });

  it("defers low-effectiveness verification to a future outcome window", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement({
      ...improvement(skill),
      sources: [{ kind: "low-effectiveness", detail: "recorded outcomes indicate review is needed (misled 2, stale 0)" }]
    });
    recordContribution(store, skill);

    const resolved = resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "resolved",
      actorId: "agent_codex",
      doctorFindings: [],
      curationPlans: [],
      now
    });

    expect(resolved.status).toBe("resolved");
    expect(resolved.sources[0]?.verification).toEqual({
      checkedAt: now,
      result: "pending-outcome-window",
      detail: "Low-effectiveness needs future outcome data after the repair before it can be confirmed.",
      pendingUntil: "2026-06-25T05:00:00.000Z"
    });
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_verify_skill_improvement")).toEqual([
      expect.objectContaining({
        status: "executed",
        metadata: expect.objectContaining({
          verificationStatus: "executed",
          resultSummary: ["low-effectiveness:pending-outcome-window"]
        })
      })
    ]);
  });

  it("keeps dismissal independent from verification checks", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement(improvement(skill));

    const dismissed = resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "dismissed",
      actorId: "agent_codex",
      reason: "operator decided this signal is not actionable",
      doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: "docs/missing.md", evidence: "docs/missing.md" }],
      now
    });

    expect(dismissed).toMatchObject({
      status: "dismissed",
      dismissReason: "operator decided this signal is not actionable"
    });
    expect(dismissed.sources[0]?.verification).toBeUndefined();
  });

  it("defaults improvement lists to actionable rows while explicit status can fetch closed rows", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    const open = improvement(skill);
    // The open-row natural key allows one actionable row per (workspace, skill, kind), so the
    // in-progress row targets a second skill. This case pins list status filtering and ordering,
    // not uniqueness, so the scenario under test is unchanged.
    const inProgress = { ...improvement(otherActiveSkill(store.snapshot(), skill)), id: "skill_improve_in_progress", status: "in-progress" as const, updatedAt: "2026-06-11T05:01:00.000Z" };
    const resolved = { ...improvement(skill), id: "skill_improve_resolved", status: "resolved" as const, updatedAt: "2026-06-11T05:02:00.000Z" };
    const dismissed = {
      ...improvement(skill),
      id: "skill_improve_dismissed",
      status: "dismissed" as const,
      dismissReason: "not actionable",
      updatedAt: "2026-06-11T05:03:00.000Z"
    };
    store.appendSkillImprovement(open);
    store.appendSkillImprovement(inProgress);
    store.appendSkillImprovement(resolved);
    store.appendSkillImprovement(dismissed);

    const scope = { workspaceId: skill.workspaceId, projectId: skill.projectId };
    expect(listSkillImprovements(store.snapshot(), scope).map((item) => item.id)).toEqual([
      inProgress.id,
      open.id
    ]);
    expect(store.listSkillImprovements(scope).map((item) => item.id)).toEqual([
      inProgress.id,
      open.id
    ]);
    expect(listSkillImprovements(store.snapshot(), { ...scope, status: "dismissed" })).toEqual([
      expect.objectContaining({ id: dismissed.id, dismissReason: "not actionable" })
    ]);
    expect(store.listSkillImprovements({ ...scope, status: "resolved" })).toEqual([
      expect.objectContaining({ id: resolved.id })
    ]);
  });

  it("sorts skill improvements by instant across differing timezone offsets", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const early = {
      id: "imp_early",
      workspaceId: "ws_demo",
      scope: "global" as const,
      skillId: "00000000-0000-0000-0000-000000000001",
      skillName: "skill-early",
      status: "open" as const,
      sources: [],
      verdict: null,
      summary: "early",
      rationale: "early",
      evidence: [],
      createdAt: "2026-06-12T10:00:00.000Z",
      updatedAt: "2026-06-12T13:00:00+03:00"
    };
    const late = {
      id: "imp_late",
      workspaceId: "ws_demo",
      scope: "global" as const,
      skillId: "00000000-0000-0000-0000-000000000002",
      skillName: "skill-late",
      status: "open" as const,
      sources: [],
      verdict: null,
      summary: "late",
      rationale: "late",
      evidence: [],
      createdAt: "2026-06-12T11:00:00.000Z",
      updatedAt: "2026-06-12T11:00:00.000Z"
    };
    const dataset = store.snapshot();
    dataset.skillImprovements = [early, late];
    const listed = listSkillImprovements(dataset, { workspaceId: "ws_demo" });
    expect(listed.map((i) => i.id)).toEqual(["imp_late", "imp_early"]);
  });
});

describe("runGardenerPassOnStore", () => {
  it("does nothing when workspace gardener config is disabled", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = {
      receipts: store.snapshot().receipts.length,
      improvements: store.snapshot().skillImprovements.length,
      delegations: store.snapshot().delegationRecords.length,
      tasks: store.snapshot().workflowTasks.length,
      runs: store.snapshot().runs.length
    };
    const result = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [{ skillId: activeSkill(store.snapshot()).id, kind: "missing-path", detail: "docs/missing.md", evidence: "docs/missing.md" }],
      now
    });
    expect(result.config.enabled).toBe(false);
    expect(result.recommendations).toEqual([]);
    expect({
      receipts: store.snapshot().receipts.length,
      improvements: store.snapshot().skillImprovements.length,
      delegations: store.snapshot().delegationRecords.length,
      tasks: store.snapshot().workflowTasks.length,
      runs: store.snapshot().runs.length
    }).toEqual(before);
  });

  it("separates dry-run from apply and delegates repair work only on apply", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());
    const finding = { skillId: skill.id, kind: "missing-path" as const, detail: "docs/missing.md", evidence: "docs/missing.md" };
    const dry = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      doctorFindings: [finding],
      now
    });
    expect(dry.mode).toBe("dry-run");
    expect(dry.recommendations).toHaveLength(1);
    expect(store.snapshot().skillImprovements).toHaveLength(0);

    const applied = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [finding],
      now
    });
    expect(applied.mode).toBe("apply");
    const appliedSkillRows = store.snapshot().skillImprovements.filter((item) => !item.clusterId);
    expect(appliedSkillRows).toHaveLength(1);
    expect(appliedSkillRows[0]?.status).toBe("in-progress");
    expect(store.snapshot().skillImprovements.filter((item) => item.clusterId).every((item) => item.status === "open")).toBe(true);
    expect(applied.receipt?.toolName).toBe("hub_gardener_run");
    expect(applied.receipt?.metadata).toMatchObject({ repairProviderAdapter: DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER });
    expect(applied.delegation?.delegation.providerAdapter).toBe(DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER);
  });

  it("marks delegated recommendations in progress so later passes do not re-delegate them", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());
    const finding = { skillId: skill.id, kind: "missing-path" as const, detail: "docs/missing.md", evidence: "docs/missing.md" };

    const first = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [finding],
      curationPlans: [],
      idempotencyKey: "gardener-run-one",
      now
    });
    expect(first.recommendations).toEqual([
      expect.objectContaining({ skillId: skill.id, status: "in-progress" })
    ]);
    expect(first.delegation?.task.kind).toBe("delegation");
    const delegatedTaskCount = store.snapshot().workflowTasks.filter((task) => task.kind === "delegation").length;

    const second = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [finding],
      curationPlans: [],
      idempotencyKey: "gardener-run-two",
      now: "2026-06-12T05:00:00.000Z"
    });

    expect(second.recommendations).toEqual([]);
    expect(second.reactivatedRecommendationCount).toBe(0);
    expect(second.delegation).toBeUndefined();
    expect(store.snapshot().skillImprovements.find((item) => item.skillId === skill.id)).toMatchObject({
      status: "in-progress"
    });
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "delegation")).toHaveLength(delegatedTaskCount);
  });

  it("closes the delegated repair loop after contribution and verified resolution", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());
    const finding = { skillId: skill.id, kind: "missing-path" as const, detail: "docs/missing.md", evidence: "docs/missing.md" };

    const first = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [finding],
      curationPlans: [],
      idempotencyKey: "gardener-round-trip-open",
      now
    });

    expect(first.recommendations).toEqual([
      expect.objectContaining({ skillId: skill.id, status: "in-progress" })
    ]);
    expect(first.delegation?.task.description).toContain("hub_record_skill_contribution");
    expect(first.delegation?.task.description).toContain("Resolve only with verification evidence");
    expect(first.delegation?.task.sourceReceiptIds).toEqual(expect.arrayContaining([first.receipt!.id]));
    const recommendationId = first.recommendations[0]!.id;
    const delegatedTaskCount = store.snapshot().workflowTasks.filter((task) => task.kind === "delegation").length;

    recordContribution(store, skill);
    const resolved = resolveSkillImprovementOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      id: recommendationId,
      resolution: "resolved",
      actorId: "agent_codex",
      doctorFindings: [],
      curationPlans: [],
      idempotencyKey: "gardener-round-trip-resolve",
      now: "2026-06-11T06:00:00.000Z"
    });

    expect(resolved).toMatchObject({
      id: recommendationId,
      skillId: skill.id,
      status: "resolved",
      resolvedBy: "agent_codex"
    });
    expect(resolved.sources).toEqual([
      expect.objectContaining({
        kind: "staleness",
        verification: {
          checkedAt: "2026-06-11T06:00:00.000Z",
          result: "passed",
          detail: "The source signal that opened this improvement no longer fires."
        }
      })
    ]);
    expect(store.snapshot().receipts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        toolName: "hub_verify_skill_improvement",
        status: "executed",
        metadata: expect.objectContaining({
          improvementId: recommendationId,
          skillId: skill.id,
          verificationStatus: "executed",
          resultSummary: ["staleness:passed"]
        })
      })
    ]));

    const second = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [],
      curationPlans: [],
      idempotencyKey: "gardener-round-trip-closed",
      now: "2026-06-12T06:00:00.000Z"
    });

    expect(second.recommendations).toEqual([]);
    expect(second.reactivatedRecommendationCount).toBe(0);
    expect(second.confirmedDeferredOutcomeCount).toBe(0);
    expect(second.reopenedDeferredOutcomeCount).toBe(0);
    expect(second.delegation).toBeUndefined();
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "delegation")).toHaveLength(delegatedTaskCount);
    expect(store.snapshot().skillImprovements.filter((item) => item.skillId === skill.id)).toEqual([
      expect.objectContaining({ id: recommendationId, status: "resolved" })
    ]);
  });

  it("reactivates stale in-progress recommendations after the timeout and re-delegates them", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());
    const finding = { skillId: skill.id, kind: "missing-path" as const, detail: "docs/missing.md", evidence: "docs/missing.md" };

    runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [finding],
      curationPlans: [],
      idempotencyKey: "gardener-stale-one",
      now: "2026-06-10T05:00:00.000Z"
    });
    const delegatedTaskCount = store.snapshot().workflowTasks.filter((task) => task.kind === "delegation").length;

    const second = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [finding],
      curationPlans: [],
      idempotencyKey: "gardener-stale-two",
      now: "2026-06-12T06:00:00.000Z"
    });

    expect(second.reactivatedRecommendationCount).toBe(1);
    expect(second.recommendations).toEqual([
      expect.objectContaining({
        skillId: skill.id,
        status: "in-progress",
        updatedAt: "2026-06-12T06:00:00.000Z"
      })
    ]);
    expect(second.recommendations[0]?.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "curation",
        detail: "stalled-delegation: in-progress exceeded 48h without linked contribution",
        evidence: "delegatedAt=2026-06-10T05:00:00.000Z"
      })
    ]));
    expect(second.delegation?.task.kind).toBe("delegation");
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "delegation")).toHaveLength(delegatedTaskCount + 1);
    expect(second.receipt?.metadata).toMatchObject({
      reactivatedRecommendationCount: 1,
      reopenedDeferredOutcomeCount: 0
    });
  });

  it("does not reactivate stale in-progress recommendations with a linked contribution since delegation", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());
    const finding = { skillId: skill.id, kind: "missing-path" as const, detail: "docs/missing.md", evidence: "docs/missing.md" };

    runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [finding],
      curationPlans: [],
      idempotencyKey: "gardener-linked-one",
      now: "2026-06-10T05:00:00.000Z"
    });
    appendContributionAt(store, skill, "2026-06-10T05:30:00.000Z");
    const delegatedTaskCount = store.snapshot().workflowTasks.filter((task) => task.kind === "delegation").length;

    const second = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [finding],
      curationPlans: [],
      idempotencyKey: "gardener-linked-two",
      now: "2026-06-12T06:00:00.000Z"
    });

    expect(second.recommendations).toEqual([]);
    expect(second.reactivatedRecommendationCount).toBe(0);
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "delegation")).toHaveLength(delegatedTaskCount);
    expect(store.snapshot().skillImprovements.find((item) => item.skillId === skill.id)?.status).toBe("in-progress");
  });

  it.each<SkillImprovementRecommendation["status"]>(["resolved", "dismissed"])("does not auto-reopen stale %s recommendations", (status) => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());
    const finding = { skillId: skill.id, kind: "missing-path" as const, detail: "docs/missing.md", evidence: "docs/missing.md" };

    const first = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [finding],
      curationPlans: [],
      idempotencyKey: `gardener-${status}-one`,
      now: "2026-06-10T05:00:00.000Z"
    });
    store.appendSkillImprovement({
      ...first.recommendations[0]!,
      status,
      dismissReason: status === "dismissed" ? "not actionable" : undefined,
      updatedAt: "2026-06-10T05:00:00.000Z"
    });
    const delegatedTaskCount = store.snapshot().workflowTasks.filter((task) => task.kind === "delegation").length;

    const second = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [finding],
      curationPlans: [],
      idempotencyKey: `gardener-${status}-two`,
      now: "2026-06-12T06:00:00.000Z"
    });

    expect(second.recommendations).toEqual([]);
    expect(second.reactivatedRecommendationCount).toBe(0);
    expect(second.reopenedDeferredOutcomeCount).toBe(0);
    expect(store.snapshot().workflowTasks.filter((task) => task.kind === "delegation")).toHaveLength(delegatedTaskCount);
    expect(store.snapshot().skillImprovements.find((item) => item.skillId === skill.id)?.status).toBe(status);
  });

  it("confirms deferred low-effectiveness rows when the outcome window elapses with enough healthy ratings after the repair", () => {
    // Review fix (wave2-0924): this used to confirm with no ratings at all; confirmation now needs
    // positive evidence recorded after the repair (see "post-repair low-effectiveness window").
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());
    const baseline = counterBaseline(store, skill, "2026-06-11T05:00:00.000Z");
    rateSkill(store, skill, ["helped", "helped", "neutral"], "2026-06-12T05:00:00.000Z");
    store.appendSkillImprovement(withBaseline({
      ...improvement(skill),
      status: "resolved",
      sources: [{
        kind: "low-effectiveness",
        detail: "recorded outcomes indicate review is needed (misled 2, stale 0)",
        verification: {
          checkedAt: "2026-06-11T05:00:00.000Z",
          result: "pending-outcome-window",
          detail: "Low-effectiveness needs future outcome data after the repair before it can be confirmed.",
          pendingUntil: "2026-06-25T05:00:00.000Z"
        }
      }]
    }, baseline));

    const applied = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [],
      curationPlans: [],
      idempotencyKey: "gardener-low-confirm",
      now: "2026-06-26T05:00:00.000Z"
    });

    expect(applied.recommendations).toEqual([]);
    expect(applied.confirmedDeferredOutcomeCount).toBe(1);
    expect(applied.reopenedDeferredOutcomeCount).toBe(0);
    expect(applied.delegation).toBeUndefined();
    expect(store.snapshot().skillImprovements.find((item) => item.id === "skill_improve_roundtrip")).toMatchObject({
      status: "resolved",
      sources: [
        expect.objectContaining({
          verification: {
            checkedAt: "2026-06-26T05:00:00.000Z",
            result: "passed",
            detail: "Outcome window elapsed and 3 ratings since the repair confirm it (helped 2, neutral 1, misled 0, stale 0)."
          }
        })
      ]
    });
    expect(applied.receipt?.metadata).toMatchObject({ confirmedDeferredOutcomeCount: 1 });
  });

  it("reopens deferred low-effectiveness rows when outcomes still fail after the window", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const skill = activeSkill(dataset);
    dataset.skillUsage.push({
      id: "usage_low_effectiveness_still_fires",
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      skillId: skill.id,
      name: skill.name,
      origin: skill.origin,
      lifecycleState: "active",
      agentCreated: true,
      pinned: false,
      viewCount: 0,
      useCount: 0,
      patchCount: 0,
      outcomes: { helped: 0, neutral: 0, misled: 2, stale: 0 },
      createdAt: now,
      updatedAt: now
    } satisfies SkillUsageRecord);
    // PRLAND-0923-F2: "still fails" means failures recorded AFTER the repair was resolved
    // (checkedAt below), not the lifetime counters above, which only ever rise.
    dataset.skillOutcomeEvents.push(
      lowEffectivenessOutcome(skill, "misled", "2026-06-12T05:00:00.000Z", "post_repair_misled_one"),
      lowEffectivenessOutcome(skill, "misled", "2026-06-13T05:00:00.000Z", "post_repair_misled_two")
    );
    const store = new InMemoryHubStore(dataset);
    store.appendSkillImprovement({
      ...improvement(skill),
      status: "resolved",
      sources: [{
        kind: "low-effectiveness",
        detail: "recorded outcomes indicate review is needed (misled 2, stale 0)",
        verification: {
          checkedAt: "2026-06-11T05:00:00.000Z",
          result: "pending-outcome-window",
          detail: "Low-effectiveness needs future outcome data after the repair before it can be confirmed.",
          pendingUntil: "2026-06-25T05:00:00.000Z"
        }
      }]
    });

    const applied = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [],
      curationPlans: [],
      idempotencyKey: "gardener-low-reopen",
      now: "2026-06-26T05:00:00.000Z"
    });

    expect(applied.reopenedDeferredOutcomeCount).toBe(1);
    expect(applied.recommendations).toEqual([
      expect.objectContaining({
        id: "skill_improve_roundtrip",
        status: "in-progress",
        skillId: skill.id
      })
    ]);
    expect(applied.recommendations[0]?.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "low-effectiveness",
        verification: expect.objectContaining({
          checkedAt: "2026-06-26T05:00:00.000Z",
          result: "failed",
          detail: "Outcome window elapsed and low-effectiveness source still fires.",
          remainingSources: [
            {
              kind: "low-effectiveness",
              detail: "outcomes recorded since the repair indicate review is needed (misled 2, stale 0)",
              evidence: "since=2026-06-11T05:00:00.000Z"
            }
          ]
        })
      }),
      expect.objectContaining({
        kind: "curation",
        detail: "outcome-window: low-effectiveness still fires after pending window",
        evidence: "pendingUntil=2026-06-25T05:00:00.000Z"
      })
    ]));
    expect(applied.delegation?.task.kind).toBe("delegation");
    expect(applied.receipt?.metadata).toMatchObject({ reopenedDeferredOutcomeCount: 1 });
  });

  describe("post-repair low-effectiveness window (PRLAND-0923-F2, review fixes)", () => {
    const repairedAt = "2026-06-11T05:00:00.000Z";
    const afterWindow = "2026-06-26T05:00:00.000Z";

    function lowEffectivenessFixture(lifetime: { misled: number; stale: number }, settings: Record<string, unknown> = {}) {
      const dataset = createDemoDataset();
      enableGardener(dataset, settings);
      const skill = createSkillCandidate({
        id: "skill_gardener_post_repair_window",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        name: "Post Repair Window Fixture",
        description: "fixture",
        triggerReason: "post-repair window fixture",
        status: "active",
        origin: "gardener",
        draftContent: "# Post Repair Window Fixture\n\nSafe procedure.",
        draftManifest: { version: 1 }
      });
      dataset.skills.push(skill);
      dataset.skillUsage.push({
        ...createSkillUsageRecord(skill, "2026-06-01T05:00:00.000Z"),
        outcomes: { helped: 0, neutral: 0, misled: lifetime.misled, stale: lifetime.stale }
      });
      return { dataset, skill, store: new InMemoryHubStore(dataset) };
    }

    // The gardener keeps ONE row per skill under this id; a fixture row under any other id would be
    // shadowed by a fresh row the queue opens beside it.
    const rowIdFor = (skill: SkillCandidate) => `skill_improve_${sha256({ skillId: skill.id }).slice(0, 24)}`;

    /** A repaired row in its pending window, with the baseline the resolve stamps (unless `baseline: false`). */
    function pendingRow(store: InMemoryHubStore, skill: SkillCandidate, options: { checkedAt?: string; baseline?: boolean } = {}) {
      const checkedAt = options.checkedAt ?? repairedAt;
      const row: SkillImprovementRecommendation = {
        ...improvement(skill),
        id: rowIdFor(skill),
        status: "resolved",
        resolvedAt: checkedAt,
        sources: [{
          kind: "low-effectiveness",
          detail: "recorded outcomes indicate review is needed (misled 3, stale 1)",
          verification: {
            checkedAt,
            result: "pending-outcome-window",
            detail: "Low-effectiveness needs future outcome data after the repair before it can be confirmed.",
            pendingUntil: "2026-06-25T05:00:00.000Z"
          }
        }]
      };
      return options.baseline === false ? row : withBaseline(row, counterBaseline(store, skill, checkedAt));
    }

    function passAt(store: InMemoryHubStore, at: string, key: string) {
      return runGardenerPassOnStore(store, {
        ...autonomyBaseInput,
        apply: true,
        doctorFindings: [],
        curationPlans: [],
        idempotencyKey: key,
        now: at
      });
    }

    const rowOf = (store: InMemoryHubStore, skill: SkillCandidate) =>
      store.snapshot().skillImprovements.find((item) => item.id === rowIdFor(skill));

    it("never confirms a repair on no ratings since it, however long the window has been elapsed", () => {
      // PROBE-F2a: the first cut confirmed this row with zero post-repair ratings.
      const { store, skill } = lowEffectivenessFixture({ misled: 3, stale: 1 });
      store.appendSkillImprovement(pendingRow(store, skill));

      for (const [at, key] of [[afterWindow, "no-ratings-one"], ["2026-09-01T05:00:00.000Z", "no-ratings-two"]] as const) {
        const applied = passAt(store, at, key);
        expect(applied.confirmedDeferredOutcomeCount).toBe(0);
        expect(applied.reopenedDeferredOutcomeCount).toBe(0);
        expect(applied.awaitingOutcomeEvidence).toEqual([
          { id: rowIdFor(skill), skillId: skill.id, reason: "0 of the 3 ratings needed since the repair" }
        ]);
        expect(applied.receipt?.metadata).toMatchObject({ awaitingOutcomeEvidenceCount: 1 });
      }
      expect(rowOf(store, skill)?.status).toBe("resolved");
      expect(rowOf(store, skill)?.sources[0]?.verification?.result).toBe("pending-outcome-window");
    });

    it("confirms once enough ratings since the repair are healthy, whatever the lifetime counters say", () => {
      const { store, skill } = lowEffectivenessFixture({ misled: 3, stale: 1 });
      store.appendSkillImprovement(pendingRow(store, skill));
      rateSkill(store, skill, ["helped", "helped", "helped"], "2026-06-15T05:00:00.000Z");

      const applied = passAt(store, afterWindow, "healthy-confirm");

      expect(applied.confirmedDeferredOutcomeCount).toBe(1);
      expect(applied.awaitingOutcomeEvidenceCount).toBe(0);
      expect(rowOf(store, skill)?.sources[0]?.verification).toMatchObject({
        checkedAt: afterWindow,
        result: "passed",
        detail: "Outcome window elapsed and 3 ratings since the repair confirm it (helped 3, neutral 0, misled 0, stale 0)."
      });
    });

    it.each([
      { label: "one misled rating", ratings: ["misled"], outcome: "awaiting", reason: "1 of the 3 ratings needed since the repair" },
      { label: "two misled ratings", ratings: ["misled", "misled"], outcome: "reopened" },
      { label: "one stale rating", ratings: ["stale"], outcome: "reopened" },
      { label: "helped and neutral only", ratings: ["helped", "neutral", "helped"], outcome: "confirmed" },
      // Round-2 R2-1: from the minimum sample on the share decides both ways, so a failing share
      // reopens instead of waiting for more ratings.
      { label: "a misled share above 0.25", ratings: ["helped", "helped", "misled"], outcome: "reopened" },
      { label: "a misled share of exactly 0.25", ratings: ["helped", "helped", "helped", "misled"], outcome: "confirmed" }
    ] as const)("judges only ratings recorded after the repair: $label → $outcome", ({ ratings, outcome, ...rest }) => {
      const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });
      store.appendSkillImprovement(pendingRow(store, skill));
      rateSkill(store, skill, ratings, "2026-06-12T05:00:00.000Z");

      const applied = passAt(store, afterWindow, `threshold-${ratings.join("-")}`);

      expect(applied.confirmedDeferredOutcomeCount).toBe(outcome === "confirmed" ? 1 : 0);
      expect(applied.reopenedDeferredOutcomeCount).toBe(outcome === "reopened" ? 1 : 0);
      expect(applied.awaitingOutcomeEvidence.map((item) => item.reason)).toEqual("reason" in rest ? [rest.reason] : []);
      expect(rowOf(store, skill)?.status).toBe(outcome === "reopened" ? "in-progress" : "resolved");
    });

    it("never confirms when the rating events are unavailable (schema-v2 writes off): only the counters moved", () => {
      // PROBE-F2c: counters rose after the repair, no event is visible.
      const { store, skill } = lowEffectivenessFixture({ misled: 3, stale: 0 });
      store.appendSkillImprovement(pendingRow(store, skill));
      bumpCountersOnly(store, skill, ["helped", "helped", "helped", "helped", "helped"], "2026-06-15T05:00:00.000Z");

      const applied = passAt(store, afterWindow, "events-unavailable");

      expect(applied.confirmedDeferredOutcomeCount).toBe(0);
      expect(applied.awaitingOutcomeEvidence.map((item) => item.reason)).toEqual([
        "only 0 of the 5 ratings recorded since the repair are visible as outcome events (not written, not loaded, or past the hydration window)"
      ]);
      expect(rowOf(store, skill)?.status).toBe("resolved");
    });

    it("still reopens on failures the counters saw when no event is visible (fails closed, not open)", () => {
      const { store, skill } = lowEffectivenessFixture({ misled: 3, stale: 0 });
      store.appendSkillImprovement(pendingRow(store, skill));
      bumpCountersOnly(store, skill, ["misled", "misled"], "2026-06-15T05:00:00.000Z");

      const applied = passAt(store, afterWindow, "events-unavailable-failing");

      expect(applied.reopenedDeferredOutcomeCount).toBe(1);
      expect(applied.recommendations[0]?.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({
          kind: "low-effectiveness",
          detail: "outcomes recorded since the repair indicate review is needed (misled 2, stale 0)"
        })
      ]));
    });

    it("never confirms when the event window is truncated and cannot see back to the repair", () => {
      const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });
      store.appendSkillImprovement(pendingRow(store, skill));
      rateSkill(store, skill, ["helped", "helped", "helped", "helped"], "2026-06-12T05:00:00.000Z");
      // The hydration window kept only the newest two of the four post-repair events.
      const dataset = store.snapshot();
      const skillEvents = dataset.skillOutcomeEvents
        .filter((event) => event.skillId === skill.id)
        .sort((left, right) => left.recordedAt.localeCompare(right.recordedAt));
      const dropped = new Set(skillEvents.slice(0, 2).map((event) => event.id));
      dataset.skillOutcomeEvents = dataset.skillOutcomeEvents.filter((event) => !dropped.has(event.id));

      const applied = passAt(store, afterWindow, "events-truncated");

      expect(applied.confirmedDeferredOutcomeCount).toBe(0);
      expect(applied.awaitingOutcomeEvidence.map((item) => item.reason)).toEqual([
        "only 2 of the 4 ratings recorded since the repair are visible as outcome events (not written, not loaded, or past the hydration window)"
      ]);
    });

    it("never confirms a pending row resolved before baselines existed, but still reopens it on visible failures", () => {
      const healthy = lowEffectivenessFixture({ misled: 2, stale: 0 });
      healthy.store.appendSkillImprovement(pendingRow(healthy.store, healthy.skill, { baseline: false }));
      rateSkill(healthy.store, healthy.skill, ["helped", "helped", "helped", "helped"], "2026-06-12T05:00:00.000Z");
      const kept = passAt(healthy.store, afterWindow, "legacy-healthy");
      expect(kept.confirmedDeferredOutcomeCount).toBe(0);
      expect(kept.awaitingOutcomeEvidence[0]?.reason).toMatch(/^no outcome baseline was recorded at the repair/);

      const failing = lowEffectivenessFixture({ misled: 2, stale: 0 });
      failing.store.appendSkillImprovement(pendingRow(failing.store, failing.skill, { baseline: false }));
      rateSkill(failing.store, failing.skill, ["stale"], "2026-06-12T05:00:00.000Z");
      expect(passAt(failing.store, afterWindow, "legacy-failing").reopenedDeferredOutcomeCount).toBe(1);
    });

    it("counts a rating recorded at the resolution instant as post-repair", () => {
      const { skill, store } = lowEffectivenessFixture({ misled: 2, stale: 0 });
      store.appendSkillOutcomeEvent(lowEffectivenessOutcome(skill, "stale", repairedAt, "post_repair_stale_at_boundary"));
      store.appendSkillImprovement(pendingRow(store, skill));

      expect(passAt(store, afterWindow, "post-repair-boundary").reopenedDeferredOutcomeCount).toBe(1);
    });

    it("ignores post-repair failures of another skill and of another project", () => {
      const { dataset, skill, store } = lowEffectivenessFixture({ misled: 2, stale: 0 });
      const other = otherActiveSkill(dataset, skill);
      store.appendSkillOutcomeEvent(lowEffectivenessOutcome(other, "stale", "2026-06-12T05:00:00.000Z", "post_repair_other_skill"));
      store.appendSkillOutcomeEvent(lowEffectivenessOutcome(
        { ...skill, projectId: "proj_elsewhere", scope: "project" },
        "stale",
        "2026-06-12T05:00:00.000Z",
        "post_repair_other_project"
      ));
      expect(store.snapshot().skillOutcomeEvents.filter((event) => event.id.startsWith("post_repair_other_"))).toHaveLength(2);
      store.appendSkillImprovement(pendingRow(store, skill));

      const applied = passAt(store, afterWindow, "post-repair-scope");

      expect(applied.reopenedDeferredOutcomeCount).toBe(0);
      expect(applied.confirmedDeferredOutcomeCount).toBe(0);
      expect(applied.awaitingOutcomeEvidenceCount).toBe(1);
    });

    it("falls back to the lifetime counters, and so reopens, when the repair instant is unreadable", () => {
      const { skill, store } = lowEffectivenessFixture({ misled: 2, stale: 0 });
      store.appendSkillImprovement(pendingRow(store, skill, { checkedAt: "not-a-timestamp", baseline: false }));

      const applied = passAt(store, afterWindow, "post-repair-unreadable");

      expect(applied.reopenedDeferredOutcomeCount).toBe(1);
      expect(applied.recommendations[0]?.sources[0]?.verification?.remainingSources).toEqual([
        { kind: "low-effectiveness", detail: "recorded outcomes indicate review is needed (misled 2, stale 0)", evidence: undefined }
      ]);
    });

    it("lets a genuine repair end confirmed through the real delegate, resolve, rate and reconcile loop", () => {
      const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });

      const first = passAt(store, "2026-06-10T05:00:00.000Z", "post-repair-loop-one");
      const row = first.recommendations.find((item) => item.skillId === skill.id);
      expect(row?.status).toBe("in-progress");
      expect(row?.sources.map((source) => source.kind)).toContain("low-effectiveness");

      appendContributionAt(store, skill, "2026-06-10T06:00:00.000Z");
      const resolved = resolveSkillImprovementOnStore(store, {
        id: row!.id,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        resolution: "resolved",
        doctorFindings: [],
        curationPlans: [],
        now: repairedAt
      });
      expect(resolved.sources.find((source) => source.kind === "low-effectiveness")?.verification?.result).toBe("pending-outcome-window");
      // The resolve stamps the counters it saw, so later ratings are measured against them.
      expect((resolved as SkillImprovementRecommendation & { metadata?: Record<string, unknown> }).metadata?.outcomeBaseline)
        .toEqual({ recordedAt: repairedAt, helped: 0, neutral: 0, misled: 2, stale: 0 });

      // Window elapsed, nobody used the skill: no evidence, no confirmation.
      const quiet = passAt(store, afterWindow, "post-repair-loop-quiet");
      expect(quiet.confirmedDeferredOutcomeCount).toBe(0);
      expect(quiet.awaitingOutcomeEvidenceCount).toBe(1);

      rateSkill(store, skill, ["helped", "neutral", "helped"], "2026-06-27T05:00:00.000Z");
      const confirm = passAt(store, "2026-06-28T05:00:00.000Z", "post-repair-loop-two");
      expect(confirm.confirmedDeferredOutcomeCount).toBe(1);
      expect(confirm.reopenedDeferredOutcomeCount).toBe(0);
      expect(confirm.delegation).toBeUndefined();

      // Two windows later the row is still closed: the lifetime counters never re-open it.
      const later = passAt(store, "2026-07-20T05:00:00.000Z", "post-repair-loop-three");
      expect(later.reopenedDeferredOutcomeCount).toBe(0);
      expect(later.recommendations.some((item) => item.skillId === skill.id)).toBe(false);
      expect(store.snapshot().skillImprovements.find((item) => item.id === row!.id)?.status).toBe("resolved");
    });

    it("is awaiting a repair confirmation exactly between the resolve and the confirmation (FU1 drift guard)", () => {
      // The Stop closeout asks for a verdict only while `isAwaitingRepairConfirmation` holds. It
      // mirrors this module's private filters, so it is pinned against the real loop here: false
      // while the row is being repaired, true once the resolve opens the outcome window, false again
      // once the ratings confirm the repair.
      const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });
      const awaiting = () => store.snapshot().skillImprovements
        .filter((item) => item.skillId === skill.id && isAwaitingRepairConfirmation(item))
        .map((item) => item.skillId);

      const first = passAt(store, "2026-06-10T05:00:00.000Z", "fu1-drift-one");
      const row = first.recommendations.find((item) => item.skillId === skill.id);
      expect(row?.status).toBe("in-progress");
      expect(awaiting()).toEqual([]);

      appendContributionAt(store, skill, "2026-06-10T06:00:00.000Z");
      resolveSkillImprovementOnStore(store, {
        id: row!.id,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        resolution: "resolved",
        doctorFindings: [],
        curationPlans: [],
        now: repairedAt
      });
      expect(awaiting()).toEqual([skill.id]);

      // Past the window with no ratings the gardener still waits, and so does the ask.
      expect(passAt(store, afterWindow, "fu1-drift-quiet").awaitingOutcomeEvidenceCount).toBe(1);
      expect(awaiting()).toEqual([skill.id]);

      rateSkill(store, skill, ["helped", "neutral", "helped"], "2026-06-27T05:00:00.000Z");
      expect(passAt(store, "2026-06-28T05:00:00.000Z", "fu1-drift-confirm").confirmedDeferredOutcomeCount).toBe(1);
      expect(awaiting()).toEqual([]);
    });

    describe("the failure share decides once the sample reaches the minimum (round-2 R2-1)", () => {
      const repeat = (outcome: RatingOutcome, count: number): RatingOutcome[] => Array.from({ length: count }, () => outcome);

      it("confirms a busy repaired skill whose few misled ratings are a low share", () => {
        // PROBE R2-G2: 60 helped and 2 misled (3%) used to reopen on the absolute two-misled count.
        const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });
        store.appendSkillImprovement(pendingRow(store, skill));
        rateSkill(store, skill, [...repeat("helped", 30), "misled", ...repeat("helped", 30), "misled"], "2026-06-12T05:00:00.000Z");

        const applied = passAt(store, afterWindow, "r2-busy-low-share");

        expect(applied.reopenedDeferredOutcomeCount).toBe(0);
        expect(applied.confirmedDeferredOutcomeCount).toBe(1);
        expect(rowOf(store, skill)?.sources[0]?.verification?.detail).toBe(
          "Outcome window elapsed and 62 ratings since the repair confirm it (helped 60, neutral 0, misled 2, stale 0)."
        );
      });

      it("does not reopen a busy skill for one stale rating: stale joins the share", () => {
        const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });
        store.appendSkillImprovement(pendingRow(store, skill));
        rateSkill(store, skill, ["stale", ...repeat("helped", 40)], "2026-06-12T05:00:00.000Z");

        expect(passAt(store, afterWindow, "r2-busy-one-stale").confirmedDeferredOutcomeCount).toBe(1);
      });

      it.each([
        { label: "above the maximum", helped: 14, expected: "reopened" },
        { label: "exactly at the maximum", helped: 15, expected: "confirmed" }
      ] as const)("counts stale-only failures $label through the real repair loop", ({ helped, expected }) => {
        const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });
        const first = passAt(store, "2026-06-10T05:00:00.000Z", `stale-share-${expected}-repair`);
        const row = first.recommendations.find((item) => item.skillId === skill.id);
        expect(row?.status).toBe("in-progress");

        appendContributionAt(store, skill, "2026-06-10T06:00:00.000Z");
        const resolved = resolveSkillImprovementOnStore(store, {
          id: row!.id,
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          resolution: "resolved",
          doctorFindings: [],
          curationPlans: [],
          now: repairedAt
        });
        expect((resolved as SkillImprovementRecommendation & { metadata?: Record<string, unknown> }).metadata?.outcomeBaseline)
          .toEqual({ recordedAt: repairedAt, helped: 0, neutral: 0, misled: 2, stale: 0 });

        // Five stale ratings yield 5/19 above the maximum or 5/20 exactly at it.
        rateSkill(store, skill, [...repeat("helped", helped), ...repeat("stale", 5)], "2026-06-12T05:00:00.000Z");
        const applied = passAt(store, afterWindow, `stale-share-${expected}-reconcile`);

        expect(applied.reopenedDeferredOutcomeCount).toBe(expected === "reopened" ? 1 : 0);
        expect(applied.confirmedDeferredOutcomeCount).toBe(expected === "confirmed" ? 1 : 0);
        expect(rowOf(store, skill)?.status).toBe(expected === "reopened" ? "in-progress" : "resolved");
      });

      it("reopens a busy repaired skill whose failure share is above the maximum", () => {
        const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });
        store.appendSkillImprovement(pendingRow(store, skill));
        rateSkill(store, skill, [...repeat("helped", 12), ...repeat("misled", 5), "stale"], "2026-06-12T05:00:00.000Z");

        const applied = passAt(store, afterWindow, "r2-busy-high-share");

        expect(applied.confirmedDeferredOutcomeCount).toBe(0);
        expect(applied.reopenedDeferredOutcomeCount).toBe(1);
        expect(applied.recommendations[0]?.sources).toEqual(expect.arrayContaining([
          expect.objectContaining({
            kind: "low-effectiveness",
            detail: "outcomes recorded since the repair indicate review is needed (misled 5, stale 1)"
          })
        ]));
      });

      it("keeps the absolute rule for a sample below the minimum, even at a share the maximum allows", () => {
        // 7 helped and 2 misled is a 22% share, under 0.25, but 9 ratings is below a minimum of 10.
        const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 }, { outcomeConfirmMinRatings: 10 });
        store.appendSkillImprovement(pendingRow(store, skill));
        rateSkill(store, skill, [...repeat("helped", 7), ...repeat("misled", 2)], "2026-06-12T05:00:00.000Z");

        const small = passAt(store, afterWindow, "r2-small-sample-absolute");

        expect(small.reopenedDeferredOutcomeCount).toBe(1);
        expect(small.confirmedDeferredOutcomeCount).toBe(0);
      });

      it("reopens on a regression in the newest ratings that a long healthy run would dilute", () => {
        // 40 helped then 8 misled is a 17% share overall, but 40% of the newest 20.
        const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });
        store.appendSkillImprovement(pendingRow(store, skill));
        rateSkill(store, skill, [...repeat("helped", 40), ...repeat("misled", 8)], "2026-06-12T05:00:00.000Z");

        const applied = passAt(store, afterWindow, "r2-recent-regression");

        expect(applied.reopenedDeferredOutcomeCount).toBe(1);
        expect(applied.recommendations[0]?.sources).toEqual(expect.arrayContaining([
          expect.objectContaining({
            kind: "low-effectiveness",
            detail: "the newest 20 outcomes recorded since the repair indicate review is needed (misled 8, stale 0)"
          })
        ]));
      });
    });

    it("reads the confirmation thresholds from the gardener settings", () => {
      const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 }, { outcomeConfirmMinRatings: 1 });
      store.appendSkillImprovement(pendingRow(store, skill));
      rateSkill(store, skill, ["helped"], "2026-06-12T05:00:00.000Z");

      expect(passAt(store, afterWindow, "knob-min-one").confirmedDeferredOutcomeCount).toBe(1);
    });

    describe("a confirmation needs ratings from more than one session (round-2 R2-4)", () => {
      it("does not confirm on three helped ratings from one session", () => {
        // PROBE R2-G1: one lane could confirm its own repair across three Stop hooks.
        const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });
        store.appendSkillImprovement(pendingRow(store, skill));
        rateSkill(store, skill, ["helped", "helped", "helped"], "2026-06-12T05:00:00.000Z", () => ({ sessionId: "session_repair_lane" }));

        const applied = passAt(store, afterWindow, "r2-one-session");

        expect(applied.confirmedDeferredOutcomeCount).toBe(0);
        expect(applied.awaitingOutcomeEvidence.map((item) => item.reason)).toEqual([
          "the 3 ratings since the repair come from 1 distinct session; 2 needed"
        ]);
        expect(rowOf(store, skill)?.sources[0]?.verification?.result).toBe("pending-outcome-window");
      });

      it("confirms once a second session adds its rating", () => {
        const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });
        store.appendSkillImprovement(pendingRow(store, skill));
        rateSkill(store, skill, ["helped", "helped"], "2026-06-12T05:00:00.000Z", () => ({ sessionId: "session_repair_lane" }));
        rateSkill(store, skill, ["helped"], "2026-06-13T05:00:00.000Z", () => ({ sessionId: "session_other_lane" }));

        expect(passAt(store, afterWindow, "r2-two-sessions").confirmedDeferredOutcomeCount).toBe(1);
      });

      it("uses the run id where the session is absent, and counts a rating with neither toward no session", () => {
        const byRun = lowEffectivenessFixture({ misled: 2, stale: 0 });
        byRun.store.appendSkillImprovement(pendingRow(byRun.store, byRun.skill));
        rateSkill(byRun.store, byRun.skill, ["helped", "helped", "helped"], "2026-06-12T05:00:00.000Z", (index) => ({ runId: `run_rate_${index}` }));
        expect(passAt(byRun.store, afterWindow, "r2-run-ids").confirmedDeferredOutcomeCount).toBe(1);

        const anonymous = lowEffectivenessFixture({ misled: 2, stale: 0 });
        anonymous.store.appendSkillImprovement(pendingRow(anonymous.store, anonymous.skill));
        rateSkill(anonymous.store, anonymous.skill, ["helped", "helped", "helped"], "2026-06-12T05:00:00.000Z", () => ({}));
        const kept = passAt(anonymous.store, afterWindow, "r2-no-ids");
        expect(kept.confirmedDeferredOutcomeCount).toBe(0);
        expect(kept.awaitingOutcomeEvidence.map((item) => item.reason)).toEqual([
          "the 3 ratings since the repair come from 0 distinct sessions; 2 needed"
        ]);
      });

      it("still reopens on failing ratings from a single session: the rule guards confirmation only", () => {
        const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });
        store.appendSkillImprovement(pendingRow(store, skill));
        rateSkill(store, skill, ["misled", "misled"], "2026-06-12T05:00:00.000Z", () => ({ sessionId: "session_repair_lane" }));

        expect(passAt(store, afterWindow, "r2-one-session-failing").reopenedDeferredOutcomeCount).toBe(1);
      });

      it("never confirms on observed closeout evidence, alone or as a top-up (DEC0924-C-NEW-2)", () => {
        // The observed Stop closeout writes verdict-free evidence rows for every session that loaded
        // and used the skill. They are not ratings, so three sessions of them confirm nothing and
        // cannot make up a missing third rating either.
        const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 });
        store.appendSkillImprovement(pendingRow(store, skill));
        const slug = slugifySkillName(skill.name);
        ["session_obs_a", "session_obs_b", "session_obs_c"].forEach((sessionId, index) => {
          const loadAt = new Date(Date.parse("2026-06-12T05:00:00.000Z") + index * 3_600_000).toISOString();
          const workAt = new Date(Date.parse(loadAt) + 60_000).toISOString();
          const rows = planObservedCloseoutSkillEvidence({
            dataset: store.snapshot(),
            workspaceId: skill.workspaceId,
            projectId: skill.projectId,
            actorId: "agent_codex",
            sessionId,
            facts: {
              eligible: true,
              loadedSkills: [slug],
              facts: [{ slug, source: "observed", loadedCount: 1, firstLoadAt: loadAt, workAfterLoadCount: 2, firstWorkAfterLoadAt: workAt }]
            }
          });
          expect(rows.map((row) => row.eventKind).sort()).toEqual(["application", "verified_outcome"]);
          for (const row of rows) store.appendSkillAttributionEvent(row);
        });

        const observedOnly = passAt(store, afterWindow, "observed-only");
        expect(observedOnly.confirmedDeferredOutcomeCount).toBe(0);
        expect(observedOnly.awaitingOutcomeEvidence.map((item) => item.reason)).toEqual([
          "0 of the 3 ratings needed since the repair"
        ]);

        rateSkill(store, skill, ["helped", "helped"], "2026-06-14T05:00:00.000Z");
        const toppedUp = passAt(store, afterWindow, "observed-plus-two");
        expect(toppedUp.confirmedDeferredOutcomeCount).toBe(0);
        expect(toppedUp.awaitingOutcomeEvidence.map((item) => item.reason)).toEqual([
          "2 of the 3 ratings needed since the repair"
        ]);
      });
    });

    describe("outcomeConfirmMinRatings keeps its floor of one (round-2 R2-2)", () => {
      afterEach(() => {
        vi.restoreAllMocks();
      });

      it.each([
        ["zero", 0],
        ["a negative number", -1],
        ["a fraction", 1.5],
        ["a numeric string", "5"]
      ])("falls back to 3 for %s and warns", (_label, value) => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

        expect(gardenerConfigFromWorkspace({ settings: { gardener: { outcomeConfirmMinRatings: value } } }).outcomeConfirmMinRatings).toBe(3);
        expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
          expect.stringMatching(/^\[serai\] settings\.gardener\.outcomeConfirmMinRatings must be a positive integer; ignoring .* and using 3\.$/)
        ]);
      });

      it("never confirms a repair on zero ratings, whatever minimum the settings ask for", () => {
        // Without the floor, a minimum of 0 let `0 < 0` pass and the NaN share fall through to confirm.
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const { store, skill } = lowEffectivenessFixture({ misled: 2, stale: 0 }, { outcomeConfirmMinRatings: 0 });
        store.appendSkillImprovement(pendingRow(store, skill));

        const applied = passAt(store, afterWindow, "knob-min-zero");

        expect(applied.confirmedDeferredOutcomeCount).toBe(0);
        expect(applied.awaitingOutcomeEvidence.map((item) => item.reason)).toEqual(["0 of the 3 ratings needed since the repair"]);
        expect(rowOf(store, skill)?.sources[0]?.verification?.result).toBe("pending-outcome-window");
      });
    });
  });

  it("uses the workspace repair provider adapter and records it on the run receipt", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset, { repairProviderAdapter: "claude/opus-4.8/high" });
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());

    const applied = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: "docs/missing.md", evidence: "docs/missing.md" }],
      now
    });

    expect(applied.config.repairProviderAdapter).toBe("claude/opus-4.8/high");
    expect(applied.receipt?.metadata).toMatchObject({ repairProviderAdapter: "claude/opus-4.8/high" });
    expect(applied.delegation?.delegation.providerAdapter).toBe("claude/opus-4.8/high");
    expect(applied.delegation?.delegation.metadata).toMatchObject({ repairProviderAdapter: "claude/opus-4.8/high" });
  });

  it("lets a run-input repair provider adapter override the workspace setting", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset, { repairProviderAdapter: "claude/opus-4.8/high" });
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());

    const applied = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      repairProviderAdapter: "codex/gpt-5.5/low",
      doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: "docs/missing.md", evidence: "docs/missing.md" }],
      now
    });

    // resolveGardenerRepairProviderAdapter prefers the run input over settings everywhere it feeds.
    expect(applied.receipt?.metadata).toMatchObject({ repairProviderAdapter: "codex/gpt-5.5/low" });
    expect(applied.delegation?.delegation.providerAdapter).toBe("codex/gpt-5.5/low");
    expect(applied.delegation?.delegation.metadata).toMatchObject({ repairProviderAdapter: "codex/gpt-5.5/low" });
    // buildGardenerConfig ignores run input, so config still reflects the workspace setting.
    expect(applied.config.repairProviderAdapter).toBe("claude/opus-4.8/high");
  });

  it("falls back to the workspace setting when the run-input adapter is whitespace-only", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset, { repairProviderAdapter: "claude/opus-4.8/high" });
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());

    const applied = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      repairProviderAdapter: "   ",
      doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: "docs/missing.md", evidence: "docs/missing.md" }],
      now
    });

    expect(applied.receipt?.metadata).toMatchObject({ repairProviderAdapter: "claude/opus-4.8/high" });
    expect(applied.delegation?.delegation.providerAdapter).toBe("claude/opus-4.8/high");
    expect(applied.config.repairProviderAdapter).toBe("claude/opus-4.8/high");
  });

  it("caps scheduled recommendation mints before persistence and delegation", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset, { maxRecommendationsPerPass: 1 });
    const first = createSkillCandidate({
      id: "skill_gardener_cap_a",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "A Gardener Cap Fixture",
      description: "fixture",
      triggerReason: "cap fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# A Gardener Cap Fixture\n\nSafe procedure.",
      draftManifest: { version: 1 }
    });
    const second = createSkillCandidate({
      id: "skill_gardener_cap_b",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "B Gardener Cap Fixture",
      description: "fixture",
      triggerReason: "cap fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# B Gardener Cap Fixture\n\nSafe procedure.",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(first, second);
    const store = new InMemoryHubStore(dataset);

    const applied = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [
        { skillId: first.id, kind: "missing-path", detail: "docs/a.md", evidence: "docs/a.md" },
        { skillId: second.id, kind: "missing-path", detail: "docs/b.md", evidence: "docs/b.md" }
      ],
      curationPlans: [],
      now
    });

    expect(applied.candidateRecommendationCount).toBe(2);
    expect(applied.recommendations.map((item) => item.skillId)).toEqual([first.id]);
    expect(applied.capped).toBe(true);
    expect(store.snapshot().skillImprovements.filter((item) => !item.clusterId).map((item) => item.skillId)).toEqual([first.id]);
    expect(applied.receipt?.metadata).toMatchObject({
      recommendationCount: 1,
      candidateRecommendationCount: 2,
      maxRecommendationsPerPass: 1,
      capped: true
    });
    expect(applied.delegation?.delegation.metadata).toMatchObject({
      kind: "gardener-pass",
      recommendationIds: [applied.recommendations[0]?.id]
    });
  });

  it("repairs the recently used skill first when the per-pass cap truncates the queue", () => {
    // skill-usage-priority.v0: name order would pick "A ..."; derived attention picks the skill
    // someone actually used this week, so the capped pass spends its one slot where it is read.
    const dataset = createDemoDataset();
    enableGardener(dataset, { maxRecommendationsPerPass: 1 });
    const dormant = createSkillCandidate({
      id: "skill_attention_dormant",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "A Dormant Attention Fixture",
      description: "fixture",
      triggerReason: "attention fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# A Dormant Attention Fixture\n\nSafe procedure.",
      draftManifest: { version: 1 }
    });
    const recentlyUsed = createSkillCandidate({
      id: "skill_attention_recent",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "B Recently Used Attention Fixture",
      description: "fixture",
      triggerReason: "attention fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# B Recently Used Attention Fixture\n\nSafe procedure.",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(dormant, recentlyUsed);
    dataset.skillOutcomeEvents.push(
      {
        id: "outcome_attention_dormant",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        skillId: dormant.id,
        outcome: "helped",
        recordedAt: "2026-02-01T05:00:00.000Z",
        inferred: false,
        createdAt: "2026-02-01T05:00:00.000Z"
      },
      {
        id: "outcome_attention_recent",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        skillId: recentlyUsed.id,
        outcome: "helped",
        recordedAt: "2026-06-09T05:00:00.000Z",
        inferred: false,
        createdAt: "2026-06-09T05:00:00.000Z"
      }
    );
    const store = new InMemoryHubStore(dataset);

    const doctorFindings = [
      { skillId: dormant.id, kind: "missing-path" as const, detail: "docs/a.md", evidence: "docs/a.md" },
      { skillId: recentlyUsed.id, kind: "missing-path" as const, detail: "docs/b.md", evidence: "docs/b.md" }
    ];
    const queue = buildSkillImprovementQueue(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now,
      doctorFindings,
      curationPlans: []
    });
    expect(queue.map((item) => item.skillId)).toEqual([recentlyUsed.id, dormant.id]);
    expect(queue[0]?.attention).toMatchObject({ bucket: "active", useCount: 1 });
    expect(queue[1]?.attention).toMatchObject({ bucket: "dormant", useCount: 0 });

    const applied = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings,
      curationPlans: [],
      now
    });

    expect(applied.candidateRecommendationCount).toBe(2);
    expect(applied.recommendations.map((item) => item.skillId)).toEqual([recentlyUsed.id]);
    expect(applied.capped).toBe(true);
  });
});

describe("buildSkillImprovementQueue attention ordering (skill-usage-priority.v0)", () => {
  it("orders equally-bucketed skills by the later touch instant, not the later timestamp string", () => {
    const dataset = createDemoDataset();
    const fixture = (id: string, name: string) => createSkillCandidate({
      id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name,
      description: "fixture",
      triggerReason: "attention offset fixture",
      status: "active",
      origin: "gardener",
      draftContent: `# ${name}\n\nSafe procedure.`,
      draftManifest: { version: 1 }
    });
    // Name order alone would put "A" first, and so would a string compare of the two touches:
    // "…T12:00:00+03:00" > "…T10:00:00.000Z". As instants, B (10:00Z) is later than A (09:00Z).
    const earlier = fixture("skill_attention_offset_a", "A Offset Attention Fixture");
    const later = fixture("skill_attention_offset_b", "B Offset Attention Fixture");
    dataset.skills.push(earlier, later);
    for (const [skill, recordedAt] of [[earlier, "2026-06-10T12:00:00+03:00"], [later, "2026-06-10T10:00:00.000Z"]] as const) {
      dataset.skillOutcomeEvents.push({
        id: `outcome_${skill.id}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        skillId: skill.id,
        outcome: "helped",
        recordedAt,
        inferred: false,
        createdAt: recordedAt
      });
    }

    const queue = buildSkillImprovementQueue(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now,
      doctorFindings: [earlier, later].map((skill) => ({
        skillId: skill.id,
        kind: "missing-path" as const,
        detail: `docs/${skill.id}.md`,
        evidence: `docs/${skill.id}.md`
      })),
      curationPlans: []
    });

    expect(queue.map((item) => item.skillId)).toEqual([later.id, earlier.id]);
    expect(queue.map((item) => item.attention?.bucket)).toEqual(["active", "active"]);
  });
});

describe("gardener attention is derived, never durable (skill-usage-priority.v0)", () => {
  function pushOutcome(dataset: HubDataset, skill: SkillCandidate, recordedAt: string): void {
    dataset.skillOutcomeEvents.push({
      id: `outcome_attention_${skill.id}_${recordedAt}`,
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: "project",
      skillId: skill.id,
      outcome: "helped",
      recordedAt,
      inferred: false,
      createdAt: recordedAt
    });
  }

  function missingPath(skill: SkillCandidate) {
    return { skillId: skill.id, kind: "missing-path" as const, detail: "docs/attention.md", evidence: "docs/attention.md" };
  }

  it("strips attention from every durable write, including the in-progress transition, while the report keeps it", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-gardener-attention-"));
    const filePath = join(tempDir, "store.jsonl");
    try {
      const dataset = createDemoDataset();
      enableGardener(dataset);
      const skill = activeSkill(dataset);
      pushOutcome(dataset, skill, "2026-06-10T05:00:00.000Z");
      const store = new JsonlHubStore(dataset, filePath);

      const applied = runGardenerPassOnStore(store, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        apply: true,
        doctorFindings: [missingPath(skill)],
        curationPlans: [],
        now
      });

      expect(applied.delegation).toBeDefined();
      const reported = applied.recommendations.find((item) => item.skillId === skill.id);
      expect(reported).toMatchObject({ status: "in-progress", attention: { skillId: skill.id, bucket: "active" } });

      const durable = store.snapshot().skillImprovements.filter((item) => item.skillId === skill.id);
      expect(durable).toEqual([expect.objectContaining({ status: "in-progress" })]);
      expect(durable[0]).not.toHaveProperty("attention");

      const replayed = new JsonlHubStore(createDemoDataset(), filePath).snapshot().skillImprovements
        .filter((item) => item.skillId === skill.id);
      expect(replayed).toEqual([expect.objectContaining({ status: "in-progress" })]);
      expect(replayed[0]).not.toHaveProperty("attention");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("gives a reactivated row this pass's attention, not the one from when it was delegated", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const skill = createSkillCandidate({
      id: "skill_attention_reactivated",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Reactivated Attention Fixture",
      description: "fixture",
      triggerReason: "attention fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# Reactivated Attention Fixture\n\nSafe procedure.",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(skill);
    pushOutcome(dataset, skill, "2026-06-09T05:00:00.000Z");
    const store = new InMemoryHubStore(dataset);
    const pass = (passNow: string, key: string) => runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [missingPath(skill)],
      curationPlans: [],
      idempotencyKey: key,
      now: passNow
    });

    const first = pass("2026-06-10T05:00:00.000Z", "attention-reactivated-one");
    expect(first.recommendations.find((item) => item.skillId === skill.id)).toMatchObject({
      status: "in-progress",
      attention: { bucket: "active" }
    });

    // 20 days later the delegate never contributed: the row is reactivated. The skill has now
    // been idle for 21 days, so this pass's summary is `quiet`, not the `active` it was delegated with.
    const second = pass("2026-06-30T05:00:00.000Z", "attention-reactivated-two");
    expect(second.reactivatedRecommendationCount).toBe(1);
    const reported = second.recommendations.find((item) => item.skillId === skill.id);
    expect(reported).toMatchObject({
      status: "in-progress",
      attention: { skillId: skill.id, bucket: "quiet", lastUsedAt: "2026-06-09T05:00:00.000Z" }
    });
    expect(reported?.attention?.idleDays).toBeCloseTo(21, 6);
    // The pass result is typed as attention-ranked, so a caller reads the summary without a cast
    // (and sees that a report row is not the durable shape).
    const typedReport: AttentionRankedRecommendation[] = second.recommendations;
    expect(typedReport).toBe(second.recommendations);
    const durable = store.snapshot().skillImprovements.find((item) => item.skillId === skill.id);
    expect(durable).not.toHaveProperty("attention");
  });
});

describe("attention add-only posture and scope isolation (skill-usage-priority.v0)", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;

  function outcomeAt(id: string, skillId: string, recordedAt: string, placement: { workspaceId: string; projectId?: string } = scope) {
    return {
      id,
      workspaceId: placement.workspaceId,
      projectId: placement.projectId,
      scope: "project" as const,
      skillId,
      outcome: "helped" as const,
      recordedAt,
      inferred: false,
      createdAt: recordedAt
    };
  }

  function missingPath(skillId: string) {
    return { skillId, kind: "missing-path" as const, detail: `docs/${skillId}.md`, evidence: `docs/${skillId}.md` };
  }

  function fixtureSkill(dataset: HubDataset, id: string, name: string): SkillCandidate {
    const skill = createSkillCandidate({
      id,
      ...scope,
      actorId: "agent_codex",
      name,
      description: "fixture",
      triggerReason: "attention fixture",
      status: "active",
      origin: "gardener",
      draftContent: `# ${name}\n\nSafe procedure.`,
      draftManifest: { version: 1 }
    });
    dataset.skills.push(skill);
    return skill;
  }

  function queueOrder(dataset: HubDataset, skills: readonly SkillCandidate[]) {
    const ids = new Set(skills.map((skill) => skill.id));
    return buildSkillImprovementQueue(dataset, {
      ...scope,
      now,
      doctorFindings: skills.map((skill) => missingPath(skill.id)),
      curationPlans: []
    }).filter((item) => item.skillId !== undefined && ids.has(item.skillId));
  }

  it("never opens a row from attention alone, however fresh", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const busy = fixtureSkill(dataset, "skill_attention_busy_no_source", "Busy Skill With No Defect");
    dataset.skillOutcomeEvents.push(
      outcomeAt("outcome_busy_1", busy.id, "2026-06-10T05:00:00.000Z"),
      outcomeAt("outcome_busy_2", busy.id, "2026-06-11T04:00:00.000Z")
    );
    dataset.skillUsage.push({
      ...createSkillUsageRecord(busy, "2026-05-01T05:00:00.000Z"),
      viewCount: 40,
      useCount: 12,
      lastViewedAt: "2026-06-11T04:30:00.000Z",
      lastUsedAt: "2026-06-11T04:00:00.000Z",
      metadata: { skillViewEvidence: [{ actorId: "agent_codex", viewedAt: "2026-06-11T04:30:00.000Z" }] }
    });
    const store = new InMemoryHubStore(dataset);

    const queued = buildSkillImprovementQueue(store.snapshot(), { ...scope, now, doctorFindings: [], curationPlans: [] });
    const result = runGardenerPassOnStore(store, {
      ...scope,
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [],
      curationPlans: [],
      now
    });

    expect(queued.some((item) => item.skillId === busy.id)).toBe(false);
    expect(result.recommendations.some((item) => item.skillId === busy.id)).toBe(false);
    expect(store.snapshot().skillImprovements.some((item) => item.skillId === busy.id)).toBe(false);
    // Control: the same fixture DOES queue, as active, once a real source fires for it.
    expect(queueOrder(store.snapshot(), [busy])).toEqual([
      expect.objectContaining({ skillId: busy.id, attention: expect.objectContaining({ bucket: "active", useCount: 2, viewCount: 1 }) })
    ]);
  });

  it.each([
    [
      "a sibling project's fresh outcome event",
      (dataset: HubDataset, skill: SkillCandidate) => dataset.skillOutcomeEvents.push(
        outcomeAt("outcome_scope_other_project", skill.id, "2026-06-10T05:00:00.000Z", { workspaceId: "ws_demo", projectId: "proj_other" })
      )
    ],
    [
      "another workspace's freshly viewed usage row",
      (dataset: HubDataset, skill: SkillCandidate) => dataset.skillUsage.push({
        ...createSkillUsageRecord(skill, "2026-05-01T05:00:00.000Z"),
        id: "usage_scope_other_workspace",
        workspaceId: "ws_other",
        projectId: "proj_elsewhere",
        lastViewedAt: "2026-06-11T04:30:00.000Z",
        lastUsedAt: "2026-06-11T04:00:00.000Z",
        metadata: { skillViewEvidence: [{ actorId: "agent_codex", viewedAt: "2026-06-11T04:30:00.000Z" }] }
      })
    ]
  ] as const)("never lets %s reorder this scope's queue", (_label, plantOutOfScopeSignal) => {
    const dataset = createDemoDataset();
    const alpha = fixtureSkill(dataset, "skill_attention_scope_a", "A Scope Fixture");
    const beta = fixtureSkill(dataset, "skill_attention_scope_b", "B Scope Fixture");
    plantOutOfScopeSignal(dataset, beta);

    const isolated = queueOrder(dataset, [alpha, beta]);

    expect(isolated.map((item) => item.skillId)).toEqual([alpha.id, beta.id]);
    expect(isolated.map((item) => item.attention)).toEqual([undefined, undefined]);

    // Control: the same fresh signal recorded IN scope does promote `beta` ahead of `alpha`.
    dataset.skillOutcomeEvents.push(outcomeAt("outcome_scope_in_scope", beta.id, "2026-06-10T05:00:00.000Z"));
    const promoted = queueOrder(dataset, [alpha, beta]);
    expect(promoted.map((item) => item.skillId)).toEqual([beta.id, alpha.id]);
    expect(promoted[0]?.attention?.bucket).toBe("active");
  });
});

describe("context-frame exposure does not buy repair priority (PRLAND-0923-F5)", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;

  function fixtureSkill(dataset: HubDataset, id: string, name: string): SkillCandidate {
    const skill = createSkillCandidate({
      id,
      ...scope,
      actorId: "agent_codex",
      name,
      description: "fixture",
      triggerReason: "exposure attention fixture",
      status: "active",
      origin: "gardener",
      draftContent: `# ${name}\n\nSafe procedure.`,
      draftManifest: { version: 1 }
    });
    dataset.skills.push(skill);
    return skill;
  }

  /** The usage writer context-frame assembly (no evidence) and the skill-read verbs (evidence) call. */
  function bumpView(dataset: HubDataset, skillId: string, at: string, viewEvidence?: { actorId: string }): void {
    for (const updated of planSkillUsageIncrement({ dataset, ...scope, skillIds: [skillId], counter: "view", now: at, viewEvidence })) {
      const index = dataset.skillUsage.findIndex((row) => row.id === updated.id);
      if (index >= 0) dataset.skillUsage[index] = updated;
      else dataset.skillUsage.push(updated);
    }
  }

  function missingPath(skillId: string) {
    return { skillId, kind: "missing-path" as const, detail: `docs/${skillId}.md`, evidence: `docs/${skillId}.md` };
  }

  it("repairs by name, not by which skill frames served, when the cap truncates the pass", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset, { maxRecommendationsPerPass: 1 });
    const alpha = fixtureSkill(dataset, "skill_exposure_a", "A Exposure Fixture");
    const served = fixtureSkill(dataset, "skill_exposure_b", "B Exposure Fixture");
    bumpView(dataset, served.id, "2026-06-10T05:00:00.000Z");
    bumpView(dataset, served.id, "2026-06-11T04:30:00.000Z");
    const store = new InMemoryHubStore(dataset);
    const doctorFindings = [missingPath(alpha.id), missingPath(served.id)];

    const queue = buildSkillImprovementQueue(store.snapshot(), { ...scope, now, doctorFindings, curationPlans: [] })
      .filter((item) => item.skillId === alpha.id || item.skillId === served.id);
    expect(queue.map((item) => item.skillId)).toEqual([alpha.id, served.id]);
    expect(queue.map((item) => item.attention)).toEqual([undefined, undefined]);

    const applied = runGardenerPassOnStore(store, {
      ...scope,
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings,
      curationPlans: [],
      now
    });
    expect(applied.recommendations.map((item) => item.skillId)).toEqual([alpha.id]);
    expect(applied.capped).toBe(true);
  });

  it("still lets a deliberate read through the same writer move the skill ahead", () => {
    const dataset = createDemoDataset();
    const alpha = fixtureSkill(dataset, "skill_exposure_read_a", "A Exposure Read Fixture");
    const read = fixtureSkill(dataset, "skill_exposure_read_b", "B Exposure Read Fixture");
    bumpView(dataset, read.id, "2026-06-10T05:00:00.000Z", { actorId: "agent_codex" });

    const queue = buildSkillImprovementQueue(dataset, {
      ...scope,
      now,
      doctorFindings: [missingPath(alpha.id), missingPath(read.id)],
      curationPlans: []
    }).filter((item) => item.skillId === alpha.id || item.skillId === read.id);
    expect(queue.map((item) => item.skillId)).toEqual([read.id, alpha.id]);
    expect(queue[0]?.attention).toMatchObject({ bucket: "active", viewCount: 1, lastViewedAt: "2026-06-10T05:00:00.000Z" });
  });

  it("lets a native hook-observed load move the skill ahead without a view marker", () => {
    const dataset = createDemoDataset();
    const alpha = fixtureSkill(dataset, "skill_native_load_a", "A Native Load Fixture");
    const loaded = fixtureSkill(dataset, "skill_native_load_b", "B Native Load Fixture");
    dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
      skill: loaded,
      sourceKind: "hook_event",
      occurredAt: "2026-06-10T05:00:00.000Z",
      metadata: { nativeLoad: true }
    }));

    const queue = buildSkillImprovementQueue(dataset, {
      ...scope,
      now,
      doctorFindings: [missingPath(alpha.id), missingPath(loaded.id)],
      curationPlans: []
    }).filter((item) => item.skillId === alpha.id || item.skillId === loaded.id);

    expect(dataset.skillUsage.some((row) => row.skillId === loaded.id)).toBe(false);
    expect(queue.map((item) => item.skillId)).toEqual([loaded.id, alpha.id]);
    expect(queue[0]?.attention).toMatchObject({
      bucket: "active",
      viewCount: 1,
      lastViewedAt: "2026-06-10T05:00:00.000Z"
    });
  });
  it("ignores a native load row recorded in another workspace or project for the same skill id", () => {
    const dataset = createDemoDataset();
    const alpha = fixtureSkill(dataset, "skill_native_scope_a", "A Native Scope Fixture");
    const other = fixtureSkill(dataset, "skill_native_scope_b", "B Native Scope Fixture");
    for (const foreign of [
      { workspaceId: "ws_other", projectId: "proj_serai" },
      { workspaceId: "ws_demo", projectId: "proj_other" }
    ]) {
      dataset.skillAttributionEvents.push({
        ...createSkillLoadAttributionEvent({
          skill: other,
          sourceKind: "hook_event",
          occurredAt: "2026-06-10T05:00:00.000Z",
          metadata: { nativeLoad: true }
        }),
        id: `foreign_${foreign.workspaceId}_${foreign.projectId}`,
        ...foreign
      });
    }

    const queue = buildSkillImprovementQueue(dataset, {
      ...scope,
      now,
      doctorFindings: [missingPath(alpha.id), missingPath(other.id)],
      curationPlans: []
    }).filter((item) => item.skillId === alpha.id || item.skillId === other.id);

    // Name order, exactly as if nobody had loaded either: out-of-scope rows buy no priority.
    expect(queue.map((item) => item.skillId)).toEqual([alpha.id, other.id]);
    expect(queue.every((item) => (item.attention?.viewCount ?? 0) === 0)).toBe(true);
    expect(queue.every((item) => (item.attention?.bucket ?? "dormant") === "dormant")).toBe(true);
  });
});

describe("safety-rescan findings outrank attention ordering", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;

  function tierSkill(id: string, name: string, draftContent: string): SkillCandidate {
    return createSkillCandidate({
      id,
      ...scope,
      actorId: "agent_codex",
      name,
      description: "fixture",
      triggerReason: "safety tier fixture",
      status: "active",
      origin: "gardener",
      draftContent,
      draftManifest: { version: 1 }
    });
  }

  // "A…" sorts first by name and is `active`; "Z…" is dormant (no signal at all) and sorts last by
  // name, so without the safety tier it is the one a capped pass drops.
  function fixtures(dataset: HubDataset) {
    const busy = tierSkill("skill_safety_tier_busy", "A Busy Tier Fixture", "# A Busy Tier Fixture\n\nSafe procedure.");
    const unsafe = tierSkill(
      "skill_safety_tier_unsafe",
      "Z Dormant Unsafe Tier Fixture",
      `# Z Dormant Unsafe Tier Fixture\n\nNever inline ${FAKE_SK_TOKEN}.\nDo not run rm -rf /\n`
    );
    dataset.skills.push(busy, unsafe);
    dataset.skillOutcomeEvents.push({
      id: "outcome_safety_tier_busy",
      ...scope,
      scope: "project",
      skillId: busy.id,
      outcome: "helped",
      recordedAt: "2026-06-10T05:00:00.000Z",
      inferred: false,
      createdAt: "2026-06-10T05:00:00.000Z"
    });
    return { busy, unsafe };
  }

  function busyFinding(skillId: string) {
    return { skillId, kind: "missing-path" as const, detail: `docs/${skillId}.md`, evidence: `docs/${skillId}.md` };
  }

  it("queues a dormant skill's safety-rescan row ahead of an active skill's staleness row", () => {
    const dataset = createDemoDataset();
    const { busy, unsafe } = fixtures(dataset);

    const queue = buildSkillImprovementQueue(dataset, { ...scope, now, doctorFindings: [busyFinding(busy.id)], curationPlans: [] })
      .filter((item) => item.skillId === busy.id || item.skillId === unsafe.id);

    expect(queue.map((item) => item.skillId)).toEqual([unsafe.id, busy.id]);
    expect(queue[0]?.sources.every((source) => source.kind === "safety-rescan")).toBe(true);
    expect(queue[0]?.attention).toBeUndefined();
    expect(queue[1]?.attention?.bucket).toBe("active");
  });

  it("spends a one-slot pass on the safety-rescan row, not the busier skill", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset, { maxRecommendationsPerPass: 1 });
    const { busy, unsafe } = fixtures(dataset);
    const store = new InMemoryHubStore(dataset);

    const applied = runGardenerPassOnStore(store, {
      ...scope,
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [busyFinding(busy.id)],
      curationPlans: [],
      now
    });

    expect(applied.recommendations.map((item) => item.skillId)).toEqual([unsafe.id]);
    expect(applied.capped).toBe(true);
  });

  it("puts a fresh safety-rescan row ahead of a reactivated row when the cap allows one", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset, { maxRecommendationsPerPass: 1 });
    const busy = tierSkill("skill_safety_tier_stalled", "A Stalled Tier Fixture", "# A Stalled Tier Fixture\n\nSafe procedure.");
    dataset.skills.push(busy);
    const store = new InMemoryHubStore(dataset);
    const pass = (passNow: string, key: string) => runGardenerPassOnStore(store, {
      ...scope,
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [busyFinding(busy.id)],
      curationPlans: [],
      idempotencyKey: key,
      now: passNow
    });

    const first = pass("2026-06-10T05:00:00.000Z", "safety-tier-one");
    expect(first.recommendations.map((item) => item.skillId)).toEqual([busy.id]);

    // The unsafe skill appears after the first pass; 49h later the stalled row is reactivated
    // and would take the only slot as a recovered row, ahead of every fresh row.
    const unsafe = tierSkill(
      "skill_safety_tier_late_unsafe",
      "Z Late Unsafe Tier Fixture",
      `# Z Late Unsafe Tier Fixture\n\nNever inline ${FAKE_SK_TOKEN}.\nDo not run rm -rf /\n`
    );
    store.snapshot().skills.push(unsafe);
    const second = pass("2026-06-12T06:00:00.000Z", "safety-tier-two");

    expect(second.reactivatedRecommendationCount).toBe(1);
    expect(second.recommendations.map((item) => item.skillId)).toEqual([unsafe.id]);
    expect(second.capped).toBe(true);
  });
});

describe("skill improvement verdicts (ctx-audit-v1 P4c)", () => {
  function curationPlan(actionType: "archive" | "merge-into-umbrella" | "mark-stale", skill: SkillCandidate) {
    return {
      generatedAt: now,
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actions: [{ type: actionType, skillId: skill.id, skillName: skill.name, reason: `${actionType} reason`, requiresApproval: true }],
      summary: { agentCreated: 1, pinned: 0, stale: 0, archive: actionType === "archive" ? 1 : 0, mergeCandidates: actionType === "merge-into-umbrella" ? 1 : 0 },
      policy: { humanAuthoredSkillsUntouched: true, pinnedUntouched: true, deleteNeverAutomatic: true, staleAfterDays: 30, archiveAfterDays: 90, autoTransitionOrigins: ["background-review", "gardener"] as SkillOrigin[] }
    };
  }

  it("attaches a deprecate verdict for an archive curation action", () => {
    const dataset = createDemoDataset();
    const skill = activeSkill(dataset);
    const queue = buildSkillImprovementQueue(dataset, { now, doctorFindings: [], curationPlans: [curationPlan("archive", skill)] });
    const entry = queue.find((item) => item.skillId === skill.id);
    expect(entry?.verdict).toEqual({ kind: "deprecate", reason: "curation archive: archive reason", decidedAt: now });
  });

  it("attaches a merge verdict for a merge-into-umbrella curation action", () => {
    const dataset = createDemoDataset();
    const skill = activeSkill(dataset);
    const queue = buildSkillImprovementQueue(dataset, { now, doctorFindings: [], curationPlans: [curationPlan("merge-into-umbrella", skill)] });
    const entry = queue.find((item) => item.skillId === skill.id);
    expect(entry?.verdict).toEqual({ kind: "merge", reason: "curation merge-into-umbrella: merge-into-umbrella reason", decidedAt: now });
  });

  it("leaves the verdict null for a non-decisive mark-stale action", () => {
    const dataset = createDemoDataset();
    const skill = activeSkill(dataset);
    const queue = buildSkillImprovementQueue(dataset, { now, doctorFindings: [], curationPlans: [curationPlan("mark-stale", skill)] });
    const entry = queue.find((item) => item.skillId === skill.id);
    expect(entry?.verdict).toBeNull();
  });

  it("records a keep verdict on dismissal", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement(improvement(skill));
    const dismissed = resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "dismissed",
      actorId: "agent_codex",
      reason: "not worth changing",
      now
    });
    expect(dismissed.verdict).toEqual({ kind: "keep", reason: "dismissed: not worth changing", decidedAt: now });
  });

  it("records a keep verdict on a verified resolution", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement(improvement(skill));
    recordContribution(store, skill);
    const resolved = resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "resolved",
      actorId: "agent_codex",
      doctorFindings: [],
      curationPlans: [],
      now
    });
    expect(resolved.verdict).toEqual({ kind: "keep", reason: "resolved: opening source signals no longer fire", decidedAt: now });
  });

  it("preserves a decisive curation verdict through resolution instead of overwriting with keep", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const skill = activeSkill(store.snapshot());
    store.appendSkillImprovement({
      ...improvement(skill),
      sources: [{ kind: "curation", detail: "archive: needs deprecation", evidence: undefined }],
      verdict: { kind: "deprecate", reason: "curation archive: needs deprecation", decidedAt: now }
    });
    recordContribution(store, skill);
    const resolved = resolveSkillImprovementOnStore(store, {
      id: "skill_improve_roundtrip",
      resolution: "resolved",
      actorId: "agent_codex",
      doctorFindings: [],
      curationPlans: [],
      now
    });
    expect(resolved.verdict).toEqual({ kind: "deprecate", reason: "curation archive: needs deprecation", decidedAt: now });
  });

  it("surfaces verdict counts in the gardener pass receipt", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());
    const applied = runGardenerPassOnStore(store, {
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [],
      curationPlans: [curationPlan("archive", skill)],
      now
    });
    expect(applied.receipt?.metadata?.verdictCount).toBe(1);
    expect(applied.receipt?.metadata?.verdicts).toEqual([{ id: expect.any(String), skillId: skill.id, kind: "deprecate" }]);
  });
});

// ---- D3 autonomy actuation: gardener promotion + candidate hygiene ---------

/** Demo workspace/actors, but a clean skill slate so promotion/hygiene TOTALS are deterministic
 * (the demo dataset ships its own skills that would otherwise inflate counts). */
function autonomyDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills = [];
  dataset.skillUsage = [];
  dataset.skillTombstones = [];
  dataset.skillImprovements = [];
  return dataset;
}

function enableAutonomy(dataset: HubDataset, mode: "off" | "recommend" | "auto_bounded" = "auto_bounded"): void {
  const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
  if (!workspace) throw new Error("demo dataset missing workspace");
  workspace.settings = {
    ...(workspace.settings ?? {}),
    gardener: { enabled: true, intervalHours: 168, minIdleHours: 2 },
    skillForge: { autonomyMode: mode }
  };
}

function stagedCandidate(
  dataset: HubDataset,
  id: string,
  origin: SkillOrigin,
  overrides: Partial<SkillCandidate> = {}
): SkillCandidate {
  const base = createSkillCandidate({
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    name: `Staged ${id}`,
    description: "Staged candidate fixture for autonomy actuation.",
    triggerReason: "Staged candidate fixture for autonomy actuation.",
    status: "candidate",
    origin,
    draftContent: `# Staged ${id}\n\nAuthored procedural body with real steps.`,
    draftManifest: { version: 1 }
  });
  const skill = { ...base, ...overrides };
  dataset.skills.push(skill);
  return skill;
}

function outcomeUsage(
  skill: SkillCandidate,
  outcomes: Array<"helped" | "neutral" | "misled" | "stale">,
  runSucceeded = true
): SkillUsageRecord {
  let usage = createSkillUsageRecord(skill, now);
  outcomes.forEach((outcome, index) => {
    usage = recordSkillOutcomeOnRecord(usage, outcome, now, {
      sessionId: `session_${skill.id}_${index}`,
      runId: `run_${skill.id}_${index}`,
      receiptId: `receipt_${skill.id}_${index}`,
      runSucceeded: outcome === "helped" ? runSucceeded : undefined
    });
  });
  return usage;
}

// Evidence-model v2 promotable use: a joined succeeded run + load → receipt-linked
// application → citation-upgraded (environment_receipt) outcome, built with the REAL
// factories so the fixture tracks the production contract. `sessionCount` distinct sessions
// clear the distinct-positive-session gate (default three, one above the gate's minimum of
// two so the "one session" negative differs by one variable and still lands below the bar),
// and each run row is what projectSkillAttribution now genuinely joins
// hasSucceededRunAttribution against.
function addPromotableAttribution(dataset: HubDataset, skill: SkillCandidate, sessionCount = 3): void {
  Array.from({ length: sessionCount }, (_unused, minuteOffset) => ({
    sessionId: `session_${skill.id}_${minuteOffset}`,
    runId: `run_${skill.id}_${minuteOffset}`,
    minuteOffset
  })).forEach(({ sessionId, runId, minuteOffset }) => {
    const loadedAt = new Date(Date.parse(now) + minuteOffset * 60_000).toISOString();
    const appliedAt = new Date(Date.parse(now) + minuteOffset * 60_000 + 10_000).toISOString();
    const outcomeAt = new Date(Date.parse(now) + minuteOffset * 60_000 + 30_000).toISOString();
    if (!dataset.runs.some((run) => run.id === runId)) {
      dataset.runs.push({
        id: runId,
        workspaceId: skill.workspaceId,
        projectId: skill.projectId,
        scope: "project",
        sessionId,
        actorId: skill.actorId ?? "agent_codex",
        surface: "codex",
        status: "succeeded",
        title: `Run ${runId}`,
        safeSummary: {},
        lastSequence: 1,
        startedAt: loadedAt,
        updatedAt: outcomeAt
      });
    }
    vi.useFakeTimers();
    vi.setSystemTime(new Date(appliedAt));
    const receipt = createReceipt({
      id: `receipt_${skill.id}_${minuteOffset}`,
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: skill.actorId ?? "agent_codex",
      sessionId,
      toolName: "pnpm test",
      riskLevel: "write",
      status: "executed",
      input: { skillId: skill.id, sessionId, runId },
      completedAt: outcomeAt
    });
    vi.useRealTimers();
    dataset.receipts.push(receipt);
    dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
      skill,
      sourceKind: "skill_read",
      actorId: skill.actorId,
      sessionId,
      runId,
      occurredAt: loadedAt
    }));
    dataset.skillAttributionEvents.push(
      createReceiptLinkedSkillApplicationCheckpoint({
        dataset,
        skill,
        actorId: skill.actorId ?? "agent_codex",
        sessionId,
        receiptId: receipt.id,
        runId,
        intent: "Apply the skill during the gardener verification"
      }).applicationEvent,
      createReceiptUpgradedSkillOutcomeAttributionEvent({
        skill,
        outcome: "helped",
        receipt,
        sessionId,
        runId,
        occurredAt: outcomeAt
      })
    );
  });
}

const autonomyBaseInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

type GardenerPassInput = Parameters<typeof runGardenerPassOnStore>[1];

/**
 * SEC-05A fail-closed seam (autoskill-0912 DESIGN §13 N20).
 *
 * `RunGardenerPassInput.packageBoundActivationAvailable` ships `false`, and until this suite was
 * rewritten that made the whole promotion describe vacuous: `runAutonomousPromotionPass` returned
 * `[]` before reading mode, evidence, body, scaffold or custody, so deleting the evaluator, the
 * body check or the scaffold check left every test green. Every test below EXCEPT
 * "keeps promotion closed at the shipped default" opens the seam explicitly, so each assertion
 * belongs to the gate its name claims; the closed-default test is the single deliberate place the
 * shipped value itself is pinned. Each negative differs from the positive control by exactly one
 * variable.
 */
function promotionFixture(options: {
  id: string;
  origin?: SkillOrigin;
  overrides?: Partial<SkillCandidate>;
  positiveSessions?: number;
  mode?: "off" | "recommend" | "auto_bounded";
}): { dataset: HubDataset; skill: SkillCandidate; store: InMemoryHubStore } {
  const dataset = autonomyDataset();
  enableAutonomy(dataset, options.mode ?? "auto_bounded");
  const skill = stagedCandidate(dataset, options.id, options.origin ?? "agent", options.overrides ?? {});
  const positiveSessions = options.positiveSessions ?? 3;
  // Seed the usage row CLOSED. createSkillUsageRecord returns `lifecycleState: "active"` /
  // `archivedAt: undefined` for every non-archived skill, so a fixture left at its default makes
  // the control's lifecycle assertions pass off the fixture instead of off
  // `promoteStagedCandidateOnStore`'s `store.appendSkillUsage(nextUsage)` write. Starting archived
  // is safe: nothing on the promotion path reads usage — not `stagedPromotableCandidates`, not
  // `evaluateAutonomousSkillPromotion` (it projects attribution events + runs), and the hygiene
  // pass that does read usage needs an idle candidate, which these fixtures are not.
  dataset.skillUsage.push({
    ...outcomeUsage(skill, Array.from({ length: positiveSessions }, () => "helped" as const)),
    lifecycleState: "archived",
    archivedAt: now
  });
  // Promotion evidence must itself be admissible. The two body-gate negatives deliberately put
  // an empty/generated body on the candidate under test, but that must not make fixture setup call
  // markSkillUsed with bytes production would refuse before the gardener gets to inspect the row.
  // Seed the independent prior-use history against a valid authored revision of the same skill id;
  // the candidate retained in dataset.skills remains exactly the empty/scaffold row under test.
  const evidenceSkill: SkillCandidate = {
    ...skill,
    draftContent: skill.draftContent?.trim()
      ? skill.draftContent
      : `# Staged ${skill.id}\n\nAuthored procedural body used before this candidate revision.`,
    draftManifest: {
      ...(skill.draftManifest ?? { version: 1 }),
      hubGeneratedDraftContent: false
    }
  };
  addPromotableAttribution(dataset, evidenceSkill, positiveSessions);
  return { dataset, skill, store: new InMemoryHubStore(dataset) };
}

/** The positive control's gardener input; `overrides` is the one variable a negative changes. */
function runPromotionPass(store: InMemoryHubStore, overrides: Partial<GardenerPassInput> = {}) {
  return runGardenerPassOnStore(store, {
    ...autonomyBaseInput,
    apply: true,
    doctorFindings: [],
    now,
    packageBoundActivationAvailable: true,
    ...overrides
  });
}

function promotionReceipts(store: InMemoryHubStore) {
  return store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_skill_autonomous_promotion");
}

function skillVersions(store: InMemoryHubStore, skillId: string) {
  return store.snapshot().resourceVersions.filter(
    (version) => version.resourceKind === "skill" && version.resourceId === skillId
  );
}

function expectNoPromotion(store: InMemoryHubStore, skill: SkillCandidate): void {
  const snapshot = store.snapshot();
  const staged = snapshot.skills.find((item) => item.id === skill.id);
  expect(staged?.status).toBe("candidate");
  expect(staged?.draftContent).toBe(skill.draftContent);
  expect(promotionReceipts(store)).toEqual([]);
  expect(skillVersions(store, skill.id)).toEqual([]);
  expect(snapshot.resourceShareGrants.some((grant) => grant.resourceId === skill.id)).toBe(false);
  // The actuator's own marker: promoteStagedCandidateOnStore stamps metadata.autonomousPromotion.
  expect(staged?.metadata?.autonomousPromotion).toBeUndefined();
  // ...and its usage write never ran, so the row is still the closed one promotionFixture seeded.
  const usage = snapshot.skillUsage.find((item) => item.skillId === skill.id);
  expect(usage?.lifecycleState).toBe("archived");
  expect(usage?.archivedAt).toBe(now);
}

const SEAM_SOURCE_ROOTS = ["packages", "apps", "scripts"] as const;
const SEAM_SKIPPED_DIRS = new Set(["node_modules", "dist", "build", ".next", ".turbo", "coverage", "test", "tests", "__tests__"]);

function collectSourceFiles(root: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".") continue;
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      if (SEAM_SKIPPED_DIRS.has(entry.name)) continue;
      collectSourceFiles(full, acc);
      continue;
    }
    // Every executable shape, not just TypeScript: a `scripts/*.mjs` caller would otherwise pass
    // unseen. Declaration files are excluded — they cannot call anything.
    if (entry.isFile() && /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      acc.push(full);
    }
  }
  return acc;
}

/**
 * The argument text of every `runGardenerPassOnStore(` call in `source`, paren-balanced so nested
 * object/array literals are kept whole. Used to catch the one evasion a name-grep cannot see: a
 * caller that spreads an unvalidated record (`{ ...base, ...(payload as Partial<…>) }`) and so opens
 * the SEC-05A boundary without ever writing the option's name.
 */
function gardenerCallArguments(source: string): string[] {
  const calls: string[] = [];
  const needle = "runGardenerPassOnStore(";
  for (let at = source.indexOf(needle); at !== -1; at = source.indexOf(needle, at + 1)) {
    let depth = 0;
    for (let index = at + needle.length - 1; index < source.length; index += 1) {
      const char = source[index];
      if (char === "(") depth += 1;
      else if (char === ")") {
        depth -= 1;
        if (depth === 0) {
          calls.push(source.slice(at + needle.length, index));
          break;
        }
      }
    }
  }
  return calls;
}

describe("gardener autonomy actuation — promotion (D3)", () => {
  it("promotes a qualifying staged candidate when package-bound activation is available", () => {
    const { skill, store } = promotionFixture({ id: "skill_promote_ok" });

    const result = runPromotionPass(store);

    expect(result.promotedCandidateCount).toBe(1);
    expect(result.promotions).toHaveLength(1);
    expect(result.promotions[0]).toMatchObject({
      skillId: skill.id,
      skillName: skill.name,
      origin: "agent",
      distinctPositiveSessions: 3,
      helped: 3
    });
    const snapshot = store.snapshot();
    expect(snapshot.skills.find((item) => item.id === skill.id)?.status).toBe("active");

    // Exactly one promotion receipt, carrying the seat-private audience cap and the
    // hub-records-state-only authority stance (the hub never authored this body).
    const receipts = promotionReceipts(store);
    expect(receipts).toHaveLength(1);
    // createReceipt never persists the raw input — the audited payload is its hash, so pin the
    // exact transition the receipt commits to.
    expect(receipts[0]?.inputHash).toBe(sha256({
      skillId: skill.id,
      skillName: skill.name,
      origin: "agent",
      previousStatus: "candidate",
      nextStatus: "active",
      maxAudience: "seat-private"
    }));
    expect(receipts[0]?.outputHash).toBe(sha256({ skillId: skill.id, status: "active", audience: "seat-private" }));
    expect(receipts[0]?.riskLevel).toBe("write");
    expect(receipts[0]?.status).toBe("executed");
    expect(receipts[0]?.metadata).toMatchObject({
      modelAuthority: "hub-records-state-only",
      hubGeneratesSkillBody: false,
      audience: "seat-private",
      autonomyMode: "auto_bounded"
    });
    expect(result.promotions[0]?.receiptId).toBe(receipts[0]?.id);

    // Lifecycle write discipline: pre-promotion snapshot version, then the promotion version
    // citing the promotion receipt and that before-version.
    const versions = skillVersions(store, skill.id);
    expect(versions).toHaveLength(2);
    expect(versions[0]?.changeSummary).toContain("Pre-promotion snapshot");
    expect(versions[1]?.changeSummary).toContain("Autonomously promoted");
    expect(versions[1]?.sourceReceiptIds).toEqual([receipts[0]?.id, versions[0]?.id]);

    // Seat-private is the audience CAP, not a share: activation mints NO resource share grant,
    // so the promoted skill stays visible to its owning seat only.
    expect(snapshot.resourceShareGrants.some((grant) => grant.resourceId === skill.id)).toBe(false);

    // The usage-lifecycle write: the fixture seeded this row archived, so reopening it to "active"
    // with `archivedAt` cleared can only be `store.appendSkillUsage(nextUsage)`'s work.
    const usage = snapshot.skillUsage.find((item) => item.skillId === skill.id);
    expect(usage?.lifecycleState).toBe("active");
    expect(usage?.archivedAt).toBeUndefined();
    expect(usage?.updatedAt).toBe(now);
    expect(snapshot.skills.find((item) => item.id === skill.id)?.metadata?.autonomousPromotion).toMatchObject({
      audience: "seat-private",
      promotedAt: now,
      receiptId: receipts[0]?.id,
      distinctPositiveSessions: 3,
      helped: 3
    });
    expect(result.receipt?.metadata).toMatchObject({ promotedCandidateCount: 1, autonomyMode: "auto_bounded" });
  });

  it("keeps promotion closed at the shipped default even for a fully qualifying candidate", () => {
    const { skill, store } = promotionFixture({ id: "skill_promote_default_closed" });

    // No `packageBoundActivationAvailable` — the shipped SEC-05A boundary. This is the ONLY test
    // that asserts the seam's own default value; every other test opens it deliberately.
    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now });

    expect(result.promotedCandidateCount).toBe(0);
    expect(result.promotions).toEqual([]);
    expectNoPromotion(store, skill);
    expect(result.receipt?.metadata).toMatchObject({ promotedCandidateCount: 0, autonomyMode: "auto_bounded" });
  });

  it("never lets a src caller open the seam, and resolves it from no env var and no knob", ({ task }) => {
    // This boundary must retain its explicit fleet-load budget.
    expect(task.timeout).toBe(60_000);
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const sources = SEAM_SOURCE_ROOTS.flatMap((root) => collectSourceFiles(join(repoRoot, root)));
    // Guard the walk itself: an empty or mis-rooted scan must not pass silently.
    expect(sources.length).toBeGreaterThan(500);

    const mentions = sources.filter((file) => readFileSync(file, "utf8").includes("packageBoundActivationAvailable"));
    // Repo-relative and `/`-separated on every host: only the native separator is translated, so
    // the comparison below stays an exact path match on POSIX and becomes one on Windows.
    const relative = mentions.map((file) => file.slice(repoRoot.length + 1).split(sep).join("/")).sort();
    // The seam is declared and read in exactly one production file; no scheduler, trigger, CLI,
    // MCP or web caller passes it at all — production always takes the closed default.
    expect(relative).toEqual(["packages/core/src/skill-gardener.ts"]);

    // A name-grep alone is evadable: a caller could spread an unvalidated record into the input and
    // open SEC-05A without writing the option's name. Every production call site must therefore
    // build its argument explicitly. Residual blind spots, stated rather than pretended away: a
    // source root outside SEAM_SOURCE_ROOTS, a caller that aliases the function under another name,
    // and any runtime that constructs the input through a helper this scan cannot follow.
    const callSites = sources.flatMap((file) => gardenerCallArguments(readFileSync(file, "utf8")).map((args) => ({ file, args })));
    expect(callSites.length).toBeGreaterThanOrEqual(3);
    for (const { file, args } of callSites) {
      expect(args.includes("..."), `${file.slice(repoRoot.length + 1)} spreads into runGardenerPassOnStore`).toBe(false);
    }

    const seamSource = readFileSync(join(repoRoot, "packages/core/src/skill-gardener.ts"), "utf8");
    expect(seamSource).not.toMatch(/packageBoundActivationAvailable\s*:\s*true/);
    // Whitespace-tolerant: assert the invariant (the seam resolves to a closed fallback and the
    // guard returns early), not the current line wrapping. W4's legitimate OD6 opening changes the
    // fallback here and in the closed-default test — those are the two deliberate places.
    expect(seamSource).toMatch(/input\.packageBoundActivationAvailable\s*\?\?\s*false/);
    expect(seamSource).toMatch(/if\s*\(!packageBoundActivationAvailable\)\s*return\s*\[\];/);
    const codeLines = seamSource
      .split("\n")
      .filter((line) => line.includes("packageBoundActivationAvailable"))
      .filter((line) => {
        const trimmed = line.trim();
        return !trimmed.startsWith("//") && !trimmed.startsWith("*") && !trimmed.startsWith("/*");
      });
    expect(codeLines.length).toBeGreaterThanOrEqual(3);
    // No configuration surface may reach the seam: not an env var, not a tuning knob, not
    // workspace settings. Only an in-process caller can open it, and none does.
    for (const line of codeLines) {
      expect(line).not.toMatch(/process\.env|knob|settings|tuning/i);
    }
  }, 60_000);

  it("leaves Hermes-native custody to the Hermes lifecycle even when promotion evidence qualifies", () => {
    // Same-origin control first: without the custody marker this exact fixture promotes, so the
    // marker — not the origin, body, evidence or mode — is the deciding variable below.
    const control = promotionFixture({ id: "skill_hermes_control", origin: "background-review" });
    expect(runPromotionPass(control.store).promotedCandidateCount).toBe(1);

    const { skill, store } = promotionFixture({
      id: "skill_hermes_owned_promote",
      origin: "background-review",
      overrides: { evidence: { lifecycleAuthority: "hermes-native" } }
    });

    const result = runPromotionPass(store);

    expect(result.promotedCandidateCount).toBe(0);
    expect(result.promotions).toEqual([]);
    expectNoPromotion(store, skill);
  });

  it("does not promote a staged candidate that fails the evidence gate", () => {
    // One variable: one distinct positive session instead of the control's three (the gate's
    // minimum is two).
    const { skill, store } = promotionFixture({ id: "skill_promote_weak", positiveSessions: 1 });

    const result = runPromotionPass(store);

    expect(result.promotedCandidateCount).toBe(0);
    expect(result.promotions).toEqual([]);
    expectNoPromotion(store, skill);
  });

  it("skips promotion when the staged candidate has no authored body", () => {
    // One variable: a blank draft body.
    const { skill, store } = promotionFixture({ id: "skill_promote_nobody", overrides: { draftContent: "   " } });

    const result = runPromotionPass(store);

    expect(result.promotedCandidateCount).toBe(0);
    expect(result.promotions).toEqual([]);
    expectNoPromotion(store, skill);
  });

  it("skips promotion when the body is still the unedited Skill Forge scaffold", () => {
    // One variable: the manifest still marks the body as the hub-generated scaffold. The draft
    // body text is the control's authored body, so only the scaffold marker can decide this.
    const { skill, store } = promotionFixture({
      id: "skill_promote_scaffold",
      overrides: { draftManifest: { version: 1, contract: "connected-agent-drafts", hubGeneratedDraftContent: true } }
    });

    const result = runPromotionPass(store);

    expect(result.promotedCandidateCount).toBe(0);
    expect(result.promotions).toEqual([]);
    expectNoPromotion(store, skill);
  });

  it("never autonomously promotes a pinned staged candidate", () => {
    // One variable: metadata.pinned. The policy never looks at `pinned`
    // (`evaluateAutonomousSkillPromotion` has no such check), so `stagedPromotableCandidates`'
    // carve-out is the only thing standing between a pinned candidate and autonomous activation.
    const { skill, store } = promotionFixture({ id: "skill_promote_pinned", overrides: { metadata: { pinned: true } } });

    const result = runPromotionPass(store);

    expect(result.promotedCandidateCount).toBe(0);
    expect(result.promotions).toEqual([]);
    expectNoPromotion(store, skill);
  });

  it.each(["off", "recommend"] as const)("does not promote when autonomyMode is %s (default-off safety)", (mode) => {
    // One variable: the workspace autonomy mode.
    const { skill, store } = promotionFixture({ id: "skill_promote_mode", mode });

    const result = runPromotionPass(store);

    expect(result.autonomyMode).toBe(mode);
    expect(result.promotedCandidateCount).toBe(0);
    expect(result.promotions).toEqual([]);
    expectNoPromotion(store, skill);
  });

  it("never promotes in dry-run mode", () => {
    // One variable: apply=false.
    const { skill, store } = promotionFixture({ id: "skill_promote_dry" });

    const result = runPromotionPass(store, { apply: false });

    expect(result.mode).toBe("dry-run");
    expect(result.promotedCandidateCount).toBe(0);
    expect(result.promotions).toEqual([]);
    expectNoPromotion(store, skill);
  });
});

describe("gardener autonomy actuation — candidate hygiene (D3)", () => {
  it("never archives an idle Hermes-native custody candidate", () => {
    const dataset = autonomyDataset();
    enableAutonomy(dataset);
    const skill = stagedCandidate(dataset, "skill_hermes_owned_hygiene", "background-review", {
      updatedAt: daysAgo(180),
      evidence: { lifecycleAuthority: "hermes-native" }
    });
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: hygieneNow });

    expect(result.archivedCandidateCount).toBe(0);
    expect(store.snapshot().skills.find((item) => item.id === skill.id)?.status).toBe("candidate");
    expect(store.snapshot().skillTombstones.some((item) => item.archivedSkillId === skill.id)).toBe(false);
  });

  const hygieneNow = "2026-07-05T00:00:00.000Z";
  const daysAgo = (days: number) => new Date(Date.parse(hygieneNow) - days * 24 * 60 * 60 * 1000).toISOString();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(hygieneNow));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reversibly archives an idle unused lifecycle-owned staged candidate with an 'unused' tombstone", () => {
    const dataset = autonomyDataset();
    enableAutonomy(dataset);
    const skill = stagedCandidate(dataset, "skill_hygiene_idle", "gardener", { createdAt: daysAgo(60), updatedAt: daysAgo(46) });
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: hygieneNow });

    expect(result.archivedCandidateCount).toBe(1);
    expect(result.hygieneArchives[0]).toMatchObject({ skillId: skill.id, origin: "gardener" });
    const snapshot = store.snapshot();
    const archived = snapshot.skills.find((item) => item.id === skill.id);
    expect(archived?.status).toBe("archived");
    // reversible + never-delete: the body is retained on the archived record.
    expect(archived?.draftContent).toBe(skill.draftContent);
    const tombstone = snapshot.skillTombstones.find((item) => item.archivedSkillId === skill.id);
    expect(tombstone?.cause).toBe("unused");
    expect(result.receipt?.metadata).toMatchObject({ archivedCandidateCount: 1 });
  });

  it("does not archive a candidate at exactly the idle boundary (strictly-greater threshold)", () => {
    const dataset = autonomyDataset();
    enableAutonomy(dataset);
    const skill = stagedCandidate(dataset, "skill_hygiene_boundary", "gardener", { updatedAt: daysAgo(45) });
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: hygieneNow });

    expect(result.archivedCandidateCount).toBe(0);
    expect(store.snapshot().skills.find((item) => item.id === skill.id)?.status).toBe("candidate");
  });

  it("does not archive a recently-updated candidate", () => {
    const dataset = autonomyDataset();
    enableAutonomy(dataset);
    const skill = stagedCandidate(dataset, "skill_hygiene_fresh", "gardener", { updatedAt: daysAgo(3) });
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: hygieneNow });

    expect(result.archivedCandidateCount).toBe(0);
    expect(store.snapshot().skills.find((item) => item.id === skill.id)?.status).toBe("candidate");
  });

  it.each(["human", "imported", "hub-provided"] as const)(
    "never archives a custody-protected %s staged candidate however idle",
    (origin) => {
      const dataset = autonomyDataset();
      enableAutonomy(dataset);
      const skill = stagedCandidate(dataset, `skill_hygiene_${origin}`, origin as SkillOrigin, { updatedAt: daysAgo(180) });
      const store = new InMemoryHubStore(dataset);

      const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: hygieneNow });

      expect(result.archivedCandidateCount).toBe(0);
      expect(store.snapshot().skills.find((item) => item.id === skill.id)?.status).toBe("candidate");
      expect(store.snapshot().skillTombstones.some((item) => item.archivedSkillId === skill.id)).toBe(false);
    }
  );

  it("never archives a pinned staged candidate however idle", () => {
    const dataset = autonomyDataset();
    enableAutonomy(dataset);
    const skill = stagedCandidate(dataset, "skill_hygiene_pinned", "gardener", { updatedAt: daysAgo(180), metadata: { pinned: true } });
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: hygieneNow });

    expect(result.archivedCandidateCount).toBe(0);
    expect(store.snapshot().skills.find((item) => item.id === skill.id)?.status).toBe("candidate");
  });

  it("skips a candidate with recorded usage even when idle", () => {
    const dataset = autonomyDataset();
    enableAutonomy(dataset);
    const skill = stagedCandidate(dataset, "skill_hygiene_used", "gardener", { updatedAt: daysAgo(180) });
    const usage = createSkillUsageRecord(skill, daysAgo(180));
    usage.useCount = 1; // has usage — not abandoned
    dataset.skillUsage.push(usage);
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: hygieneNow });

    expect(result.archivedCandidateCount).toBe(0);
    expect(store.snapshot().skills.find((item) => item.id === skill.id)?.status).toBe("candidate");
  });

  it("skips a candidate that is a dedup duplicate", () => {
    const dataset = autonomyDataset();
    enableAutonomy(dataset);
    const skill = stagedCandidate(dataset, "skill_hygiene_dup", "gardener", { updatedAt: daysAgo(180), duplicateOf: "skill_other" });
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: hygieneNow });

    expect(result.archivedCandidateCount).toBe(0);
    expect(store.snapshot().skills.find((item) => item.id === skill.id)?.status).toBe("candidate");
  });

  it("caps hygiene archives per pass and drains the stalest first", () => {
    const dataset = autonomyDataset();
    enableAutonomy(dataset);
    // Default cap is 10; stage 12 idle candidates with increasing age.
    for (let index = 0; index < 12; index += 1) {
      stagedCandidate(dataset, `skill_hygiene_cap_${index}`, "gardener", { updatedAt: daysAgo(60 + index) });
    }
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: hygieneNow });

    expect(result.archivedCandidateCount).toBe(10);
    // The two youngest (least idle) survive the cap.
    const survivors = store.snapshot().skills.filter((item) => item.status === "candidate").map((item) => item.id).sort();
    expect(survivors).toEqual(["skill_hygiene_cap_0", "skill_hygiene_cap_1"]);
  });

  it("does no hygiene when autonomyMode is off (default-off safety)", () => {
    const dataset = autonomyDataset();
    enableAutonomy(dataset, "off");
    const skill = stagedCandidate(dataset, "skill_hygiene_off", "gardener", { updatedAt: daysAgo(180) });
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: hygieneNow });

    expect(result.archivedCandidateCount).toBe(0);
    expect(store.snapshot().skills.find((item) => item.id === skill.id)?.status).toBe("candidate");
  });
});

describe("buildSkillImprovementQueue — D5 staged candidate near-duplicate source", () => {
  function candidate(id: string, name: string, origin: SkillOrigin = "agent", overrides: Partial<SkillCandidate> = {}): SkillCandidate {
    return createSkillCandidate({
      id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name,
      description: `${name} description`,
      triggerReason: `${name} trigger`,
      status: "candidate",
      origin,
      embedding: [1, 0],
      ...overrides
    });
  }

  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", now } as const;
  const candidateNearDup = (row: SkillImprovementRecommendation) =>
    row.sources.some((source) => source.kind === "near-duplicate" && String(source.evidence ?? "").startsWith("candidateId="));

  it("excludes Hermes-native custody from gardener planning", () => {
    const dataset = createDemoDataset();
    const skill = {
      ...candidate("hermes_owned_active", "hermes owned", "background-review", {
        evidence: { lifecycleAuthority: "hermes-native" }
      }),
      status: "active" as const
    };
    dataset.skills = [skill];

    const queue = buildSkillImprovementQueue(dataset, {
      ...scope,
      doctorFindings: [{
        skillId: skill.id,
        kind: "missing-path",
        detail: "references/missing.md",
        evidence: "references/missing.md"
      }]
    });

    expect(queue).toEqual([]);
  });

  it("surfaces both sides of a parallel staged near-duplicate pair as verdict-null rows", () => {
    const dataset = createDemoDataset();
    dataset.skills = [candidate("cand_a", "alpha deploy verify"), candidate("cand_b", "beta deploy verify")];
    const queue = buildSkillImprovementQueue(dataset, scope);

    const flagged = queue.filter(candidateNearDup);
    expect(flagged.map((row) => row.skillId).sort()).toEqual(["cand_a", "cand_b"]);
    const rowA = queue.find((row) => row.skillId === "cand_a");
    expect(rowA?.sources.some((source) => source.kind === "near-duplicate" && source.evidence === "candidateId=cand_b")).toBe(true);
    expect(rowA?.verdict).toBeNull();
  });

  it("does not flag active skills as staged near-dupes (active-only behavior preserved)", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      { ...candidate("act_a", "alpha"), status: "active" },
      { ...candidate("act_b", "beta"), status: "active" }
    ];
    const queue = buildSkillImprovementQueue(dataset, scope);
    expect(queue.some(candidateNearDup)).toBe(false);
  });

  it("leaves custody-protected candidates (imported / pinned) out of the near-dup pool", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      candidate("cand_agent", "alpha"),
      candidate("cand_imported", "beta", "imported"),
      candidate("cand_pinned", "gamma", "agent", { metadata: { pinned: true } })
    ];
    const queue = buildSkillImprovementQueue(dataset, scope);
    // The lone lifecycle-owned candidate has no eligible peer once custody-protected ones are
    // excluded, so nothing is flagged — imported/pinned are never surfaced as near-dupes.
    expect(queue.filter(candidateNearDup)).toHaveLength(0);
  });

  it("does not flag intentional acknowledged forks (duplicateOf set)", () => {
    const dataset = createDemoDataset();
    dataset.skills = [candidate("cand_a", "alpha"), candidate("cand_fork", "beta", "agent", { duplicateOf: "cand_a" })];
    const queue = buildSkillImprovementQueue(dataset, scope);
    expect(queue.some(candidateNearDup)).toBe(false);
  });
});

describe("gardener cross-actor actuation — durable shared-skill recommendation (D5)", () => {
  function crossActorObservations(): HubDataset {
    const dataset = autonomyDataset();
    dataset.skillForgeObservations = [];
    dataset.skillForgeClusters = [];
    dataset.receipts = [];
    const base = {
      workspaceId: "ws_demo" as const,
      projectId: "proj_serai" as const,
      surface: "codex" as const,
      eventName: "Stop" as const,
      task: "shared cross actor deploy verify workflow",
      signalKinds: ["tool-sequence" as const],
      sourceReceiptIds: ["receipt_shared"]
    };
    dataset.skillForgeObservations = [
      { ...createSkillForgeObservation({ ...base, actorId: "agent_codex", sessionId: "session_a", toolName: "pnpm.test" }), id: "obs_x1", workflowFingerprint: "wf_shared", summary: "shared cross actor deploy verify harden pnpm.test", embedding: [1, 0], createdAt: "2026-07-05T00:00:00.000Z" },
      { ...createSkillForgeObservation({ ...base, actorId: "agent_readonly", sessionId: "session_b", toolName: "pnpm.typecheck" }), id: "obs_x2", workflowFingerprint: "wf_shared", summary: "shared cross actor deploy verify harden pnpm.typecheck", embedding: [1, 0], createdAt: "2026-07-05T00:01:00.000Z" },
      { ...createSkillForgeObservation({ ...base, actorId: "agent_readonly", sessionId: "session_b", toolName: "pnpm.build" }), id: "obs_x3", workflowFingerprint: "wf_shared", summary: "shared cross actor deploy verify harden pnpm.build", embedding: [1, 0], createdAt: "2026-07-05T00:02:00.000Z" }
    ];
    return dataset;
  }

  it("emits an idempotent, verdict-null cross-actor recommendation receipt from the apply pass", () => {
    const dataset = crossActorObservations();
    enableAutonomy(dataset, "off");
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: "2026-07-05T05:00:00.000Z" });

    expect(result.crossActorRecommendationCount).toBe(1);
    expect(result.crossActorRecommendations?.[0]?.artifact.sharedPath).toMatch(/^\.agents\/skills\//);
    const receipts = store.snapshot().receipts.filter((receipt) => receipt.toolName === CROSS_ACTOR_RECOMMENDATION_TOOL_NAME);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.riskLevel).toBe("read");
    expect(receipts[0]?.metadata?.verdict).toBeNull();
    expect(receipts[0]?.metadata?.hubGeneratesSkillBody).toBe(false);
    expect(receipts[0]?.metadata?.recommendedAction).toBe("create-cross-actor-skill");
    expect(receipts[0]?.metadata?.actorIds).toBeUndefined();
    expect(receipts[0]?.metadata?.actorCount).toBe(2);
    expect(JSON.stringify(receipts[0])).not.toContain("agent_readonly");
    const emittedCluster = store.snapshot().skillForgeClusters.find((cluster) => cluster.id === result.crossActorRecommendations?.[0]?.clusterId);
    expect(emittedCluster?.metadata?.crossActorRecommendationReceiptId).toBe(receipts[0]?.id);
    expect(result.forgeClusterInboxUpsertCount).toBe(1);
    expect(result.delegation).toBeUndefined();
    expect(store.snapshot().skills).toHaveLength(0);
    expect(store.snapshot().skillImprovements).toEqual([
      expect.objectContaining({
        skillId: undefined,
        clusterId: expect.any(String),
        clusterRevision: 0,
        recommendedAction: "create-cross-actor-skill",
        status: "open",
        sources: [expect.objectContaining({ kind: "forge-cluster" })]
      })
    ]);

    // A second pass over the same cluster must NOT duplicate the recommendation.
    const appendSpy = vi.spyOn(store, "appendSkillImprovement");
    const stringifySpy = vi.spyOn(JSON, "stringify");
    const second = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: "2026-07-05T06:00:00.000Z" });
    expect(second.crossActorRecommendationCount).toBe(0);
    expect(second.forgeClusterInboxUpsertCount).toBe(0);
    expect(appendSpy).not.toHaveBeenCalled();
    expect(stringifySpy.mock.calls.some(([value]) =>
      Boolean(value && typeof value === "object" && "id" in value && String(value.id).startsWith("skill_improve_forge_"))
    )).toBe(false);
    expect(store.snapshot().skillImprovements).toHaveLength(1);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === CROSS_ACTOR_RECOMMENDATION_TOOL_NAME)).toHaveLength(1);
  });

  it("suppresses a repeated recommendation from cluster metadata after the receipt window moves", () => {
    const store = new InMemoryHubStore(crossActorObservations());
    runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: "2026-07-05T05:00:00.000Z" });

    const windowedDataset = structuredClone(store.snapshot());
    windowedDataset.receipts = [];
    const windowedStore = new InMemoryHubStore(windowedDataset);
    const result = runGardenerPassOnStore(windowedStore, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: "2026-07-05T07:00:00.000Z" });

    expect(result.crossActorRecommendationCount).toBe(0);
    expect(windowedStore.snapshot().receipts.filter((receipt) => receipt.toolName === CROSS_ACTOR_RECOMMENDATION_TOOL_NAME)).toHaveLength(0);
  });

  describe("emission marker on the cluster", () => {
    const emitInput = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;
    const crossActorReceipts = (dataset: HubDataset) =>
      dataset.receipts.filter((receipt) => receipt.toolName === CROSS_ACTOR_RECOMMENDATION_TOOL_NAME);

    /** A store that already emitted once: one cross-actor cluster carrying the marker, one receipt. */
    function emittedStore(): InMemoryHubStore {
      const dataset = crossActorObservations();
      enableAutonomy(dataset, "off");
      const store = new InMemoryHubStore(dataset);
      const first = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: "2026-07-05T05:00:00.000Z" });
      // Guard against a vacuous case: the first pass must really have emitted.
      expect(first.crossActorRecommendationCount).toBe(1);
      expect(crossActorReceipts(store.snapshot())).toHaveLength(1);
      return store;
    }

    it("does not emit again once the receipt has left the hydrated window, on a direct emission and on a full pass", () => {
      const source = emittedStore();
      const originalReceiptId = crossActorReceipts(source.snapshot())[0]!.id;
      const windowedDataset = structuredClone(source.snapshot());
      windowedDataset.receipts = [];

      const direct = new InMemoryHubStore(structuredClone(windowedDataset));
      expect(emitCrossActorClusterRecommendationsOnStore(direct, { ...emitInput, now: "2026-07-05T06:00:00.000Z" })).toEqual([]);
      expect(crossActorReceipts(direct.snapshot())).toHaveLength(0);

      const viaPass = new InMemoryHubStore(structuredClone(windowedDataset));
      const result = runGardenerPassOnStore(viaPass, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: "2026-07-05T07:00:00.000Z" });
      expect(result.crossActorRecommendationCount).toBe(0);
      expect(crossActorReceipts(viaPass.snapshot())).toHaveLength(0);
      // Re-aggregation rebuilds the cluster; the marker has to ride along or the next pass re-emits.
      const markers = viaPass.snapshot().skillForgeClusters
        .map((cluster) => cluster.metadata?.crossActorRecommendationReceiptId)
        .filter((value) => value !== undefined);
      expect(markers).toEqual([originalReceiptId]);
    });

    it.each([
      ["blank", "   "],
      ["non-string", 7]
    ])("treats a %s marker as absent and still emits", (_label, marker) => {
      const dataset = structuredClone(emittedStore().snapshot());
      dataset.receipts = [];
      for (const cluster of dataset.skillForgeClusters) {
        cluster.metadata = { ...(cluster.metadata ?? {}), crossActorRecommendationReceiptId: marker as unknown as string };
      }
      const store = new InMemoryHubStore(dataset);
      const emitted = emitCrossActorClusterRecommendationsOnStore(store, { ...emitInput, now: "2026-07-05T06:00:00.000Z" });
      expect(emitted).toHaveLength(1);
      const cluster = store.snapshot().skillForgeClusters.find((item) => item.id === emitted[0]!.clusterId);
      expect(cluster?.metadata?.crossActorRecommendationReceiptId).toBe(emitted[0]!.receiptId);
    });

    it("marks only the emitted in-scope cluster: another workspace's and another project's clusters stay untouched and emit on their own", () => {
      const dataset = crossActorObservations();
      enableAutonomy(dataset, "off");
      const aggregated = emittedStore().snapshot().skillForgeClusters.find((cluster) => cluster.recommendedAction === "create-cross-actor-skill");
      if (!aggregated) throw new Error("fixture produced no cross-actor cluster");
      const { crossActorRecommendationReceiptId: _marker, ...unmarkedMetadata } = aggregated.metadata ?? {};
      const mine = { ...aggregated, metadata: unmarkedMetadata };
      const otherWorkspace = { ...mine, id: "cluster_other_workspace", workspaceId: "ws_other", projectId: "proj_other" };
      const otherProject = { ...mine, id: "cluster_other_project", projectId: "proj_elsewhere" };
      const scoped = structuredClone(dataset);
      scoped.receipts = [];
      scoped.skillForgeClusters = [mine, otherWorkspace, otherProject].map((cluster) => structuredClone(cluster));
      const store = new InMemoryHubStore(scoped);

      const emitted = emitCrossActorClusterRecommendationsOnStore(store, { ...emitInput, now: "2026-07-05T06:00:00.000Z" });

      expect(emitted.map((record) => record.clusterId)).toEqual([mine.id]);
      const after = store.snapshot();
      expect(after.skillForgeClusters.find((cluster) => cluster.id === otherWorkspace.id)).toEqual(otherWorkspace);
      expect(after.skillForgeClusters.find((cluster) => cluster.id === otherProject.id)).toEqual(otherProject);
      expect(after.skillForgeClusters.find((cluster) => cluster.id === mine.id)?.metadata?.crossActorRecommendationReceiptId)
        .toBe(emitted[0]!.receiptId);
      const marked = after.skillForgeClusters.find((cluster) => cluster.id === mine.id)!;
      expect({ workspaceId: marked.workspaceId, projectId: marked.projectId, scope: marked.scope, revision: marked.revision })
        .toEqual({ workspaceId: mine.workspaceId, projectId: mine.projectId, scope: mine.scope, revision: mine.revision });
      expect(crossActorReceipts(after).map((receipt) => receipt.workspaceId)).toEqual(["ws_demo"]);

      // The untouched clusters are still owed their own single recommendation in their own scope.
      const foreign = emitCrossActorClusterRecommendationsOnStore(store, {
        workspaceId: "ws_other", projectId: "proj_other", actorId: "agent_other", now: "2026-07-05T06:30:00.000Z"
      });
      expect(foreign.map((record) => record.clusterId)).toEqual([otherWorkspace.id]);
      expect(store.snapshot().skillForgeClusters.find((cluster) => cluster.id === otherProject.id)).toEqual(otherProject);
      expect(emitCrossActorClusterRecommendationsOnStore(store, {
        workspaceId: "ws_other", projectId: "proj_other", actorId: "agent_other", now: "2026-07-05T06:45:00.000Z"
      })).toEqual([]);
    });

    it("persists the marker through a journal-backed store reopen", () => {
      const directory = mkdtempSync(join(tmpdir(), "serai-cross-actor-marker-"));
      try {
        const filePath = join(directory, "hub.jsonl");
        const seed = structuredClone(emittedStore().snapshot());
        const { crossActorRecommendationReceiptId: _marker, ...unmarkedMetadata } = seed.skillForgeClusters[0]!.metadata ?? {};
        seed.skillForgeClusters[0]!.metadata = unmarkedMetadata;
        seed.receipts = [];
        const store = new JsonlHubStore(structuredClone(seed), filePath);
        const emitted = emitCrossActorClusterRecommendationsOnStore(store, { ...emitInput, now: "2026-07-05T06:00:00.000Z" });
        expect(emitted).toHaveLength(1);

        const reopened = new JsonlHubStore(structuredClone(seed), filePath);
        const cluster = reopened.snapshot().skillForgeClusters.find((item) => item.id === emitted[0]!.clusterId);
        expect(cluster?.metadata?.crossActorRecommendationReceiptId).toBe(emitted[0]!.receiptId);
        expect(emitCrossActorClusterRecommendationsOnStore(reopened, { ...emitInput, now: "2026-07-05T08:00:00.000Z" })).toEqual([]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });

  it("never reopens a dismissed cluster proposal and refuses false resolution without authored skill linkage", () => {
    const dataset = crossActorObservations();
    enableAutonomy(dataset, "off");
    const store = new InMemoryHubStore(dataset);
    runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: "2026-07-05T05:00:00.000Z" });
    const proposal = store.snapshot().skillImprovements[0]!;

    expect(() => resolveSkillImprovementOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      id: proposal.id,
      resolution: "resolved",
      actorId: "agent_codex",
      now: "2026-07-05T05:10:00.000Z"
    })).toThrow("requires an authored or linked skill");

    resolveSkillImprovementOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      id: proposal.id,
      resolution: "dismissed",
      actorId: "agent_codex",
      reason: "Not reusable enough after review.",
      now: "2026-07-05T05:20:00.000Z"
    });
    const second = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: "2026-07-05T06:00:00.000Z" });

    expect(second.forgeClusterInboxUpsertCount).toBe(0);
    expect(store.snapshot().skillImprovements).toEqual([
      expect.objectContaining({
        id: proposal.id,
        status: "dismissed",
        dismissReason: "Not reusable enough after review.",
        verdict: null
      })
    ]);
  });

  it("refreshes an open proposal when the durable cluster evidence changes", () => {
    const dataset = crossActorObservations();
    enableAutonomy(dataset, "off");
    const store = new InMemoryHubStore(dataset);
    runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: "2026-07-05T05:00:00.000Z" });
    const first = store.snapshot().skillImprovements[0]!;
    const firstEvidence = first.sources[0]?.evidence;
    store.snapshot().skillForgeObservations.push({
      ...store.snapshot().skillForgeObservations[0]!,
      id: "obs_x4",
      sessionId: "session_c",
      createdAt: "2026-07-05T05:30:00.000Z"
    });

    const second = runGardenerPassOnStore(store, {
      ...autonomyBaseInput,
      apply: true,
      doctorFindings: [],
      now: "2026-07-05T06:00:00.000Z"
    });
    const refreshed = store.snapshot().skillImprovements[0]!;

    expect(second.forgeClusterInboxUpsertCount).toBe(1);
    expect(store.snapshot().skillImprovements).toHaveLength(1);
    expect(refreshed.id).toBe(first.id);
    expect(refreshed.sources[0]?.evidence).not.toBe(firstEvidence);
    expect(refreshed.sources[0]?.detail).toContain("4 observations across 3 sessions");
    expect(refreshed.updatedAt).toBe("2026-07-05T06:00:00.000Z");
  });

  it("suppresses record-no-skill and below-threshold clusters from the inbox", () => {
    const dataset = crossActorObservations();
    dataset.skillForgeClusters = [
      {
        id: "cluster_low",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        workflowFingerprint: "wf_low",
        observationIds: ["obs_low"],
        observationCount: 1,
        sessionCount: 1,
        actorIds: ["agent_codex"],
        signalKinds: ["tool-sequence"],
        recommendedAction: "create-umbrella-skill",
        confidence: 0.2,
        createdAt: now,
        updatedAt: now
      },
      {
        id: "cluster_no_skill",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        workflowFingerprint: "wf_no_skill",
        observationIds: ["obs_1", "obs_2", "obs_3"],
        observationCount: 3,
        sessionCount: 2,
        actorIds: ["agent_codex"],
        signalKinds: ["tool-sequence"],
        recommendedAction: "record-no-skill",
        confidence: 0.9,
        createdAt: now,
        updatedAt: now
      }
    ];

    expect(buildSkillForgeImprovementQueue(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now
    })).toEqual([]);
  });

  it("preserves a real existing-skill target without changing the cluster-keyed identity", () => {
    const dataset = createDemoDataset();
    const skill = activeSkill(dataset);
    dataset.skillForgeClusters = [{
      id: "cluster_existing_target",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      revision: 2,
      workflowFingerprint: "wf_existing_target",
      observationIds: ["obs_a", "obs_b", "obs_c"],
      observationCount: 3,
      sessionCount: 2,
      actorIds: ["agent_codex"],
      signalKinds: ["tool-sequence"],
      recommendedAction: "update-existing-skill",
      recommendedSkillId: skill.id,
      confidence: 0.94,
      createdAt: now,
      updatedAt: now
    }];

    const queue = buildSkillForgeImprovementQueue(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now
    });

    expect(queue).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^skill_improve_forge_/),
        skillId: skill.id,
        skillName: skill.name,
        clusterId: "cluster_existing_target",
        clusterRevision: 2,
        recommendedAction: "update-existing-skill",
        status: "open"
      })
    ]);
  });

  it("emits nothing in dry-run mode (apply-only receipts)", () => {
    const dataset = crossActorObservations();
    enableAutonomy(dataset, "off");
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: false, doctorFindings: [], now: "2026-07-05T05:00:00.000Z" });

    expect(result.crossActorRecommendationCount).toBe(0);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === CROSS_ACTOR_RECOMMENDATION_TOOL_NAME)).toHaveLength(0);
  });
});

/**
 * FORGE-NOISE-0925 — the scheduled pass that opened 25 inbox rows at 2026-09-25T09:01:37Z.
 *
 * Its observation window was almost entirely hook telemetry. Each telemetry shape crossed the
 * 3-observation / 2-session floor, found no similar skill, and became `create-umbrella-skill` named
 * after its hook summary; the pass then projected the first 25 into the inbox.
 */
describe("gardener Forge inbox over hook telemetry (FORGE-NOISE-0925)", () => {
  const passNow = "2026-09-25T09:01:37.276Z";

  function telemetry(prefix: string, summary: string, vector: number[], signalKinds: Array<"tool-sequence" | "receipt-threshold" | "workflow-correction">, actorIds: string[] = ["agent_codex"]) {
    return ["session_a", "session_b", "session_c"].map((sessionId, index) => ({
      ...createSkillForgeObservation({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: actorIds[index % actorIds.length]!,
        sessionId,
        surface: "claude-code",
        eventName: "PostToolUse",
        summary,
        signalKinds,
        sourceReceiptIds: [`receipt_${prefix}_${index}`]
      }),
      id: `obs_${prefix}_${index}`,
      workflowFingerprint: `wf_${prefix}`,
      embedding: vector,
      createdAt: `2026-09-25T08:0${index}:00.000Z`
    }));
  }

  function liveShapedDataset(): HubDataset {
    const dataset = autonomyDataset();
    enableAutonomy(dataset, "off");
    dataset.skillForgeClusters = [];
    dataset.receipts = [];
    dataset.skillForgeObservations = [
      ...telemetry("bash", "PostToolUse · tool Bash", [0, 1, 0, 0, 0], ["tool-sequence"]),
      ...telemetry("stop", "Stop", [0, 0, 1, 0, 0], ["receipt-threshold"], ["agent_codex", "agent_readonly"]),
      ...telemetry("prompt", "UserPromptSubmit · task <task-notification> <task-id>5eb46cb8bd2e53483</task-id>", [0, 0, 0, 1, 0], ["workflow-correction"]),
      ...telemetry("stoptools", "Stop · session tools Bash, Edit, Read", [0, 0, 0, 0, 1], ["receipt-threshold"]),
      ...telemetry("release", "serai release deploy", [1, 0, 0, 0, 0], ["tool-sequence"])
    ];
    return dataset;
  }

  it("opens an inbox row only for the legitimately named cluster", () => {
    const store = new InMemoryHubStore(liveShapedDataset());

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now: passNow });

    const rows = store.snapshot().skillImprovements.filter((row) => row.clusterId);
    expect(result.forgeClusterInboxUpsertCount).toBe(1);
    expect(rows.map((row) => row.skillName)).toEqual(["serai-release-deploy"]);
    expect(rows[0]?.recommendedAction).toBe("create-umbrella-skill");
    // The telemetry is still aggregated and stored as evidence, with the no-skill verdict.
    const clusters = store.snapshot().skillForgeClusters;
    expect(clusters).toHaveLength(5);
    expect(clusters.filter((cluster) => cluster.recommendedAction === "record-no-skill")).toHaveLength(4);
    // The cross-actor `Stop` cluster mints no `.agents/skills/stop` shared-skill receipt.
    expect(result.crossActorRecommendationCount).toBe(0);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === CROSS_ACTOR_RECOMMENDATION_TOOL_NAME)).toEqual([]);
  });

  it("previews the same single row in a dry run", () => {
    const store = new InMemoryHubStore(liveShapedDataset());

    const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: false, doctorFindings: [], now: passNow });

    expect(result.forgeClusterInboxUpserts?.map((row) => row.skillName)).toEqual(["serai-release-deploy"]);
  });

  // Defense in depth: clusters persisted before the aggregation fix (or written by an older runtime)
  // still carry `create-umbrella-skill` and a hook-summary name. The projection refuses the name.
  function persistedCluster(id: string, overrides: Partial<HubDataset["skillForgeClusters"][number]> = {}): HubDataset["skillForgeClusters"][number] {
    return {
      id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      workflowFingerprint: `wf_${id}`,
      observationIds: [`${id}_1`, `${id}_2`, `${id}_3`],
      observationCount: 282,
      sessionCount: 45,
      actorIds: ["agent_codex"],
      signalKinds: ["tool-sequence"],
      recommendedAction: "create-umbrella-skill",
      confidence: 0.98,
      createdAt: passNow,
      updatedAt: passNow,
      ...overrides
    };
  }

  it.each([
    "posttooluse-tool-bash",
    "stop",
    "precompact",
    "stop-session-tools-bash-edit-read",
    "userpromptsubmit-task-continue",
    "userpromptsubmit-task-task-notification-task-id-5eb46cb8bd2e53483-task-i",
    "userpromptsubmit-task-you-are-a-review-agent-the-full-instructions-follo"
  ])("never projects a persisted create-umbrella-skill cluster named %s", (candidateSlug) => {
    const dataset = autonomyDataset();
    dataset.skillForgeClusters = [persistedCluster("cluster_noise", { metadata: { candidateSlug } })];

    expect(buildSkillForgeImprovementQueue(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", now: passNow })).toEqual([]);
  });

  it("judges an explicit candidateName and a cross-actor proposal by the same rule", () => {
    const dataset = autonomyDataset();
    dataset.skillForgeClusters = [
      persistedCluster("cluster_named", { metadata: { candidateName: "PostToolUse · tool Bash", candidateSlug: "serai-release-deploy" } }),
      persistedCluster("cluster_shared", {
        recommendedAction: "create-cross-actor-skill",
        actorIds: ["agent_codex", "agent_readonly"],
        metadata: { candidateSlug: "stop" }
      })
    ];

    expect(buildSkillForgeImprovementQueue(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", now: passNow })).toEqual([]);
  });

  it("still projects legitimate names beside the refused ones", () => {
    const dataset = autonomyDataset();
    dataset.skillForgeClusters = [
      persistedCluster("cluster_noise", { metadata: { candidateSlug: "posttooluse-tool-bash" } }),
      persistedCluster("cluster_release", { observationCount: 3, sessionCount: 2, metadata: { candidateSlug: "serai-release-deploy" } }),
      persistedCluster("cluster_migration", { observationCount: 4, sessionCount: 3, metadata: { candidateSlug: "supabase-migration-review" } })
    ];

    const queue = buildSkillForgeImprovementQueue(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", now: passNow });

    expect(queue.map((row) => row.skillName).sort()).toEqual(["serai-release-deploy", "supabase-migration-review"]);
  });

  it.each([
    {
      label: "became record-no-skill",
      cluster: persistedCluster("cluster_invalid_action", {
        recommendedAction: "record-no-skill",
        metadata: { candidateSlug: "serai-release-deploy" }
      }),
      reason: "Forge cluster now recommends record-no-skill."
    },
    {
      label: "had its proposal name refused",
      cluster: persistedCluster("cluster_invalid_name", {
        metadata: { candidateSlug: "posttooluse-tool-bash" }
      }),
      reason: "Forge cluster proposal name was refused as hook telemetry, prompt text, a tool name, or an identifier."
    }
  ])("auto-dismisses an open Forge row whose cluster $label and receipts the reason", ({ cluster, reason }) => {
    const dataset = autonomyDataset();
    enableAutonomy(dataset, "off");
    dataset.skillForgeObservations = [];
    const formerlyValid = {
      ...cluster,
      recommendedAction: "create-umbrella-skill" as const,
      metadata: { candidateSlug: "serai-release-deploy" }
    };
    dataset.skillForgeClusters = [cluster];
    dataset.skillImprovements = buildSkillForgeImprovementQueue({
      ...dataset,
      skillForgeClusters: [formerlyValid]
    }, { workspaceId: "ws_demo", projectId: "proj_serai", now: "2026-09-25T08:00:00.000Z" });
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, {
      ...autonomyBaseInput,
      apply: true,
      doctorFindings: [],
      now: passNow
    });

    expect(result.autoDismissedForgeImprovementCount).toBe(1);
    const [dismissed] = store.snapshot().skillImprovements.filter((row) => row.clusterId === cluster.id);
    expect(dismissed).toMatchObject({ status: "dismissed", dismissReason: reason, dismissedAt: passNow });
    const receipt = store.snapshot().receipts.find((item) => item.id === dismissed?.decisionReceiptId);
    expect(receipt).toMatchObject({
      toolName: "hub_skill_improvement_auto_dismiss",
      status: "executed",
      metadata: { improvementId: dismissed?.id, clusterId: cluster.id, reason }
    });
  });

  describe("auto-dismissal boundaries (maintainer follow-up to FORGE-NOISE-0925-FU3)", () => {
    const AUTO_DISMISS_TOOL = "hub_skill_improvement_auto_dismiss";
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    type Cluster = HubDataset["skillForgeClusters"][number];
    const noSkill = (id: string, overrides: Partial<Cluster> = {}) => persistedCluster(id, {
      recommendedAction: "record-no-skill",
      metadata: { candidateSlug: "serai-release-deploy" },
      ...overrides
    });

    /** Open inbox rows as they were projected while every cluster was still a valid proposal. */
    function openRowsFor(dataset: HubDataset, clusters: Cluster[]): SkillImprovementRecommendation[] {
      return buildSkillForgeImprovementQueue({
        ...dataset,
        skillForgeClusters: clusters.map((cluster) => ({
          ...cluster,
          recommendedAction: "create-umbrella-skill" as const,
          recommendedSkillId: undefined,
          metadata: { candidateSlug: "serai-release-deploy" }
        }))
      }, { ...scope, now: "2026-09-25T08:00:00.000Z" });
    }

    function gardenerStore(clusters: Cluster[], settings: Record<string, unknown> = {}): InMemoryHubStore {
      const dataset = autonomyDataset();
      enableAutonomy(dataset, "off");
      const workspace = dataset.workspaces.find((item) => item.id === "ws_demo")!;
      workspace.settings = { ...workspace.settings, gardener: { ...(workspace.settings!.gardener as object), ...settings } };
      dataset.skillForgeObservations = [];
      dataset.skillForgeClusters = clusters;
      dataset.skillImprovements = openRowsFor(dataset, clusters);
      return new InMemoryHubStore(dataset);
    }

    const applyPass = (store: InMemoryHubStore, now = passNow) =>
      runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: true, doctorFindings: [], now });
    const autoDismissReceipts = (store: InMemoryHubStore) =>
      store.snapshot().receipts.filter((receipt) => receipt.toolName === AUTO_DISMISS_TOOL);
    const rowFor = (store: InMemoryHubStore, clusterId: string) =>
      store.snapshot().skillImprovements.find((row) => row.clusterId === clusterId)!;

    it("is idempotent: a second pass writes no second receipt and reports zero", () => {
      const store = gardenerStore([noSkill("cluster_once")]);

      expect(applyPass(store).autoDismissedForgeImprovementCount).toBe(1);
      const second = applyPass(store, "2026-09-25T10:00:00.000Z");

      expect(second.autoDismissedForgeImprovementCount).toBe(0);
      expect(autoDismissReceipts(store)).toHaveLength(1);
      expect(rowFor(store, "cluster_once")).toMatchObject({ status: "dismissed", dismissedAt: passNow });
    });

    it("writes nothing on a dry run and keeps the dry-run report shape", () => {
      const store = gardenerStore([noSkill("cluster_dry")]);

      const result = runGardenerPassOnStore(store, { ...autonomyBaseInput, apply: false, doctorFindings: [], now: passNow });

      expect(Object.hasOwn(result, "autoDismissedForgeImprovementCount")).toBe(false);
      expect(rowFor(store, "cluster_dry").status).toBe("open");
      expect(autoDismissReceipts(store)).toEqual([]);
    });

    it("writes nothing when the gardener is disabled", () => {
      const store = gardenerStore([noSkill("cluster_disabled")], { enabled: false });

      const result = applyPass(store);

      expect(Object.hasOwn(result, "autoDismissedForgeImprovementCount")).toBe(false);
      expect(rowFor(store, "cluster_disabled").status).toBe("open");
      expect(store.snapshot().receipts.filter((receipt) => receipt.toolName === AUTO_DISMISS_TOOL)).toEqual([]);
    });

    it("leaves every row it has no business closing exactly as it was", () => {
      const skill = activeSkill(createDemoDataset());
      const clusters = [
        noSkill("cluster_in_progress"),
        noSkill("cluster_resolved"),
        noSkill("cluster_operator_dismissed"),
        noSkill("cluster_other_project", { projectId: "proj_other" }),
        noSkill("cluster_other_workspace", { workspaceId: "ws_other" }),
        // Still a valid proposal.
        persistedCluster("cluster_valid", { metadata: { candidateSlug: "serai-release-deploy" } }),
        // Targets a real skill: its name is the skill's, never judged by the telemetry slug.
        persistedCluster("cluster_targets_skill", {
          recommendedAction: "update-existing-skill",
          recommendedSkillId: skill.id,
          metadata: { candidateSlug: "posttooluse-tool-bash" }
        }),
        // Names a target this snapshot does not hold: a missing target is not a refused name.
        persistedCluster("cluster_target_absent", {
          recommendedAction: "update-existing-skill",
          recommendedSkillId: "skill_not_in_this_snapshot",
          metadata: { candidateSlug: "posttooluse-tool-bash" }
        })
      ];
      const store = gardenerStore(clusters.map((cluster) => ({ ...cluster, workspaceId: "ws_demo", projectId: "proj_serai" })));
      const seeded = store.snapshot();
      seeded.skills.push(skill);
      const statusByCluster: Record<string, SkillImprovementRecommendation["status"]> = {
        cluster_in_progress: "in-progress",
        cluster_resolved: "resolved",
        cluster_operator_dismissed: "dismissed"
      };
      seeded.skillImprovements = seeded.skillImprovements.map((row) => {
        const cluster = clusters.find((item) => item.id === row.clusterId)!;
        return {
          ...row,
          workspaceId: cluster.workspaceId,
          projectId: cluster.projectId,
          status: statusByCluster[cluster.id] ?? "open",
          ...(cluster.id === "cluster_operator_dismissed" ? { dismissReason: "not worth a skill", resolvedBy: "agent_codex" } : {})
        };
      });
      seeded.skillForgeClusters = clusters;
      // An open row whose cluster is gone from the store entirely.
      seeded.skillImprovements.push({ ...seeded.skillImprovements[0]!, id: "skill_improve_forge_orphan", clusterId: "cluster_gone", status: "open" });
      const scoped = new InMemoryHubStore(seeded);
      const forgeRows = () => JSON.stringify(scoped.snapshot().skillImprovements.filter((row) => row.clusterId));
      const before = forgeRows();
      expect(JSON.parse(before)).toHaveLength(clusters.length + 1);

      const result = applyPass(scoped);

      expect(result.autoDismissedForgeImprovementCount).toBe(0);
      expect(autoDismissReceipts(scoped)).toEqual([]);
      expect(forgeRows()).toBe(before);
    });

    it("names a missing proposal name as missing, not as refused", () => {
      const store = gardenerStore([persistedCluster("cluster_nameless", { metadata: {} })]);

      expect(applyPass(store).autoDismissedForgeImprovementCount).toBe(1);

      const reason = "Forge cluster no longer carries a proposal name or a target skill.";
      expect(rowFor(store, "cluster_nameless")).toMatchObject({ status: "dismissed", dismissReason: reason });
      expect(autoDismissReceipts(store)[0]!.metadata).toMatchObject({ cause: "proposal-name-missing", reason });
    });

    it("closes at most maxRecommendationsPerPass rows per pass, in row-id order, and drains the rest later", () => {
      const store = gardenerStore(
        [noSkill("cluster_cap_a"), noSkill("cluster_cap_b"), noSkill("cluster_cap_c")],
        { maxRecommendationsPerPass: 2 }
      );
      const idsInOrder = store.snapshot().skillImprovements.map((row) => row.id).sort((left, right) => left.localeCompare(right));

      const first = applyPass(store);
      const dismissedAfterFirst = store.snapshot().skillImprovements.filter((row) => row.status === "dismissed").map((row) => row.id).sort();
      const second = applyPass(store, "2026-09-25T10:00:00.000Z");

      expect(first.autoDismissedForgeImprovementCount).toBe(2);
      expect(dismissedAfterFirst).toEqual(idsInOrder.slice(0, 2));
      expect(first.receipt!.metadata).toMatchObject({
        autoDismissedForgeImprovementCount: 2,
        autoDismissedForgeImprovementIds: idsInOrder.slice(0, 2)
      });
      expect(second.autoDismissedForgeImprovementCount).toBe(1);
      expect(store.snapshot().skillImprovements.every((row) => row.status === "dismissed")).toBe(true);
      expect(autoDismissReceipts(store)).toHaveLength(3);
    });

    it("reports a count and never the dismissed rows, which the viewer projection would pass through raw", () => {
      const store = gardenerStore([noSkill("cluster_report")]);

      const result = applyPass(store);

      expect(result.autoDismissedForgeImprovementCount).toBe(1);
      expect(Object.hasOwn(result, "autoDismissedForgeImprovements")).toBe(false);
      expect(JSON.stringify(result)).not.toContain(rowFor(store, "cluster_report").sources[0]!.evidence!);
    });

    it("reopens its own dismissal once the cluster is a valid proposal again", () => {
      const store = gardenerStore([noSkill("cluster_flips")]);
      applyPass(store);
      expect(rowFor(store, "cluster_flips")).toMatchObject({
        status: "dismissed",
        metadata: { forgeAutoDismiss: { cause: "record-no-skill", at: passNow } }
      });
      // While the cluster is still invalid the dismissed row is not projected.
      expect(buildSkillForgeImprovementQueue(store.snapshot(), { ...scope, now: passNow })).toEqual([]);

      store.appendSkillForgeCluster(persistedCluster("cluster_flips", { metadata: { candidateSlug: "serai-release-deploy" } }));
      const later = "2026-09-26T09:00:00.000Z";
      const [reopened] = buildSkillForgeImprovementQueue(store.snapshot(), { ...scope, now: later });

      expect(reopened).toMatchObject({ clusterId: "cluster_flips", status: "open", skillName: "serai-release-deploy", updatedAt: later });
      expect(reopened!.dismissReason).toBeUndefined();
      expect(reopened!.dismissedAt).toBeUndefined();
      expect(reopened!.resolvedBy).toBeUndefined();
      expect(reopened!.decisionReceiptId).toBeUndefined();
      expect((reopened as { metadata?: Record<string, unknown> }).metadata).toEqual({});
    });

    it("reopens its own dismissal through a later full aggregation pass", () => {
      const dataset = autonomyDataset();
      enableAutonomy(dataset, "off");
      dataset.skillForgeClusters = [];
      dataset.skillForgeObservations = telemetry(
        "reopen",
        "serai release deploy",
        [1, 0, 0, 0, 0],
        ["tool-sequence"]
      );
      const store = new InMemoryHubStore(dataset);

      const opening = applyPass(store, "2026-09-25T07:00:00.000Z");
      const [opened] = store.snapshot().skillImprovements.filter((row) => row.clusterId);
      expect(opening.forgeClusterInboxUpsertCount).toBe(1);
      expect(opened).toMatchObject({ status: "open", skillName: "serai-release-deploy" });

      for (const observation of store.snapshot().skillForgeObservations) {
        observation.summary = "PostToolUse · tool Bash";
      }
      const dismissal = applyPass(store, passNow);
      expect(dismissal.autoDismissedForgeImprovementCount).toBe(1);
      expect(rowFor(store, opened!.clusterId!)).toMatchObject({
        id: opened!.id,
        status: "dismissed",
        metadata: { forgeAutoDismiss: { cause: "record-no-skill", at: passNow } }
      });

      for (const observation of store.snapshot().skillForgeObservations) {
        observation.summary = "serai release deploy";
      }
      const later = "2026-09-26T09:00:00.000Z";
      const reopening = applyPass(store, later);
      const reopened = rowFor(store, opened!.clusterId!);

      expect(reopening.forgeClusterInboxUpsertCount).toBe(1);
      expect(reopening.autoDismissedForgeImprovementCount).toBe(0);
      expect(reopened).toMatchObject({
        id: opened!.id,
        status: "open",
        skillName: "serai-release-deploy",
        updatedAt: later
      });
      expect(reopened.dismissReason).toBeUndefined();
      expect(reopened.dismissedAt).toBeUndefined();
      expect(reopened.resolvedBy).toBeUndefined();
      expect(reopened.decisionReceiptId).toBeUndefined();
      expect((reopened as { metadata?: Record<string, unknown> }).metadata).toEqual({});
    });

    it("keeps a dismissal an agent or operator made durable when the cluster is valid", () => {
      const store = gardenerStore([persistedCluster("cluster_decided", { metadata: { candidateSlug: "serai-release-deploy" } })]);
      resolveSkillImprovementOnStore(store, {
        ...scope,
        id: rowFor(store, "cluster_decided").id,
        actorId: "agent_codex",
        resolution: "dismissed",
        reason: "Forge cluster now recommends record-no-skill.",
        now: passNow
      });

      // Same words as the gardener's own reason: the marker decides, never the text.
      expect(buildSkillForgeImprovementQueue(store.snapshot(), { ...scope, now: "2026-09-26T09:00:00.000Z" })).toEqual([]);
      expect(applyPass(store, "2026-09-26T09:00:00.000Z").autoDismissedForgeImprovementCount).toBe(0);
      expect(rowFor(store, "cluster_decided").status).toBe("dismissed");
    });
  });

  it("names an update proposal after its real target skill, whatever slug the telemetry left behind", () => {
    const dataset = createDemoDataset();
    const skill = activeSkill(dataset);
    dataset.skillForgeClusters = [persistedCluster("cluster_update", {
      recommendedAction: "update-existing-skill",
      recommendedSkillId: skill.id,
      metadata: { candidateSlug: "posttooluse-tool-bash" }
    })];

    const queue = buildSkillForgeImprovementQueue(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", now: passNow });

    expect(queue).toEqual([expect.objectContaining({ skillId: skill.id, skillName: skill.name, recommendedAction: "update-existing-skill" })]);
  });

  // Review F1: the guard is for names the Forge would MINT, never a real skill's own name.
  it.each(["precompact-handoff", "secp256k1-signing", "SessionStart hook latency"])(
    "projects an update proposal for the existing skill %s even though its real name has a noise shape",
    (name) => {
      const dataset = createDemoDataset();
      const skill = activeSkill(dataset);
      skill.name = name;
      dataset.skillForgeClusters = [persistedCluster("cluster_update_real", {
        observationCount: 12,
        sessionCount: 5,
        recommendedAction: "update-existing-skill",
        recommendedSkillId: skill.id,
        metadata: { candidateSlug: "posttooluse-tool-bash" }
      })];

      const queue = buildSkillForgeImprovementQueue(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", now: passNow });

      expect(queue).toEqual([expect.objectContaining({ skillId: skill.id, skillName: name, recommendedAction: "update-existing-skill" })]);
    }
  );

  // Review F3: a nameless cluster used to project as `Discovered workflow <fingerprint[0..12]>`, and
  // the name heuristic refused that only when the hex prefix happened to look like an identifier
  // (~1 in 3,500 does not: `fbbaecec6528`, `ecdaecedbd12`, `6103eaafbedc`). It is now refused by
  // construction: without a resolved target or a proposal name there is nothing to project.
  it("never projects a nameless new-skill cluster, whatever its fingerprint", () => {
    const dataset = autonomyDataset();
    const letterLed = ["fbbaecec6528", "ecdaecedbd12", "6103eaafbedc", "bbafbbed0727"];
    const fingerprints = [
      ...letterLed.map((prefix) => `${prefix}${"0".repeat(52)}`),
      ...Array.from({ length: 2_000 }, (_, index) => sha256(`wf_nameless_${index}`))
    ];
    dataset.skillForgeClusters = fingerprints.flatMap((workflowFingerprint, index) => [
      persistedCluster(`cluster_nameless_${index}`, { workflowFingerprint }),
      persistedCluster(`cluster_nameless_shared_${index}`, {
        workflowFingerprint,
        recommendedAction: "create-cross-actor-skill",
        actorIds: ["agent_codex", "agent_readonly"]
      })
    ]);

    expect(buildSkillForgeImprovementQueue(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", now: passNow })).toEqual([]);
  });

  describe("unchanged-row marker (maintainer follow-up to the serialization-free skip)", () => {
    type Row = SkillImprovementRecommendation;
    type Cluster = HubDataset["skillForgeClusters"][number];
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
    const storedAt = "2026-09-25T08:00:00.000Z";
    const baseCluster = (): Cluster => persistedCluster("cluster_marker", { revision: 3, metadata: { candidateSlug: "serai-release-deploy" } });

    function project(cluster: Cluster, stored: Row[]): Row[] {
      const dataset = autonomyDataset();
      dataset.skillForgeObservations = [];
      dataset.skillForgeClusters = [cluster];
      dataset.skillImprovements = stored;
      return buildSkillForgeImprovementQueue(dataset, { ...scope, now: passNow });
    }

    function storedRow(): Row {
      const dataset = autonomyDataset();
      dataset.skillForgeObservations = [];
      dataset.skillForgeClusters = [baseCluster()];
      dataset.skillImprovements = [];
      return buildSkillForgeImprovementQueue(dataset, { ...scope, now: storedAt })[0]!;
    }

    const verification = { checkedAt: storedAt, result: "passed" as const, detail: "left behind by an older writer" };
    const variants: Array<{ label: string; changed: boolean; cluster?: (cluster: Cluster) => Cluster; stored?: (row: Row) => Row }> = [
      { label: "nothing changed", changed: false },
      { label: "the cluster revision moved", changed: true, cluster: (cluster) => ({ ...cluster, revision: 4 }) },
      { label: "the cluster evidence moved under the same revision", changed: true, cluster: (cluster) => ({ ...cluster, observationIds: [...cluster.observationIds, "cluster_marker_4"] }) },
      { label: "the cluster was renamed", changed: true, cluster: (cluster) => ({ ...cluster, metadata: { candidateSlug: "supabase-migration-review" } }) },
      { label: "the stored action differs", changed: true, stored: (row) => ({ ...row, recommendedAction: "patch-existing-skill" as Row["recommendedAction"] }) },
      { label: "the stored row carries a second source", changed: true, stored: (row) => ({ ...row, sources: [...row.sources, { kind: row.sources[0]!.kind, detail: "extra" }] }) },
      { label: "the stored source carries a verification", changed: true, stored: (row) => ({ ...row, sources: [{ ...row.sources[0]!, verification }] }) }
    ];

    it.each(variants)("returns the stored object exactly when the serialized row would have matched: $label", ({ changed, cluster, stored }) => {
      const currentCluster = cluster ? cluster(baseCluster()) : baseCluster();
      const existing = stored ? stored(storedRow()) : storedRow();
      const [fresh] = project(currentCluster, []);
      // The comparison the identity marker replaced: the row rebuilt over the stored one, serialized.
      const legacyRebuilt: Row = {
        ...existing,
        skillId: currentCluster.recommendedSkillId,
        clusterId: currentCluster.id,
        clusterRevision: currentCluster.revision ?? 0,
        recommendedAction: fresh!.recommendedAction,
        skillName: fresh!.skillName,
        sources: fresh!.sources
      };
      const legacyUnchanged = JSON.stringify(legacyRebuilt) === JSON.stringify(existing);

      const queue = project(currentCluster, [existing]);

      expect(queue).toHaveLength(1);
      expect(legacyUnchanged).toBe(!changed);
      expect(queue[0] === existing).toBe(legacyUnchanged);
      if (changed) {
        expect(JSON.stringify(queue[0])).not.toBe(JSON.stringify(existing));
        expect(queue[0]).toMatchObject({ id: existing.id, createdAt: storedAt, status: "open", sources: fresh!.sources });
      }
    });

    it("rewrites a stored source's verification away under the stored updatedAt, as the serialized skip did", () => {
      const row = storedRow();
      const existing: Row = { ...row, sources: [{ ...row.sources[0]!, verification }] };

      const [rewritten] = project(baseCluster(), [existing]);

      expect(rewritten).not.toBe(existing);
      expect(rewritten!.sources).toEqual(row.sources);
      expect(rewritten!.sources[0]).not.toHaveProperty("verification");
      expect(rewritten!.updatedAt).toBe(storedAt);
      expect(existing.sources[0]!.verification).toEqual(verification);
      // Once rewritten the row is canonical again and the next pass skips it by identity.
      expect(project(baseCluster(), [rewritten!])[0]).toBe(rewritten);
    });

    it("stamps the pass time on a changed row and leaves the stored object untouched", () => {
      const existing = storedRow();
      const before = JSON.stringify(existing);

      const [rewritten] = project({ ...baseCluster(), revision: 4 }, [existing]);

      expect(rewritten).toMatchObject({ clusterRevision: 4, updatedAt: passNow, createdAt: storedAt });
      expect(JSON.stringify(existing)).toBe(before);
    });
  });

});

describe("gardener repair capture policy", () => {
  it("hands every repair delegation the do-not-capture rules before the recommendation payload", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const skill = createSkillCandidate({
      id: "skill_gardener_capture_policy",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Capture Policy Fixture",
      description: "fixture",
      triggerReason: "capture policy fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# Capture Policy Fixture\n\nSafe procedure.",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(skill);
    const store = new InMemoryHubStore(dataset);

    const applied = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: "docs/gone.md", evidence: "docs/gone.md" }],
      curationPlans: [],
      now: "2026-09-22T12:00:00.000Z"
    });

    expect(applied.delegation).toBeDefined();
    const instructions = applied.delegation!.delegation.instructions;
    expect(GARDENER_REPAIR_CAPTURE_POLICY.length).toBeGreaterThanOrEqual(5);
    for (const rule of GARDENER_REPAIR_CAPTURE_POLICY) {
      expect(instructions).toContain(rule);
    }
    const lines = instructions.split("\n");
    const firstRule = lines.indexOf(GARDENER_REPAIR_CAPTURE_POLICY[0] ?? "");
    const payloadLine = lines.findIndex((line) => line.startsWith("["));
    expect(firstRule).toBeGreaterThan(0);
    expect(payloadLine).toBeGreaterThan(firstRule);
    // The payload the policy precedes carries this fixture's row, so the ordering above is
    // measured against the real recommendation list, not an unrelated line.
    expect(lines[payloadLine]).toContain(skill.id);
    expect(instructions).toMatch(/Never write secrets, tokens, credentials/);
  });

  const policyText = GARDENER_REPAIR_CAPTURE_POLICY.join("\n");

  it("gives an environment-only row the gardener's real exits, not a waiting state it does not have", () => {
    // SkillImprovementRecommendationStatus has no pending state, and an untouched row is not an exit.
    expect(policyText).not.toMatch(/\bpending\b/i);
    expect(policyText).not.toMatch(/stops on its own/i);
    expect(policyText).toMatch(/do not leave the row untouched/);
    expect(policyText).toMatch(/re-delegated as a stalled delegation after the stale window/);
    // Lifetime misled/stale counters only increase, so a low-effectiveness signal never clears by itself.
    expect(policyText).toMatch(/misled\/stale outcome signal never clears on its own/);
    // The one non-edit exit, named with the tool and argument the lane must use.
    expect(policyText).toMatch(/Dismiss it with hub_resolve_skill_improvement \(resolution dismissed, the environment cause as the reason\)/);
    expect(policyText).toMatch(/only when the skill text is still correct/);
  });

  it("states what a dismissal covers and what reopens it, not a permanence the gardener no longer has", () => {
    // PRLAND-0923-F3: a dismissal used to be permanent for the whole skill; rule 6 said so. The
    // mechanics now reopen on an uncovered finding and on expiry, and the rule must say that.
    expect(policyText).not.toMatch(/permanent/i);
    expect(policyText).not.toMatch(/never re-queues/i);
    expect(policyText).toMatch(/a dismissal covers only the findings the row carries when you dismiss it/);
    expect(policyText).toMatch(/reopens the row for a later finding it did not cover \(always for a new safety-rescan or doctor finding\)/);
    expect(policyText).toMatch(/re-queues it once the dismissal expires if its signals still fire/);
  });

  it("treats every doctor finding kind as a skill-text defect, not an environment condition", () => {
    // Record<> keeps this list exhaustive: a new doctor kind fails typecheck until it is added here,
    // and then fails this test until the policy names it.
    const doctorKinds = Object.keys({
      "missing-path": true,
      "dead-command": true,
      "missing-tool": true
    } satisfies Record<SkillStalenessFindingKind, true>);
    const doctorRule = GARDENER_REPAIR_CAPTURE_POLICY.find((rule) => rule.includes("skill doctor finding"));
    expect(doctorRule).toBeDefined();
    for (const kind of doctorKinds) expect(doctorRule).toContain(kind);
    expect(doctorRule).toMatch(/treated as a defect in the skill text, not as an environment condition/);
    expect(doctorRule).toMatch(/repair the reference instead of dismissing the row/);
  });

  it("lets a skill name an environment variable and its config step while forbidding its value", () => {
    const secretsRule = GARDENER_REPAIR_CAPTURE_POLICY.find((rule) => rule.startsWith("Never write secrets"));
    expect(secretsRule).toBeDefined();
    expect(secretsRule).toMatch(/environment variable values, even redacted/);
    expect(secretsRule).toMatch(/naming the variable and the config step that sets it is fine/);
  });

  // Couples the policy's coverage claim to the gardener (PRLAND-0923-F3): a different, real finding
  // after the dismissal reopens the row. If that ever stops, this fails and rule 6 must change.
  it("matches the gardener: a dismissed row is re-queued when a different finding fires later", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const skill = createSkillCandidate({
      id: "skill_gardener_capture_policy_dismissed",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Capture Policy Dismissed Fixture",
      description: "fixture",
      triggerReason: "capture policy dismissal fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# Capture Policy Dismissed Fixture\n\nSafe procedure.",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(skill);
    const store = new InMemoryHubStore(dataset);
    const passInput = { ...autonomyBaseInput, apply: true, curationPlans: [] };

    const first = runGardenerPassOnStore(store, {
      ...passInput,
      doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: "docs/gone.md", evidence: "docs/gone.md" }],
      idempotencyKey: "capture-policy-dismissed-one",
      now: "2026-09-22T12:00:00.000Z"
    });
    const row = first.recommendations.find((item) => item.skillId === skill.id);
    expect(row?.status).toBe("in-progress");
    resolveSkillImprovementOnStore(store, {
      id: row!.id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resolution: "dismissed",
      reason: "environment-only: corepack ENOENT on one machine",
      now: "2026-09-22T13:00:00.000Z"
    });

    // Past the stale window, with a different, real skill-text finding for the same skill.
    const later = runGardenerPassOnStore(store, {
      ...passInput,
      doctorFindings: [{ skillId: skill.id, kind: "dead-command", detail: "hub removed-verb", evidence: "hub removed-verb" }],
      idempotencyKey: "capture-policy-dismissed-two",
      now: "2026-09-25T12:00:00.000Z"
    });

    expect(later.reopenedDismissedCount).toBe(1);
    const reopened = later.recommendations.find((item) => item.skillId === skill.id);
    expect(reopened?.status).toBe("in-progress");
    expect(reopened?.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "staleness", detail: "dead-command: hub removed-verb" }),
      expect.objectContaining({
        kind: "curation",
        detail: "reopened-dismissal: a finding the dismissal did not cover fired after it (dismissed as: environment-only: corepack ENOENT on one machine)",
        evidence: "dismissedAt=2026-09-22T13:00:00.000Z"
      })
    ]));
    expect(later.delegation?.delegation.instructions ?? "").toContain(skill.id);
    const stored = store.snapshot().skillImprovements.find((item) => item.id === row!.id);
    expect(stored).toMatchObject({ status: "in-progress", inProgressAt: "2026-09-25T12:00:00.000Z" });
    expect(stored?.dismissReason).toBeUndefined();
    expect(stored?.dismissedAt).toBeUndefined();
  });

  it("never tells the delegate an unresolved row may be left pending", () => {
    // Rule 6 says an untouched row is not an exit; the trailing resolve instruction must not undo
    // that by inviting the delegate to leave a low-effectiveness row alone. "Pending" is only ever
    // the verification state of a row that was RESOLVED with a contribution.
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());
    const applied = runGardenerPassOnStore(store, {
      ...autonomyBaseInput,
      apply: true,
      doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: "docs/pending.md", evidence: "docs/pending.md" }],
      curationPlans: [],
      now: "2026-09-22T12:00:00.000Z"
    });
    expect(applied.delegation).toBeDefined();
    const instructions = applied.delegation!.delegation.instructions;
    expect(instructions).not.toMatch(/may stay pending/);
    expect(instructions).toMatch(/a resolved low-effectiveness row stays in a pending outcome window until a later gardener pass confirms or reopens it/);
  });

  it("re-queues a delegated row left in progress without a contribution even after its signal stopped", () => {
    // Pins the mechanic the environment rule describes: leaving a row in progress is not a
    // terminal outcome. Past the stale window the row reopens as a stalled delegation and is
    // delegated again, whether or not the opening signal still fires.
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const store = new InMemoryHubStore(dataset);
    const skill = activeSkill(store.snapshot());
    const first = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: "docs/env-only.md", evidence: "docs/env-only.md" }],
      curationPlans: [],
      idempotencyKey: "capture-policy-env-one",
      now: "2026-06-10T05:00:00.000Z"
    });
    expect(first.recommendations).toEqual([expect.objectContaining({ skillId: skill.id, status: "in-progress" })]);

    const second = runGardenerPassOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      apply: true,
      doctorFindings: [],
      curationPlans: [],
      idempotencyKey: "capture-policy-env-two",
      now: "2026-06-12T06:00:00.000Z"
    });

    expect(second.reactivatedRecommendationCount).toBe(1);
    expect(second.recommendations).toEqual([expect.objectContaining({ skillId: skill.id, status: "in-progress" })]);
    expect(second.recommendations[0]?.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "curation", detail: "stalled-delegation: in-progress exceeded 48h without linked contribution" })
    ]));
    expect(second.delegation?.task.kind).toBe("delegation");
  });
});

describe("dismissal coverage and expiry (PRLAND-0923-F3)", () => {
  const dismissedAt = "2026-09-22T13:00:00.000Z";

  function dismissalFixture(settings: Record<string, unknown> = {}) {
    const dataset = createDemoDataset();
    enableGardener(dataset, settings);
    const skill = createSkillCandidate({
      id: "skill_gardener_dismissal_coverage",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Dismissal Coverage Fixture",
      description: "fixture",
      triggerReason: "dismissal coverage fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# Dismissal Coverage Fixture\n\nSafe procedure.",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(skill);
    return { dataset, skill, store: new InMemoryHubStore(dataset) };
  }

  function curationPlan(skill: SkillCandidate, type: "mark-stale" | "archive", reason: string) {
    return {
      generatedAt: now,
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actions: [{ type, skillId: skill.id, skillName: skill.name, reason, requiresApproval: true }],
      summary: { agentCreated: 1, pinned: 0, stale: 1, archive: 0, mergeCandidates: 0 },
      policy: { humanAuthoredSkillsUntouched: true, pinnedUntouched: true, deleteNeverAutomatic: true, staleAfterDays: 30, archiveAfterDays: 90, autoTransitionOrigins: ["background-review", "gardener"] }
    };
  }

  type PassSignals = Pick<GardenerPassInput, "doctorFindings" | "curationPlans">;

  /** Open and delegate the row on `signals`, then dismiss it the way a delegate does. */
  function openAndDismiss(store: InMemoryHubStore, skill: SkillCandidate, signals: PassSignals) {
    const first = runGardenerPassOnStore(store, {
      ...autonomyBaseInput,
      apply: true,
      doctorFindings: [],
      curationPlans: [],
      ...signals,
      idempotencyKey: "dismissal-coverage-open",
      now: "2026-09-22T12:00:00.000Z"
    });
    const row = first.recommendations.find((item) => item.skillId === skill.id);
    expect(row?.status).toBe("in-progress");
    resolveSkillImprovementOnStore(store, {
      id: row!.id,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resolution: "dismissed",
      reason: "environment-only: probe ran in a checkout without docs/",
      now: dismissedAt
    });
    return row!.id;
  }

  function passAt(store: InMemoryHubStore, at: string, signals: PassSignals, apply = true) {
    return runGardenerPassOnStore(store, {
      ...autonomyBaseInput,
      apply,
      doctorFindings: [],
      curationPlans: [],
      ...signals,
      idempotencyKey: `dismissal-coverage-${at}-${apply}`,
      now: at
    });
  }

  const missingDocs = (skill: SkillCandidate) => ({ skillId: skill.id, kind: "missing-path" as const, detail: "docs/gone.md", evidence: "docs/gone.md" });

  it("always reopens for a new safety-rescan finding, and queues it in the safety tier", () => {
    const { store, skill } = dismissalFixture();
    const rowId = openAndDismiss(store, skill, { doctorFindings: [missingDocs(skill)] });
    // A later body edit introduces a secret: a finding the dismissal never saw.
    store.appendSkillCandidate({ ...skill, draftContent: `# Dismissal Coverage Fixture\n\nNever inline ${FAKE_SK_TOKEN}.\n` });

    const later = passAt(store, "2026-09-23T12:00:00.000Z", { doctorFindings: [missingDocs(skill)] });

    expect(later.reopenedDismissedCount).toBe(1);
    const reopened = later.recommendations.find((item) => item.id === rowId);
    expect(reopened?.sources.some((source) => source.kind === "safety-rescan" && /secret or credential/.test(source.detail))).toBe(true);
    expect(later.recommendations[0]?.id).toBe(rowId);
    expect(store.snapshot().skillImprovements.find((item) => item.id === rowId)?.status).toBe("in-progress");
  });

  it("reopens a row that already carried one safety finding when a DIFFERENT safety finding appears (review finding 4)", () => {
    const { store, skill } = dismissalFixture();
    const risky = { ...skill, draftContent: "# Dismissal Coverage Fixture\n\nDo not run rm -rf /\n" };
    store.appendSkillCandidate(risky);
    const rowId = openAndDismiss(store, risky, {});
    const dismissedRow = store.snapshot().skillImprovements.find((item) => item.id === rowId)!;
    expect(dismissedRow.sources.filter((source) => source.kind === "safety-rescan").map((source) => source.detail).join("\n"))
      .toContain("destructive-command");

    // The covered finding alone keeps the dismissal.
    expect(passAt(store, "2026-09-23T12:00:00.000Z", {}).reopenedDismissedCount).toBe(0);

    // A later edit adds a secret next to it: a new safety-rescan identity.
    store.appendSkillCandidate({ ...risky, draftContent: `${risky.draftContent}Never inline ${FAKE_SK_TOKEN}.\n` });
    const later = passAt(store, "2026-09-24T12:00:00.000Z", {});

    expect(later.reopenedDismissedCount).toBe(1);
    expect(later.recommendations.find((item) => item.id === rowId)?.sources
      .some((source) => source.kind === "safety-rescan" && /secret or credential/.test(source.detail))).toBe(true);
  });

  it("keeps the row dismissed while only the finding it covered still fires, before expiry", () => {
    const { store, skill } = dismissalFixture();
    const rowId = openAndDismiss(store, skill, { doctorFindings: [missingDocs(skill)] });

    const later = passAt(store, "2026-12-01T12:00:00.000Z", { doctorFindings: [missingDocs(skill)] });

    expect(later.reopenedDismissedCount).toBe(0);
    expect(later.recommendations.some((item) => item.id === rowId)).toBe(false);
    expect(store.snapshot().skillImprovements.find((item) => item.id === rowId)).toMatchObject({
      status: "dismissed",
      dismissedAt,
      dismissReason: "environment-only: probe ran in a checkout without docs/"
    });
  });

  it("does not reopen when a covered signal's drifting numbers change, but does for a new curation action", () => {
    const { store, skill } = dismissalFixture();
    const rowId = openAndDismiss(store, skill, {
      curationPlans: [curationPlan(skill, "mark-stale", "Agent-created skill has no recorded activity for 31 days.")]
    });

    const drifted = passAt(store, "2026-09-30T12:00:00.000Z", {
      curationPlans: [curationPlan(skill, "mark-stale", "Agent-created skill has no recorded activity for 39 days.")]
    });
    expect(drifted.reopenedDismissedCount).toBe(0);
    expect(store.snapshot().skillImprovements.find((item) => item.id === rowId)?.status).toBe("dismissed");

    const escalated = passAt(store, "2026-10-30T12:00:00.000Z", {
      curationPlans: [curationPlan(skill, "archive", "Agent-created skill has been stale for 91 days; archive is reversible and never deletes the files.")]
    });
    expect(escalated.reopenedDismissedCount).toBe(1);
    expect(escalated.recommendations.find((item) => item.id === rowId)?.verdict).toMatchObject({ kind: "deprecate" });
  });

  it("tells an idle mark-stale apart from a low-effectiveness mark-stale (review finding 10)", () => {
    const { store, skill } = dismissalFixture();
    const rowId = openAndDismiss(store, skill, {
      curationPlans: [curationPlan(skill, "mark-stale", "low-effectiveness: recorded outcomes indicate this skill needs review (score 0.31, misled 2, stale 0).")]
    });

    const drifted = passAt(store, "2026-09-30T12:00:00.000Z", {
      curationPlans: [curationPlan(skill, "mark-stale", "low-effectiveness: recorded outcomes indicate this skill needs review (score 0.27, misled 3, stale 0).")]
    });
    expect(drifted.reopenedDismissedCount).toBe(0);

    const idle = passAt(store, "2026-10-30T12:00:00.000Z", {
      curationPlans: [curationPlan(skill, "mark-stale", "Agent-created skill has no recorded activity for 31 days.")]
    });
    expect(idle.reopenedDismissedCount).toBe(1);
    expect(store.snapshot().skillImprovements.find((item) => item.id === rowId)?.status).toBe("in-progress");
  });

  it("does not reopen a low-effectiveness dismissal as its lifetime counters keep rising", () => {
    const { store, skill } = dismissalFixture();
    const usage = (misled: number): SkillUsageRecord => ({
      ...createSkillUsageRecord(skill, "2026-09-01T12:00:00.000Z"),
      outcomes: { helped: 0, neutral: 0, misled, stale: 0 }
    });
    store.appendSkillUsage(usage(2));
    const rowId = openAndDismiss(store, skill, {});
    store.appendSkillUsage(usage(5));

    const later = passAt(store, "2026-10-01T12:00:00.000Z", {});

    expect(later.reopenedDismissedCount).toBe(0);
    expect(store.snapshot().skillImprovements.find((item) => item.id === rowId)?.status).toBe("dismissed");
  });

  it.each([
    { label: "one second short of the default 90-day expiry", settings: {}, at: "2026-12-21T12:59:59.000Z", reopens: false },
    { label: "exactly at the default 90-day expiry", settings: {}, at: "2026-12-21T13:00:00.000Z", reopens: true },
    { label: "past a configured 7-day expiry", settings: { dismissalExpiryDays: 7 }, at: "2026-09-29T13:00:00.000Z", reopens: true },
    { label: "a year later with expiry disabled (0)", settings: { dismissalExpiryDays: 0 }, at: "2027-09-22T13:00:00.000Z", reopens: false },
    { label: "past the default when the setting is malformed", settings: { dismissalExpiryDays: "soon" }, at: "2026-12-22T13:00:00.000Z", reopens: true }
  ])("re-queues a still-firing covered signal only once the dismissal lapses: $label", ({ settings, at, reopens }) => {
    const { store, skill } = dismissalFixture(settings);
    const rowId = openAndDismiss(store, skill, { doctorFindings: [missingDocs(skill)] });

    const later = passAt(store, at, { doctorFindings: [missingDocs(skill)] });

    expect(later.reopenedDismissedCount).toBe(reopens ? 1 : 0);
    expect(store.snapshot().skillImprovements.find((item) => item.id === rowId)?.status).toBe(reopens ? "in-progress" : "dismissed");
    if (reopens) {
      expect(later.recommendations.find((item) => item.id === rowId)?.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "curation", detail: expect.stringMatching(/^reopened-dismissal: the dismissal expired after \d+ days and its signals still fire/) })
      ]));
    }
  });

  describe("low-effectiveness is judged on ratings since the dismissal (review finding 3)", () => {
    function lowEffectivenessDismissal(settings: Record<string, unknown> = {}) {
      const fixture = dismissalFixture(settings);
      fixture.store.appendSkillUsage({
        ...createSkillUsageRecord(fixture.skill, "2026-09-01T12:00:00.000Z"),
        outcomes: { helped: 0, neutral: 0, misled: 2, stale: 0 }
      });
      const rowId = openAndDismiss(fixture.store, fixture.skill, {});
      const dismissedRow = fixture.store.snapshot().skillImprovements.find((item) => item.id === rowId);
      expect(dismissedRow?.sources.map((source) => source.kind)).toContain("low-effectiveness");
      return { ...fixture, rowId };
    }

    it("stamps the counters it saw at the dismissal", () => {
      const { store, rowId } = lowEffectivenessDismissal();
      const row = store.snapshot().skillImprovements.find((item) => item.id === rowId) as SkillImprovementRecommendation & { metadata?: Record<string, unknown> };
      expect(row.metadata?.outcomeBaseline).toEqual({ recordedAt: dismissedAt, helped: 0, neutral: 0, misled: 2, stale: 0 });
    });

    it("does not re-queue an environment-only dismissal at expiry when no ratings arrived since it", () => {
      // PROBE-F3b: lifetime counters still cross the threshold, nothing new happened.
      const { store, rowId } = lowEffectivenessDismissal();

      for (const at of ["2026-12-21T13:00:00.000Z", "2027-06-21T13:00:00.000Z"]) {
        expect(passAt(store, at, {}).reopenedDismissedCount).toBe(0);
      }
      expect(store.snapshot().skillImprovements.find((item) => item.id === rowId)?.status).toBe("dismissed");
    });

    it("re-queues it at expiry when failing ratings arrived after the dismissal, and not before", () => {
      const { store, skill, rowId } = lowEffectivenessDismissal();
      rateSkill(store, skill, ["misled", "misled"], "2026-10-01T12:00:00.000Z");

      expect(passAt(store, "2026-10-02T12:00:00.000Z", {}).reopenedDismissedCount).toBe(0);
      const expired = passAt(store, "2026-12-21T13:00:00.000Z", {});

      expect(expired.reopenedDismissedCount).toBe(1);
      expect(expired.recommendations.find((item) => item.id === rowId)?.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "low-effectiveness", detail: "outcomes recorded since the dismissal indicate review is needed (misled 2, stale 0)" })
      ]));
    });

    it("reopens a dismissal that never covered low-effectiveness once ratings since it fail", () => {
      const { store, skill } = dismissalFixture();
      const rowId = openAndDismiss(store, skill, { doctorFindings: [missingDocs(skill)] });
      // A stale rating recorded AFTER the dismissal (counter only, no event): post-dismissal evidence.
      store.appendSkillUsage({
        ...createSkillUsageRecord(skill, "2026-09-01T12:00:00.000Z"),
        outcomes: { helped: 0, neutral: 0, misled: 0, stale: 1 }
      });

      const later = passAt(store, "2026-09-23T12:00:00.000Z", { doctorFindings: [missingDocs(skill)] });

      expect(later.reopenedDismissedCount).toBe(1);
      expect(later.recommendations.find((item) => item.id === rowId)?.sources).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "low-effectiveness", detail: "outcomes recorded since the dismissal indicate review is needed (misled 0, stale 1)" })
      ]));
    });

    it("does not reopen on lifetime counts the dismissal's baseline already held", () => {
      const { store, skill } = dismissalFixture();
      store.appendSkillUsage({
        ...createSkillUsageRecord(skill, "2026-09-01T12:00:00.000Z"),
        outcomes: { helped: 0, neutral: 0, misled: 3, stale: 1 }
      });
      const rowId = openAndDismiss(store, skill, { doctorFindings: [missingDocs(skill)] });
      // The row opened on the doctor finding AND the counters; strip the low-effectiveness source
      // it carried, as a row delegated before the counters crossed would look.
      const row = store.snapshot().skillImprovements.find((item) => item.id === rowId)!;
      store.appendSkillImprovement({ ...row, sources: row.sources.filter((source) => source.kind !== "low-effectiveness") });

      const later = passAt(store, "2026-09-23T12:00:00.000Z", { doctorFindings: [missingDocs(skill)] });

      expect(later.reopenedDismissedCount).toBe(0);
    });
  });

  describe("settings.gardener.dismissalExpiryDays accepts only a non-negative integer (review finding 8)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      ["an empty string", ""],
      ["false", false],
      ["an empty array", []],
      ["true", true],
      ["a fraction", 0.01],
      ["a numeric string", "30"],
      ["a negative number", -5],
      ["NaN", Number.NaN]
    ])("falls back to 90 days for %s and warns once", (_label, value) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const workspace = { settings: { gardener: { enabled: true, dismissalExpiryDays: value } } };

      expect(gardenerConfigFromWorkspace(workspace).dismissalExpiryDays).toBe(90);
      expect(gardenerConfigFromWorkspace(workspace).dismissalExpiryDays).toBe(90);

      // Each case's value is distinct, so each warns exactly once across its two reads.
      const expiryWarnings = warn.mock.calls.filter(([message]) => String(message).includes("settings.gardener.dismissalExpiryDays"));
      expect(expiryWarnings).toHaveLength(1);
      expect(String(expiryWarnings[0]?.[0])).toMatch(/must be a non-negative integer; ignoring .* and using 90\./);
    });

    it.each([[0, 0], [7, 7], [365, 365]])("keeps %d as %d without a warning", (value, expected) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      expect(gardenerConfigFromWorkspace({ settings: { gardener: { dismissalExpiryDays: value } } }).dismissalExpiryDays).toBe(expected);
      expect(warn).not.toHaveBeenCalled();
    });

    it("warns about a malformed value exactly once however many passes read it", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const workspace = { settings: { gardener: { dismissalExpiryDays: "ninety-once-only" } } };
      for (let index = 0; index < 5; index += 1) gardenerConfigFromWorkspace(workspace);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  it("leaves an expired dismissal closed when nothing fires any more", () => {
    const { store, skill } = dismissalFixture();
    const rowId = openAndDismiss(store, skill, { doctorFindings: [missingDocs(skill)] });

    const later = passAt(store, "2027-06-01T12:00:00.000Z", {});

    expect(later.reopenedDismissedCount).toBe(0);
    expect(store.snapshot().skillImprovements.find((item) => item.id === rowId)?.status).toBe("dismissed");
  });

  it("reports a reopen in a dry run without writing it", () => {
    const { store, skill } = dismissalFixture();
    const rowId = openAndDismiss(store, skill, { doctorFindings: [missingDocs(skill)] });
    const deadCommand = { skillId: skill.id, kind: "dead-command" as const, detail: "hub removed-verb", evidence: "hub removed-verb" };

    const dry = passAt(store, "2026-09-23T12:00:00.000Z", { doctorFindings: [deadCommand] }, false);

    expect(dry.mode).toBe("dry-run");
    expect(dry.reopenedDismissedCount).toBe(1);
    expect(dry.recommendations.find((item) => item.id === rowId)?.status).toBe("open");
    expect(store.snapshot().skillImprovements.find((item) => item.id === rowId)?.status).toBe("dismissed");
  });

  it("records the reopen count on the run receipt", () => {
    const { store, skill } = dismissalFixture();
    openAndDismiss(store, skill, { doctorFindings: [missingDocs(skill)] });
    const deadCommand = { skillId: skill.id, kind: "dead-command" as const, detail: "hub removed-verb", evidence: "hub removed-verb" };

    const later = passAt(store, "2026-09-23T12:00:00.000Z", { doctorFindings: [deadCommand] });

    expect(later.receipt?.metadata).toMatchObject({ reopenedDismissedCount: 1 });
  });
});

describe("resolved rows are not terminal (wave2-0924 review finding 2)", () => {
  const repairedAt = "2026-06-11T05:00:00.000Z";

  function resolvedFixture() {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const skill = createSkillCandidate({
      id: "skill_gardener_resolved_requeue",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Resolved Requeue Fixture",
      description: "fixture",
      triggerReason: "resolved requeue fixture",
      status: "active",
      origin: "gardener",
      draftContent: "# Resolved Requeue Fixture\n\nSafe procedure.",
      draftManifest: { version: 1 }
    });
    dataset.skills.push(skill);
    dataset.skillUsage.push({
      ...createSkillUsageRecord(skill, "2026-06-01T05:00:00.000Z"),
      outcomes: { helped: 0, neutral: 0, misled: 2, stale: 0 }
    });
    return { skill, store: new InMemoryHubStore(dataset) };
  }

  function passAt(store: InMemoryHubStore, at: string, extra: Partial<GardenerPassInput> = {}) {
    return runGardenerPassOnStore(store, {
      ...autonomyBaseInput,
      apply: true,
      doctorFindings: [],
      curationPlans: [],
      idempotencyKey: `resolved-requeue-${at}`,
      now: at,
      ...extra
    });
  }

  /** The real loop: open on lifetime counters, repair, resolve, rate, confirm. */
  function confirmedRow(store: InMemoryHubStore, skill: SkillCandidate): string {
    const first = passAt(store, "2026-06-10T05:00:00.000Z");
    const row = first.recommendations.find((item) => item.skillId === skill.id)!;
    appendContributionAt(store, skill, "2026-06-10T06:00:00.000Z");
    resolveSkillImprovementOnStore(store, {
      id: row.id, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      resolution: "resolved", doctorFindings: [], curationPlans: [], now: repairedAt
    });
    rateSkill(store, skill, ["helped", "helped", "helped"], "2026-06-12T05:00:00.000Z");
    const confirm = passAt(store, "2026-06-26T05:00:00.000Z");
    expect(confirm.confirmedDeferredOutcomeCount).toBe(1);
    expect(store.snapshot().skillImprovements.find((item) => item.id === row.id)?.status).toBe("resolved");
    return row.id;
  }

  it("re-queues a confirmed row when misled ratings arrive after the confirmation", () => {
    // PROBE-F2b, first half.
    const { skill, store } = resolvedFixture();
    const rowId = confirmedRow(store, skill);
    const baseline = (store.snapshot().skillImprovements.find((item) => item.id === rowId) as SkillImprovementRecommendation & { metadata?: Record<string, unknown> }).metadata?.outcomeBaseline;
    expect(baseline).toMatchObject({ recordedAt: "2026-06-26T05:00:00.000Z", helped: 3, misled: 2 });

    rateSkill(store, skill, ["misled", "misled", "misled", "misled", "misled"], "2026-07-01T05:00:00.000Z");
    const later = passAt(store, "2026-07-02T05:00:00.000Z");

    expect(later.reopenedResolvedCount).toBe(1);
    const reopened = later.recommendations.find((item) => item.id === rowId);
    expect(reopened?.status).toBe("in-progress");
    expect(reopened?.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "low-effectiveness", detail: "outcomes recorded since the resolution indicate review is needed (misled 5, stale 0)" }),
      expect.objectContaining({ kind: "curation", detail: "reopened-resolution: a finding or failing ratings arrived after the row was resolved" })
    ]));
    expect(later.receipt?.metadata).toMatchObject({ reopenedResolvedCount: 1 });
  });

  it("re-queues a confirmed row when a body edit introduces a secret", () => {
    // PROBE-F2b, second half.
    const { skill, store } = resolvedFixture();
    const rowId = confirmedRow(store, skill);
    store.appendSkillCandidate({ ...skill, draftContent: `# Resolved Requeue Fixture\n\nNever inline ${FAKE_SK_TOKEN}.\n` });

    const later = passAt(store, "2026-07-02T05:00:00.000Z");

    expect(later.reopenedResolvedCount).toBe(1);
    expect(later.recommendations[0]?.id).toBe(rowId);
    expect(later.recommendations[0]?.sources.some((source) => source.kind === "safety-rescan" && /secret or credential/.test(source.detail))).toBe(true);
  });

  it("stays resolved while nothing new fires and the ratings stay healthy", () => {
    const { skill, store } = resolvedFixture();
    const rowId = confirmedRow(store, skill);
    rateSkill(store, skill, ["helped", "misled"], "2026-07-01T05:00:00.000Z");

    const later = passAt(store, "2026-07-02T05:00:00.000Z");

    expect(later.reopenedResolvedCount).toBe(0);
    expect(store.snapshot().skillImprovements.find((item) => item.id === rowId)?.status).toBe("resolved");
  });

  it("keeps a busy confirmed row resolved when two misled ratings arrive far apart (round-2 R2-G3)", () => {
    const { skill, store } = resolvedFixture();
    const rowId = confirmedRow(store, skill);
    const helped = Array.from({ length: 60 }, () => "helped" as const);
    rateSkill(store, skill, [...helped, "misled", ...helped, "misled", ...helped.slice(0, 25)], "2026-07-01T05:00:00.000Z");

    const later = passAt(store, "2026-07-02T05:00:00.000Z");

    expect(later.reopenedResolvedCount).toBe(0);
    expect(store.snapshot().skillImprovements.find((item) => item.id === rowId)?.status).toBe("resolved");
  });

  it("re-queues a confirmed row when its newest ratings regress after a long healthy run", () => {
    const { skill, store } = resolvedFixture();
    const rowId = confirmedRow(store, skill);
    const helped = Array.from({ length: 60 }, () => "helped" as const);
    const misled = Array.from({ length: 8 }, () => "misled" as const);
    rateSkill(store, skill, [...helped, ...misled], "2026-07-01T05:00:00.000Z");

    const later = passAt(store, "2026-07-02T05:00:00.000Z");

    expect(later.reopenedResolvedCount).toBe(1);
    expect(later.recommendations.find((item) => item.id === rowId)?.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "low-effectiveness",
        detail: "the newest 20 outcomes recorded since the resolution indicate review is needed (misled 8, stale 0)"
      })
    ]));
  });

  it("re-queues a resolved doctor-finding row for a NEW finding, but not for the finding its resolver verified gone", () => {
    const { skill, store } = resolvedFixture();
    const gone = { skillId: skill.id, kind: "missing-path" as const, detail: "docs/gone.md", evidence: "docs/gone.md" };
    const first = passAt(store, "2026-06-10T05:00:00.000Z", { doctorFindings: [gone] });
    const row = first.recommendations.find((item) => item.skillId === skill.id)!;
    appendContributionAt(store, skill, "2026-06-10T06:00:00.000Z");
    resolveSkillImprovementOnStore(store, {
      id: row.id, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      resolution: "resolved", doctorFindings: [], curationPlans: [], now: repairedAt
    });

    // A differently provisioned host still probes the same path as missing: not re-raised.
    const sameFinding = passAt(store, "2026-06-12T05:00:00.000Z", { doctorFindings: [gone] });
    expect(sameFinding.reopenedResolvedCount).toBe(0);

    const dead = { skillId: skill.id, kind: "dead-command" as const, detail: "hub removed-verb", evidence: "hub removed-verb" };
    const newFinding = passAt(store, "2026-06-13T05:00:00.000Z", { doctorFindings: [gone, dead] });
    expect(newFinding.reopenedResolvedCount).toBe(1);
    expect(newFinding.recommendations.find((item) => item.id === row.id)?.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "staleness", detail: "dead-command: hub removed-verb" })
    ]));
  });

  it("takes a pending row with a new secret out of the outcome window instead of leaving it awaiting", () => {
    const { skill, store } = resolvedFixture();
    const first = passAt(store, "2026-06-10T05:00:00.000Z");
    const row = first.recommendations.find((item) => item.skillId === skill.id)!;
    appendContributionAt(store, skill, "2026-06-10T06:00:00.000Z");
    resolveSkillImprovementOnStore(store, {
      id: row.id, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      resolution: "resolved", doctorFindings: [], curationPlans: [], now: repairedAt
    });
    store.appendSkillCandidate({ ...skill, draftContent: `# Resolved Requeue Fixture\n\nNever inline ${FAKE_SK_TOKEN}.\n` });

    const later = passAt(store, "2026-06-26T05:00:00.000Z");

    expect(later.reopenedResolvedCount).toBe(1);
    expect(later.awaitingOutcomeEvidenceCount).toBe(0);
    expect(later.confirmedDeferredOutcomeCount).toBe(0);
    expect(store.snapshot().skillImprovements.find((item) => item.id === row.id)?.status).toBe("in-progress");
  });
});


describe("gardener source pruning", () => {
  const openingTime = "2026-09-30T05:00:00.000Z";
  const passTime = "2026-10-02T06:00:00.000Z";
  const passScope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
  const missingTool = { kind: "staleness" as const, detail: "missing-tool: hub_removed_tool", evidence: "hub_removed_tool" };
  const missingPath = { kind: "staleness" as const, detail: "missing-path: docs/missing.md", evidence: "docs/missing.md" };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(passTime);
  });
  afterEach(() => vi.useRealTimers());

  function fixture(status: "open" | "in-progress" = "in-progress") {
    const dataset = createDemoDataset();
    enableGardener(dataset);
    const skill = createSkillCandidate({
      ...passScope, id: "skill_source_pruning", name: "Source Pruning", description: "Pruning fixture.",
      triggerReason: "Review reference safety.", status: "active", origin: "gardener",
      draftContent: "# Source Pruning\n\nCall hub_session_start before editing."
    });
    dataset.skills = [skill];
    dataset.tools = [];
    dataset.skillUsage = [];
    const store = new InMemoryHubStore(dataset);
    const opened = runGardenerPassOnStore(store, {
      ...passScope, apply: true, now: openingTime, curationPlans: [],
      doctorFindings: [{ skillId: skill.id, kind: "missing-tool", detail: "hub_removed_tool", evidence: "hub_removed_tool" }]
    }).recommendations[0]!;
    const row = store.appendSkillImprovement({ ...opened, status });
    return { store, skill, row };
  }

  function pass(store: InMemoryHubStore, apply = true, probedStalenessKinds?: ReadonlySet<SkillStalenessFindingKind>) {
    return runGardenerPassOnStore(store, {
      ...passScope, apply, now: passTime, doctorFindings: [], curationPlans: [], probedStalenessKinds
    });
  }

  it("reactivates a row without the stopped missing-tool source and preserves unrelated sources", () => {
    const { store, row } = fixture();
    const retained = [
      { kind: "low-effectiveness" as const, detail: "review ratings" },
      { kind: "near-duplicate" as const, detail: "review duplicate", evidence: "another-skill" },
      { kind: "curation" as const, detail: "review lifecycle" }
    ];
    store.appendSkillImprovement({ ...row, sources: [missingTool, ...retained] });
    const result = pass(store);
    expect(result.reactivatedRecommendationCount).toBe(1);
    expect(result.recommendations[0]?.sources).not.toContainEqual(missingTool);
    expect(result.recommendations[0]?.sources).toEqual(expect.arrayContaining(retained));
    expect(result.receipt?.metadata).toMatchObject({ prunedSourceCount: 1, clearedRecommendationIds: [] });
  });

  it.each(["open", "in-progress"] as const)("dismisses an emptied %s row and reports it without delegating", (status) => {
    const { store, row } = fixture(status);
    const curation = { kind: "curation" as const, detail: "stalled-delegation: previous attempt stalled" };
    store.appendSkillImprovement({ ...row, sources: [missingTool, curation] });
    const result = pass(store);
    expect(store.snapshot().skillImprovements.find((item) => item.id === row.id)).toMatchObject({
      status: "dismissed", sources: [curation], dismissReason: "signals-cleared: missing-tool",
      resolvedBy: passScope.actorId, dismissedAt: passTime
    });
    expect(result.recommendations).toEqual([]);
    expect(result.delegation).toBeUndefined();
    expect(result.reactivatedRecommendationCount).toBe(0);
    expect(result.clearedRecommendationIds).toEqual([row.id]);
    expect(result.prunedSourceCount).toBe(1);
    expect(result.receipt?.metadata).toMatchObject({ clearedRecommendationIds: [row.id], prunedSourceCount: 1 });
  });

  it.each(["open", "in-progress"] as const)("reports clearing an emptied %s row on dry run without any writes", (status) => {
    const { store, row } = fixture(status);
    const before = structuredClone(store.snapshot());
    const result = pass(store, false);
    expect(result.clearedRecommendationIds).toEqual([row.id]);
    expect(result.prunedSourceCount).toBe(1);
    expect(result.recommendations).toEqual([]);
    expect(result.receipt).toBeUndefined();
    expect(store.snapshot()).toEqual(before);
  });

  it.each(["open", "in-progress"] as const)("keeps an unprobed missing-path on a scheduled pass for a %s row", (status) => {
    const { store, row } = fixture(status);
    store.appendSkillImprovement({ ...row, sources: [missingTool, missingPath] });
    const result = runGardenerPassOnStore(store, { ...passScope, apply: true, now: passTime, curationPlans: [] });
    expect(result.recommendations[0]?.sources).toContainEqual(missingPath);
    expect(result.recommendations[0]?.sources).not.toContainEqual(missingTool);
    expect(result.clearedRecommendationIds).toEqual([]);
  });

  it("prunes open-row sources during a merge with current findings", () => {
    const { store, row, skill } = fixture("open");
    store.appendSkillImprovement({ ...row, sources: [missingTool, missingPath] });
    const result = runGardenerPassOnStore(store, {
      ...passScope, apply: true, now: passTime, curationPlans: [],
      doctorFindings: [{ skillId: skill.id, kind: "missing-path", detail: "docs/missing.md", evidence: "docs/missing.md" }],
      probedStalenessKinds: new Set(["missing-tool", "missing-path"])
    });
    expect(result.recommendations[0]?.sources).toEqual([missingPath]);
    expect(result.prunedSourceCount).toBe(1);
  });

  it.each(["missing-path", "dead-command"] as const)("prunes a stopped %s only with explicit probe coverage", (kind) => {
    const { store, row } = fixture("open");
    const source = { kind: "staleness" as const, detail: `${kind}: stopped-reference`, evidence: "stopped-reference" };
    store.appendSkillImprovement({ ...row, sources: [source] });
    const uncovered = pass(store, false);
    expect(uncovered.clearedRecommendationIds).toEqual([]);
    expect(uncovered.prunedSourceCount).toBe(0);
    const covered = pass(store, true, new Set([kind]));
    expect(covered.clearedRecommendationIds).toEqual([row.id]);
    expect(store.snapshot().skillImprovements.find((item) => item.id === row.id)?.dismissReason).toBe(`signals-cleared: ${kind}`);
  });

  it.each([
    ["unknown prefix", "legacy-format: unknown probe"],
    ["missing detail", undefined],
    ["non-text detail", 42]
  ] as const)("drops a stopped safety rescan and keeps legacy staleness with %s", (_name, detail) => {
    const { store, row } = fixture("open");
    const legacy = { kind: "staleness" as const, detail: detail as unknown as string, evidence: "legacy" };
    store.appendSkillImprovement({ ...row, sources: [
      { kind: "safety-rescan", detail: "warn: invisible-unicode: contains U+200B", evidence: "validation:source-pruning" }, legacy
    ] });
    const result = pass(store);
    expect(result.recommendations[0]?.sources).toEqual([legacy]);
    expect(result.prunedSourceCount).toBe(1);
  });

  it("reopens a cleared row immediately when the pruned finding returns", () => {
    const { store, row, skill } = fixture();
    pass(store);
    expect(store.snapshot().skillImprovements.find((item) => item.id === row.id)?.status).toBe("dismissed");
    const result = runGardenerPassOnStore(store, {
      ...passScope, apply: true, now: "2026-10-02T07:00:00.000Z", curationPlans: [],
      doctorFindings: [{ skillId: skill.id, kind: "missing-tool", detail: "hub_removed_tool", evidence: "hub_removed_tool" }]
    });
    expect(result.reopenedDismissedCount).toBe(1);
    expect(result.recommendations[0]).toMatchObject({ id: row.id, status: "in-progress" });
    expect(result.recommendations[0]?.sources).toContainEqual(missingTool);
  });

  it("runs the default missing-tool probe when the catalog hydrated empty", () => {
    const { store, skill } = fixture();
    skill.draftContent = "# Source Pruning\n\nCall hub_removed_tool, then hub_session_start.";
    store.snapshot().skills[0]!.draftContent = skill.draftContent;
    setDatasetHydrationDiagnostics(store.snapshot(), {
      source: "supabase", generatedAt: passTime, degraded: false,
      tables: [{ table: "tool_catalog_entries", facet: "capabilities", status: "empty", returned: 0 }]
    });
    expect(buildSkillDoctorFindings(store.snapshot())).toEqual([
      { skillId: skill.id, kind: "missing-tool", detail: "hub_removed_tool", evidence: "hub_removed_tool" }
    ]);
  });

  it.each(["absent", "degraded"] as const)("neither emits nor prunes missing-tool findings when tools are %s", (status) => {
    const { store, row } = fixture();
    store.snapshot().skills[0]!.draftContent = "# Source Pruning\n\nCall hub_unknown_tool, then hub_session_start.";
    setDatasetHydrationDiagnostics(store.snapshot(), {
      source: "supabase", generatedAt: passTime, degraded: status === "degraded",
      tables: [{ table: "tool_catalog_entries", facet: "capabilities", status, returned: 0 }]
    });
    expect(buildSkillDoctorFindings(store.snapshot())).toEqual([]);
    expect(buildSkillDoctorFindings(store.snapshot(), { toolNames: [] })).toEqual([]);
    const result = runGardenerPassOnStore(store, {
      ...passScope, apply: true, now: passTime, curationPlans: [],
      probedStalenessKinds: new Set(["missing-tool"])
    });
    expect(result.prunedSourceCount).toBe(0);
    expect(result.clearedRecommendationIds).toEqual([]);
    expect(result.recommendations[0]?.sources).toContainEqual(missingTool);
    expect(store.snapshot().skillImprovements.find((item) => item.id === row.id)?.status).toBe("in-progress");
  });

  it.each([
    { kind: "missing-path" as const, probes: { fsProbe: () => true } },
    { kind: "dead-command" as const, probes: { cliVerbs: [] } }
  ])("derives $kind coverage from an internally run doctor probe", ({ kind, probes }) => {
    const { store, row } = fixture("open");
    store.appendSkillImprovement({ ...row, sources: [{ kind: "staleness", detail: `${kind}: stopped-reference` }] });
    const result = runGardenerPassOnStore(store, { ...passScope, ...probes, apply: true, now: passTime, curationPlans: [] });
    expect(result.clearedRecommendationIds).toEqual([row.id]);
    expect(result.prunedSourceCount).toBe(1);
  });

  it.each(["open", "in-progress"] as const)("persists pruning on a %s row even when the delegation cap is zero", (status) => {
    const { store, row } = fixture(status);
    enableGardener(store.snapshot(), { maxRecommendationsPerPass: 0 });
    store.appendSkillImprovement({ ...row, sources: [missingTool, missingPath] });
    const result = pass(store);
    expect(result.recommendations).toEqual([]);
    expect(result.prunedSourceCount).toBe(1);
    expect(store.snapshot().skillImprovements.find((item) => item.id === row.id)).toMatchObject({
      status, sources: [missingPath], updatedAt: status === "in-progress" ? openingTime : passTime
    });
  });

  it.each(["candidate", "archived"] as const)("does not treat an unscanned %s skill as cleared", (status) => {
    const { store, row } = fixture();
    store.snapshot().skills[0]!.status = status;
    const result = pass(store);
    expect(result.prunedSourceCount).toBe(0);
    expect(result.clearedRecommendationIds).toEqual([]);
    expect(result.recommendations[0]?.sources).toContainEqual(missingTool);
    expect(store.snapshot().skillImprovements.find((item) => item.id === row.id)?.status).toBe("in-progress");
  });


  it.each([
    ["open", "workspace"], ["open", "project"],
    ["in-progress", "workspace"], ["in-progress", "project"]
  ] as const)("keeps sources on a %s row when its skill moved outside the %s scope", (status, scope) => {
    const { store, row } = fixture(status);
    if (scope === "workspace") store.snapshot().skills[0]!.workspaceId = "ws_other";
    else store.snapshot().skills[0]!.projectId = "proj_other";
    const result = pass(store);
    expect(store.snapshot().skillImprovements.find((item) => item.id === row.id)?.sources).toContainEqual(missingTool);
    expect(result.prunedSourceCount).toBe(0);
    expect(result.clearedRecommendationIds).toEqual([]);
  });

  it("keeps missing-tool sources when only the capabilities facet degradation is recorded", () => {
    const { store } = fixture();
    setDatasetHydrationDiagnostics(store.snapshot(), {
      source: "supabase", generatedAt: passTime, degraded: true, degradedFacets: ["capabilities"], tables: []
    });
    const result = pass(store);
    expect(result.prunedSourceCount).toBe(0);
    expect(result.clearedRecommendationIds).toEqual([]);
    expect(result.recommendations[0]?.sources).toContainEqual(missingTool);
  });

  it("keeps sources on a native-owned skill whose safety rescan never ran", () => {
    const { store } = fixture();
    store.snapshot().skills[0]!.evidence = { lifecycleAuthority: "hermes-native" };
    const result = pass(store);
    expect(result.prunedSourceCount).toBe(0);
    expect(result.clearedRecommendationIds).toEqual([]);
    expect(result.recommendations[0]?.sources).toContainEqual(missingTool);
  });


  it("derives fresh attention for a pruned open row with only an unprobed finding left", () => {
    const { store, row, skill } = fixture("open");
    store.appendSkillImprovement({ ...row, sources: [missingTool, missingPath] });
    store.snapshot().skillUsage = [{ ...createSkillUsageRecord(skill, openingTime), lastUsedAt: "2026-10-01T06:00:00.000Z" }];
    const result = pass(store);
    expect(result.recommendations[0]).toMatchObject({ sources: [missingPath], attention: { bucket: "active" } });
    expect(store.snapshot().skillImprovements.find((item) => item.id === row.id)).not.toHaveProperty("attention");
  });

});

// SKR-26 (DO-2260). The rescan used to tag every validation finding `safety-rescan`, so a skill
// that is merely long sat in the safety tier ahead of every other row and reopened resolved rows.
// The advisory body-budget finding now has its own source kind.
describe("an advisory size finding is not a safety finding (SKR-26)", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;
  const passScope = { ...scope, actorId: "agent_codex", surface: "codex" as const };

  /** A body the validator warns about and does not reject, `extra` lines past the first such body. */
  function longBody(title: string, extra = 0, tail = ""): string {
    const line = "Inspect the build output, compare it with the previous run and note every difference before reporting.";
    let lines = 50;
    const render = (count: number) => `# ${title}\n\n${Array.from({ length: count }, (_, index) => `${index + 1}. ${line}`).join("\n")}\n${tail}`;
    while (evaluateSkillBodyBudget({ body: render(lines) }).status === "ok") lines += 50;
    const body = render(lines + extra);
    // Positive control for every caller: over the warn budget, under the reject budget.
    expect(evaluateSkillBodyBudget({ body }).status).toBe("warn");
    return body;
  }

  function sizeSkill(id: string, name: string, draftContent: string): SkillCandidate {
    return createSkillCandidate({
      id,
      ...scope,
      actorId: "agent_codex",
      name,
      description: "fixture",
      triggerReason: "size finding fixture",
      status: "active",
      origin: "gardener",
      draftContent,
      draftManifest: { version: 1 }
    });
  }

  function busyAndLong(dataset: HubDataset, tail = "") {
    const busy = sizeSkill("skill_size_kind_busy", "A Busy Size Fixture", "# A Busy Size Fixture\n\nSafe procedure.");
    const long = sizeSkill("skill_size_kind_long", "Z Dormant Long Fixture", longBody("Z Dormant Long Fixture", 0, tail));
    dataset.skills.push(busy, long);
    dataset.skillOutcomeEvents.push({
      id: "outcome_size_kind_busy",
      ...scope,
      scope: "project",
      skillId: busy.id,
      outcome: "helped",
      recordedAt: "2026-06-10T05:00:00.000Z",
      inferred: false,
      createdAt: "2026-06-10T05:00:00.000Z"
    });
    const finding = { skillId: busy.id, kind: "missing-path" as const, detail: "docs/size-kind.md", evidence: "docs/size-kind.md" };
    return { busy, long, finding };
  }

  it("opens the row under the size-limit kind, with the validator's detail", () => {
    const dataset = createDemoDataset();
    const { long } = busyAndLong(dataset);

    const entry = buildSkillImprovementQueue(dataset, { ...scope, now, doctorFindings: [], curationPlans: [] })
      .find((item) => item.skillId === long.id);

    expect(entry?.sources).toHaveLength(1);
    expect(entry?.sources[0]?.kind).toBe("size-limit");
    expect(entry?.sources[0]?.detail).toMatch(/^warn: size-limit: body is ~\d+ tokens \(warn \d+, reject \d+\)$/);
    expect(entry?.sources[0]?.evidence).toBe("validation:z-dormant-long-fixture");
  });

  it("does not queue a dormant long skill ahead of a busy skill's staleness row", () => {
    const dataset = createDemoDataset();
    const { busy, long, finding } = busyAndLong(dataset);

    const queue = buildSkillImprovementQueue(dataset, { ...scope, now, doctorFindings: [finding], curationPlans: [] })
      .filter((item) => item.skillId === busy.id || item.skillId === long.id);

    expect(queue.map((item) => item.skillId)).toEqual([busy.id, long.id]);
  });

  it("spends a one-slot pass on the busy skill, not on the long one", () => {
    const dataset = createDemoDataset();
    enableGardener(dataset, { maxRecommendationsPerPass: 1 });
    const { busy, finding } = busyAndLong(dataset);
    const store = new InMemoryHubStore(dataset);

    const result = runGardenerPassOnStore(store, { ...passScope, doctorFindings: [finding], curationPlans: [], now });

    expect(result.capped).toBe(true);
    expect(result.recommendations.map((item) => item.skillId)).toEqual([busy.id]);
  });

  it("keeps a long body that also carries a destructive command in the safety tier, with both kinds", () => {
    const dataset = createDemoDataset();
    const { busy, long, finding } = busyAndLong(dataset, "Do not run rm -rf /\n");

    const queue = buildSkillImprovementQueue(dataset, { ...scope, now, doctorFindings: [finding], curationPlans: [] })
      .filter((item) => item.skillId === busy.id || item.skillId === long.id);

    expect(queue.map((item) => item.skillId)).toEqual([long.id, busy.id]);
    expect(queue[0]?.sources.map((source) => source.kind).sort()).toEqual(["safety-rescan", "size-limit"]);
    expect(queue[0]?.sources.find((source) => source.kind === "safety-rescan")?.detail).toContain("destructive-command");
  });

  it("still reports every other warning-level finding as a safety rescan", () => {
    const dataset = createDemoDataset();
    const skill = sizeSkill("skill_size_kind_invisible", "Size Kind Invisible Fixture", "# Size Kind Invisible Fixture\n\nzero\u200Bwidth");
    dataset.skills.push(skill);

    const entry = buildSkillImprovementQueue(dataset, { ...scope, now, doctorFindings: [], curationPlans: [] })
      .find((item) => item.skillId === skill.id);

    expect(entry?.sources.map((source) => source.kind)).toEqual(["safety-rescan"]);
  });

  describe("across passes", () => {
    const later = "2026-06-12T05:00:00.000Z";

    function opened() {
      const dataset = createDemoDataset();
      enableGardener(dataset);
      const skill = sizeSkill("skill_size_kind_pass", "Size Kind Pass Fixture", longBody("Size Kind Pass Fixture"));
      dataset.skills = [skill];
      dataset.tools = [];
      dataset.skillUsage = [];
      const store = new InMemoryHubStore(dataset);
      const first = runGardenerPassOnStore(store, { ...passScope, apply: true, doctorFindings: [], curationPlans: [], now });
      const row = first.recommendations.find((item) => item.skillId === skill.id)!;
      expect(row.sources.map((source) => source.kind)).toEqual(["size-limit"]);
      return { store, skill, row };
    }
    const pass = (store: InMemoryHubStore) =>
      runGardenerPassOnStore(store, { ...passScope, apply: true, doctorFindings: [], curationPlans: [], now: later });
    const stored = (store: InMemoryHubStore, id: string) => store.snapshot().skillImprovements.find((item) => item.id === id);

    it("drops the size source once the body is trimmed under the budget", () => {
      const { store, skill, row } = opened();
      store.appendSkillImprovement({ ...row, status: "open" });
      store.appendSkillCandidate({ ...skill, draftContent: "# Size Kind Pass Fixture\n\nSafe procedure." });

      const result = pass(store);

      expect(result.prunedSourceCount).toBe(1);
      expect(stored(store, row.id)?.sources.some((source) => source.kind === "size-limit")).toBe(false);
    });

    it("replaces the measured size instead of accumulating one source per edit", () => {
      const { store, skill, row } = opened();
      store.appendSkillImprovement({ ...row, status: "open" });
      store.appendSkillCandidate({ ...skill, draftContent: longBody("Size Kind Pass Fixture", 5) });

      pass(store);

      const sizes = stored(store, row.id)?.sources.filter((source) => source.kind === "size-limit") ?? [];
      expect(sizes).toHaveLength(1);
      expect(sizes[0]?.detail).not.toBe(row.sources[0]?.detail);
    });

    it("rewrites a row that carries the finding under its earlier safety-rescan label", () => {
      const { store, row } = opened();
      const legacy = { ...row.sources[0]!, kind: "safety-rescan" as const };
      store.appendSkillImprovement({ ...row, status: "open", sources: [legacy] });

      pass(store);

      expect(stored(store, row.id)?.sources.map((source) => source.kind)).toEqual(["size-limit"]);
    });

    it("refuses to resolve the row while a size finding still fires, even at a different size", () => {
      const { store, skill, row } = opened();
      store.appendSkillCandidate({ ...skill, draftContent: longBody("Size Kind Pass Fixture", 5) });
      recordContribution(store, skill);

      expect(() => resolveSkillImprovementOnStore(store, {
        id: row.id,
        ...scope,
        actorId: "agent_codex",
        resolution: "resolved",
        now: later
      })).toThrow(/not verified: source signals still fire.*size-limit/);
    });

    // A row written before the `size-limit` kind, resolved before any pass rewrote it: the size
    // finding it carries under the old label is still judged against the rescan's size source.
    it("refuses to resolve a row carrying the finding under its earlier safety-rescan label while it still fires", () => {
      const { store, skill, row } = opened();
      store.appendSkillImprovement({ ...row, sources: row.sources.map((source) => ({ ...source, kind: "safety-rescan" as const })) });
      store.appendSkillCandidate({ ...skill, draftContent: longBody("Size Kind Pass Fixture", 5) });
      recordContribution(store, skill);

      expect(() => resolveSkillImprovementOnStore(store, {
        id: row.id,
        ...scope,
        actorId: "agent_codex",
        resolution: "resolved",
        now: later
      })).toThrow(/not verified: source signals still fire.*size-limit/);
      expect(stored(store, row.id)?.status).not.toBe("resolved");
    });

    it("resolves a row carrying the finding under its earlier label once the body is trimmed", () => {
      const { store, skill, row } = opened();
      store.appendSkillImprovement({ ...row, sources: row.sources.map((source) => ({ ...source, kind: "safety-rescan" as const })) });
      store.appendSkillCandidate({ ...skill, draftContent: "# Size Kind Pass Fixture\n\nSafe procedure." });
      recordContribution(store, skill);

      resolveSkillImprovementOnStore(store, { id: row.id, ...scope, actorId: "agent_codex", resolution: "resolved", now: later });

      expect(stored(store, row.id)?.status).toBe("resolved");
    });

    it.each([
      { label: "under the size-limit kind", relabel: false },
      { label: "under its earlier safety-rescan label", relabel: true }
    ])("keeps a dismissed size finding dismissed when the body's size changes ($label)", ({ relabel }) => {
      const { store, skill, row } = opened();
      resolveSkillImprovementOnStore(store, {
        id: row.id,
        ...scope,
        actorId: "agent_codex",
        resolution: "dismissed",
        reason: "long on purpose: the procedure has many steps",
        now: "2026-06-11T06:00:00.000Z"
      });
      if (relabel) {
        const dismissed = stored(store, row.id)!;
        store.appendSkillImprovement({ ...dismissed, sources: dismissed.sources.map((source) => ({ ...source, kind: "safety-rescan" as const })) });
      }
      store.appendSkillCandidate({ ...skill, draftContent: longBody("Size Kind Pass Fixture", 5) });

      const result = pass(store);

      expect(result.reopenedDismissedCount).toBe(0);
      expect(stored(store, row.id)?.status).toBe("dismissed");
    });

    it("does not reopen a resolved row for a size finding, while a safety finding still does", () => {
      const { store, skill, row } = opened();
      // Resolved with the body trimmed, then lengthened again by a later edit.
      store.appendSkillCandidate({ ...skill, draftContent: "# Size Kind Pass Fixture\n\nSafe procedure." });
      recordContribution(store, skill);
      resolveSkillImprovementOnStore(store, {
        id: row.id,
        ...scope,
        actorId: "agent_codex",
        resolution: "resolved",
        now: "2026-06-11T06:00:00.000Z"
      });
      expect(stored(store, row.id)?.status).toBe("resolved");
      store.appendSkillCandidate({ ...skill, draftContent: longBody("Size Kind Pass Fixture") });

      expect(pass(store).reopenedResolvedCount).toBe(0);
      expect(stored(store, row.id)?.status).toBe("resolved");

      store.appendSkillCandidate({ ...skill, draftContent: "# Size Kind Pass Fixture\n\nDo not run rm -rf /\n" });
      const unsafe = runGardenerPassOnStore(store, { ...passScope, apply: true, doctorFindings: [], curationPlans: [], now: "2026-06-13T05:00:00.000Z" });
      expect(unsafe.reopenedResolvedCount).toBe(1);
    });
  });
});
