import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AdoptionHookEventRow,
  AdoptionNoSkillCloseoutRow,
  SkillCandidate,
  SkillCurationPlan,
  SkillForgeCluster,
  SkillForgeFeedback,
  SkillImprovementRecommendation,
  SkillOutcomeEvent,
  SkillUsageRecord,
  SkillAttributionEvent
} from "@serai/core";
import { computeSkillAdoption, createDemoDataset, createSkillAttributionEvent, createSkillLoadAttributionEvent, DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER } from "@serai/core";
import {
  buildDemoSkillDashboard,
  buildSkillDashboardFromRecords,
  demoReasonForSkillScopeError,
  mapCandidateRow,
  mapImprovementRow,
  parseSkillImprovementVerdict,
  resolveSkillsView,
  SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT,
  SKILL_ADOPTION_EVENT_ROW_LIMIT,
  type SkillImprovementDbRow
} from "../lib/dao/skills-projection";
import {
  listSkillDashboard,
  recordSkillCandidateAction,
  recordSkillCurationRun,
  recordSkillForgeReview,
  recordSkillRecommendationDismissal
} from "../lib/dao/skills";
import * as dbModule from "../lib/db";
import { resetDbClientForTesting, type DbClient } from "../lib/db";
import * as runtimeStoreModule from "../lib/runtime-store";

const scope = {
  workspaceId: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000002",
  ownerId: "00000000-0000-4000-8000-000000000003",
  workspaceName: "Northwind",
  projectName: "Serai Agent Hub"
};
// The skills DAO is three modules (A-WEB-SKILLS-DAO-SPLIT): the auth-walled actions, the record
// read and the row persistence. A source pin states a fact about the DAO as a whole, so it reads
// all three; a negative pin therefore covers the split-out modules too.
const daoSource = ["../lib/dao/skills.ts", "../lib/dao/skills-read.ts", "../lib/dao/skills-persistence.ts"]
  .map((relativePath) => readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), relativePath), "utf8"))
  .join("\n");
const projectionSource = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../lib/dao/skills-projection.ts"), "utf8");

function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}

/** Collapse whitespace runs so source-shape assertions pin the FACT, not the indentation. */
function squish(value: string): string {
  return value.replace(/\s+/g, " ");
}

/** The `adoptionHookEvents` row mapper body, isolated so an `id: row.id` assertion cannot be
 * satisfied by a different mapper elsewhere in the file. */
function adoptionHookRowMapper(): string {
  const match = squish(daoSource).match(/const adoptionHookEvents: AdoptionHookEventRow\[\] = .*?\}\)\);/);
  if (!match) throw new Error("adoptionHookEvents row mapper not found in apps/web/lib/dao/skills-read.ts");
  return match[0];
}
const bindingMigrationSource = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../supabase/migrations/20260529000100_skill_candidate_audience_rls.sql"
  ),
  "utf8"
);

function candidate(overrides: Partial<SkillCandidate> = {}): SkillCandidate {
  return {
    id: "00000000-0000-4000-8000-000000000301",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    sessionId: "00000000-0000-4000-8000-000000000201",
    actorId: "00000000-0000-4000-8000-000000000101",
    name: "repo workflow operations",
    description: "Create an umbrella skill for repeatable repo work.",
    triggerReason: "Human explicitly requested durable skill generation.",
    status: "candidate",
    origin: "background-review",
    sourceReceiptIds: ["00000000-0000-4000-8000-000000000211"],
    evidence: {
      skillForge: {
        action: "add-support-file",
        confidence: 0.91,
        targetSkillName: "serai-skill-forge",
        signals: [{ kind: "repo-convention", description: "Repo gates are mandatory." }],
        supportFiles: [{ path: "references/repo-workflow-notes.md" }]
      }
    },
    draftManifest: {},
    draftContent: "# repo workflow operations",
    createdAt: "2026-05-19T12:00:00.000Z",
    updatedAt: "2026-05-19T12:15:00.000Z",
    ...overrides
  };
}

function usage(overrides: Partial<SkillUsageRecord> = {}): SkillUsageRecord {
  return {
    id: "usage_00000000-0000-4000-8000-000000000301",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    skillId: "00000000-0000-4000-8000-000000000301",
    name: "repo workflow operations",
    origin: "background-review",
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 2,
    useCount: 1,
    patchCount: 0,
    createdAt: "2026-05-19T12:00:00.000Z",
    updatedAt: "2026-05-19T12:15:00.000Z",
    ...overrides
  };
}

function cluster(overrides: Partial<SkillForgeCluster> = {}): SkillForgeCluster {
  return {
    id: "00000000-0000-4000-8000-000000000401",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    workflowFingerprint: "workflow-fingerprint",
    observationIds: [
      "00000000-0000-4000-8000-000000000501",
      "00000000-0000-4000-8000-000000000502",
      "00000000-0000-4000-8000-000000000503"
    ],
    observationCount: 3,
    sessionCount: 2,
    actorIds: ["00000000-0000-4000-8000-000000000101"],
    signalKinds: ["tool-sequence"],
    recommendedAction: "create-umbrella-skill",
    confidence: 0.87,
    createdAt: "2026-05-19T12:00:00.000Z",
    updatedAt: "2026-05-19T12:20:00.000Z",
    ...overrides
  };
}

function feedback(overrides: Partial<SkillForgeFeedback> = {}): SkillForgeFeedback {
  return {
    id: "00000000-0000-4000-8000-000000000601",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    clusterId: "00000000-0000-4000-8000-000000000401",
    signalKind: "tool-sequence",
    verdict: "ignored",
    oldWeight: 0.2,
    newWeight: 0.1775,
    mergeThreshold: 0.84,
    reasonCode: "ignored-dashboard",
    createdAt: "2026-05-19T12:25:00.000Z",
    ...overrides
  };
}

function improvement(overrides: Partial<SkillImprovementRecommendation> = {}): SkillImprovementRecommendation {
  return {
    id: "00000000-0000-4000-8000-000000000701",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    skillId: "00000000-0000-4000-8000-000000000301",
    skillName: "repo workflow operations",
    sources: [
      {
        kind: "staleness",
        detail: "Support file references a missing workflow note.",
        evidence: "references/repo-workflow-notes.md"
      }
    ],
    verdict: null,
    status: "open",
    createdAt: "2026-05-19T12:05:00.000Z",
    updatedAt: "2026-05-19T12:22:00.000Z",
    ...overrides
  };
}

function curationPlan(): SkillCurationPlan {
  return {
    generatedAt: "2026-05-19T12:20:00.000Z",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actions: [
      {
        type: "keep",
        skillId: "00000000-0000-4000-8000-000000000301",
        skillName: "repo workflow operations",
        reason: "Skill remains recently active or already archived.",
        requiresApproval: false
      }
    ],
    summary: {
      agentCreated: 1,
      pinned: 0,
      stale: 0,
      archive: 0,
      mergeCandidates: 0
    },
    policy: {
      humanAuthoredSkillsUntouched: true,
      pinnedUntouched: true,
      deleteNeverAutomatic: true,
      autoTransitionOrigins: ["background-review", "gardener"],
      staleAfterDays: 30,
      archiveAfterDays: 90
    }
  };
}

