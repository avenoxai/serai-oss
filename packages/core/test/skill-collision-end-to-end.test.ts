import { describe, expect, it } from "vitest";
import {
  applySkillSyncPlan,
  buildSkillImprovementQueue,
  createDemoDataset,
  createSkillCandidate,
  normalizeImportedSkill,
  planSkillSync,
  sha256,
  type HubDataset,
  type ImportedSkillCandidate,
  type ScannedSkill,
  type SkillCandidate,
  type SkillSyncState
} from "../src/index.js";
import { InMemoryHubStore } from "../src/store.js";

// D6 (skills.continuous-learning.v1) — collision end to end. A slug/canonicalKey collision between a
// local-only skill and a DISTINCT hub skill must surface as a sync `conflict` (never a silent second
// fork, never an auto-merge) and feed the gardener near-duplicate improvement source. These tests
// exercise the full path: planSkillSync -> conflict -> persisted conflict ledger -> improvement row,
// against the real store and gardener (no mocks).

const now = "2026-07-05T00:00:00.000Z";

const LOCAL_BODY = [
  "---",
  "name: p6-collide",
  "description: A locally-authored procedure that happens to share a slug with a hub skill.",
  "---",
  "",
  "# P6 Collide (local)",
  "",
  "This is the operator's own on-disk procedure."
].join("\n");

const HUB_BODY = [
  "# P6 Collide (hub)",
  "",
  "This is a completely different, hub-authored procedure that only shares the slug."
].join("\n");

function localSkill(rawBody = LOCAL_BODY): ImportedSkillCandidate {
  const scanned: ScannedSkill = {
    surface: "hermes",
    dirName: "p6-collide",
    sourcePath: "/tmp/home/.hermes/skills/ops/p6-collide/SKILL.md",
    realpath: "/tmp/home/.hermes/skills/ops/p6-collide/SKILL.md",
    rawBody,
    category: "ops"
  };
  const result = normalizeImportedSkill({ scanned, workspaceId: "ws_demo", now });
  if (!result.ok) throw new Error(result.reason);
  return result.candidate;
}

function hubCollider(overrides: Partial<Parameters<typeof createSkillCandidate>[0]> = {}): SkillCandidate {
  return createSkillCandidate({
    id: "skill_hub_collider",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    // Slug of "P6 Collide" is "p6-collide" — collides with the local skill's slug.
    name: "P6 Collide",
    description: "A distinct hub-owned skill that shares the slug p6-collide.",
    triggerReason: "Distinct hub skill sharing a slug.",
    status: "active",
    origin: "agent",
    draftContent: HUB_BODY,
    draftManifest: { version: 1 },
    ...overrides
  });
}

function datasetWith(skill: SkillCandidate, states: SkillSyncState[] = []): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills = [skill];
  dataset.skillSyncStates = states;
  return dataset;
}

