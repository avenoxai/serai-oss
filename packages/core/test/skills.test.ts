import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approveSkillCandidate,
  createSkillCandidate,
  createSkillManifest,
  exportSkill,
  getSkill,
  listSkills,
  renderSkillMarkdown,
  SkillApprovalRefusalError
} from "../src/skills.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { SkillCandidate as SkillCandidateType, SkillUsageRecord } from "../src/types.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const baseCandidateInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  name: "Repo Skeleton Completion!",
  description: "Complete a multi-surface agent hub skeleton.",
  triggerReason: "Repeated end-to-end skeleton setup."
} as const;

function readDataset(
  skills: SkillCandidateType[],
  usage: Array<{ skillId: string; useCount: number; lastUsedAt?: string }> = []
) {
  const dataset = createDemoDataset();
  dataset.skills = skills;
  dataset.skillUsage = usage.map((record, index): SkillUsageRecord => {
    const skill = skills.find((candidate) => candidate.id === record.skillId)!;
    return {
      id: `usage_read_${index}`,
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
      useCount: record.useCount,
      patchCount: 0,
      lastUsedAt: record.lastUsedAt,
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z"
    };
  });
  return dataset;
}

describe("createSkillCandidate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("defaults", () => {
    it("defaults status to 'candidate'", () => {
      const candidate = createSkillCandidate({ ...baseCandidateInput });
      expect(candidate.status).toBe("candidate");
    });

    it("defaults origin to 'agent'", () => {
      const candidate = createSkillCandidate({ ...baseCandidateInput });
      expect(candidate.origin).toBe("agent");
    });

    it("defaults sourceReceiptIds to an empty array", () => {
      const candidate = createSkillCandidate({ ...baseCandidateInput });
      expect(candidate.sourceReceiptIds).toEqual([]);
    });

    it("defaults evidence to an empty object", () => {
      const candidate = createSkillCandidate({ ...baseCandidateInput });
      expect(candidate.evidence).toEqual({});
    });

    it("leaves draftManifest and draftContent undefined when not provided", () => {
      const candidate = createSkillCandidate({ ...baseCandidateInput });
      expect(candidate.draftManifest).toBeUndefined();
      expect(candidate.draftContent).toBeUndefined();
    });
  });

  describe("overrides", () => {
    it("accepts status, origin, sourceReceiptIds, evidence, metadata, draftManifest, and draftContent overrides", () => {
      const candidate = createSkillCandidate({
        ...baseCandidateInput,
        status: "approved",
        origin: "human",
        sourceReceiptIds: ["receipt_context", "receipt_approval"],
        evidence: { verification: ["pnpm typecheck"] },
        metadata: { serai: { importance: 7, authoredOn: "2026-05-17T11:00:00.000Z" } },
        draftManifest: { name: "x", requiredTools: ["t"] },
        draftContent: "# Already drafted"
      });
      expect(candidate.status).toBe("approved");
      expect(candidate.origin).toBe("human");
      expect(candidate.sourceReceiptIds).toEqual(["receipt_context", "receipt_approval"]);
      expect(candidate.evidence).toEqual({ verification: ["pnpm typecheck"] });
      expect(candidate.metadata).toEqual({ serai: { importance: 7, authoredOn: "2026-05-17T11:00:00.000Z" } });
      expect(candidate.draftManifest).toEqual({ name: "x", requiredTools: ["t"] });
      expect(candidate.draftContent).toBe("# Already drafted");
    });

    it("propagates sessionId and actorId when provided", () => {
      const candidate = createSkillCandidate({
        ...baseCandidateInput,
        sessionId: "session_skeleton",
        actorId: "agent_codex"
      });
      expect(candidate.sessionId).toBe("session_skeleton");
      expect(candidate.actorId).toBe("agent_codex");
    });
  });

  describe("scope inference", () => {
    it("scopes to 'project' when projectId is provided", () => {
      const candidate = createSkillCandidate({ ...baseCandidateInput });
      expect(candidate.scope).toBe("project");
      expect(candidate.projectId).toBe("proj_serai");
    });

    it("scopes to 'global' when projectId is omitted", () => {
      const candidate = createSkillCandidate({
        workspaceId: "ws_demo",
        name: "Global Skill",
        description: "desc",
        triggerReason: "trigger"
      });
      expect(candidate.scope).toBe("global");
      expect(candidate.projectId).toBeUndefined();
    });
  });

  describe("identity and timestamps", () => {
    it("returns a UUID id", () => {
      const candidate = createSkillCandidate({ ...baseCandidateInput });
      expect(candidate.id).toMatch(UUID_PATTERN);
    });

    it("sets createdAt and updatedAt to the same ISO timestamp on first create", () => {
      const candidate = createSkillCandidate({ ...baseCandidateInput });
      expect(candidate.createdAt).toBe("2026-05-17T12:00:00.000Z");
      expect(candidate.updatedAt).toBe(candidate.createdAt);
    });

    it("produces distinct ids across many calls", () => {
      const ids = new Set<string>();
      for (let i = 0; i < 20; i += 1) {
        ids.add(createSkillCandidate({ ...baseCandidateInput }).id);
      }
      expect(ids.size).toBe(20);
    });
  });
});