describe("apps/web skill dashboard DAO helpers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-19T12:30:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("maps forge evidence into dashboard action, confidence, signals, and support files", () => {
    const dashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates: [candidate()],
      usage: [usage()],
      curationPlan: curationPlan()
    });

    expect(dashboard.source).toBe("supabase");
    expect(dashboard.skills).toHaveLength(1);
    expect(dashboard.skills[0]).toMatchObject({
      name: "repo workflow operations",
      action: "add-support-file",
      confidence: 0.91,
      targetSkill: "serai-skill-forge",
      receipts: ["00000000-0000-4000-8000-000000000211"],
      signals: ["repo-convention"],
      supportFiles: ["references/repo-workflow-notes.md"]
    });
  });

  it("preserves live skill metadata through the Supabase row projection", () => {
    const mapped = mapCandidateRow({
      id: "00000000-0000-4000-8000-000000000301",
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      scope: "project",
      session_id: "00000000-0000-4000-8000-000000000201",
      actor_id: "00000000-0000-4000-8000-000000000101",
      name: "repo workflow operations",
      description: "Create an umbrella skill for repeatable repo work.",
      trigger_reason: "Human explicitly requested durable skill generation.",
      status: "active",
      origin: "agent",
      source_receipt_ids: ["00000000-0000-4000-8000-000000000211"],
      evidence: {},
      metadata: {
        pinned: true,
        lifecycle: {
          state: "pinned",
          updatedAt: "2026-05-19T12:00:00.000Z"
        }
      },
      revision: 0,
      draft_manifest: {},
      draft_content: "# repo workflow operations",
      duplicate_of: null,
      model_provider: null,
      model_name: null,
      draft_prompt_hash: null,
      validation_result: {},
      created_at: "2026-05-19T12:00:00.000Z",
      updated_at: "2026-05-19T12:15:00.000Z"
    });

    expect(mapped.metadata).toEqual({
      pinned: true,
      lifecycle: {
        state: "pinned",
        updatedAt: "2026-05-19T12:00:00.000Z"
      }
    });
  });

  it("derives stats from candidate status and usage records", () => {
    const dashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates: [candidate(), candidate({ id: "00000000-0000-4000-8000-000000000302", status: "active", origin: "human" })],
      usage: [usage(), usage({ skillId: "00000000-0000-4000-8000-000000000302", agentCreated: false, pinned: true, origin: "human" })],
      curationPlan: curationPlan()
    });

    expect(dashboard.stats).toEqual(
      expect.arrayContaining([
        { label: "Candidates", value: "1", detail: "Awaiting manual review or authored body" },
        { label: "Active", value: "1", detail: "Durable procedural memory" },
        { label: "Agent-created", value: "1", detail: "Eligible for forge curation" }
      ])
    );
  });

  it("projects skill outcome effectiveness with capped evidence from usage metadata", () => {
    const dashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates: [candidate()],
      usage: [
        usage({
          outcomes: { helped: 3, neutral: 1, misled: 1, stale: 0 },
          lastOutcomeAt: "2026-05-18T12:30:00.000Z",
          metadata: {
            skillOutcomeEvidence: [
              {
                outcome: "helped",
                recordedAt: "2026-05-18T12:30:00.000Z",
                note: "closed the loop"
              }
            ]
          }
        })
      ],
      curationPlan: curationPlan()
    });

    expect(dashboard.skills[0]?.effectiveness).toMatchObject({
      hasOutcomeData: true,
      outcomes: { helped: 3, neutral: 1, misled: 1, stale: 0 },
      lastOutcomeAge: "24h ago",
      evidence: [expect.objectContaining({ outcome: "helped", note: "closed the loop" })]
    });
    expect(dashboard.skills[0]?.effectiveness.score).toEqual(expect.any(Number));
  });

  it("does not show default effectiveness score noise when no outcomes exist", () => {
    const dashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates: [candidate()],
      usage: [usage({ outcomes: undefined, lastOutcomeAt: undefined })],
      curationPlan: curationPlan()
    });

    expect(dashboard.skills[0]?.effectiveness).toMatchObject({
      hasOutcomeData: false,
      outcomes: { helped: 0, neutral: 0, misled: 0, stale: 0 },
      evidence: []
    });
    expect(dashboard.skills[0]?.effectiveness.score).toBeUndefined();
  });

  it("projects gardener settings with default-off semantics", () => {
    const defaultDashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates: [candidate()],
      usage: [usage()],
      curationPlan: curationPlan()
    });
    expect(defaultDashboard.gardener).toMatchObject({
      enabled: false,
      intervalHours: 168,
      maxRecommendations: 25,
      repairAdapter: DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER
    });
    expect(DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER).toBe("codex/gpt-6-astra/high");

    const enabledDashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      workspaceSettings: {
        gardener: {
          enabled: true,
          intervalHours: 24,
          maxRecommendationsPerPass: 4,
          repairProviderAdapter: "codex/gpt-5.5/high"
        }
      },
      candidates: [candidate()],
      usage: [usage()],
      curationPlan: curationPlan()
    });
    expect(enabledDashboard.gardener).toMatchObject({
      enabled: true,
      intervalHours: 24,
      maxRecommendations: 4,
      repairAdapter: "codex/gpt-5.5/high"
    });
  });

  // The two client components render a gardener placeholder before workspace settings load.
  // They cannot import @serai/core (that would pull the hub core into the browser bundle), so
  // the literal is duplicated. Pin the duplicates to the core default here — a codex default
  // swap (gpt-5.6-sol -> gpt-6-astra) must not leave the UI advertising a retired model.
  it.each([
    ["../app/app/settings/gardener-settings-card.tsx", "defaultGardener"],
    ["../app/app/skills/skills-client.tsx", "disabledGardener"]
  ])("keeps the %s client gardener placeholder on the core default adapter", (relativePath, constantName) => {
    const source = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), relativePath), "utf8");
    const block = squish(source).match(new RegExp(`const ${constantName}[^=]*= \\{.*?\\};`))?.[0];

    expect(block, `${constantName} not found in ${relativePath}`).toBeDefined();
    expect(block).toContain(`repairAdapter: "${DEFAULT_CODEX_FLEET_PROVIDER_ADAPTER}"`);
    expect(block).not.toMatch(/gpt-5\.6-sol/);
  });

  it("projects the latest gardener run receipt and delegated repair task", () => {
    const dashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates: [candidate()],
      usage: [usage()],
      gardenerRunReceipts: [
        {
          id: "00000000-0000-4000-8000-000000000801",
          tool_name: "hub_gardener_run",
          status: "executed",
          metadata: {
            recommendationCount: 3,
            candidateRecommendationCount: 2,
            reactivatedRecommendationCount: 1
          },
          started_at: "2026-05-19T11:00:00.000Z",
          completed_at: "2026-05-19T11:01:00.000Z"
        }
      ],
      gardenerWorkflowTasks: [
        {
          id: "00000000-0000-4000-8000-000000000802",
          status: "queued",
          title: "Delegated task: gardener",
          source_receipt_ids: ["00000000-0000-4000-8000-000000000801"],
          metadata: { kind: "gardener-pass" },
          updated_at: "2026-05-19T11:02:00.000Z"
        }
      ],
      curationPlan: curationPlan()
    });

    expect(dashboard.gardenerRun).toEqual({
      hasRun: true,
      receiptId: "00000000-0000-4000-8000-000000000801",
      status: "executed",
      lastRunAt: "2026-05-19T11:01:00.000Z",
      recommendationCount: 3,
      candidateRecommendationCount: 2,
      reactivatedRecommendationCount: 1,
      delegatedTask: {
        id: "00000000-0000-4000-8000-000000000802",
        status: "queued",
        title: "Delegated task: gardener",
        updatedAt: "2026-05-19T11:02:00.000Z"
      }
    });
  });

  it("reports that the gardener has never run when no receipt exists", () => {
    const dashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates: [candidate()],
      usage: [usage()],
      curationPlan: curationPlan()
    });

    expect(dashboard.gardenerRun).toMatchObject({
      hasRun: false,
      recommendationCount: 0,
      candidateRecommendationCount: 0,
      reactivatedRecommendationCount: 0
    });
  });

  it("surfaces Skill Forge clusters for human review", () => {
    const dashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates: [candidate()],
      usage: [usage()],
      clusters: [cluster()],
      curationPlan: curationPlan()
    });

    expect(dashboard.forgeClusters).toEqual([
      expect.objectContaining({
        id: "00000000-0000-4000-8000-000000000401",
        recommendedAction: "create-umbrella-skill",
        kind: "cluster",
        observationCount: 3,
        sessionCount: 2,
        dismissed: false,
        signals: ["tool-sequence"]
      })
    ]);
  });

  it("surfaces dismissible recommendation metadata from Skill Forge clusters", () => {
    const dashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates: [candidate()],
      usage: [usage()],
      clusters: [
        cluster({
          metadata: {
            kind: "skill-forge-recommendation",
            tier: "cluster-backed",
            candidateName: "repo closeout loop",
            description: "Capture repeated repo verification and commit closeout.",
            triggerReason: "The agent repeated the closeout loop.",
            sourceReceiptIds: ["00000000-0000-4000-8000-000000000211"],
            signals: [{ kind: "tool-sequence", weight: 0.2, description: "Repeated tools." }]
          }
        })
      ],
      feedback: [feedback()],
      curationPlan: curationPlan()
    });

    expect(dashboard.forgeClusters[0]).toMatchObject({
      kind: "recommendation",
      candidateName: "repo closeout loop",
      tier: "cluster-backed",
      sourceReceiptIds: [expect.stringMatching(/^opaque:sourceReceiptIds:/)],
      dismissed: true,
      dismissReason: "ignored-dashboard",
      signals: ["tool-sequence"]
    });
  });

  it("surfaces scoped skill improvement signals for the dashboard inbox", () => {
    const dashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates: [candidate()],
      usage: [usage()],
      skillImprovements: [
        improvement({
          verdict: { kind: "keep", reason: "Curation kept the skill active.", decidedAt: "2026-05-19T12:21:00.000Z" }
        }),
        improvement({
          id: "00000000-0000-4000-8000-000000000702",
          projectId: "00000000-0000-4000-8000-000000000099",
          skillName: "out of scope skill",
          updatedAt: "2026-05-19T12:23:00.000Z"
        }),
        improvement({
          id: "00000000-0000-4000-8000-000000000703",
          skillName: "resolved skill",
          status: "resolved",
          updatedAt: "2026-05-19T12:24:00.000Z"
        }),
        improvement({
          id: "00000000-0000-4000-8000-000000000705",
          skillName: "in-progress skill",
          status: "in-progress",
          updatedAt: "2026-05-19T12:26:00.000Z"
        }),
        improvement({
          id: "00000000-0000-4000-8000-000000000704",
          skillName: "dismissed skill",
          status: "dismissed",
          dismissReason: "handled elsewhere",
          updatedAt: "2026-05-19T12:25:00.000Z"
        })
      ],
      curationPlan: curationPlan()
    });

    expect(dashboard.skillImprovements.map((item) => item.status)).toEqual(["in-progress", "open"]);
    expect(dashboard.skillImprovements).toEqual([
      expect.objectContaining({
        id: "00000000-0000-4000-8000-000000000705",
        skillName: "in-progress skill",
        status: "in-progress"
      }),
      expect.objectContaining({
        id: "00000000-0000-4000-8000-000000000701",
        skillId: "00000000-0000-4000-8000-000000000301",
        skillName: "repo workflow operations",
        status: "open",
        // ctx-audit-v1 P4c: the woke verdict now surfaces through the dashboard instead of a
        // hardcoded null (regression for F-WEB-SKILL-IMPROVEMENT-VERDICT-DROPPED-001).
        verdict: { kind: "keep", reason: "Curation kept the skill active.", decidedAt: "2026-05-19T12:21:00.000Z" },
        sourceKinds: ["staleness"],
        sourceDetails: ["Support file references a missing workflow note."],
        sourceEvidence: [expect.stringMatching(/^opaque:evidence:/)]
      })
    ]);
    expect(dashboard.skillImprovementInbox.map((item) => item.status)).toEqual(["in-progress", "dismissed", "resolved", "open"]);
    expect(dashboard.skillImprovementInbox[1]).toMatchObject({
      id: "00000000-0000-4000-8000-000000000704",
      dismissReason: "handled elsewhere"
    });
  });

  it("keeps Skill Forge v2 fields and receipts wired through the Supabase DAO", () => {
    expect(daoSource).toContain("evidence, metadata, duplicate_of, model_provider, model_name, draft_prompt_hash, validation_result");
    expect(daoSource).toContain("metadata: candidate.metadata ?? {}");
    expect(daoSource).toContain("draft_content, embedding, duplicate_of, model_provider");
    expect(daoSource).toContain('from("tool_call_receipts")');
    expect(daoSource).toContain("insertForgeReceipt(client, scope, evaluation.receipt)");
    expect(daoSource).toContain("insertForgeReview(db.client, scope, evaluation)");
    expect(daoSource).toContain('from("skill_forge_clusters")');
    expect(daoSource).toContain("materializeSkillForgeRecommendationCluster(evaluation)");
    expect(daoSource).toContain("validation: evaluation.recommendation ?? {}");
    expect(daoSource).toContain('from("skill_forge_feedback")');
    expect(daoSource).toContain("recordSkillRecommendationDismissal");
    expect(daoSource).toContain('from("skill_improvements")');
    expect(daoSource).toContain('from("workspaces")');
    expect(daoSource).toContain('select("settings")');
    expect(daoSource).toContain('eq("tool_name", "hub_gardener_run")');
    expect(daoSource).toContain('from("workflow_tasks")');
    expect(daoSource).toContain("source_receipt_ids");
    expect(daoSource).toContain("outcomes, last_outcome_at");
    expect(daoSource).toContain("const SKILL_IMPROVEMENT_INBOX_LIMIT = 200");
    expect(daoSource).toContain("const SKILL_IMPROVEMENT_COLUMNS");
    expect(daoSource).toContain('improvementsQuery.order("updated_at", { ascending: false }).limit(SKILL_IMPROVEMENT_INBOX_LIMIT)');
    expect(daoSource).toContain('actionableImprovementsQuery.order("updated_at", { ascending: false }).limit(SKILL_DASHBOARD_ROW_LIMIT)');
    expect(daoSource).toContain('.in("status", ["open", "in-progress"])');
    expect(daoSource).toContain("improvementsById.set(row.id, row)");
    expect(projectionSource).toContain("effectivenessScore as skillEffectivenessScore");
    expect(projectionSource).toContain("skillOutcomeEvidence");
    expect(daoSource).toContain("resolveSkillImprovementOnStore");
    expect(daoSource).toContain("hub_dismiss_skill_improvement");
    expect(daoSource).toContain("mapImprovementRow");
    // Authority flip / agent-first (skill-forge.model-authority.v1): there is no standalone
    // dashboard mint path at all — skills originate only from agent-created recommendations.
    expect(daoSource).not.toContain("createSkillCandidateRecord");
  });

  // S6: the reuse-after-change readout refuses to infer an edit from `candidate.updatedAt`, so
  // without an explicit content-change feed it reports `insufficient-data` forever. These two
  // cases pin both halves of the wiring: the projection consumes the feed, and the DAO reads it.
  it("scores reuse-after-change from the skill content-change ledger", () => {
    const skill = candidate({ id: "00000000-0000-4000-8000-000000000901", status: "active" });
    const dashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates: [skill],
      usage: [usage({ skillId: skill.id })],
      skillResourceVersions: [{
        id: "00000000-0000-4000-8000-000000000902",
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        resourceKind: "skill",
        resourceId: skill.id,
        resourceName: skill.name,
        version: 1,
        operation: "update",
        status: "active",
        sourceReceiptIds: [],
        contentHash: "hash-reuse-after-change",
        snapshot: {},
        changeSummary: "Content changed",
        createdAt: "2026-05-19T10:00:00.000Z"
      }],
      skillAttributionEvents: [createSkillLoadAttributionEvent({
        skill,
        sourceKind: "hub_use_skill",
        actorId: "00000000-0000-4000-8000-000000000101",
        sessionId: "00000000-0000-4000-8000-000000000201",
        occurredAt: "2026-05-19T11:00:00.000Z"
      })]
    });

    // Before the DAO fed `resourceVersions` this was permanently "insufficient-data".
    expect(dashboard.skillAdoption.reuseAfterChange).toMatchObject({
      status: "scored",
      changedSkills: 1,
      reusedSkills: 1
    });
    expect(dashboard.skillAdoption.reuseAfterChange.bySkill[0]).toMatchObject({
      skillId: skill.id,
      reuseAfterChange: true,
      latestChangeAt: "2026-05-19T10:00:00.000Z"
    });
  });

  it("reads the skill content-change ledger tenant-scoped and row-capped", () => {
    const start = daoSource.indexOf("let skillResourceVersions: ResourceVersionRecord[] = [];");
    expect(start, "missing skill resource_versions read").toBeGreaterThanOrEqual(0);
    const query = squish(daoSource.slice(start, daoSource.indexOf("// Alignment preserves", start)));

    expect(query).toContain('.from("resource_versions")');
    expect(query).toContain('.eq("workspace_id", scope.workspaceId)');
    expect(query).toContain('.eq("resource_kind", "skill")');
    expect(query).toContain('applyGlobalOrProjectScope(versionsQuery, scope.projectId, { unscoped: "global-only" })');
    const kitSource = readFileSync(new URL("../lib/dao/scope-kit.ts", import.meta.url), "utf8");
    expect(kitSource).toContain("`scope.eq.global,project_id.eq.${projectId}`");
    expect(kitSource).toContain('.eq("scope", "global")');
    expect(query).toContain(".limit(SKILL_ADOPTION_EVENT_ROW_LIMIT)");
    const selectedColumns = query.match(/\.select\(\s*"([^"]+)"\s*\)/)?.[1]
      ?.split(",")
      .map((column) => column.trim());
    expect(selectedColumns).toEqual([
      "workspace_id",
      "project_id",
      "scope",
      "resource_kind",
      "resource_id",
      "created_at"
    ]);
    expect(squish(projectionSource)).toContain("resourceVersions: input.skillResourceVersions ?? []");
  });

  it("keeps skill support-file reads tenant-scoped with the dashboard candidates", () => {
    const supportFilesStart = daoSource.indexOf("const supportQuery = client");
    expect(supportFilesStart, "missing skill_support_files query").toBeGreaterThanOrEqual(0);
    const supportFilesQuery = daoSource.slice(supportFilesStart, daoSource.indexOf("if (supportResult.error)", supportFilesStart));

    expect(supportFilesQuery).toContain('.eq("workspace_id", scope.workspaceId)');
    expect(supportFilesQuery).toContain("applySkillProjectScope(supportQuery, scope.projectId)");
    expect(supportFilesQuery).toContain('.in("candidate_id", candidateIds)');
    expect(daoSource).toContain('applyGlobalOrProjectScope(query, projectId, { unscoped: "all" })');
  });

  it("owns seat-private candidate bindings in the database trigger instead of a dead DAO insert path", () => {
    expect(daoSource).not.toContain("insertSkillCandidate");
    expect(bindingMigrationSource).toContain("create trigger skill_candidate_resource_binding_insert");
    expect(bindingMigrationSource).toContain("audience,");
    expect(bindingMigrationSource).toContain("'seat-private'");
    expect(bindingMigrationSource).toContain("seat_owner_id");
  });

  it("builds a demo dashboard from the in-repo dataset", () => {
    const dashboard = buildDemoSkillDashboard("no-supabase-env");

    expect(dashboard.source).toBe("demo");
    expect(dashboard.workspaceId).toBe("ws_demo");
    expect(dashboard.projectId).toBe("proj_serai");
    expect(dashboard.skills.length).toBeGreaterThan(0);
    expect(dashboard.rules.join(" ")).toContain("no_skill_reason");
  });

  it.each([
    [{}, "Workspace not found."],
    [{ workspaceId: "ws_demo", projectId: "proj_serai" }, "Project not found."],
    [{ workspaceId: "northwind", projectId: "serai" }, "Workspace not found."]
  ])("falls back to demo only for the default missing Supabase scope", (input, message) => {
    expect(demoReasonForSkillScopeError(input, message)).toBe("missing-supabase-scope");
  });

  it.each([
    [{ workspaceId: "other" }, "Workspace not found."],
    [{ projectId: "other" }, "Project not found."],
    [{}, "permission denied"]
  ])("keeps non-default Supabase scope errors visible", (input, message) => {
    expect(demoReasonForSkillScopeError(input, message)).toBeUndefined();
  });
});

