import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { canonicalToolName } from "../src/tool-aliases.js";
import type { DeferredToolEntry } from "../src/tool-loader.js";
import {
  createReceipt,
  createResourceMarking,
  createSkillCandidate,
  DECLARED_NO_SKILL_REASON_SHAPE,
  defaultSkillForgeEmbeddingProvider,
  InMemoryHubStore,
  sha256,
  skillForgeEmbeddingDimensions,
  skillForgeEmbeddingMetadata,
  skillForgeRemoteEmbeddingInputVersion,
  skillForgeRemoteEmbeddingProviderName,
  skillForgeRemoteEmbeddingsDefaultModel,
  SKILL_DESCRIPTION_HARD_CAP_CHARACTERS,
  SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS,
  type HookEventRecord,
  type SkillAttributionEvent,
  type SkillImprovementRecommendation,
  type SkillUsageRecord
} from "@serai/core";

// The MCP runtime store is seeded from env at module initialization. Dynamic import is
// intentional here so the test can force the demo in-memory backend before loading server-context.
process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";
process.env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER = "";
process.env.SERAI_SKILL_FORGE_EMBEDDING_MODEL = "";

const { toolLoader, getRuntimeStore } = await import("../src/server-context.js");
const runtimeStore = getRuntimeStore();
const { registerSkillsTools } = await import("../src/tools/skills.js");
const { registerContextTools } = await import("../src/tools/context.js");
const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
registerContextTools();
registerSkillsTools();
registerWorkflowsTools();

type ToolResponse = { content: Array<{ text: string }> };
type SkillRead = {
  id: string;
  name: string;
  body: string;
  contentHash: string;
  sourceOfTruth: string;
  useCount: number;
  lastUsedAt?: string;
};
type SkillFindResult = {
  id: string;
  slug: string;
  sourceOfTruth: string;
  bodySize: number | null;
  contentHash?: string;
  score: number;
  basis: Array<"exact" | "substring" | "lexical" | "semantic" | "usage">;
};

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const BOOTSTRAP_BODY =
  "Fetch context at session start, run pre/post tool hooks, keep secrets behind Serai, record receipts for meaningful work, write memory only for durable facts, and close with skill forge.";
const SKILL_FORGE_BODY =
  "At closeout, create/update a skill candidate when durable workflow knowledge exists. If no skill is created, final receipt must include no_skill_reason.";
const SEMANTIC_FIND_QUERY = "quasar reliquary zephyr";
const SEMANTIC_USE_QUERY = "lumen obsidian arclight";
const SEMANTIC_ONLY_BODY = "# Atlas Route Manual\n\nUse this when routing work across maintainers.";
const ANN_SURFACE_TASK = "execute quarantine surface contract";
const PRIVATE_ANN_SURFACE_SKILL_ID = "skill_mcp_private_ann_surface";
const SHARED_ANN_SURFACE_SKILL_ID = "skill_mcp_shared_ann_surface";
const remoteAnnVector = Object.freeze([
  1,
  ...Array.from({ length: skillForgeEmbeddingDimensions - 1 }, () => 0)
]);

function semanticEmbeddingFor(text: string) {
  return {
    embedding: defaultSkillForgeEmbeddingProvider.embedText(text),
    embeddingMetadata: skillForgeEmbeddingMetadata({
      provider: defaultSkillForgeEmbeddingProvider.name,
      model: defaultSkillForgeEmbeddingProvider.model,
      inputVersion: defaultSkillForgeEmbeddingProvider.inputVersion,
      dims: skillForgeEmbeddingDimensions
    })
  };
}

function appendSemanticOnlySkill(id: string, query: string, name = "Atlas Route Manual"): void {
  runtimeStore.appendSkillCandidate(createSkillCandidate({
    id,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    name,
    description: "Map crew handoffs without sharing query vocabulary.",
    triggerReason: "Coordinate review lanes with stable owners.",
    draftContent: SEMANTIC_ONLY_BODY,
    status: "active",
    ...semanticEmbeddingFor(query)
  }));
}


function handler(name: string): DeferredToolEntry["handler"] {
  const entry = toolLoader.getEntry(name);
  expect(entry, `tool ${name} is not registered with the loader`).toBeDefined();
  return entry!.handler;
}

async function invoke<T>(name: string, input: Record<string, unknown>): Promise<T> {
  const response = await handler(name)(input) as ToolResponse;
  return JSON.parse(response.content[0]!.text) as T;
}

function appendAnnSurfaceFixtures(store: InMemoryHubStore): void {
  const embeddingMetadata = {
    provider: skillForgeRemoteEmbeddingProviderName,
    model: skillForgeRemoteEmbeddingsDefaultModel,
    inputVersion: skillForgeRemoteEmbeddingInputVersion,
    dims: skillForgeEmbeddingDimensions
  };
  for (const [id, name] of [
    [PRIVATE_ANN_SURFACE_SKILL_ID, "Private Quarantine Surface Contract"],
    [SHARED_ANN_SURFACE_SKILL_ID, "Shared Quarantine Surface Contract"]
  ] as const) {
    store.appendSkillCandidate(createSkillCandidate({
      id,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      name,
      description: ANN_SURFACE_TASK,
      triggerReason: ANN_SURFACE_TASK,
      draftContent: `# ${name}\n\nTest fixture.`,
      status: "active",
      embedding: [...remoteAnnVector],
      embeddingMetadata
    }));
  }
  store.appendResourceMarking(createResourceMarking({
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    resourceKind: "skill",
    resourceId: PRIVATE_ANN_SURFACE_SKILL_ID,
    audience: "seat-private",
    seatOwnerId: "user_avenox",
    createdBy: SCOPE.actorId
  }));
  store.appendResourceMarking(createResourceMarking({
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    resourceKind: "skill",
    resourceId: SHARED_ANN_SURFACE_SKILL_ID,
    audience: "project-shared",
    createdBy: SCOPE.actorId
  }));
}

type SkillHintPlanShape = {
  annAttempted?: boolean;
  annExecution?: { status?: string; cacheStatus?: string };
  candidateCounts?: { ann: number };
};

/**
 * The embedding-provider calls made through the `withRemoteAnn` fetch stub so far. This is the
 * discriminator for every fail-closed/off-switch assertion below: "the request threw" proves
 * nothing about whether the arm spent a budget BEFORE it threw.
 */
function embeddingRequestUrls(): string[] {
  const stub = globalThis.fetch as unknown as { mock?: { calls: unknown[][] } };
  return (stub.mock?.calls ?? [])
    .map((call) => (typeof call[0] === "string" ? call[0] : String((call[0] as { url?: string })?.url ?? "")))
    .filter((url) => url.includes("embedding.test"));
}

/**
 * Flip `skillForge.annHintArmEnabled` for the shared MCP runtime store by appending a real active
 * workspace tuning override — the same record the real resolver reads — and return an undo. The
 * store is module-scoped and shared across this file, so every caller must restore it.
 */
function withArmHintKnob(value: 0 | 1): () => void {
  const overrides = runtimeStore.snapshot().workspaceTuningOverrides;
  const record = {
    id: `override_mcp_w03_arm_${value}`,
    workspaceId: SCOPE.workspaceId,
    revision: 1,
    values: { "skillForge.annHintArmEnabled": value },
    status: "active" as const,
    proposedBy: SCOPE.actorId,
    approvalId: "approval_mcp_w03_arm",
    proposalReceiptId: "receipt_mcp_w03_arm_proposal",
    activationReceiptId: "receipt_mcp_w03_arm_activation",
    proposedAt: "2026-08-17T00:00:00.000Z",
    activatedAt: "2026-08-17T00:01:00.000Z",
    reason: "W0.3 MCP hook-seam gate test"
  };
  overrides.push(record);
  return () => {
    const index = overrides.indexOf(record);
    if (index >= 0) overrides.splice(index, 1);
  };
}