describe("getSkill/listSkills", () => {
  it("returns a readable skill body with usage metadata when in scope", () => {
    const skill = createSkillCandidate({
      ...baseCandidateInput,
      id: "skill_readable",
      draftContent: "# Repo Skeleton Completion\n\n## Procedure\nRead me."
    });
    const record = getSkill({
      dataset: readDataset([skill], [{ skillId: skill.id, useCount: 7, lastUsedAt: "2026-06-03T00:00:00.000Z" }]),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      skillId: skill.id
    });

    expect(record).toMatchObject({
      id: skill.id,
      name: skill.name,
      body: "# Repo Skeleton Completion\n\n## Procedure\nRead me.",
      useCount: 7,
      lastUsedAt: "2026-06-03T00:00:00.000Z"
    });
  });

  it("does not return project-scoped skills outside the requested project", () => {
    const skill = createSkillCandidate({ ...baseCandidateInput, id: "skill_other_project", status: "active" });
    expect(getSkill({
      dataset: readDataset([skill]),
      workspaceId: "ws_demo",
      projectId: "proj_other",
      actorId: "agent_codex",
      skillId: skill.id
    })).toBeUndefined();
  });

  it("does not return project-scoped skills when projectId is omitted", () => {
    const projectSkill = createSkillCandidate({ ...baseCandidateInput, id: "skill_project_private", status: "active" });
    const globalSkill = createSkillCandidate({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      id: "skill_global_readable",
      name: "Global Readable",
      description: "Global skill.",
      triggerReason: "Shared workflow."
    });

    expect(getSkill({
      dataset: readDataset([projectSkill, globalSkill]),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      skillId: projectSkill.id
    })).toBeUndefined();
    expect(getSkill({
      dataset: readDataset([projectSkill, globalSkill]),
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      skillId: globalSkill.id
    })?.id).toBe(globalSkill.id);
  });

  it("lists skills by query and keeps active/high-use records first", () => {
    const active = createSkillCandidate({ ...baseCandidateInput, id: "skill_active", status: "active", name: "Deploy Check" });
    const candidate = createSkillCandidate({ ...baseCandidateInput, id: "skill_candidate", name: "Deploy Candidate" });
    const ignored = createSkillCandidate({ ...baseCandidateInput, id: "skill_ignored", name: "Memory Import" });
    const rows = listSkills({
      dataset: readDataset(
        [candidate, ignored, active],
        [{ skillId: candidate.id, useCount: 99 }, { skillId: active.id, useCount: 1 }]
      ),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      query: "deploy"
    });

    expect(rows.map((row) => row.id)).toEqual(["skill_active", "skill_candidate"]);
  });

  it("lists only global skills when projectId is omitted", () => {
    const projectSkill = createSkillCandidate({ ...baseCandidateInput, id: "skill_project_hidden", name: "Project Only" });
    const globalSkill = createSkillCandidate({
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      id: "skill_global_visible",
      name: "Global Visible",
      description: "Global skill.",
      triggerReason: "Shared workflow."
    });

    const rows = listSkills({
      dataset: readDataset([projectSkill, globalSkill]),
      workspaceId: "ws_demo",
      actorId: "agent_codex"
    });

    expect(rows.map((row) => row.id)).toEqual(["skill_global_visible"]);
  });
});