describe("skill improvement verdict projection (ctx-audit-v1 P4c wake)", () => {
  function improvementRow(overrides: Partial<SkillImprovementDbRow> = {}): SkillImprovementDbRow {
    return {
      id: "00000000-0000-4000-8000-000000000701",
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      scope: "project",
      skill_id: "00000000-0000-4000-8000-000000000301",
      cluster_id: null,
      cluster_revision: null,
      recommended_action: null,
      skill_name: "repo workflow operations",
      sources: [{ kind: "curation", detail: "Curation flagged the skill." }],
      verdict: null,
      status: "open",
      resolved_by: null,
      dismiss_reason: null,
      created_at: "2026-05-19T12:05:00.000Z",
      updated_at: "2026-05-19T12:22:00.000Z",
      ...overrides
    };
  }

  it("parses a well-formed verdict jsonb into the typed shape", () => {
    expect(
      parseSkillImprovementVerdict({ kind: "merge", reason: "Duplicate of the umbrella skill.", decidedAt: "2026-05-19T12:00:00.000Z" })
    ).toEqual({ kind: "merge", reason: "Duplicate of the umbrella skill.", decidedAt: "2026-05-19T12:00:00.000Z" });
  });

  const malformedVerdicts: Array<[unknown, string]> = [
    [null, "null column"],
    [undefined, "missing column"],
    [{ kind: "keep", reason: "no timestamp" }, "missing decidedAt"],
    [{ kind: "not-a-kind", reason: "x", decidedAt: "2026-05-19T12:00:00.000Z" }, "kind outside the enum"],
    [{ kind: "keep", reason: 42, decidedAt: "2026-05-19T12:00:00.000Z" }, "non-string reason"],
    [["keep"], "array, not object"],
    ["keep", "primitive string"]
  ];
  it.each(malformedVerdicts)("reads back null for a malformed verdict (%s)", (value) => {
    expect(parseSkillImprovementVerdict(value)).toBeNull();
  });

  it("surfaces a populated verdict through mapImprovementRow", () => {
    const mapped = mapImprovementRow(
      improvementRow({ verdict: { kind: "deprecate", reason: "Superseded by a newer skill.", decidedAt: "2026-05-19T12:10:00.000Z" } })
    );
    expect(mapped.verdict).toEqual({ kind: "deprecate", reason: "Superseded by a newer skill.", decidedAt: "2026-05-19T12:10:00.000Z" });
  });

  it("keeps a legacy null verdict row null (no fabricated verdict)", () => {
    expect(mapImprovementRow(improvementRow()).verdict).toBeNull();
  });

  it("maps a targetless Forge proposal into the same improvement inbox contract", () => {
    expect(mapImprovementRow(improvementRow({
      skill_id: null,
      cluster_id: "00000000-0000-4000-8000-000000000401",
      cluster_revision: 3,
      recommended_action: "create-umbrella-skill",
      skill_name: "release-verification-workflow",
      sources: [{ kind: "forge-cluster", detail: "5 observations across 3 sessions" }]
    }))).toMatchObject({
      skillId: undefined,
      clusterId: "00000000-0000-4000-8000-000000000401",
      clusterRevision: 3,
      recommendedAction: "create-umbrella-skill",
      skillName: "release-verification-workflow",
      sources: [{ kind: "forge-cluster", detail: "5 observations across 3 sessions" }]
    });
  });
});