async function withRemoteAnn<T>(run: () => Promise<T>): Promise<T> {
  const keys = [
    "NODE_ENV",
    "VITEST",
    "SERAI_RUNTIME_MODE",
    "SERAI_FORCE_DEMO",
    "VEGRUN_FORCE_DEMO",
    "SERAI_SKILL_FORGE_EMBEDDING_PROVIDER",
    "SERAI_EMBEDDINGS_API_KEY",
    "SERAI_EMBEDDINGS_BASE_URL"
  ] as const;
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.NODE_ENV = "production";
  delete process.env.VITEST;
  delete process.env.SERAI_RUNTIME_MODE;
  delete process.env.SERAI_FORCE_DEMO;
  delete process.env.VEGRUN_FORCE_DEMO;
  process.env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER = "remote";
  process.env.SERAI_EMBEDDINGS_API_KEY = "fake-test-key";
  process.env.SERAI_EMBEDDINGS_BASE_URL = "https://embedding.test/v1";
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    data: [{ index: 0, embedding: remoteAnnVector }],
    model: skillForgeRemoteEmbeddingsDefaultModel
  }), { status: 200, headers: { "content-type": "application/json" } })));
  try {
    return await run();
  } finally {
    vi.unstubAllGlobals();
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function usageFor(skillId: string): SkillUsageRecord {
  const record = runtimeStore.snapshot().skillUsage.find((item) => item.skillId === skillId);
  expect(record, `expected seeded usage record for ${skillId}`).toBeDefined();
  return record!;
}

function persistedAttributionEvents(ids: readonly string[]): SkillAttributionEvent[] {
  const wanted = new Set(ids);
  return runtimeStore.snapshot().skillAttributionEvents.filter((event) => wanted.has(event.id));
}

function resetSkillUsageScores(): void {
  for (const record of runtimeStore.snapshot().skillUsage) {
    runtimeStore.appendSkillUsage({
      ...record,
      viewCount: 0,
      useCount: 0,
      lastUsedAt: undefined,
      updatedAt: "2026-07-08T09:59:00.000Z"
    });
  }
}

beforeEach(() => {
  resetSkillUsageScores();
});


afterEach(() => {
  vi.useRealTimers();
});

describe("skills MCP tools", () => {
  it("hub_list_skills returns summaries without recording a serve checkpoint", async () => {
    const before = {
      usage: runtimeStore.snapshot().skillUsage.length,
      attribution: runtimeStore.snapshot().skillAttributionEvents.length,
      receipts: runtimeStore.snapshot().receipts.length
    };

    const result = await invoke<{ skills: Array<Record<string, unknown>> }>("hub_skill_list", SCOPE);

    expect(result.skills.length).toBeGreaterThan(0);
    expect(result.skills.every((skill) => !("body" in skill))).toBe(true);
    expect(result.skills.every((skill) => typeof skill.bodySize === "number")).toBe(true);
    expect(runtimeStore.snapshot().skillUsage).toHaveLength(before.usage);
    expect(runtimeStore.snapshot().skillAttributionEvents).toHaveLength(before.attribution);
    expect(runtimeStore.snapshot().receipts).toHaveLength(before.receipts);
  });

  it("keeps another seat's private skill out of MCP get, list, find, use, and semantic diagnostics", async () => {
    const privateSkill = createSkillCandidate({
      id: "skill_mcp_private_operator",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      name: "Private MCP Operator Runbook",
      description: "Owner-only operating procedure.",
      triggerReason: "Private operator task.",
      draftContent: "# Private MCP Operator Runbook\n\nNever expose this body cross-seat.",
      status: "active",
      ...semanticEmbeddingFor("private mcp operator quasar")
    });
    runtimeStore.snapshot().skills.push(privateSkill);
    runtimeStore.snapshot().resourceMarkings.push(createResourceMarking({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      resourceKind: "skill",
      resourceId: privateSkill.id,
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      createdBy: SCOPE.actorId
    }));
    const reader = { ...SCOPE, actorId: "agent_readonly" };

    expect(await invoke<{ found: boolean }>("hub_skill_get", { ...reader, skillId: privateSkill.id }))
      .toMatchObject({ found: false });
    expect((await invoke<{ skills: Array<{ id: string }> }>("hub_skill_list", reader)).skills)
      .not.toContainEqual(expect.objectContaining({ id: privateSkill.id }));
    const found = await invoke<{
      skills: Array<{ id: string }>;
      semantic: Record<string, unknown>;
    }>("hub_skill_find", { ...reader, query: "private mcp operator quasar" });
    expect(found.skills).not.toContainEqual(expect.objectContaining({ id: privateSkill.id }));
    expect(found.semantic).not.toHaveProperty("annCandidates");
    expect(await invoke<{ found: boolean }>("hub_skill", { ...reader, skillId: privateSkill.id }))
      .toMatchObject({ found: false });
    const { mcpToolError } = await import("../src/server-context.js");
    const beforeApplication = structuredClone(runtimeStore.snapshot());
    const failure = await invoke("hub_record_skill_application", {
      ...reader,
      skillId: privateSkill.id,
      sessionId: "session_mcp_private_skill",
      receiptId: "receipt_private_skill"
    }).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const response = mcpToolError(failure, "hub_record_skill_application");
    expect(response.isError).toBe(true);
    expect(response.structuredContent).toMatchObject({
      ok: false,
      code: "RESOURCE_NOT_IN_SCOPE",
      message: "Skill not found in scope.",
      retryable: false
    });
    expect(response.content[0]!.text).not.toContain(privateSkill.draftContent!);
    expect(runtimeStore.snapshot()).toEqual(beforeApplication);
    expect(runtimeStore.snapshot().skillUsage.some((usage) => usage.skillId === privateSkill.id)).toBe(false);
    expect(runtimeStore.snapshot().skillAttributionEvents.some((event) => event.skillId === privateSkill.id)).toBe(false);
  });

  it("keeps another seat's private skill out of the MCP skill curation plan", async () => {
    const privateSkill = createSkillCandidate({
      id: "skill_mcp_private_curation",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      name: "Private Curation Runbook",
      description: "Owner-only procedure that curation must not name to another seat.",
      triggerReason: "Private curation task.",
      draftContent: "# Private Curation Runbook\n\nOwner-only body.",
      status: "active",
      origin: "agent"
    });
    runtimeStore.snapshot().skills.push(privateSkill);
    runtimeStore.snapshot().resourceMarkings.push(createResourceMarking({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      resourceKind: "skill",
      resourceId: privateSkill.id,
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      createdBy: SCOPE.actorId
    }));
    const reader = { ...SCOPE, actorId: "agent_readonly" };
    type CurationPlan = { actions: Array<{ skillId: string; skillName: string }> };
    const named = (plan: CurationPlan) => plan.actions.filter((action) => action.skillId === privateSkill.id);

    expect(named(await invoke<CurationPlan>("hub_plan_skill_curation", reader))).toEqual([]);
    expect(JSON.stringify(await invoke<CurationPlan>("hub_plan_skill_curation", reader))).not.toContain("Private Curation Runbook");
    expect(named(await invoke<CurationPlan>("hub_plan_skill_curation", SCOPE)).length).toBeGreaterThan(0);
  });

  it("still plans a workspace-shared skill for another seat", async () => {
    const sharedSkill = createSkillCandidate({
      id: "skill_mcp_shared_curation",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      name: "Shared Curation Runbook",
      description: "Workspace-shared procedure every seat may read.",
      triggerReason: "Shared curation task.",
      draftContent: "# Shared Curation Runbook\n\nShared body.",
      status: "active",
      origin: "agent"
    });
    runtimeStore.snapshot().skills.push(sharedSkill);
    runtimeStore.snapshot().resourceMarkings.push(createResourceMarking({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      resourceKind: "skill",
      resourceId: sharedSkill.id,
      audience: "workspace-shared",
      seatOwnerId: "user_avenox",
      createdBy: SCOPE.actorId
    }));
    type CurationPlan = { actions: Array<{ skillId: string }> };
    const plan = await invoke<CurationPlan>("hub_plan_skill_curation", { ...SCOPE, actorId: "agent_readonly" });
    expect(plan.actions.some((action) => action.skillId === sharedSkill.id)).toBe(true);
  });

  it("names a starved repair in hub_skill_doctor only to a seat that can load the skill", async () => {
    const skills = [
      { id: "skill_mcp_private_drought", name: "Private Drought Runbook", audience: "seat-private" as const },
      { id: "skill_mcp_shared_drought", name: "Shared Drought Runbook", audience: "workspace-shared" as const }
    ];
    const repairedAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    const snapshot = runtimeStore.snapshot();
    const improvementsBefore = snapshot.skillImprovements;
    for (const skill of skills) {
      snapshot.skills.push(createSkillCandidate({
        id: skill.id,
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        name: skill.name,
        description: "Repaired procedure awaiting ratings.",
        triggerReason: "Drought fixture.",
        draftContent: `# ${skill.name}\n\nBody.`,
        status: "active",
        origin: "agent"
      }));
      snapshot.resourceMarkings.push(createResourceMarking({
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        resourceKind: "skill",
        resourceId: skill.id,
        audience: skill.audience,
        seatOwnerId: "user_avenox",
        createdBy: SCOPE.actorId
      }));
    }
    snapshot.skillImprovements = [...improvementsBefore, ...skills.map((skill) => ({
      id: `skill_improve_${skill.id}`,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      scope: "project" as const,
      skillId: skill.id,
      skillName: skill.name,
      sources: [{
        kind: "low-effectiveness" as const,
        detail: "recorded outcomes indicate review is needed",
        verification: { checkedAt: repairedAt, result: "pending-outcome-window" as const, detail: "Awaiting outcomes." }
      }],
      verdict: null,
      status: "resolved" as const,
      resolvedAt: repairedAt,
      createdAt: repairedAt,
      updatedAt: repairedAt
    } as unknown as SkillImprovementRecommendation))];
    type DoctorReport = { ratingDrought: { starvedRepairs: Array<{ skillId: string }>; message?: string } };
    const starvedIds = (report: DoctorReport) => report.ratingDrought.starvedRepairs.map((repair) => repair.skillId);
    try {
      const owner = await invoke<DoctorReport>("hub_skill_doctor", SCOPE);
      expect(starvedIds(owner)).toEqual(expect.arrayContaining(["skill_mcp_private_drought", "skill_mcp_shared_drought"]));

      const reader = await invoke<DoctorReport>("hub_skill_doctor", { ...SCOPE, actorId: "agent_readonly" });
      expect(starvedIds(reader)).toContain("skill_mcp_shared_drought");
      expect(starvedIds(reader)).not.toContain("skill_mcp_private_drought");
      expect(JSON.stringify(reader.ratingDrought)).not.toContain("Private Drought Runbook");
    } finally {
      snapshot.skillImprovements = improvementsBefore;
    }
  });

  it("keeps a foreign candidate out of every MCP body-load surface without usage or attribution side effects", async () => {
    const bodySentinel = "MCP_FOREIGN_CANDIDATE_BODY_SENTINEL";
    const query = "zephyrus calyx arclight";
    const foreignCandidate = createSkillCandidate({
      id: "skill_mcp_foreign_candidate",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      name: "Foreign MCP Candidate",
      description: query,
      triggerReason: query,
      draftContent: `# Foreign MCP Candidate\n\n${bodySentinel}`,
      status: "candidate",
      ...semanticEmbeddingFor(query)
    });
    runtimeStore.appendSkillCandidate(foreignCandidate);
    const reader = { ...SCOPE, actorId: "agent_readonly" };
    try {
      const responses = {
        get: await invoke<{ found: boolean }>("hub_skill_get", { ...reader, skillId: foreignCandidate.id }),
        list: await invoke<{ skills: Array<{ id: string }> }>("hub_skill_list", reader),
        find: await invoke<{ skills: Array<{ id: string }>; semantic: { candidateCount: number } }>(
          "hub_skill_find",
          { ...reader, query }
        ),
        use: await invoke<{ found: boolean; attributionEvents: unknown[] }>("hub_skill", { ...reader, query })
      };

      expect(responses.get).toMatchObject({ found: false });
      expect(responses.list.skills).not.toContainEqual(expect.objectContaining({ id: foreignCandidate.id }));
      expect(responses.find).toMatchObject({ skills: [], semantic: { candidateCount: 0 } });
      expect(responses.use).toMatchObject({ found: false, attributionEvents: [] });
      expect(JSON.stringify(responses)).not.toContain(bodySentinel);
      expect(runtimeStore.snapshot().skillUsage.some((usage) => usage.skillId === foreignCandidate.id)).toBe(false);
      expect(runtimeStore.snapshot().skillAttributionEvents.some((event) => event.skillId === foreignCandidate.id)).toBe(false);
    } finally {
      const skills = runtimeStore.snapshot().skills;
      const index = skills.findIndex((skill) => skill.id === foreignCandidate.id);
      if (index >= 0) skills.splice(index, 1);
    }
  });

  it("hub_find_skill ranks matching skills without serving bodies", async () => {
    const result = await invoke<{ skills: SkillFindResult[] }>("hub_skill_find", {
      ...SCOPE,
      query: "serai-skill-forge",
      limit: 3
    });

    expect(result.skills[0]).toMatchObject({
      id: "skill_serai_skill_forge",
      slug: "serai-skill-forge",
      sourceOfTruth: "hub-store",
      basis: expect.arrayContaining(["exact", "lexical"]),
      score: 1
    });
    expect(result.skills[0]).not.toHaveProperty("body");
    expect(result.skills[0]!.bodySize).toBe(Buffer.byteLength(SKILL_FORGE_BODY, "utf8"));
    expect(result.skills.map((skill) => skill.score)).toEqual(
      [...result.skills.map((skill) => skill.score)].sort((left, right) => right - left)
    );
    expect(result.skills.every((skill) => !("body" in skill) && skill.basis.length > 0)).toBe(true);
  });

  // A caller that already holds a skill needs a drift marker without loading every body again:
  // each find summary carries the content hash hub_skill_get reports for that skill, and the byte
  // size of the body it serves.
  it("hub_skill_find gives every summary the content hash and size of the body hub_skill_get serves", async () => {
    const found = await invoke<{ skills: SkillFindResult[] }>("hub_skill_find", { ...SCOPE, query: "serai", limit: 5 });

    expect(found.skills.length).toBeGreaterThan(1);
    for (const summary of found.skills) {
      const read = await invoke<{ found: boolean; skill: SkillRead }>("hub_skill_get", {
        ...SCOPE,
        skillId: summary.id,
        sessionId: "session_find_drift_marker"
      });
      expect(read.found, summary.slug).toBe(true);
      expect(summary.contentHash, summary.slug).toMatch(/^[0-9a-f]{64}$/);
      expect(summary.contentHash, summary.slug).toBe(read.skill.contentHash);
      // The hub's own read-record hash (core `sha256`, taken over the JSON-encoded body string).
      expect(summary.contentHash, summary.slug).toBe(sha256(read.skill.body));
      expect(summary.bodySize, summary.slug).toBe(Buffer.byteLength(read.skill.body, "utf8"));
      expect(summary).not.toHaveProperty("body");
    }
    // Distinct bodies, distinct markers: the hash is per skill, not a constant.
    expect(new Set(found.skills.map((summary) => summary.contentHash)).size).toBe(found.skills.length);
  });

  it("hub_skill_find reports a changed hash and size once the stored body changes", async () => {
    const id = "skill_mcp_find_drift_marker";
    const query = "obsidian lantern drift marker";
    const firstBody = "# Drift marker\n\nFirst body.";
    const secondBody = "# Drift marker\n\nSecond body, longer than the first.";
    const candidate = createSkillCandidate({
      id,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      name: "Obsidian Lantern Drift Marker",
      description: query,
      triggerReason: query,
      draftContent: firstBody,
      status: "active"
    });
    runtimeStore.snapshot().skills.push(candidate);
    try {
      const summaryOf = async () =>
        (await invoke<{ skills: SkillFindResult[] }>("hub_skill_find", { ...SCOPE, query, limit: 5 }))
          .skills.find((summary) => summary.id === id);

      const before = await summaryOf();
      candidate.draftContent = secondBody;
      const after = await summaryOf();

      expect(before?.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(after?.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(after?.contentHash).not.toBe(before?.contentHash);
      expect((after?.bodySize ?? 0) - (before?.bodySize ?? 0)).toBe(
        Buffer.byteLength(secondBody, "utf8") - Buffer.byteLength(firstBody, "utf8")
      );
      // The marker is derived from the body but never carries it.
      expect(JSON.stringify([before, after])).not.toContain("Second body");
      expect(JSON.stringify([before, after])).not.toContain("First body");
    } finally {
      const skills = runtimeStore.snapshot().skills;
      const index = skills.findIndex((skill) => skill.id === id);
      if (index >= 0) skills.splice(index, 1);
    }
  });

  it("hub_find_skill returns a semantic-only ANN match with semantic basis", async () => {
    appendSemanticOnlySkill("skill_mcp_semantic_only_find", SEMANTIC_FIND_QUERY);

    const result = await invoke<{ skills: SkillFindResult[] }>("hub_skill_find", {
      ...SCOPE,
      query: SEMANTIC_FIND_QUERY,
      limit: 3
    });

    expect(result.skills[0]).toMatchObject({
      id: "skill_mcp_semantic_only_find",
      basis: ["semantic"]
    });
    expect(result.skills[0]).not.toHaveProperty("body");
    expect(result.skills[0]!.score).toBeGreaterThan(0);
  });

  it("hub_find_skill returns an ANN result that is outside the hydrated skill snapshot", async () => {
    appendSemanticOnlySkill("skill_mcp_ann_space_anchor", "embedding space anchor", "Embedding Space Anchor");
    const annOnly = createSkillCandidate({
      id: "skill_mcp_ann_outside_snapshot",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      name: "External Atlas Route Manual",
      description: "Map crew handoffs beyond the bounded hydration window.",
      triggerReason: "Coordinate review lanes with stable owners.",
      draftContent: SEMANTIC_ONLY_BODY,
      status: "active",
      ...semanticEmbeddingFor(SEMANTIC_FIND_QUERY)
    });
    const search = vi.spyOn(runtimeStore, "searchSkillsByEmbedding").mockResolvedValue([annOnly]);
    try {
      const result = await invoke<{ skills: SkillFindResult[] }>("hub_skill_find", {
        ...SCOPE,
        query: SEMANTIC_FIND_QUERY,
        limit: 3
      });

      expect(runtimeStore.snapshot().skills).not.toContainEqual(expect.objectContaining({ id: annOnly.id }));
      expect(result.skills[0]).toMatchObject({
        id: annOnly.id,
        basis: ["semantic"]
      });
      expect(result.skills[0]).not.toHaveProperty("body");
    } finally {
      search.mockRestore();
    }
  });

  it("hub_get_skill emits one serve checkpoint and hub_use_skill re-serve is a no-op", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-23T11:00:00.000Z"));
    const sessionId = "session_mcp_get_serve_boundary";
    const first = await invoke<{
      found: boolean;
      skill: SkillRead;
      attributionEvents: SkillAttributionEvent[];
    }>("hub_skill_get", {
      ...SCOPE,
      skillId: "skill_serai_agent_bootstrap",
      sessionId
    });

    expect(first).toMatchObject({
      found: true,
      skill: { id: "skill_serai_agent_bootstrap", body: BOOTSTRAP_BODY },
      attributionEvents: [expect.objectContaining({
        eventKind: "load",
        sourceKind: "skill_read",
        sessionId,
        metadata: expect.objectContaining({
          applicationSource: "serve-boundary",
          servePath: "hub_get_skill",
          loaded: true,
          applied: false,
          rated: false
        })
      })]
    });

    vi.setSystemTime(new Date("2026-08-23T11:01:00.000Z"));
    const replay = await invoke<{ attributionEvents: SkillAttributionEvent[] }>("hub_skill", {
      ...SCOPE,
      skillId: "skill_serai_agent_bootstrap",
      sessionId
    });
    expect(replay.attributionEvents).toEqual([]);
    expect(runtimeStore.snapshot().skillAttributionEvents.filter((event) =>
      event.skillId === "skill_serai_agent_bootstrap" &&
      event.sessionId === sessionId &&
      event.metadata?.applicationSource === "serve-boundary"
    )).toHaveLength(1);
  });


  it("hub_use_skill resolves by skillId, returns the full body, and persists load without claiming application", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-08T10:00:00.000Z"));
    const before = usageFor("skill_serai_agent_bootstrap");

    const result = await invoke<{
      found: boolean;
      skill: SkillRead;
      attributionEvents: SkillAttributionEvent[];
    }>("hub_skill", {
      ...SCOPE,
      skillId: "skill_serai_agent_bootstrap",
      sessionId: "session_mcp_skill_by_id",
      runId: "run_mcp_skill_by_id",
      intent: "load the operating contract before testing MCP skills"
    });

    expect(result.found).toBe(true);
    expect(result.skill).toMatchObject({
      id: "skill_serai_agent_bootstrap",
      body: BOOTSTRAP_BODY,
      sourceOfTruth: "hub-store",
      useCount: before.useCount + 1,
      lastUsedAt: "2026-07-08T10:00:00.000Z"
    });
    const after = usageFor("skill_serai_agent_bootstrap");
    expect(after.viewCount).toBe(before.viewCount + 1);
    expect(after.useCount).toBe(before.useCount + 1);
    expect(after.lastUsedAt).toBe("2026-07-08T10:00:00.000Z");

    expect(result.attributionEvents).toEqual([expect.objectContaining({
      skillId: "skill_serai_agent_bootstrap",
      eventKind: "load",
      sourceKind: "hub_use_skill",
      sessionId: "session_mcp_skill_by_id",
      runId: "run_mcp_skill_by_id",
      metadata: expect.objectContaining({
        actorId: "agent_codex",
        intent: "load the operating contract before testing MCP skills",
        applicationSource: "serve-boundary",
        loaded: true,
        applied: false
      })
    })]);
    expect(persistedAttributionEvents(result.attributionEvents.map((event) => event.id))).toHaveLength(1);
  });

  it("hub_use_skill and hub_record_skill_application read through an exact id outside the hydrated window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-08T13:00:00.000Z"));
    const target = createSkillCandidate({
      id: "00000000-0000-4000-8000-000000000201",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      name: "MCP Exact Reachability Contract",
      description: "Load an exact skill outside the hydration window.",
      triggerReason: "Session-start returned a durable id.",
      draftContent: "# MCP Exact Reachability Contract\n\nLoad by durable id.",
      status: "active"
    });
    const targetedStore = runtimeStore as typeof runtimeStore & {
      getSkillTargeted?: (input: { requested: string }) => Promise<{ candidate?: typeof target }>;
    };
    const originalGet = targetedStore.getSkillTargeted;
    targetedStore.getSkillTargeted = vi.fn(async ({ requested }) => ({
      candidate: requested === target.id ? target : undefined
    }));

    try {
      const loaded = await invoke<{ found: boolean; skill?: SkillRead }>("hub_skill", {
        ...SCOPE,
        skillId: target.id,
        sessionId: "session_mcp_targeted"
      });
      expect(loaded).toMatchObject({
        found: true,
        skill: { id: target.id, body: "# MCP Exact Reachability Contract\n\nLoad by durable id." }
      });

      vi.setSystemTime(new Date("2026-08-08T13:01:00.000Z"));
      const workReceipt = runtimeStore.appendReceipt(createReceipt({
        ...SCOPE,
        sessionId: "session_mcp_targeted",
        toolName: "exec_command",
        riskLevel: "write",
        status: "executed",
        input: { cmd: "targeted MCP skill canary" }
      }));
      runtimeStore.snapshot().skills = runtimeStore.snapshot().skills.filter((skill) => skill.id !== target.id);

      const applied = await invoke<{ recorded: boolean; skill: { id: string } }>("hub_record_skill_application", {
        ...SCOPE,
        skillId: target.id,
        sessionId: "session_mcp_targeted",
        receiptId: workReceipt.id
      });
      expect(applied).toMatchObject({ recorded: true, skill: { id: target.id } });
      expect(targetedStore.getSkillTargeted).toHaveBeenCalledTimes(2);
    } finally {
      runtimeStore.snapshot().skills = runtimeStore.snapshot().skills.filter((skill) => skill.id !== target.id);
      if (originalGet) targetedStore.getSkillTargeted = originalGet;
      else delete targetedStore.getSkillTargeted;
    }
  });

  it("hub_record_skill_application answers an adversarial unknown skill id with a neutral scoped miss", async () => {
    const { classifyMcpError } = await import("../src/errors.js");
    const { mcpToolError } = await import("../src/server-context.js");
    const before = structuredClone(runtimeStore.snapshot());
    const skillId = "hermes-approval-timeout-race";
    const failure = await invoke("hub_record_skill_application", {
      ...SCOPE,
      skillId,
      sessionId: "session_mcp_unknown_skill",
      receiptId: "receipt_unknown_skill"
    }).then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect(classifyMcpError(failure)).toBe("RESOURCE_NOT_IN_SCOPE");
    const response = mcpToolError(failure, "hub_record_skill_application");
    expect(response.isError).toBe(true);
    expect(response.structuredContent).toMatchObject({
      ok: false,
      code: "RESOURCE_NOT_IN_SCOPE",
      message: "Skill not found in scope.",
      retryable: false
    });
    expect(response.content[0]!.text).toBe(response.structuredContent.message);
    expect(response.content[0]!.text).not.toContain(skillId);
    expect(runtimeStore.snapshot()).toEqual(before);
  });

  it("hub_use_skill read-through supplies lexical bodies when the hydrated window misses", async () => {
    const target = createSkillCandidate({
      id: "00000000-0000-4000-8000-000000000202",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      name: "MCP Receipt Evidence Contract",
      description: "Bind applications to executed receipt evidence.",
      triggerReason: "Use receipt-linked attribution.",
      draftContent: "# MCP Receipt Evidence Contract\n\nRequire a later executed work receipt.",
      status: "active"
    });
    const targetedStore = runtimeStore as typeof runtimeStore & {
      listSkillBodiesTargeted?: () => Promise<{ candidates: Array<typeof target> }>;
    };
    const originalList = targetedStore.listSkillBodiesTargeted;
    targetedStore.listSkillBodiesTargeted = vi.fn(async () => ({ candidates: [target] }));

    try {
      const result = await invoke<{ found: boolean; skill?: SkillRead }>("hub_skill", {
        ...SCOPE,
        query: "receipt evidence",
        sessionId: "session_mcp_targeted_query"
      });
      expect(result).toMatchObject({ found: true, skill: { id: target.id } });
      expect(targetedStore.listSkillBodiesTargeted).toHaveBeenCalledWith(expect.objectContaining({ limit: 200 }));
    } finally {
      runtimeStore.snapshot().skills = runtimeStore.snapshot().skills.filter((skill) => skill.id !== target.id);
      if (originalList) targetedStore.listSkillBodiesTargeted = originalList;
      else delete targetedStore.listSkillBodiesTargeted;
    }
  });

  it("hub_record_skill_application binds application to later executed work in the same session", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-06T13:00:00.000Z"));
    await invoke("hub_skill", {
      ...SCOPE,
      skillId: "skill_serai_agent_bootstrap",
      sessionId: "session_mcp_apply"
    });
    vi.setSystemTime(new Date("2026-08-06T13:01:00.000Z"));
    const workReceipt = runtimeStore.appendReceipt(createReceipt({
      ...SCOPE,
      sessionId: "session_mcp_apply",
      toolName: "exec_command",
      riskLevel: "write",
      status: "executed",
      input: { cmd: "pnpm test" }
    }));

    const result = await invoke<{
      recorded: boolean;
      applicationEvent: SkillAttributionEvent;
      evidence: { workReceiptId: string; loadEventId: string };
    }>("hub_record_skill_application", {
      ...SCOPE,
      skillId: "skill_serai_agent_bootstrap",
      sessionId: "session_mcp_apply",
      receiptId: workReceipt.id,
      intent: "apply bootstrap test discipline"
    });

    expect(result.recorded).toBe(true);
    expect(result.applicationEvent).toMatchObject({
      eventKind: "application",
      sourceKind: "tool_receipt",
      evidenceClass: "self_report",
      sessionId: "session_mcp_apply",
      receiptIds: [workReceipt.id],
      metadata: expect.objectContaining({ causalClaim: "actor-attested" })
    });
    expect(result.evidence.workReceiptId).toBe(workReceipt.id);
    const load = runtimeStore.snapshot().skillAttributionEvents.find((event) =>
      event.skillId === "skill_serai_agent_bootstrap" &&
      event.sessionId === "session_mcp_apply" &&
      event.eventKind === "load"
    );
    expect(load?.metadata).toMatchObject({
      applicationSource: "serve-boundary",
      loaded: true,
      applied: false
    });
    expect(result.applicationEvent.metadata).not.toHaveProperty("applicationSource");
  });

  it("hub_use_skill resolves by query and stamps query-specific hub_use_skill attribution", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-08T10:01:00.000Z"));
    const before = usageFor("skill_serai_skill_forge");

    const result = await invoke<{
      found: boolean;
      skill: SkillRead;
      attributionEvents: SkillAttributionEvent[];
    }>("hub_skill", {
      ...SCOPE,
      query: "no_skill_reason durable workflow knowledge",
      sessionId: "session_mcp_skill_by_query",
      runId: "run_mcp_skill_by_query",
      intent: "close out the session with reusable skill knowledge"
    });

    expect(result.found).toBe(true);
    expect(result.skill).toMatchObject({
      id: "skill_serai_skill_forge",
      body: SKILL_FORGE_BODY,
      sourceOfTruth: "hub-store",
      useCount: before.useCount + 1,
      lastUsedAt: "2026-07-08T10:01:00.000Z"
    });
    const after = usageFor("skill_serai_skill_forge");
    expect(after.viewCount).toBe(before.viewCount + 1);
    expect(after.useCount).toBe(before.useCount + 1);
    expect(after.lastUsedAt).toBe("2026-07-08T10:01:00.000Z");

    expect(result.attributionEvents).toEqual([expect.objectContaining({
      skillId: "skill_serai_skill_forge",
      eventKind: "load",
      sourceKind: "hub_use_skill",
      metadata: expect.objectContaining({
        actorId: "agent_codex",
        query: "no_skill_reason durable workflow knowledge",
        intent: "close out the session with reusable skill knowledge"
      })
    })]);
    expect(persistedAttributionEvents(result.attributionEvents.map((event) => event.id))).toHaveLength(1);
  });

  it("hub_use_skill resolves a semantic-only ANN match by query and persists hub_use_skill attribution", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-08T10:03:00.000Z"));
    appendSemanticOnlySkill("skill_mcp_semantic_only_use", SEMANTIC_USE_QUERY, "Beacon Route Manual");

    const result = await invoke<{
      found: boolean;
      skill: SkillRead;
      attributionEvents: SkillAttributionEvent[];
    }>("hub_skill", {
      ...SCOPE,
      query: SEMANTIC_USE_QUERY,
      sessionId: "session_mcp_semantic_use",
      runId: "run_mcp_semantic_use",
      intent: "load the semantic-only routing skill"
    });

    expect(result.found).toBe(true);
    expect(result.skill).toMatchObject({
      id: "skill_mcp_semantic_only_use",
      body: SEMANTIC_ONLY_BODY,
      sourceOfTruth: "hub-store",
      useCount: 1,
      lastUsedAt: "2026-07-08T10:03:00.000Z"
    });
    expect(result.attributionEvents).toEqual([expect.objectContaining({
      skillId: "skill_mcp_semantic_only_use",
      eventKind: "load",
      sourceKind: "hub_use_skill",
      sessionId: "session_mcp_semantic_use",
      runId: "run_mcp_semantic_use",
      metadata: expect.objectContaining({
        actorId: "agent_codex",
        query: SEMANTIC_USE_QUERY,
        intent: "load the semantic-only routing skill"
      })
    })]);
    expect(persistedAttributionEvents(result.attributionEvents.map((event) => event.id))).toHaveLength(1);
  });


  it("hub_get_context_frame surfaces skill hint plan telemetry including same-session throttle state", async () => {
    const priorOffer: HookEventRecord = {
      id: "hook_mcp_prior_skill_offer",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_mcp_hint_plan",
      eventName: "UserPromptSubmit",
      decision: "allow",
      reason: "record prior skill offer",
      createdAt: "2026-07-08T10:02:00.000Z",
      metadata: {
        skillHints: [{
          name: "serai-skill-forge",
          slug: "serai-skill-forge",
          skillId: "skill_serai_skill_forge",
          suggestionKey: "mcp-prior-forge"
        }]
      }
    };
    runtimeStore.appendHookEvent(priorOffer);

    const result = await invoke<{
      frame: {
        diagnostics: {
          skillHintPlan?: {
            mode: "lexical" | "hybrid";
            provider: string;
            candidateCounts: { ann: number; suppressed: number; selected: number };
            selectionBasis: string[];
          };
        };
      };
    }>("hub_get_context_frame", {
      ...SCOPE,
      surface: "codex",
      sessionId: "session_mcp_hint_plan",
      task: "Load serai-skill-forge",
      noExternalMemory: true,
      maxFrameTokens: 999_999
    });

    expect(result.frame.diagnostics.skillHintPlan).toMatchObject({
      provider: expect.any(String),
      candidateCounts: expect.objectContaining({ suppressed: 1 }),
      selectionBasis: expect.arrayContaining(["session-throttle"])
    });
  });

  it("hub_session_start persists finalized selected-versus-delivered frame telemetry", async () => {
    const sessionId = "session_mcp_hint_delivery";
    const result = await invoke<{
      frame: { version: string; bodyTokens: number; diagnostics: { budget: { maxTokens: number; overBudget: boolean } } };
      frameFallback: { reason: string; requestedMaxFrameTokens: number; structuredBodyTokens: number };
    }>("hub_session_start", {
      ...SCOPE,
      surface: "codex",
      sessionId,
      task: "Load serai-skill-forge",
      noExternalMemory: true,
      maxFrameTokens: 1
    });

    expect(result.frame.version).toBe("context-frame.compact.v1");
    expect(result.frame.diagnostics.budget).toMatchObject({ maxTokens: 1, overBudget: true });
    expect(result.frameFallback).toMatchObject({
      reason: "structured-frame-floor-exceeds-maxFrameTokens",
      requestedMaxFrameTokens: 1,
      structuredBodyTokens: expect.any(Number)
    });
    const event = runtimeStore.snapshot().hookEvents.find((row) =>
      row.eventName === "SessionStart" && row.sessionId === sessionId
    );
    expect(event?.metadata?.skillHintPlan).toMatchObject({
      candidateCounts: expect.objectContaining({ selected: expect.any(Number), delivered: 0 }),
      selectedSkillIds: expect.any(Array),
      deliveredSkillIds: [],
      droppedReason: "budget"
    });
    expect((event?.metadata?.skillHintPlan as { selectedSkillIds: string[] }).selectedSkillIds.length).toBeGreaterThan(0);
    expect(event?.metadata?.skillHints).toBeUndefined();
    expect(event?.metadata?.skillHintDelivery).toMatchObject({
      schemaVersion: "skill-hint-delivery.v1",
      deliveredSkillIds: [],
      channels: {
        "context-frame": {
          deliveredSkillIds: [],
          dropReason: "budget"
        }
      }
    });
    expect(runtimeStore.snapshot().skillAttributionEvents.filter((row) =>
      row.eventKind === "offer" && row.sessionId === sessionId
    )).toEqual([]);
  });

  it("keeps foreign seat-private remote ANN hints out of MCP frame and SessionStart surfaces", async () => {
    appendAnnSurfaceFixtures(runtimeStore as InMemoryHubStore);
    const reader = { ...SCOPE, actorId: "agent_readonly" };

    await withRemoteAnn(async () => {
      for (const [toolName, extra] of [
        ["hub_session_start", { sessionId: "session_mcp_ann_surface" }],
        ["hub_get_context_frame", {}]
      ] as const) {
        const result = await invoke<{
          frame: { untrustedEvidence: Array<{ skillId: string }> };
        }>(toolName, {
          ...reader,
          ...extra,
          surface: "mcp",
          task: ANN_SURFACE_TASK,
          noExternalMemory: true,
          maxFrameTokens: 999_999
        });
        const hintIds = result.frame.untrustedEvidence.map((hint) => hint.skillId);
        expect(hintIds, toolName).toContain(SHARED_ANN_SURFACE_SKILL_ID);
        expect(hintIds, toolName).not.toContain(PRIVATE_ANN_SURFACE_SKILL_ID);
      }

      const hook = await invoke<{
        event: { metadata?: { skillHints?: Array<{ skillId: string }> } };
      }>("hub_hook_event", {
        ...reader,
        surface: "mcp",
        eventName: "SessionStart",
        sessionId: "session_mcp_ann_hook",
        task: ANN_SURFACE_TASK
      });
      const hookHintIds = (hook.event.metadata?.skillHints ?? []).map((hint) => hint.skillId);
      expect(hookHintIds).toContain(SHARED_ANN_SURFACE_SKILL_ID);
      expect(hookHintIds).not.toContain(PRIVATE_ANN_SURFACE_SKILL_ID);
    });
  });

  it("reuses ANN query embeddings within one MCP session without crossing session boundaries", async () => {
    const perSessionEntryCap = 8;
    const sharedInput = {
      ...SCOPE,
      surface: "mcp",
      task: "reuse this session-scoped ANN query embedding",
      noExternalMemory: true,
      maxFrameTokens: 999_999
    };

    await withRemoteAnn(async () => {
      const cold = await invoke<{
        frame: { diagnostics: { skillHintPlan?: SkillHintPlanShape } };
      }>("hub_session_start", {
        ...sharedInput,
        sessionId: "session_mcp_ann_cache"
      });
      const warm = await invoke<{
        frame: { diagnostics: { skillHintPlan?: SkillHintPlanShape } };
      }>("hub_get_context_frame", {
        ...sharedInput,
        sessionId: "session_mcp_ann_cache"
      });
      const otherSession = await invoke<{
        frame: { diagnostics: { skillHintPlan?: SkillHintPlanShape } };
      }>("hub_get_context_frame", {
        ...sharedInput,
        sessionId: "session_mcp_ann_cache_other"
      });
      for (let index = 0; index < perSessionEntryCap; index += 1) {
        await invoke("hub_get_context_frame", {
          ...sharedInput,
          task: `unique cache pressure ${index}`,
          sessionId: "session_mcp_ann_cache"
        });
      }
      const evicted = await invoke<{
        frame: { diagnostics: { skillHintPlan?: SkillHintPlanShape } };
      }>("hub_get_context_frame", {
        ...sharedInput,
        sessionId: "session_mcp_ann_cache"
      });
      const isolatedWarm = await invoke<{
        frame: { diagnostics: { skillHintPlan?: SkillHintPlanShape } };
      }>("hub_get_context_frame", {
        ...sharedInput,
        sessionId: "session_mcp_ann_cache_other"
      });

      expect(cold.frame.diagnostics.skillHintPlan?.annExecution?.cacheStatus).toBe("miss");
      expect(warm.frame.diagnostics.skillHintPlan?.annExecution?.cacheStatus).toBe("hit");
      expect(otherSession.frame.diagnostics.skillHintPlan?.annExecution?.cacheStatus).toBe("miss");
      expect(evicted.frame.diagnostics.skillHintPlan?.annExecution?.cacheStatus).toBe("miss");
      expect(isolatedWarm.frame.diagnostics.skillHintPlan?.annExecution?.cacheStatus).toBe("hit");
      expect(embeddingRequestUrls()).toHaveLength(perSessionEntryCap + 3);
    });
  });

  // W0.3 fix 4 (F4): these three seams used to hand the plan `auth.actorId ?? "agent_unknown"`.
  // The sentinel is TRUTHY, so the arm's fail-closed gate could never fire here: an identity-less
  // caller spent both budgets, filtered to empty against a roleless viewer, and reported
  // `annAttempted: true` with 0 candidates — the exact "attempted, produced nothing" row that
  // poisons the paired capture the same change-set exists to feed.
  //
  // Asserting only that the call REJECTS does not test this: the authenticated-actor guard in
  // buildContextBundle throws with or without the sentinel. What discriminates is whether the arm
  // did any WORK first, so these assert the embedding provider was never called.
  it("spends no ANN budget for an identity-less caller on hub_hook_event", async () => {
    // hub_hook_event is the ONLY one of the three where the plan resolves before the actor-access
    // throw, so it is the only one where the sentinel could actually buy an embed. The arm is
    // switched ON here deliberately: with the G0 knob off, nothing would run regardless and this
    // test would pass for the wrong reason.
    const restoreKnob = withArmHintKnob(1);
    try {
      await withRemoteAnn(async () => {
        await expect(invoke("hub_hook_event", {
          workspaceId: SCOPE.workspaceId,
          projectId: SCOPE.projectId,
          surface: "mcp",
          eventName: "UserPromptSubmit",
          sessionId: "session_mcp_ann_no_actor",
          task: ANN_SURFACE_TASK
        })).rejects.toThrow(/exactly one authenticated actor/);
        expect(embeddingRequestUrls()).toEqual([]);
      });
    } finally {
      restoreKnob();
    }
  });

  it("rejects an identity-less caller on hub_session_start before the arm can run at all", async () => {
    const restoreKnob = withArmHintKnob(1);
    try {
      await withRemoteAnn(async () => {
        await expect(invoke("hub_session_start", {
          workspaceId: SCOPE.workspaceId,
          projectId: SCOPE.projectId,
          sessionId: "session_mcp_ann_no_actor_boot",
          surface: "mcp",
          task: ANN_SURFACE_TASK,
          noExternalMemory: true,
          maxFrameTokens: 999_999
        })).rejects.toThrow(/exactly one authenticated actor/);
        expect(embeddingRequestUrls()).toEqual([]);
      });
    } finally {
      restoreKnob();
    }
  });

  it("returns a failed diagnostic for an identity-less context frame before the arm can run", async () => {
    // Context-frame failures are deliberately returned as structured MCP diagnostics so clients
    // receive a stable code and a diagnosticRef; the semantic guard must still fire before ANN.
    // No RECEIPT is written here: this caller is identity-less, and tool_call_receipts.actor_id
    // is a NOT NULL FK — the old `actorId ?? "agent_unknown"` stamp could never land on the
    // Supabase backend, and the never-landed receipt still advanced the in-memory hash chain.
    const restoreKnob = withArmHintKnob(1);
    try {
      await withRemoteAnn(async () => {
        const result = await invoke<{
          error?: string;
          diagnosticRef?: string;
          receipt?: { status?: string; metadata?: { errorCode?: string } };
        }>("hub_get_context_frame", {
          workspaceId: SCOPE.workspaceId,
          projectId: SCOPE.projectId,
          surface: "mcp",
          task: ANN_SURFACE_TASK,
          noExternalMemory: true,
          maxFrameTokens: 999_999
        });
        expect(result).toMatchObject({
          error: "context_compile_failed",
          diagnosticRef: expect.any(String)
        });
        expect(result.receipt, "an identity-less caller has no resolvable actor FK").toBeUndefined();
        expect(embeddingRequestUrls()).toEqual([]);
      });
    } finally {
      restoreKnob();
    }
  });

  // W0.3 G0 (R2 REQ-1): hub_hook_event is the THIRD hook evaluator. It used to open-code the arm
  // decision and never consult the off-switch, so a desktop client self-reporting a prompt would
  // POST the user's task text to the embedding provider while the operator's switch sat at 0.
  it("honours the G0 off-switch on hub_hook_event, and only the switch decides", async () => {
    const sharedInput = {
      ...SCOPE,
      surface: "mcp",
      eventName: "UserPromptSubmit",
      task: ANN_SURFACE_TASK
    };

    const restoreOff = withArmHintKnob(0);
    let offPlan: SkillHintPlanShape | undefined;
    let offRequests: string[] = [];
    try {
      await withRemoteAnn(async () => {
        const result = await invoke<{ event: { metadata?: { skillHintPlan?: SkillHintPlanShape } } }>(
          "hub_hook_event",
          { ...sharedInput, sessionId: "session_mcp_ann_knob_off" }
        );
        offPlan = result.event.metadata?.skillHintPlan;
        offRequests = embeddingRequestUrls();
      });
    } finally {
      restoreOff();
    }

    expect(offPlan?.annExecution?.status).toBe("skipped-disabled");
    expect(offPlan?.annAttempted).toBe(false);
    expect(offRequests).toEqual([]);

    const restoreOn = withArmHintKnob(1);
    let onPlan: SkillHintPlanShape | undefined;
    let onRequests: string[] = [];
    try {
      await withRemoteAnn(async () => {
        const result = await invoke<{ event: { metadata?: { skillHintPlan?: SkillHintPlanShape } } }>(
          "hub_hook_event",
          { ...sharedInput, sessionId: "session_mcp_ann_knob_on" }
        );
        onPlan = result.event.metadata?.skillHintPlan;
        onRequests = embeddingRequestUrls();
      });
    } finally {
      restoreOn();
    }

    // The positive control is what makes the negative meaningful: flipping ONLY the knob turns the
    // very same request into a real, budget-spending attempt.
    expect(onPlan?.annExecution?.status).not.toBe("skipped-disabled");
    expect(onPlan?.annAttempted).toBe(true);
    expect(onRequests.length).toBeGreaterThan(0);
  });

  // Fix 2 parity for the third evaluator: it used to open-code the eligible-event set and pass no
  // `lexicalOnly`, so an MCP boot with no task logged the `skipped-no-task` label that fix 2 exists
  // to retire — the label the paired capture reads as a FAILING arm rather than an inapplicable one.
  it("declares a task-less MCP SessionStart lexical-only, matching the CLI evaluators", async () => {
    const restoreKnob = withArmHintKnob(1);
    try {
      await withRemoteAnn(async () => {
        const result = await invoke<{ event: { metadata?: { skillHintPlan?: SkillHintPlanShape } } }>(
          "hub_hook_event",
          { ...SCOPE, surface: "mcp", eventName: "SessionStart", sessionId: "session_mcp_ann_lexical_only" }
        );
        const status = result.event.metadata?.skillHintPlan?.annExecution?.status;
        expect(status).toBe("skipped-lexical-only");
        expect(status).not.toBe("skipped-no-task");
        expect(embeddingRequestUrls()).toEqual([]);
      });
    } finally {
      restoreKnob();
    }
  });

  it("uses authoritative Stop closeout signals when the hydrated MCP snapshot is cold", async () => {
    const sessionId = "session_mcp_cold_authoritative_closeout";
    const snapshot = runtimeStore.snapshot();
    expect(snapshot.skillOutcomeEvents.some((event) => event.sessionId === sessionId)).toBe(false);
    expect(snapshot.hookEvents.some((event) => event.sessionId === sessionId)).toBe(false);

    const readSignals = vi.fn(async () => ({
      authoritative: true,
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: true
    }));
    const closeoutStore = runtimeStore as typeof runtimeStore & {
      readSessionCloseoutSignals?: typeof readSignals;
    };
    const originalReadSignals = closeoutStore.readSessionCloseoutSignals;
    closeoutStore.readSessionCloseoutSignals = readSignals;
    try {
      const result = await invoke<{ skillOutcomesReminder?: unknown }>("hub_hook_event", {
        ...SCOPE,
        surface: "mcp",
        eventName: "Stop",
        sessionId,
        loadedSkillNames: ["serai-skill-forge"]
      });

      expect(readSignals).toHaveBeenCalledOnce();
      expect(readSignals).toHaveBeenCalledWith({ workspaceId: SCOPE.workspaceId, sessionId });
      expect(result.skillOutcomesReminder).toBeUndefined();
    } finally {
      if (originalReadSignals) closeoutStore.readSessionCloseoutSignals = originalReadSignals;
      else delete closeoutStore.readSessionCloseoutSignals;
    }
  });
});