describe("createSkillManifest", () => {
  function buildCandidate(overrides: Partial<SkillCandidateType> = {}): SkillCandidateType {
    const base = createSkillCandidate({ ...baseCandidateInput });
    return { ...base, ...overrides };
  }

  it("slugifies the candidate name to lowercase kebab-case", () => {
    const candidate = buildCandidate({ name: "Repo Skeleton Completion!" });
    const manifest = createSkillManifest(candidate);
    expect(manifest.name).toBe("repo-skeleton-completion");
  });

  it("strips leading and trailing hyphens after slugification", () => {
    const candidate = buildCandidate({ name: "!!Wild   Edges!!" });
    const manifest = createSkillManifest(candidate);
    expect(manifest.name).toBe("wild-edges");
  });

  it("collapses consecutive non-alphanumeric runs into single hyphens", () => {
    const candidate = buildCandidate({ name: "foo___bar...baz" });
    const manifest = createSkillManifest(candidate);
    expect(manifest.name).toBe("foo-bar-baz");
  });

  it("sets version, license, and riskLevel to the canonical Serai defaults", () => {
    const manifest = createSkillManifest(buildCandidate());
    expect(manifest.version).toBe("0.1.0");
    expect(manifest.license).toBe("private");
    expect(manifest.riskLevel).toBe("write");
  });

  it("honors a valid candidate semver when present", () => {
    const manifest = createSkillManifest(buildCandidate({ draftManifest: { version: "0.2.3" } }));
    expect(manifest.version).toBe("0.2.3");
  });

  it("falls back to the canonical version when draftManifest carries invalid semver", () => {
    const manifest = createSkillManifest(buildCandidate({ draftManifest: { version: "latest" } }));
    expect(manifest.version).toBe("0.1.0");
  });

  it("propagates canonical frontmatter superset fields from draftManifest when present", () => {
    const manifest = createSkillManifest(buildCandidate({
      draftManifest: {
        version: 3,
        triggers: "deploy",
        tags: ["ops"],
        related_skills: ["alpha", "beta"],
        category: "operations"
      }
    }));
    expect(manifest.version).toBe(3);
    expect(manifest.triggers).toEqual(["deploy"]);
    expect(manifest.tags).toEqual(["ops"]);
    expect(manifest.relatedSkills).toEqual(["alpha", "beta"]);
    expect(manifest.category).toBe("operations");
  });

  it("populates compatibility with the six core surfaces", () => {
    const manifest = createSkillManifest(buildCandidate());
    expect(manifest.compatibility).toEqual(["codex", "claude-code", "hermes", "flowly", "openclaw", "mcp"]);
    expect(manifest.compatibility).toHaveLength(6);
  });

  it("sets source.type to 'local' and source.uri to the discovered .agents/skills/<slug> path (P1.R1)", () => {
    // P1.R1: the manifest URI must point at the agent-discovered path, not the
    // legacy un-discovered `.agent-hub/skills/<id>` that no surface ever loads.
    const candidate = buildCandidate({ name: "Repo Skeleton Completion!" });
    const manifest = createSkillManifest(candidate);
    expect(manifest.source.type).toBe("local");
    expect(manifest.source.uri).toBe(".agents/skills/repo-skeleton-completion");
    expect(manifest.source.uri).not.toContain(".agent-hub/");
    expect(manifest.source.uri).toBe(`.agents/skills/${manifest.name}`);
  });

  it("propagates workspaceId, projectId, scope, status, and origin from the candidate", () => {
    const candidate = buildCandidate({ status: "approved", origin: "human" });
    const manifest = createSkillManifest(candidate);
    expect(manifest.workspaceId).toBe(candidate.workspaceId);
    expect(manifest.projectId).toBe(candidate.projectId);
    expect(manifest.scope).toBe(candidate.scope);
    expect(manifest.status).toBe("approved");
    expect(manifest.origin).toBe("human");
  });

  it("starts with empty requiredSecrets and requiredTools arrays", () => {
    const manifest = createSkillManifest(buildCandidate());
    expect(manifest.requiredSecrets).toEqual([]);
    expect(manifest.requiredTools).toEqual([]);
  });

  it("propagates sourceReceiptIds from the candidate when present", () => {
    const candidate = buildCandidate({ sourceReceiptIds: ["r1", "r2"] });
    const manifest = createSkillManifest(candidate);
    expect(manifest.sourceReceiptIds).toEqual(["r1", "r2"]);
  });

  it("defaults sourceReceiptIds to [] when candidate has none", () => {
    const candidate = buildCandidate({ sourceReceiptIds: [] });
    const manifest = createSkillManifest(candidate);
    expect(manifest.sourceReceiptIds).toEqual([]);
  });

  it("global-scoped candidate yields a global-scoped manifest with no projectId", () => {
    const candidate = createSkillCandidate({
      workspaceId: "ws_demo",
      name: "Global Skill",
      description: "desc",
      triggerReason: "trigger"
    });
    const manifest = createSkillManifest(candidate);
    expect(manifest.scope).toBe("global");
    expect(manifest.projectId).toBeUndefined();
  });
});