describe("listSkillDashboard read fan-out", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /**
   * The dashboard resolves the viewer's audience from the runtime snapshot before it reads a skill
   * table (RDM1001-15). Seat the session user as the workspace owner there, so these tests get past
   * the wall and exercise the reads behind it.
   */
  function seatSessionUserInRuntimeSnapshot() {
    const demo = createDemoDataset();
    const template = demo.members.find((member) => member.role === "owner");
    if (!template) throw new Error("demo dataset no longer seats an owner; pick another member fixture");
    const dataset = {
      ...demo,
      members: [...demo.members, { ...template, id: "member_dashboard_owner", workspaceId: scope.workspaceId, userId: scope.ownerId }],
      resourceMarkingHorizons: []
    };
    return vi.spyOn(runtimeStoreModule, "loadRuntimeStore")
      .mockResolvedValue({ snapshot: () => dataset } as unknown as Awaited<ReturnType<typeof runtimeStoreModule.loadRuntimeStore>>);
  }

  it("starts every independent base read before any one of them resolves", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    seatSessionUserInRuntimeSnapshot();
    const gatedTables = new Set([
      "skill_candidates",
      "skill_usage_records",
      "skill_forge_reviews",
      "skill_forge_clusters",
      "skill_forge_feedback",
      "tool_call_receipts",
      "workflow_tasks",
      "skill_improvements"
    ]);
    const gates: Array<ReturnType<typeof deferred<{ data: []; error: null }>>> = [];
    const started: string[] = [];

    class Query {
      private columns = "";
      constructor(private readonly table: string) {}
      select(columns = "") { this.columns = columns; return this; }
      eq() { return this; }
      is() { return this; }
      or() { return this; }
      in() { return this; }
      order() { return this; }
      limit() { return this; }
      private result() {
        if (this.table === "workspaces" && this.columns !== "settings") {
          return { data: [{ id: scope.workspaceId, owner_id: scope.ownerId, name: scope.workspaceName }], error: null };
        }
        if (this.table === "projects") {
          return { data: [{ id: scope.projectId, workspace_id: scope.workspaceId, owner_id: scope.ownerId, name: scope.projectName }], error: null };
        }
        if (this.table === "workspace_members") {
          return { data: [{ workspace_id: scope.workspaceId, user_id: scope.ownerId, status: "active" }], error: null };
        }
        return { data: [], error: null };
      }
      private waitForBaseRead() {
        const isBaseRead = gatedTables.has(this.table) || (this.table === "workspaces" && this.columns === "settings");
        // tool_call_receipts is queried again by the adoption phase; gate only the gardener read.
        const shouldGate = isBaseRead && started.length < 10;
        if (!shouldGate) return Promise.resolve(this.result());
        const gate = deferred<{ data: []; error: null }>();
        gates.push(gate);
        started.push(this.table);
        return gate.promise;
      }
      maybeSingle() {
        return this.table === "workspaces" && this.columns === "settings"
          ? this.waitForBaseRead()
          : Promise.resolve({ data: this.result().data[0] ?? null, error: null });
      }
      then<TResult1 = unknown, TResult2 = never>(
        onfulfilled?: ((value: { data: unknown[]; error: null }) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) {
        return this.waitForBaseRead().then(onfulfilled, onrejected);
      }
    }

    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: { getUser: async () => ({ data: { user: { id: scope.ownerId } }, error: null }) },
        from: (table: string) => new Query(table)
      }
    } as unknown as DbClient);

    let settled = false;
    const dashboardPromise = listSkillDashboard({ workspaceId: scope.workspaceId, projectId: scope.projectId })
      .finally(() => { settled = true; });

    await vi.waitFor(() => expect(started).toHaveLength(10));
    expect(settled).toBe(false);
    expect(started).toEqual(expect.arrayContaining([
      "skill_candidates",
      "skill_usage_records",
      "skill_forge_reviews",
      "skill_forge_clusters",
      "skill_forge_feedback",
      "workspaces",
      "tool_call_receipts",
      "workflow_tasks",
      "skill_improvements",
      "skill_improvements"
    ]));

    for (const gate of gates) gate.resolve({ data: [], error: null });
    await expect(dashboardPromise).resolves.toMatchObject({ kind: "ok" });
  });

  // The ten base reads in the order the sequential dashboard awaited them. That order is the
  // contract for WHICH failure the caller sees, whatever order the answers arrive in.
  const BASE_READS = [
    "skill_candidates",
    "skill_usage_records",
    "skill_forge_reviews",
    "skill_forge_clusters",
    "skill_forge_feedback",
    "workspaces.settings",
    "tool_call_receipts.gardener",
    "workflow_tasks",
    "skill_improvements",
    "skill_improvements.actionable"
  ] as const;
  type BaseRead = (typeof BASE_READS)[number];

  /** A tenant client whose base reads fail with `<read> failed`, after the delay given for the read. */
  function dashboardDbFailing(failures: Partial<Record<BaseRead, number>>) {
    const started: string[] = [];
    class Query {
      private columns = "";
      private gardener = false;
      private actionable = false;
      constructor(private readonly table: string) {}
      select(columns = "") { this.columns = columns; return this; }
      eq(column?: string, value?: string) {
        if (column === "tool_name" && value === "hub_gardener_run") this.gardener = true;
        return this;
      }
      is() { return this; }
      or() { return this; }
      in(column?: string) {
        if (this.table === "skill_improvements" && column === "status") this.actionable = true;
        return this;
      }
      order() { return this; }
      limit() { return this; }
      private read(): string {
        if (this.table === "workspaces" && this.columns === "settings") return "workspaces.settings";
        if (this.table === "tool_call_receipts" && this.gardener) return "tool_call_receipts.gardener";
        if (this.table === "skill_improvements" && this.actionable) return "skill_improvements.actionable";
        return this.table;
      }
      private rows(): unknown[] {
        if (this.table === "workspaces") return [{ id: scope.workspaceId, owner_id: scope.ownerId, name: scope.workspaceName }];
        if (this.table === "projects") return [{ id: scope.projectId, workspace_id: scope.workspaceId, owner_id: scope.ownerId, name: scope.projectName }];
        if (this.table === "workspace_members") return [{ workspace_id: scope.workspaceId, user_id: scope.ownerId, status: "active" }];
        return [];
      }
      private async answer(single: boolean) {
        const read = this.read();
        const delayMs = failures[read as BaseRead];
        if (delayMs === undefined) return { data: single ? this.rows()[0] ?? null : this.rows(), error: null };
        started.push(read);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return { data: null, error: { message: `${read} failed` } };
      }
      maybeSingle() { return this.answer(true); }
      then<TResult1 = unknown, TResult2 = never>(
        onfulfilled?: ((value: { data: unknown; error: { message: string } | null }) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) {
        return this.answer(false).then(onfulfilled, onrejected);
      }
    }
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue({
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: { getUser: async () => ({ data: { user: { id: scope.ownerId } }, error: null }) },
        from: (table: string) => new Query(table)
      }
    } as unknown as DbClient);
    return { started };
  }

  it.each(BASE_READS)("surfaces a failed %s read as that read's backend error", async (read) => {
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    seatSessionUserInRuntimeSnapshot();
    dashboardDbFailing({ [read]: 0 });

    await expect(listSkillDashboard({ workspaceId: scope.workspaceId, projectId: scope.projectId }))
      .resolves.toEqual({ kind: "error", message: `${read} failed`, errorOrigin: "backend" });
  });

  it.each(BASE_READS.slice(1).map((later, index) => [BASE_READS[index]!, later] as const))(
    "reports the %s failure ahead of a %s failure that answers first",
    async (earlier, later) => {
      vi.stubEnv("SERAI_ACCESS_MODE", "open");
      seatSessionUserInRuntimeSnapshot();
      dashboardDbFailing({ [earlier]: 40, [later]: 0 });

      await expect(listSkillDashboard({ workspaceId: scope.workspaceId, projectId: scope.projectId }))
        .resolves.toEqual({ kind: "error", message: `${earlier} failed`, errorOrigin: "backend" });
    }
  );

  it("reports the first read's failure when every base read fails and the last answers first", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    seatSessionUserInRuntimeSnapshot();
    dashboardDbFailing(Object.fromEntries(BASE_READS.map((read, index) => [read, (BASE_READS.length - index) * 5])));

    await expect(listSkillDashboard({ workspaceId: scope.workspaceId, projectId: scope.projectId }))
      .resolves.toEqual({ kind: "error", message: "skill_candidates failed", errorOrigin: "backend" });
  });

  it("starts no skill read for a session user the runtime snapshot does not seat", async () => {
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    vi.spyOn(runtimeStoreModule, "loadRuntimeStore")
      .mockResolvedValue({ snapshot: () => createDemoDataset() } as unknown as Awaited<ReturnType<typeof runtimeStoreModule.loadRuntimeStore>>);
    const { started } = dashboardDbFailing(Object.fromEntries(BASE_READS.map((read) => [read, 0])));

    await expect(listSkillDashboard({ workspaceId: scope.workspaceId, projectId: scope.projectId }))
      .resolves.toMatchObject({ kind: "error", status: 403 });
    expect(started).toEqual([]);
  });
});