// S4 budget reach: `hub_record_skill_contribution` writes a description, so it must be able to
// CARRY one. Until it advertised the field, the governed MCP route either failed closed on an
// unadvertised key or wrote a description-free contribution — either way it never reached the
// budget the direct CLI route enforces.
describe("hub_record_skill_contribution description budget", () => {
  type GovernedResponse = {
    decision: string;
    reason?: string;
    approval?: { id: string };
    descriptionBudget?: Record<string, unknown>;
  };

  function budgetDescription(length: number): string {
    const value = "a ".repeat(Math.ceil(length / 2)).slice(0, length);
    return value.endsWith(" ") ? `${value.slice(0, -1)}a` : value;
  }

  function contributionInput(name: string, description: string): Record<string, unknown> {
    return {
      ...SCOPE,
      name,
      content: `# ${name}\n\nMCP-shape contribution body.\n`,
      description,
      triggerReason: "mcp description budget reach"
    };
  }

  async function approveAndInvoke(input: Record<string, unknown>): Promise<GovernedResponse> {
    const gated = await invoke<GovernedResponse>("hub_record_skill_contribution", input);
    // `failed` here would mean the closed catalog schema refused `description` outright — the
    // published Zod field and the catalog row have to agree for the budget to be reachable.
    expect(gated.decision, gated.reason).toBe("needs_approval");
    const approvalId = gated.approval?.id;
    if (!approvalId) throw new Error("missing generated approval request");
    runtimeStore.decideApproval({
      ...SCOPE,
      approvalId,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "approve mcp description budget contribution",
      ownerOverride: true
    });
    return invoke<GovernedResponse>("hub_record_skill_contribution", { ...input, approvalId });
  }

  it("publishes description as an optional field on the agent-facing tool schema", () => {
    const entry = toolLoader.getEntry("hub_record_skill_contribution");
    expect(entry, "hub_record_skill_contribution is not registered with the loader").toBeDefined();
    expect(Object.keys(entry!.inputSchema)).toContain("description");
  });

  it("rejects an oversized new description through the MCP tool shape", async () => {
    const contributorsBefore = runtimeStore.snapshot().resourceContributors.length;

    const executed = await approveAndInvoke(contributionInput(
      "MCP Budget Reach Over Cap",
      budgetDescription(SKILL_DESCRIPTION_HARD_CAP_CHARACTERS + 1)
    ));

    expect(executed.decision).toBe("failed");
    expect(executed.reason).toMatch(
      new RegExp(`Skill description exceeds the ${SKILL_DESCRIPTION_HARD_CAP_CHARACTERS}-character hard cap`)
    );
    expect(runtimeStore.snapshot().resourceContributors).toHaveLength(contributorsBefore);
  });

  it("carries a warn-tier description through to the governed result", async () => {
    const executed = await approveAndInvoke(contributionInput(
      "MCP Budget Reach Warn Tier",
      budgetDescription(SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 1)
    ));

    expect(executed.decision, executed.reason).toBe("executed");
    expect(executed.descriptionBudget).toMatchObject({
      status: "warn",
      characters: SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 1,
      softBudgetCharacters: SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS,
      hardCapCharacters: SKILL_DESCRIPTION_HARD_CAP_CHARACTERS,
      grandfathered: false
    });
  });
});