describe("planSkillSync slug/canonicalKey collision", () => {
  it("surfaces a slug collision with a distinct hub skill as a conflict (no ledger, differing body)", () => {
    const plan = planSkillSync({
      scanned: [localSkill()],
      dataset: datasetWith(hubCollider()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });
    expect(plan.items[0]).toMatchObject({
      action: "conflict",
      reason: "slug-collision",
      status: "conflict",
      autoApply: false,
      hubSkillId: "skill_hub_collider"
    });
    // Both bodies are surfaced for the contribution model to resolve — never overwritten/auto-merged.
    expect(plan.items[0]?.bothBodies?.local).toContain("local");
    expect(plan.items[0]?.bothBodies?.hub).toContain("hub");
    expect(plan.summary.conflicts).toBe(1);
  });

  it("honors the explicit create-new fork override instead of conflicting", () => {
    const plan = planSkillSync({
      scanned: [localSkill()],
      dataset: datasetWith(hubCollider()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now,
      dedupDecision: "create-new"
    });
    expect(plan.items[0]?.action).toBe("import-proposal");
    expect(plan.items[0]?.status).not.toBe("conflict");
  });

  it("does not treat a byte-identical local body as a collision (same skill missing a ledger)", () => {
    // Local body identical to the hub's rendered markdown is the same skill, not a collision.
    const hub = hubCollider();
    const identical = localSkill(hub.draftContent);
    const plan = planSkillSync({
      scanned: [identical],
      dataset: datasetWith(hub),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });
    expect(plan.items[0]?.reason).not.toBe("slug-collision");
    expect(plan.items[0]?.action).not.toBe("conflict");
  });
});

describe("collision -> persisted conflict -> gardener improvement", () => {
  it("persists the collision as a conflict sync-state and feeds a near-duplicate improvement (active hub skill)", () => {
    const store = new InMemoryHubStore(datasetWith(hubCollider()));
    const plan = planSkillSync({
      scanned: [localSkill()],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });
    applySkillSyncPlan(store, plan, { actorId: "agent_codex", now });

    const conflictState = store.snapshot().skillSyncStates.find((state) => state.slug === "p6-collide");
    expect(conflictState?.status).toBe("conflict");
    expect(conflictState?.hubSkillId).toBe("skill_hub_collider");

    const improvements = buildSkillImprovementQueue(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now
    });
    const collideImprovement = improvements.find((item) => item.skillId === "skill_hub_collider");
    expect(collideImprovement).toBeDefined();
    expect(collideImprovement?.sources.some((source) => source.kind === "near-duplicate")).toBe(true);
  });

  it("resolves a conflict that targets a STAGED candidate hub skill (D6 broadened resolution)", () => {
    // The colliding hub skill is a staged seat-private candidate, not active. The active-only queue
    // would silently drop this conflict; the broadened resolution must still open an improvement row.
    const stagedHub = hubCollider({ id: "skill_staged_collider", status: "candidate" });
    const conflictState: SkillSyncState = {
      id: "sync_conflict_staged",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      surface: "hermes",
      rootPath: "/tmp/home/.hermes/skills/ops/p6-collide",
      slug: "p6-collide",
      contentSha: "local-sha",
      hubSkillId: "skill_staged_collider",
      hubRevision: 1,
      lastSyncedAt: now,
      status: "conflict",
      createdAt: now,
      updatedAt: now
    };

    const improvements = buildSkillImprovementQueue(datasetWith(stagedHub, [conflictState]), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now
    });
    const stagedImprovement = improvements.find((item) => item.skillId === "skill_staged_collider");
    expect(stagedImprovement).toBeDefined();
    expect(stagedImprovement?.sources.some((source) => source.kind === "near-duplicate")).toBe(true);
  });
});