describe("apps/web skill mutation DAOs — write auth wall (F-WEB-SKILL-MUTATION-AUTH-WALL-001)", () => {
  const ENV_KEYS = [
    "NEXT_PUBLIC_SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "SERAI_FORCE_DEMO",
    "SUPABASE_URL",
    "SERAI_STORE_PATH",
    "SERAI_RUNTIME_MODE"
  ];
  const original: Record<string, string | undefined> = {};

  // A live-looking Supabase client with NO authenticated session. The wall verifies identity via
  // auth.getUser before any tenant table read; from() throws so a regression that reads first fails.
  function unauthenticatedSupabaseDb(): DbClient {
    return {
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: {
          getUser: async () => ({ data: { user: null }, error: { message: "no session" } })
        },
        from: () => {
          throw new Error("Unauthenticated skill mutation must not reach table reads.");
        }
      }
    } as unknown as DbClient;
  }

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it.each([
    ["recordSkillForgeReview", () => recordSkillForgeReview({})],
    [
      "recordSkillRecommendationDismissal",
      () => recordSkillRecommendationDismissal({ recommendationId: "cluster_forge_repeat", reason: "ignored-dashboard" })
    ],
    ["recordSkillCurationRun", () => recordSkillCurationRun({})],
    [
      "recordSkillCandidateAction",
      () => recordSkillCandidateAction({ skillId: "00000000-0000-4000-8000-0000000003aa", action: "approve" })
    ]
  ])("%s returns 401 (not 404) before any tenant read when Supabase has no authenticated user", async (_name, run) => {
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(unauthenticatedSupabaseDb());

    const result = await run();

    expect(result).toMatchObject({ kind: "error", status: 401 });
    if (result.kind === "error") expect(result.message).toBe("Authentication required.");
  });
});