/**
 * CLI/MCP parity for the caller-declared closeout. `hub hook-stop --noSkillReason "<reason>"` lets
 * a filesystem agent record its own no-skill verdict verbatim; before `hub_hook_event` advertised
 * the field a desktop/MCP agent could not declare one at all and was stuck with the evaluator's
 * derived sentence, so the same closeout meant different things on the two transports.
 */
describe("hub_hook_event declared no-skill closeout", () => {
  /**
   * A GENUINE caller verdict. This fixture used to be the sessionless boilerplate ("… this lane has
   * no session scope."); skr-p0-0905 SKR-2 reclassified that sentence as
   * `closeout-unavailable/no_session_scope` — a lane that cannot rate skills never formed a verdict
   * — so it can no longer stand in for a declared no-skill reason. The transport-parity contract
   * this block guards is unchanged; the reclassified path is pinned by the sibling block below.
   */
  const DECLARED = "Reviewed one lane diff end to end; the repair is specific to that file and not reusable.";
  const LEGACY_SESSIONLESS_REASON = "Skill outcomes are unavailable because this lane has no session scope.";
  const GENERIC = /No repeatable workflow, correction, error recovery, integration pattern, or receipt threshold was detected\./;

  type CloseoutResponse = {
    reason: string;
    requiredAction?: string;
    event: {
      metadata?: {
        skillForgeCloseout?: {
          action?: string;
          noSkillReason?: string;
          shouldCreateCandidate?: boolean;
          closeoutUnavailable?: { reasonCode?: string; legacy?: boolean; deprecationNote?: string };
        };
      };
    };
    skillForge?: {
      decision: { action: string; noSkillReason?: string; evidence: Record<string, unknown> };
      receipt?: { metadata?: Record<string, unknown> };
    };
  };

  it("records the declared reason verbatim on the Stop closeout", async () => {
    const result = await invoke<CloseoutResponse>("hub_hook_event", {
      ...SCOPE,
      surface: "mcp",
      eventName: "Stop",
      sessionId: "session_mcp_declared_closeout",
      task: "wrap up a lane",
      noSkillReason: DECLARED
    });

    expect(result.skillForge?.decision.noSkillReason).toBe(DECLARED);
    expect(result.skillForge?.decision.action).toBe("record-no-skill");
    expect(result.skillForge?.decision.evidence.explicitNoSkillCloseout).toBe(true);
    expect(result.event.metadata?.skillForgeCloseout?.noSkillReason).toBe(DECLARED);
    expect(result.reason).toBe(`Skill Forge recorded no_skill_reason: ${DECLARED}`);
    expect(result.reason).not.toMatch(GENERIC);
    // Same no-offload rule the CLI path follows: the caller's own sentence is not turned into a
    // memory-offload proposal.
    expect(result.requiredAction).toBeUndefined();
  });

  it("control: the same MCP Stop without the field keeps the evaluator's derived reason", async () => {
    const result = await invoke<CloseoutResponse>("hub_hook_event", {
      ...SCOPE,
      surface: "mcp",
      eventName: "Stop",
      sessionId: "session_mcp_derived_closeout",
      task: "wrap up a lane"
    });

    expect(result.skillForge?.decision.noSkillReason).toMatch(GENERIC);
    expect(result.skillForge?.decision.evidence.explicitNoSkillCloseout).toBeUndefined();
    expect(result.reason).toMatch(GENERIC);
  });

  /**
   * The invariant this test has always asserted — a blank value behaves EXACTLY like the CLI flag —
   * is unchanged; what moved is the CLI. skr-p0-0905 SKR-2 put a >=20-character floor on
   * `--noSkillReason`, and a present-but-blank value is truthy at the CLI parse site, so it reaches
   * the floor and is rejected. Verified against the real binary on 2026-09-05:
   *
   *   hub hook-stop --surface codex --json --noSkillReason "   "
   *   -> rc=1 {"error":{"code":"command_error","message":"--noSkillReason must be one sentence …
   *      received \"\". …"}}
   *
   * skr-p1-0905 SKR-19 makes the MCP transport agree. An OMITTED field is still genuinely absent
   * (the control test above covers that); a field the caller chose to send but left blank is a
   * malformed declaration on both transports, not a silent fallback to the evaluator's sentence.
   */
  it("rejects a whitespace-only value, exactly like the CLI flag", async () => {
    await expect(invoke<CloseoutResponse>("hub_hook_event", {
      ...SCOPE,
      surface: "mcp",
      eventName: "Stop",
      sessionId: "session_mcp_blank_closeout",
      task: "wrap up a lane",
      noSkillReason: "   "
    // The shape sentence is a core constant, not a literal to re-type here.
    })).rejects.toThrow(new RegExp(DECLARED_NO_SKILL_REASON_SHAPE));
  });

  /**
   * skr-p0-0905 SKR-2, MCP transport parity for the legacy bridge.
   *
   * 131 of the 172 forge-ledger actions ever recorded (live, 2026-09-05) were `no-skill` rows
   * carrying the sessionless boilerplate below — a plumbing condition recorded as a verdict. The
   * hub now reclassifies that sentence to `closeout-unavailable/no_session_scope` wherever it
   * arrives. `hub_hook_event` accepts `noSkillReason` verbatim from a desktop/MCP agent, so the
   * bridge has to hold on this transport too or MCP keeps writing the rows the CLI stopped writing.
   */
  it("reclassifies the deprecated sessionless sentence instead of recording an MCP no-skill verdict", async () => {
    const result = await invoke<CloseoutResponse>("hub_hook_event", {
      ...SCOPE,
      surface: "mcp",
      eventName: "Stop",
      sessionId: "session_mcp_legacy_unavailable_closeout",
      task: "wrap up a lane",
      noSkillReason: LEGACY_SESSIONLESS_REASON
    });

    expect(result.skillForge?.decision.action).toBe("closeout-unavailable");
    expect(result.skillForge?.decision.action).not.toBe("record-no-skill");
    expect(result.skillForge?.decision.noSkillReason).toBeUndefined();
    expect(result.event.metadata?.skillForgeCloseout?.action).toBe("closeout-unavailable");
    expect(result.event.metadata?.skillForgeCloseout?.noSkillReason).toBeUndefined();
    expect(result.event.metadata?.skillForgeCloseout?.closeoutUnavailable?.reasonCode).toBe("no_session_scope");
    expect(result.event.metadata?.skillForgeCloseout?.closeoutUnavailable?.legacy).toBe(true);
    expect(result.event.metadata?.skillForgeCloseout?.closeoutUnavailable?.deprecationNote)
      .toContain("--skillCloseoutUnavailable no_session_scope");
    // The verdict readers key on a non-empty noSkillReason; an unratable closeout must not have one.
    expect(result.skillForge?.receipt?.metadata?.noSkillReason).toBeUndefined();
    expect(result.reason).toContain("Skill Forge closeout unavailable (no_session_scope)");
    expect(result.reason).not.toMatch(GENERIC);
    expect(result.requiredAction).toBeUndefined();
  });

  it("does not write a forge-action ledger row for the reclassified MCP closeout", async () => {
    const before = runtimeStore.snapshot().forgeActionEvents.length;

    await invoke<CloseoutResponse>("hub_hook_event", {
      ...SCOPE,
      surface: "mcp",
      eventName: "Stop",
      sessionId: "session_mcp_legacy_unavailable_ledger",
      task: "wrap up a lane",
      noSkillReason: LEGACY_SESSIONLESS_REASON
    });
    const afterUnavailable = runtimeStore.snapshot().forgeActionEvents.length;

    await invoke<CloseoutResponse>("hub_hook_event", {
      ...SCOPE,
      surface: "mcp",
      eventName: "Stop",
      sessionId: "session_mcp_declared_ledger_control",
      task: "wrap up a lane",
      noSkillReason: DECLARED
    });
    const afterDeclared = runtimeStore.snapshot().forgeActionEvents.length;

    // Non-vacuity: the same transport DOES mint a no-skill row for a genuine declared verdict.
    expect(afterUnavailable).toBe(before);
    expect(afterDeclared).toBeGreaterThan(before);
  });
});