describe("renderSkillMarkdown", () => {
  function buildCandidate(overrides: Partial<SkillCandidateType> = {}): SkillCandidateType {
    return { ...createSkillCandidate({ ...baseCandidateInput }), ...overrides };
  }

  it("returns draftContent verbatim when present", () => {
    const candidate = buildCandidate({ draftContent: "# Custom Drafted Skill\n\nbody" });
    expect(renderSkillMarkdown(candidate)).toBe("# Custom Drafted Skill\n\nbody");
  });

  it("falls back to the generated markdown when draftContent is empty string", () => {
    // Empty string is falsy; the source checks `if (candidate.draftContent)` which falls through.
    const candidate = buildCandidate({ draftContent: "", name: "Skeleton Build" });
    const md = renderSkillMarkdown(candidate);
    expect(md.startsWith("# Skeleton Build\n")).toBe(true);
  });

  it("starts with `# <candidate.name>` heading when generating markdown", () => {
    const candidate = buildCandidate({ name: "Skeleton Build" });
    const md = renderSkillMarkdown(candidate);
    expect(md.startsWith("# Skeleton Build\n")).toBe(true);
  });

  it("includes the canonical Trigger / Purpose / Procedure / Verification / Evidence Receipts sections", () => {
    const md = renderSkillMarkdown(buildCandidate());
    expect(md).toContain("## Trigger");
    expect(md).toContain("## Purpose");
    expect(md).toContain("## Procedure");
    expect(md).toContain("## Verification");
    expect(md).toContain("## Evidence Receipts");
  });

  it("embeds the candidate triggerReason under the Trigger section", () => {
    const candidate = buildCandidate({ triggerReason: "It happens repeatedly." });
    const md = renderSkillMarkdown(candidate);
    expect(md).toContain("## Trigger\n\nIt happens repeatedly.");
  });

  it("embeds the candidate description under the Purpose section", () => {
    const candidate = buildCandidate({ description: "Sets up agent skeleton." });
    const md = renderSkillMarkdown(candidate);
    expect(md).toContain("## Purpose\n\nSets up agent skeleton.");
  });

  it("renders each sourceReceiptId on its own bullet line", () => {
    const candidate = buildCandidate({ sourceReceiptIds: ["receipt_a", "receipt_b"] });
    const md = renderSkillMarkdown(candidate);
    expect(md).toContain("- receipt_a");
    expect(md).toContain("- receipt_b");
    // Both bullets present on separate lines.
    const idx = md.indexOf("## Evidence Receipts");
    expect(md.slice(idx)).toContain("- receipt_a\n- receipt_b");
  });

  it("renders '- none yet' when sourceReceiptIds is empty", () => {
    const md = renderSkillMarkdown(buildCandidate({ sourceReceiptIds: [] }));
    expect(md).toContain("- none yet");
  });
});