describe("resolveSkillsView — live errors are never masked with demo data", () => {
  it("returns an explicit error view for a live backend failure (kind 'error')", () => {
    const view = resolveSkillsView({ kind: "error", message: "permission denied for table skill_candidates" });
    expect(view).toEqual({ kind: "error", message: "permission denied for table skill_candidates" });
  });

  it("carries no dashboard payload on error — nothing to mistake for live data", () => {
    const demo = buildDemoSkillDashboard("no-supabase-env");
    const view = resolveSkillsView({ kind: "error", message: "boom" });
    expect(view.kind).toBe("error");
    expect("data" in view).toBe(false);
    // It is emphatically NOT the demo dashboard (the masking bug this guards against).
    expect(JSON.stringify(view)).not.toContain(demo.skills[0]?.name ?? "__no_demo_skill__");
  });

  it("passes real data through unchanged for kind 'ok'", () => {
    const data = buildDemoSkillDashboard("no-supabase-env");
    const view = resolveSkillsView({ kind: "ok", data });
    expect(view).toEqual({ kind: "data", data });
  });

  it("passes demo data through for kind 'demo' (legitimate demo mode, not an error)", () => {
    const data = buildDemoSkillDashboard("no-supabase-env");
    const view = resolveSkillsView({ kind: "demo", reason: "no-supabase-env", data });
    expect(view).toEqual({ kind: "data", data });
  });
});