describe("hub_build_delegation_brief skill-pointer quarantine (SEC-1 caller wiring)", () => {
  it("filters brief skill pointers by the READING actor, not the assignee", async () => {
    // SEC-1 caller-wiring pin: the brief renders to the authenticated caller, so the
    // quarantine viewer must be auth.actorId. An assignee-keyed read would (a) go dark on
    // unassigned tasks and (b) hand the reader another user's pre-publication pointers.
    runtimeStore.snapshot().skills.push(
      createSkillCandidate({
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        id: "skill_mcp_brief_owned_active",
        name: "queue retry owned ops",
        description: "Operate the retry queue safely.",
        triggerReason: "retry queue backoff",
        actorId: SCOPE.actorId,
        status: "active"
      }),
      createSkillCandidate({
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        id: "skill_mcp_brief_foreign_candidate",
        name: "queue retry foreign candidate",
        description: "Foreign unpublished workflow.",
        triggerReason: "retry queue backoff",
        actorId: "agent_readonly",
        status: "candidate"
      })
    );

    const unassigned = runtimeStore.delegateTask({
      ...SCOPE,
      surface: "mcp",
      instructions: "fix the retry queue worker (mcp brief pin, unassigned)"
    });
    const unassignedBrief = await invoke<{ brief: string }>("hub_build_delegation_brief", {
      ...SCOPE,
      taskId: unassigned.task.id
    });
    expect(unassignedBrief.brief).toContain(".agents/skills/queue-retry-owned-ops");
    expect(unassignedBrief.brief).not.toContain("queue-retry-foreign-candidate");

    const assignedForeign = runtimeStore.delegateTask({
      ...SCOPE,
      surface: "mcp",
      instructions: "fix the retry queue worker (mcp brief pin, foreign assignee)",
      assignedActorId: "agent_readonly",
      assignedSurface: "codex"
    });
    const assignedBrief = await invoke<{ brief: string }>("hub_build_delegation_brief", {
      ...SCOPE,
      taskId: assignedForeign.task.id
    });
    expect(assignedBrief.brief).toContain(".agents/skills/queue-retry-owned-ops");
    expect(assignedBrief.brief).not.toContain("queue-retry-foreign-candidate");
  });
});