describe("exportSkill", () => {
  it("returns { manifest, markdown } where manifest is the slugified candidate", () => {
    const candidate = createSkillCandidate({
      ...baseCandidateInput,
      name: "Repo Skeleton Completion!"
    });
    const result = exportSkill(candidate);
    expect(result.manifest.name).toBe("repo-skeleton-completion");
    expect(result.markdown).toBe(renderSkillMarkdown(candidate));
  });

  it("manifest output matches createSkillManifest(candidate)", () => {
    const candidate = createSkillCandidate({
      ...baseCandidateInput,
      sourceReceiptIds: ["r1"]
    });
    const result = exportSkill(candidate);
    expect(result.manifest).toEqual(createSkillManifest(candidate));
  });

  it("uses the candidate's draftContent verbatim when present", () => {
    const candidate = createSkillCandidate({
      ...baseCandidateInput,
      draftContent: "# Already drafted"
    });
    const result = exportSkill(candidate);
    expect(result.markdown).toBe("# Already drafted");
  });
});

describe("approveSkillCandidate (P1.R1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-29T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function buildCandidate(overrides: Partial<SkillCandidateType> = {}): SkillCandidateType {
    return {
      ...createSkillCandidate({
        ...baseCandidateInput,
        name: "My Skill",
        draftContent: "# My Skill\n\nthe real authored body"
      }),
      ...overrides
    };
  }

  it("flips status to 'active' without mutating the input candidate", () => {
    const candidate = buildCandidate({ status: "candidate" });
    const result = approveSkillCandidate(candidate);
    expect(result.testing.status).toBe("testing");
    expect(result.updated.status).toBe("active");
    // The input is never mutated — purity contract.
    expect(candidate.status).toBe("candidate");
    expect(result.updated).not.toBe(candidate);
  });

  it("carries sourceReceiptIds verbatim onto the updated candidate", () => {
    const candidate = buildCandidate({ sourceReceiptIds: ["receipt_context", "receipt_approval"] });
    const result = approveSkillCandidate(candidate);
    expect(result.updated.sourceReceiptIds).toEqual(["receipt_context", "receipt_approval"]);
    expect(result.manifest.sourceReceiptIds).toEqual(["receipt_context", "receipt_approval"]);
  });

  it("returns the agent-authored draftContent verbatim as the markdown body (hub never authors the body)", () => {
    const candidate = buildCandidate({ draftContent: "# My Skill\n\nthe real authored body" });
    const result = approveSkillCandidate(candidate);
    expect(result.markdown).toBe("# My Skill\n\nthe real authored body");
  });

  it("rejects activation when no agent-authored draftContent is present", () => {
    const candidate = buildCandidate({ draftContent: undefined });
    expect(() => approveSkillCandidate(candidate)).toThrow(/agent-authored draftContent/);
  });

  it("rejects an unedited Skill Forge scaffold even when draftContent exists", () => {
    const candidate = buildCandidate({
      draftContent: "# My Skill\n\nhub-rendered scaffold",
      draftManifest: {
        contract: "connected-agent-drafts",
        hubGeneratesSkillBody: false,
        hubGeneratedDraftContent: true,
        connectedAgentAuthoredBody: false,
        scaffold: { kind: "connected-agent-draft-scaffold" }
      }
    });
    expect(() => approveSkillCandidate(candidate)).toThrow(/generated Skill Forge scaffold/);
  });

  // PR #213: the authored-body gate refuses with a TYPE and a stable code, so the web DAO can
  // tell a deliberate refusal from an unexpected approval failure without reading exception text.
  it.each([
    {
      code: "authored_body_required",
      overrides: { draftContent: "   " },
      message: /agent-authored draftContent/
    },
    {
      code: "generated_scaffold_unedited",
      overrides: {
        draftContent: "# My Skill\n\nhub-rendered scaffold",
        draftManifest: { contract: "connected-agent-drafts", hubGeneratedDraftContent: true }
      },
      message: /generated Skill Forge scaffold/
    }
  ])("refuses with a typed $code error whose public copy is the hub-authored sentence", ({ code, overrides, message }) => {
    let refusal: unknown;
    try {
      approveSkillCandidate(buildCandidate(overrides));
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(SkillApprovalRefusalError);
    expect(refusal).toBeInstanceOf(Error);
    const typed = refusal as SkillApprovalRefusalError;
    expect(typed.name).toBe("SkillApprovalRefusalError");
    expect(typed.code).toBe(code);
    expect(typed.message).toMatch(message);
    expect(typed.publicMessage).toBe(typed.message);
    expect(typed.publicMessage).not.toContain("hub-rendered scaffold");
  });

  it("accepts a Skill Forge candidate once the connected agent marks the body as authored", () => {
    const candidate = buildCandidate({
      draftContent: "# My Skill\n\nagent-edited final body",
      draftManifest: {
        contract: "connected-agent-drafts",
        hubGeneratesSkillBody: false,
        hubGeneratedDraftContent: false,
        connectedAgentAuthoredBody: true,
        scaffold: { kind: "connected-agent-draft-scaffold" }
      }
    });
    const result = approveSkillCandidate(candidate);
    expect(result.markdown).toBe("# My Skill\n\nagent-edited final body");
  });

  it("sets manifest source.uri and installRelPath to the discovered .agents/skills/<slug> path", () => {
    const candidate = buildCandidate({ name: "My Skill" });
    const result = approveSkillCandidate(candidate);
    expect(result.manifest.source.uri).toBe(".agents/skills/my-skill");
    expect(result.installRelPath).toBe(".agents/skills/my-skill/SKILL.md");
    expect(result.manifest.status).toBe("active");
  });

  it("stamps updatedAt (honoring the injected clock) so the promotion is observable", () => {
    const candidate = buildCandidate({ updatedAt: "2026-05-17T12:00:00.000Z" });
    const result = approveSkillCandidate(candidate);
    expect(result.testing.updatedAt).toBe("2026-05-29T12:00:00.000Z");
    expect(result.updated.updatedAt).toBe("2026-05-29T12:00:00.000Z");
  });

  it("accepts an explicit now override for deterministic callers", () => {
    const candidate = buildCandidate();
    const result = approveSkillCandidate(candidate, { now: "2030-01-01T00:00:00.000Z" });
    expect(result.testing.updatedAt).toBe("2030-01-01T00:00:00.000Z");
    expect(result.updated.updatedAt).toBe("2030-01-01T00:00:00.000Z");
  });

  it("records approval lineage and manifest semver without mutating the original draftManifest", () => {
    const candidate = buildCandidate({
      status: "draft",
      sourceReceiptIds: ["receipt_context", "receipt_approval"],
      draftManifest: {
        version: "1.2.3",
        action: "update-existing-skill",
        targetSkillId: "skill_existing"
      }
    });
    const result = approveSkillCandidate(candidate);
    expect(result.testing.draftManifest?.lifecycleStage).toBe("testing");
    expect(result.updated.draftManifest?.lifecycleStage).toBe("active");
    expect(result.manifest.version).toBe("1.2.3");
    expect(result.manifest.lineage).toEqual({
      candidateId: candidate.id,
      previousStatus: "draft",
      testingAt: "2026-05-29T12:00:00.000Z",
      approvedAt: "2026-05-29T12:00:00.000Z",
      action: "update-existing-skill",
      targetSkillId: "skill_existing",
      sourceReceiptIds: ["receipt_context", "receipt_approval"]
    });
    expect(candidate.draftManifest).toEqual({
      version: "1.2.3",
      action: "update-existing-skill",
      targetSkillId: "skill_existing"
    });
  });

  it("preserves finite numeric manifest versions during approval", () => {
    const candidate = buildCandidate({
      draftManifest: {
        version: 3
      }
    });

    const result = approveSkillCandidate(candidate);

    expect(result.updated.draftManifest?.version).toBe(3);
    expect(result.manifest.version).toBe(3);
  });

  it("is safe to re-run on an already-active candidate (idempotent value)", () => {
    const first = approveSkillCandidate(buildCandidate({ status: "candidate" }));
    const second = approveSkillCandidate(first.updated);
    expect(second.updated.status).toBe("active");
    expect(second.manifest.source.uri).toBe(first.manifest.source.uri);
  });
});