// skills.continuous-learning.v1 D9 — the adoption readout on the web surface. The dashboard MUST
// feed the exact same core projection the CLI verb uses; these pin the DAO reads (source-level,
// matching this file's existing convention) and the single-definition parity contract.
describe("skill adoption readout (D9)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-06T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the adoption evidence families through the Supabase DAO, capped and scope-filtered", () => {
    expect(daoSource).toContain('from("hook_events")');
    expect(daoSource).toContain(
      '"id, workspace_id, project_id, scope, actor_id, surface, session_id, event_name, created_at, metadata"'
    );
    expect(daoSource).toContain('from("skill_attribution_events")');
    expect(daoSource).toContain(
      '"id, workspace_id, project_id, scope, skill_id, event_kind, evidence_class, source_kind, polarity, confidence, receipt_ids, session_id, run_id, context_snapshot_id, context_render_id, source_event_id, source_hash, metadata, occurred_at, created_at"'
    );
    expect(daoSource).toContain('applyGlobalOrProjectScope(attributionEventsQuery, scope.projectId, { unscoped: "global-only" })');
    const kitSource = readFileSync(new URL("../lib/dao/scope-kit.ts", import.meta.url), "utf8");
    expect(kitSource).toContain("`scope.eq.global,project_id.eq.${projectId}`");
    expect(kitSource).toContain('.eq("scope", "global")');
    expect(daoSource).toContain('eventKind: row.event_kind');
    expect(daoSource).toContain('occurredAt: row.occurred_at');
    expect(daoSource).toContain('from("skill_outcome_events")');
    expect(daoSource).toContain(
      '"id, workspace_id, project_id, scope, skill_id, outcome, recorded_at, session_id, inferred, created_at"'
    );
    expect(daoSource).toContain('eq("tool_name", "hub_evaluate_skill_forge")');
    expect(daoSource).toContain('.select("actor_id, session_id, metadata, started_at")');
    expect(daoSource).toContain("sessionId: row.session_id ?? undefined");
    expect(daoSource).toContain('event.eventKind === "application" && event.sourceKind === "tool_receipt"');
    expect(daoSource).toContain(
      '"id, workspace_id, project_id, actor_id, session_id, tool_name, risk, input_hash, status, started_at, completed_at"'
    );
    // Whitespace is NOT part of the contract — normalize before matching so a reformat cannot turn
    // these red without a behavior change. The facts asserted: the attribution read is ordered
    // newest-first AND capped by the attribution row limit (not the larger event limit) …
    expect(squish(daoSource)).toContain(
      'attributionEventsQuery .order("occurred_at", { ascending: false }) .limit(SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT)'
    );
    expect(daoSource).toContain(".limit(SKILL_ADOPTION_EVENT_ROW_LIMIT)");
    expect(daoSource).toContain('applyGlobalOrProjectScope(adoptionHookEventsQuery, scope.projectId, { unscoped: "global-only" })');
    // … and the hook-event mapper carries the durable row id, which the adoption projection uses
    // to keep sessionless rows apart instead of collapsing them into one synthetic session.
    expect(adoptionHookRowMapper()).toContain("id: row.id");
    expect(adoptionHookRowMapper()).toContain("sessionId: row.session_id");
    // The caps are compile-time literals on both surfaces (the projection reads no env), so the
    // web DAO and the core snapshot cannot diverge on a host that sets SERAI_REFRESH_*_WINDOW.
    expect(SKILL_ADOPTION_EVENT_ROW_LIMIT).toBe(2000);
    expect(SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT).toBe(1000);
    expect(daoSource).toContain("Boolean(metadata?.noSkillReason)");
    expect(projectionSource).toContain("export const SKILL_ADOPTION_EVENT_ROW_LIMIT = SKILL_ADOPTION_SNAPSHOT_EVENT_CAP");
    expect(projectionSource).toContain("export const SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT = SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP");
    expect(projectionSource).toContain("skillAttributionEvents?: SkillAttributionEvent[]");
    expect(projectionSource).toContain("applicationReceipts?: ToolCallReceipt[]");
    expect(projectionSource).toContain("skillAttributionEvents: input.skillAttributionEvents ?? []");
    expect(projectionSource).toContain("applicationReceipts: input.applicationReceipts ?? []");
    expect(projectionSource).toContain("skillAttributionEvents: SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT");
  });

  it("feeds the SAME core projection the CLI uses — byte-identical readouts on identical rows", () => {
    const adoptionHookEvents: AdoptionHookEventRow[] = [
      {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: "00000000-0000-4000-8000-000000000101",
        surface: "claude-code",
        sessionId: "00000000-0000-4000-8000-000000000201",
        eventName: "SessionStart",
        createdAt: "2026-07-05T09:00:00.000Z",
        metadata: {
          skillHints: [
            { name: "repo workflow operations", skillId: "00000000-0000-4000-8000-000000000301", slug: "repo-workflow-operations", why: "matched", suggestionKey: "k1" }
          ]
        }
      },
      {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: "00000000-0000-4000-8000-000000000101",
        surface: "claude-code",
        sessionId: "00000000-0000-4000-8000-000000000201",
        eventName: "PostToolUse",
        createdAt: "2026-07-05T09:10:00.000Z",
        metadata: { loadedSkillNames: ["repo workflow operations"] }
      },
      {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: "00000000-0000-4000-8000-000000000101",
        surface: "claude-code",
        sessionId: "00000000-0000-4000-8000-000000000201",
        eventName: "Stop",
        createdAt: "2026-07-05T09:20:00.000Z"
      },
      {
        workspaceId: scope.workspaceId,
        projectId: undefined,
        actorId: "00000000-0000-4000-8000-000000000102",
        surface: "codex",
        sessionId: "00000000-0000-4000-8000-000000000202",
        eventName: "SessionStart",
        createdAt: "2026-07-05T10:00:00.000Z",
        metadata: {
          skillHints: [
            { name: "global workflow", skillId: "00000000-0000-4000-8000-000000000302", slug: "global-workflow", why: "matched", suggestionKey: "k-global" }
          ]
        }
      },
      {
        workspaceId: scope.workspaceId,
        projectId: undefined,
        actorId: "00000000-0000-4000-8000-000000000102",
        surface: "codex",
        sessionId: "00000000-0000-4000-8000-000000000202",
        eventName: "PostToolUse",
        createdAt: "2026-07-05T10:10:00.000Z",
        metadata: { loadedSkillNames: ["global workflow"] }
      },
      {
        workspaceId: scope.workspaceId,
        projectId: undefined,
        actorId: "00000000-0000-4000-8000-000000000102",
        surface: "codex",
        sessionId: "00000000-0000-4000-8000-000000000202",
        eventName: "Stop",
        createdAt: "2026-07-05T10:20:00.000Z"
      }
    ];
    const outcomeEvents = [
      {
        id: "00000000-0000-4000-8000-000000000901",
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        skillId: "00000000-0000-4000-8000-000000000301",
        outcome: "helped",
        recordedAt: "2026-07-05T09:21:00.000Z",
        sessionId: "00000000-0000-4000-8000-000000000201",
        inferred: false,
        createdAt: "2026-07-05T09:21:00.000Z"
      }
    ] as SkillOutcomeEvent[];
    const noSkillCloseouts: AdoptionNoSkillCloseoutRow[] = [
      {
        actorId: "00000000-0000-4000-8000-000000000101",
        sessionId: "00000000-0000-4000-8000-000000000201",
        createdAt: "2026-07-05T09:22:00.000Z"
      }
    ];
    const reviews = [
      {
        id: "00000000-0000-4000-8000-000000000801",
        action: "update-existing-skill",
        target_skill_id: null,
        candidate_id: null,
        confidence: null,
        rationale: "",
        no_skill_reason: null,
        source_receipt_ids: null,
        signals: null,
        support_files: null,
        evidence: null,
        validation: null,
        created_at: "2026-07-05T09:23:00.000Z"
      }
    ];
    const candidates = [
      candidate(),
      candidate({
        id: "00000000-0000-4000-8000-000000000302",
        projectId: undefined,
        scope: "global",
        name: "global workflow"
      })
    ];
    const usageRows = [usage()];

    const skillAttributionEvents: SkillAttributionEvent[] = [
      createSkillAttributionEvent({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        skillId: "00000000-0000-4000-8000-000000000301",
        eventKind: "offer",
        evidenceClass: "self_report",
        sourceKind: "hook_event",
        polarity: "neutral",
        sessionId: "00000000-0000-4000-8000-000000000201",
        occurredAt: "2026-07-05T09:00:00.000Z",
        metadata: { actorId: "00000000-0000-4000-8000-000000000101", surface: "claude-code" }
      }),
      createSkillAttributionEvent({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        skillId: "00000000-0000-4000-8000-000000000301",
        eventKind: "load",
        evidenceClass: "hook_observed_load",
        sourceKind: "skill_read",
        polarity: "positive",
        sessionId: "00000000-0000-4000-8000-000000000201",
        occurredAt: "2026-07-05T09:10:00.000Z",
        metadata: { actorId: "00000000-0000-4000-8000-000000000101", surface: "claude-code" }
      }),
      createSkillAttributionEvent({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        skillId: "00000000-0000-4000-8000-000000000301",
        eventKind: "verified_outcome",
        evidenceClass: "environment_receipt",
        sourceKind: "tool_receipt",
        polarity: "positive",
        confidence: 0.9,
        sessionId: "00000000-0000-4000-8000-000000000201",
        occurredAt: "2026-07-05T09:21:00.000Z",
        metadata: { actorId: "00000000-0000-4000-8000-000000000101", surface: "claude-code", outcome: "helped" }
      }),
      createSkillAttributionEvent({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        skillId: "00000000-0000-4000-8000-000000000301",
        eventKind: "offer",
        evidenceClass: "self_report",
        sourceKind: "manual",
        polarity: "neutral",
        sessionId: "00000000-0000-4000-8000-000000000203",
        occurredAt: "2026-07-05T11:00:00.000Z",
        metadata: { actorId: "00000000-0000-4000-8000-000000000103", surface: "mcp" }
      }),
      createSkillAttributionEvent({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        skillId: "00000000-0000-4000-8000-000000000301",
        eventKind: "load",
        evidenceClass: "self_report",
        sourceKind: "manual",
        polarity: "positive",
        sessionId: "00000000-0000-4000-8000-000000000203",
        occurredAt: "2026-07-05T11:05:00.000Z",
        metadata: { actorId: "00000000-0000-4000-8000-000000000103", surface: "mcp" }
      })
    ];

    const dashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates,
      usage: usageRows,
      reviews,
      adoptionHookEvents,
      outcomeEvents,
      skillAttributionEvents,
      noSkillCloseouts
    });

    const direct = computeSkillAdoption(
      {
        hookEvents: adoptionHookEvents,
        usageRecords: usageRows,
        outcomeEvents,
        candidates,
        skillAttributionEvents,
        forgeActions: reviews.map((review) => ({ action: review.action, createdAt: review.created_at })),
        noSkillCloseouts,
        source: "dao",
        forgeBasis: "forge-review-log",
        caps: {
          hookEvents: SKILL_ADOPTION_EVENT_ROW_LIMIT,
          skillAttributionEvents: SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT,
          skillOutcomeEvents: SKILL_ADOPTION_EVENT_ROW_LIMIT,
          receipts: SKILL_ADOPTION_EVENT_ROW_LIMIT
        }
      },
      { workspaceId: scope.workspaceId, projectId: scope.projectId }
    );

    expect(dashboard.skillAdoption).toEqual(direct);
    expect(dashboard.skillAdoption.funnel.total).toMatchObject({ offered: 3, loaded: 3, acceptanceRate: 1 });
    expect(dashboard.skillAdoption.funnel.byActorSurface.map((row) => row.actorId)).toContain("00000000-0000-4000-8000-000000000102");
    expect(dashboard.skillAdoption.funnel.byActorSurface.map((row) => row.actorId)).toContain("00000000-0000-4000-8000-000000000103");
    expect(dashboard.skillAdoption.windowCoverage.skillAttributionEvents).toMatchObject({
      considered: 5,
      cap: SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT,
      truncated: false
    });
    expect(dashboard.skillAdoption.closeoutCompliance.compliantViaOutcome).toBe(1);
    expect(dashboard.skillAdoption.closeoutCompliance.compliantViaNoSkill).toBe(1);
    expect(dashboard.skillAdoption.closeoutCompliance.attribution.noSkill).toBe("session-exact");
    expect(dashboard.skillAdoption.forgeActivity.basis).toBe("forge-review-log");
    expect(dashboard.skillAdoption.forgeActivity.updateActions).toBe(1);
  });

  it("marks the web attribution family truncated when the DAO-sized feed exactly hits its cap", () => {
    const seed = createSkillAttributionEvent({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      skillId: "00000000-0000-4000-8000-000000000301",
      eventKind: "offer",
      evidenceClass: "hook_observed_load",
      sourceKind: "context_frame",
      polarity: "neutral",
      sessionId: "00000000-0000-4000-8000-000000000201",
      occurredAt: "2026-07-05T11:00:00.000Z",
      metadata: { name: "Cap Probe", slug: "cap-probe", suggestionKey: "cap-probe" }
    });
    const dashboard = buildSkillDashboardFromRecords({
      source: "supabase",
      scope,
      candidates: [],
      skillAttributionEvents: Array.from(
        { length: SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT },
        (_, index) => ({ ...seed, id: `web_attribution_cap_${index}` })
      )
    });

    expect(dashboard.skillAdoption.windowCoverage.skillAttributionEvents).toMatchObject({
      considered: SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT,
      cap: SKILL_ADOPTION_ATTRIBUTION_ROW_LIMIT,
      truncated: true
    });
  });

  it("renders an honest insufficient-data readout on the demo dashboard, never fabricated numbers", () => {
    const data = buildDemoSkillDashboard("no-supabase-env");
    expect(data.skillAdoption.funnel.status).toBe("insufficient-data");
    expect(data.skillAdoption.funnel.total.acceptanceRate).toBeNull();
    expect(data.skillAdoption.closeoutCompliance.complianceRate).toBeNull();
    expect(data.skillAdoption.source).toBe("dao");
  });
});