describe("planSkillSync canonical local adoption", () => {
  const CANONICAL_BODY = [
    "---",
    "name: serai-agent-bootstrap",
    "description: Router skill",
    "---",
    "",
    "# Serai Agent Bootstrap",
    "",
    "Use Serai first."
  ].join("\n");

  function canonicalLocal(rawBody = CANONICAL_BODY): ImportedSkillCandidate {
    const scanned: ScannedSkill = {
      surface: "codex",
      dirName: "serai-agent-bootstrap",
      sourcePath: "/tmp/home/.agents/skills/serai-agent-bootstrap/SKILL.md",
      realpath: "/tmp/home/.agents/skills/serai-agent-bootstrap/SKILL.md",
      rawBody
    };
    const result = normalizeImportedSkill({ scanned, workspaceId: "ws_demo", now });
    if (!result.ok) throw new Error(result.reason);
    return result.candidate;
  }

  function emptySkillDataset(): HubDataset {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillSyncStates = [];
    return dataset;
  }

  it("adopts an unmanaged local skill when its hash matches the shipped bundle", () => {
    const local = canonicalLocal();
    const canonicalLocalSkills = new Map([
      [local.slug, { contentSha: local.contentSha, sourcePath: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" }]
    ]);
    const store = new InMemoryHubStore(emptySkillDataset());
    const plan = planSkillSync({
      scanned: [local],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now,
      canonicalLocalSkills
    });

    expect(plan.items[0]).toMatchObject({
      action: "adopt-local-canonical",
      autoApply: true,
      reason: "unmanaged local skill matches shipped bundle; adopting canonical provenance"
    });

    const applied = applySkillSyncPlan(store, plan, { actorId: "agent_codex", now });
    expect(applied.adoptions[0]).toMatchObject({ slug: "serai-agent-bootstrap", mode: "shipped-bundle" });
    const adopted = store.snapshot().skills.find((skill) => skill.name === "serai-agent-bootstrap");
    expect(adopted).toMatchObject({
      status: "active",
      origin: "hub-provided",
      draftManifest: expect.objectContaining({
        version: 1,
        provenance: expect.objectContaining({
          mode: "shipped-bundle",
          contentHash: local.contentSha,
          adoptedAt: now
        })
      }),
      evidence: expect.objectContaining({
        adoption: expect.objectContaining({
          sourcePath: local.sourcePath,
          shippedSourcePath: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md"
        })
      })
    });
    expect(store.snapshot().skillSyncStates[0]).toMatchObject({
      slug: "serai-agent-bootstrap",
      status: "synced",
      hubSkillId: adopted?.id
    });
  });

  it("does not canonical-adopt over an existing distinct hub skill when the ledger is missing", () => {
    const local = canonicalLocal();
    const canonicalLocalSkills = new Map([
      [local.slug, { contentSha: local.contentSha, sourcePath: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" }]
    ]);
    const existingHub = createSkillCandidate({
      id: "skill_existing_bootstrap",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "serai-agent-bootstrap",
      description: "Existing hub bootstrap skill.",
      triggerReason: "Existing hub skill with local ledger missing.",
      status: "active",
      origin: "agent",
      draftContent: "# Serai Agent Bootstrap\n\nHub-owned content that must not be overwritten.",
      draftManifest: { version: 7 }
    });
    const dataset = emptySkillDataset();
    dataset.skills = [existingHub];
    const plan = planSkillSync({
      scanned: [local],
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now,
      canonicalLocalSkills
    });

    expect(plan.items[0]).toMatchObject({
      action: "conflict",
      reason: "slug-collision",
      hubSkillId: "skill_existing_bootstrap",
      hubRevision: 7
    });
  });

  it("skips a locally modified canonical skill without explicit adoption", () => {
    const local = canonicalLocal(`${CANONICAL_BODY}\n\nLocal edit.`);
    const canonicalLocalSkills = new Map([
      [local.slug, { contentSha: sha256(CANONICAL_BODY), sourcePath: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" }]
    ]);
    const plan = planSkillSync({
      scanned: [local],
      dataset: emptySkillDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now,
      canonicalLocalSkills
    });

    expect(plan.items[0]).toMatchObject({
      action: "import-proposal",
      autoApply: false,
      reason: "queued for non-allowlisted root"
    });
  });

  it("adopts a locally modified canonical skill only with explicit adoption provenance", () => {
    const local = canonicalLocal(`${CANONICAL_BODY}\n\nLocal edit.`);
    const canonicalLocalSkills = new Map([
      [local.slug, { contentSha: sha256(CANONICAL_BODY), sourcePath: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" }]
    ]);
    const store = new InMemoryHubStore(emptySkillDataset());
    const plan = planSkillSync({
      scanned: [local],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now,
      canonicalLocalSkills,
      adoptUnmanaged: true
    });

    expect(plan.items[0]).toMatchObject({
      action: "adopt-local-canonical",
      autoApply: true,
      reason: "unmanaged local skill differs from shipped bundle; explicit adopt requested"
    });
    const applied = applySkillSyncPlan(store, plan, { actorId: "agent_codex", now });
    expect(applied.adoptions[0]).toMatchObject({ slug: "serai-agent-bootstrap", mode: "explicit-local-modified" });
    expect(store.snapshot().skills[0]?.evidence.adoption).toMatchObject({
      mode: "explicit-local-modified",
      contentHash: local.contentSha,
      shippedContentHash: sha256(CANONICAL_BODY)
    });
  });
});