describe("hub_skill_list page size", () => {
  it("caps the list at the CLI skill-list default and maximum", async () => {
    for (let index = 0; index < 205; index += 1) {
      runtimeStore.appendSkillCandidate(createSkillCandidate({
        id: `skill_mcp_page_${index}`,
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        name: `Page Size Skill ${index}`,
        description: "Bulk row for the list page size.",
        triggerReason: "Page size coverage.",
        draftContent: "# Page size\n\nBulk row.",
        status: "active"
      }));
    }

    type Page = { skills: unknown[]; total: number };
    const byDefault = await invoke<Page>("hub_skill_list", SCOPE);
    expect(byDefault.skills).toHaveLength(50);
    expect(byDefault.total).toBeGreaterThanOrEqual(205);
    expect((await invoke<Page>("hub_skill_list", { ...SCOPE, limit: 7 })).skills).toHaveLength(7);
    expect((await invoke<Page>("hub_skill_list", { ...SCOPE, limit: 200 })).skills).toHaveLength(200);
    // Direct handlers are defensive too; the public schema rejects this input below.
    expect((await invoke<Page>("hub_skill_list", { ...SCOPE, limit: 1000 })).skills).toHaveLength(200);
  });

  it.each(["hub_skill_list", "hub_list_skills"])("%s resolves to the bounded integer limit schema", (name) => {
    const canonical = canonicalToolName(name);
    expect(canonical).toBe("hub_skill_list");
    const schema = z.object(toolLoader.getEntry(canonical)!.inputSchema as z.ZodRawShape);
    for (const limit of [1, 50, 200]) expect(schema.safeParse({ ...SCOPE, limit }).success).toBe(true);
    for (const limit of [0, -1, 1.5, 201, 1000, NaN, Infinity, "7"]) {
      expect(schema.safeParse({ ...SCOPE, limit }).success).toBe(false);
    }
  });
});
