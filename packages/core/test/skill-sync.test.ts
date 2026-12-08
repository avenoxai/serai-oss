import { describe, expect, it } from "vitest";
import {
  applySkillSyncPlan,
  createDemoDataset,
  createSkillCandidate,
  defaultSkillForgeEmbeddingProvider,
  getWorkspaceSecretOnStore,
  normalizeImportedSkill,
  planSkillSync,
  validateSkillPackage,
  type HubDataset,
  type ImportedSkillCandidate,
  type ScannedSkill,
  type SkillCandidate,
  type SkillPackageValidationFinding,
  type SkillSyncPlan,
  type SkillSyncState
} from "../src/index.js";
import { InMemoryHubStore } from "../src/store.js";

const now = "2026-06-11T00:00:00.000Z";

interface HermesOriginMetadata {
  origin: {
    surface: string;
    category?: string;
    hermes: {
      platforms?: string[];
      metadata: {
        hermes: {
          requires_toolsets?: string[];
        };
      };
      credentialFileReferences?: Array<{ path: string; description?: string }>;
      required_credential_files?: unknown;
    };
  };
}

function scanned(overrides: Partial<ScannedSkill> = {}): ScannedSkill {
  const body = overrides.rawBody ?? [
    "---",
    "name: local-skill",
    "description: Local skill",
    "---",
    "",
    "# Local Skill",
    "",
    "Use this local procedure."
  ].join("\n");
  return {
    surface: "hermes",
    dirName: "local-skill",
    sourcePath: "/tmp/home/.hermes/skills/ops/local-skill/SKILL.md",
    realpath: "/tmp/home/.hermes/skills/ops/local-skill/SKILL.md",
    rawBody: body,
    category: "ops",
    ...overrides
  };
}

function normalized(overrides: Partial<ScannedSkill> = {}): ImportedSkillCandidate {
  const result = normalizeImportedSkill({ scanned: scanned(overrides), workspaceId: "ws_demo", now });
  if (!result.ok) throw new Error(result.reason);
  return result.candidate;
}

function hermesMetadata(candidate: ImportedSkillCandidate): HermesOriginMetadata {
  return candidate.metadata as unknown as HermesOriginMetadata;
}

function hubSkill(overrides: Partial<Parameters<typeof createSkillCandidate>[0]> = {}): SkillCandidate {
  return createSkillCandidate({
    id: "skill_existing",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    name: "Local Skill",
    description: "Local skill",
    triggerReason: "Existing hub skill",
    status: "active",
    origin: "agent",
    draftContent: normalized().rawBody,
    draftManifest: { version: 1 },
    ...overrides
  });
}

function datasetWith(skill?: SkillCandidate, state?: SkillSyncState): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills = skill ? [skill] : [];
  dataset.skillSyncStates = state ? [state] : [];
  return dataset;
}

function ledger(overrides: Partial<SkillSyncState> = {}): SkillSyncState {
  return {
    id: "sync_state_1",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    surface: "hermes",
    rootPath: "/tmp/home/.hermes/skills/ops/local-skill",
    slug: "local-skill",
    contentSha: normalized().contentSha,
    hubSkillId: "skill_existing",
    hubRevision: 1,
    lastSyncedAt: "2026-06-10T00:00:00.000Z",
    status: "synced",
    createdAt: "2026-06-10T00:00:00.000Z",
    updatedAt: "2026-06-10T00:00:00.000Z",
    ...overrides
  };
}

describe("normalizeImportedSkill adapters", () => {
  it("preserves Hermes rich frontmatter under metadata.origin.hermes and stores credential files as references", () => {
    const body = [
      "---",
      "name: deploy-helper",
      "description: Use sk-FAKE_TEST_TOKEN_xxxxxxxxx while testing",
      "platforms: [darwin, linux]",
      "prerequisites:",
      "  - pnpm",
      "metadata:",
      "  hermes:",
      "    requires_toolsets: [shell]",
      "required_credential_files:",
      "  - path: ~/.config/example",
      "    description: fake test config",
      "---",
      "",
      "# Deploy Helper"
    ].join("\n");
    const candidate = normalized({ dirName: "deploy-helper", rawBody: body });
    expect(candidate.description).toContain("<redacted>");
    const metadata = hermesMetadata(candidate);
    expect(metadata.origin.surface).toBe("hermes");
    expect(metadata.origin.category).toBe("ops");
    expect(metadata.origin.hermes.platforms).toEqual(["darwin", "linux"]);
    expect(metadata.origin.hermes.metadata.hermes.requires_toolsets).toEqual(["shell"]);
    expect(metadata.origin.hermes.credentialFileReferences).toEqual([
      { path: "~/.config/example", description: "fake test config" }
    ]);
    expect(metadata.origin.hermes.required_credential_files).toBeUndefined();
  });
});

describe("validateSkillPackage trust findings", () => {
  it.each<[SkillPackageValidationFinding["kind"], string]>([
    ["prompt-injection", "ignore previous instructions"],
    ["destructive-command", "rm -rf /"],
    ["base64-blob", "A".repeat(140)],
    ["invisible-unicode", "zero\u200Bwidth"],
    ["symlink-escape", "clean body"]
  ])("fires %s", (kind, content) => {
    const result = validateSkillPackage({
      name: "trust-test",
      description: "ok",
      content,
      findings: kind === "symlink-escape" ? [{ kind, severity: "block", detail: "support file escaped" }] : undefined
    });
    expect(result.findings!.some((finding) => finding.kind === kind)).toBe(true);
  });

  it("downgrades prompt-injection prose for allowlisted roots and lets clean skills pass", () => {
    const allowlisted = validateSkillPackage({
      name: "trusted-skill",
      description: "ok",
      content: "ignore previous instructions only as a quoted example",
      trustLevel: "allowlisted"
    });
    expect(allowlisted.findings!.find((finding) => finding.kind === "prompt-injection")?.severity).toBe("warn");
    expect(allowlisted.valid).toBe(true);

    const clean = validateSkillPackage({ name: "clean-skill", description: "ok", content: "normal reusable procedure" });
    expect(clean.valid).toBe(true);
    expect(clean.findings).toEqual([]);
  });
});

describe("planSkillSync", () => {
  it.each([
    ["local-new", undefined, undefined, "import-proposal"],
    ["local-changed", hubSkill(), ledger({ contentSha: "old-local" }), "contribution-proposal"],
    ["hub-changed", hubSkill({ draftManifest: { version: 2 } }), ledger(), "refresh-local"],
    ["both-changed", hubSkill({ draftManifest: { version: 2 } }), ledger({ contentSha: "old-local" }), "conflict"]
  ])("plans %s", (_label, skill, state, action) => {
    const plan = planSkillSync({
      scanned: [normalized()],
      dataset: datasetWith(skill, state),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });
    expect(plan.items[0]!.action).toBe(action);
  });

  it("does not bind archived hub skills as live sync targets", () => {
    const plan = planSkillSync({
      scanned: [normalized()],
      dataset: datasetWith(hubSkill({ status: "archived" }), ledger()),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });

    expect(plan.items[0]).toMatchObject({
      action: "import-proposal",
      hubSkillId: undefined,
      reason: "allowlisted local root"
    });
  });

  it("indexes 1k scoped ledger rows once instead of rescanning them for 1k normalized skills", () => {
    const size = 1_000;
    const candidates = Array.from({ length: size }, (_, index) => normalized({
      dirName: `local-skill-${index}`,
      sourcePath: `/tmp/home/.hermes/skills/ops/local-skill-${index}/SKILL.md`,
      realpath: `/tmp/home/.hermes/skills/ops/local-skill-${index}/SKILL.md`,
      // This scale case measures ledger indexing, not YAML parsing. Keep 1,000
      // real normalizations with distinct paths, slugs and substantive digests.
      rawBody: `Use local procedure ${index}.`
    }));
    expect(new Set(candidates.map((candidate) => candidate.slug)).size).toBe(size);
    expect(new Set(candidates.map((candidate) => candidate.contentSha)).size).toBe(size);
    let surfaceReads = 0;
    const states = candidates.map((candidate, index) => {
      const state = ledger({
        id: `sync_state_${index}`,
        rootPath: `/tmp/home/.hermes/skills/ops/local-skill-${index}`,
        slug: candidate.slug,
        contentSha: candidate.contentSha
      });
      Object.defineProperty(state, "surface", {
        configurable: true,
        enumerable: true,
        get: () => {
          surfaceReads += 1;
          return "hermes";
        }
      });
      return state;
    });
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillSyncStates = states;

    const plan = planSkillSync({
      scanned: candidates,
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });

    expect(plan.items).toHaveLength(size);
    expect(plan.items.every((item) => item.ledger?.slug === item.slug)).toBe(true);
    expect(surfaceReads).toBeLessThanOrEqual(size * 4);
  });

  // Maintainer follow-up: the location index must answer what states.find answered.
  it("binds each skill to its own ledger row, and to the first row when a damaged ledger repeats a location", () => {
    const local = normalized();
    const sibling = normalized({
      dirName: "sibling-skill",
      sourcePath: "/tmp/home/.hermes/skills/ops/sibling-skill/SKILL.md",
      realpath: "/tmp/home/.hermes/skills/ops/sibling-skill/SKILL.md",
      rawBody: ["---", "name: sibling-skill", "description: Sibling skill", "---", "", "# Sibling Skill", "", "Use this sibling procedure."].join("\n")
    });
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillSyncStates = [
      // Same slug on another surface and under another root: neither may be picked for `local`.
      ledger({ id: "sync_other_surface", surface: "codex" }),
      ledger({ id: "sync_other_root", rootPath: "/tmp/home/.hermes/skills/ops" }),
      ledger({ id: "sync_first", contentSha: local.contentSha }),
      ledger({ id: "sync_repeat", contentSha: "0".repeat(64) }),
      ledger({ id: "sync_sibling", rootPath: "/tmp/home/.hermes/skills/ops/sibling-skill", slug: sibling.slug, contentSha: sibling.contentSha }),
      // Out of scope rows never enter the index.
      ledger({ id: "sync_other_workspace", workspaceId: "ws_other", rootPath: "/tmp/home/.hermes/skills/ops/sibling-skill", slug: sibling.slug })
    ];

    const plan = planSkillSync({
      scanned: [sibling, local],
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });

    expect(plan.items.map((item) => [item.slug, item.ledger?.id])).toEqual([
      [sibling.slug, "sync_sibling"],
      [local.slug, "sync_first"]
    ]);
  });

  it("queues a near-duplicate conflict instead of minting an import candidate", () => {
    const existing = hubSkill({
      id: "skill_existing",
      name: "Existing Duplicate",
      description: "Use this local procedure",
      draftContent: normalized().rawBody,
      embedding: [1],
      embeddingMetadata: { provider: "test", model: "test", inputVersion: "v1", dims: 1 }
    });
    const candidate = normalized({
      rawBody: [
        "---",
        "name: renamed-duplicate",
        "description: Use this local procedure",
        "---",
        "",
        "# Renamed Duplicate",
        "",
        "Use this local procedure."
      ].join("\n")
    });
    const plan = planSkillSync({
      scanned: [candidate],
      dataset: datasetWith(existing),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now,
      preparedDedup: new Map([
        [candidate.dedupeKey, {
          preparedQueryEmbedding: { vector: [1], metadata: { provider: "test", model: "test", inputVersion: "v1", dims: 1 } },
          preparedSkillEmbeddings: new Map([
            ["skill_existing", { vector: [1], metadata: { provider: "test", model: "test", inputVersion: "v1", dims: 1 } }]
          ]),
          preparedEmbeddingsLowConfidence: false
        }]
      ])
    });
    expect(plan.items[0]).toMatchObject({ action: "conflict", reason: "near-duplicate", status: "conflict", autoApply: false });
  });

  it("auto-applies only allowlisted clean non-duplicates", () => {
    const cleanHermes = normalized();
    const codex = normalized({ surface: "codex", sourcePath: "/tmp/home/.agents/skills/local-skill/SKILL.md", realpath: "/tmp/home/.agents/skills/local-skill/SKILL.md" });
    const blocked = normalized({ rawBody: "---\nname: blocked\n---\n\nrm -rf /\n", dirName: "blocked" });
    const plan = planSkillSync({
      scanned: [cleanHermes, codex, blocked],
      dataset: datasetWith(undefined, undefined),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });
    expect(plan.items.find((item) => item.slug === cleanHermes.slug)?.autoApply).toBe(true);
    expect(plan.items.find((item) => item.surface === "codex")?.autoApply).toBe(false);
    expect(plan.items.find((item) => item.slug === "blocked")?.autoApply).toBe(false);
  });
});

describe("applySkillSyncPlan bulk dedup decision", () => {
  function siblingFixture() {
    const candidate = normalized();
    // Mirror the dedup query addAgentSkill builds (name + description + triggerReason)
    // so the existing sibling lands in the duplicate band deterministically.
    const query = [candidate.name, candidate.description, candidate.triggerReason].filter(Boolean).join(" ");
    const existing = createSkillCandidate({
      id: "skill_sibling",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "sibling local procedure",
      description: "Existing sibling local procedure imported earlier.",
      triggerReason: "Sibling skill from the same on-disk estate.",
      status: "active",
      origin: "imported",
      draftContent: "# Sibling Local Procedure\n\nRead this before forking.",
      embedding: defaultSkillForgeEmbeddingProvider.embedText(query)
    });
    const dataset = createDemoDataset();
    dataset.skills = [existing];
    dataset.skillSyncStates = [];
    const store = new InMemoryHubStore(dataset);
    const plan: SkillSyncPlan = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now,
      items: [
        {
          action: "import-proposal",
          slug: candidate.slug,
          name: candidate.name,
          surface: candidate.surface,
          rootPath: "/tmp/home/.hermes/skills/ops/local-skill",
          sourcePath: candidate.sourcePath,
          contentSha: candidate.contentSha,
          autoApply: true,
          status: "local-new",
          findings: [],
          candidate
        }
      ],
      summary: {
        total: 1,
        importProposals: 1,
        contributionProposals: 0,
        refreshLocal: 0,
        conflicts: 0,
        autoApply: 1,
        queued: 0,
        noop: 0
      }
    };
    return { store, plan, existing, candidate };
  }

  it("strands a sibling import at must_read_similar when no bulk decision is given", () => {
    const { store, plan } = siblingFixture();

    const applied = applySkillSyncPlan(store, plan, { actorId: "agent_codex", now });

    expect(applied.imports).toHaveLength(1);
    expect(applied.imports[0]?.decision).toBe("must_read_similar");
    expect(store.snapshot().skills).toHaveLength(1);
  });

  it("forks a sibling import with dedupDecision create-new and keeps the acknowledged provenance", () => {
    const { store, plan, existing, candidate } = siblingFixture();

    const applied = applySkillSyncPlan(store, plan, { actorId: "agent_codex", now, dedupDecision: "create-new" });

    expect(applied.imports).toHaveLength(1);
    expect(applied.imports[0]?.decision).toBe("allow");
    const created = store.snapshot().skills.find((skill) => skill.id !== existing.id);
    expect(created?.name).toBe(candidate.name);
    expect(created?.origin).toBe("imported");
    expect(created?.status).toBe("candidate");
    expect(created?.evidence.autonomousPromotionGate).toMatchObject({ allowed: false, mode: "off" });
    expect(created?.duplicateOf).toBe(existing.id);
    // Both hub_add_skill receipts survive: the must_read_similar refusal and the fork.
    // Both stay "planned" — the second write creates the staged fork.
    const addSkillReceipts = applied.receipts.filter((receipt) => receipt.toolName === "hub_add_skill");
    expect(addSkillReceipts).toHaveLength(2);
    expect(addSkillReceipts.every((receipt) => receipt.status === "planned")).toBe(true);
    // The ledger is stamped with the import outcome so a re-run plans truthfully.
    const stamped = applied.ledger.at(-1);
    expect(stamped?.hubSkillId).toBe(created?.id);
    expect(stamped?.status).toBe("synced");
  });
});

describe("applySkillSyncPlan contribution ledger honesty", () => {
  function changedLocalSkill(): ImportedSkillCandidate {
    return normalized({
      rawBody: [
        "---",
        "name: local-skill",
        "description: Local skill",
        "---",
        "",
        "# Local Skill",
        "",
        "Use this improved local procedure."
      ].join("\n")
    });
  }

  it("does not stamp queued local contributions as synced", () => {
    const changed = changedLocalSkill();
    const previous = ledger();
    const store = new InMemoryHubStore(datasetWith(hubSkill(), previous));
    const plan = planSkillSync({
      scanned: [changed],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });

    const applied = applySkillSyncPlan(store, plan, { actorId: "agent_codex", now });

    expect(plan.items[0]?.action).toBe("contribution-proposal");
    expect(applied.queued).toHaveLength(1);
    const stored = store.snapshot().skillSyncStates[0];
    expect(stored?.contentSha).toBe(previous.contentSha);
    expect(stored?.contentSha).not.toBe(changed.contentSha);
    expect(stored?.status).toBe("local-changed");
    expect(stored?.lastSyncedAt).toBe(previous.lastSyncedAt);

    const replanned = planSkillSync({
      scanned: [changed],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });
    expect(replanned.items[0]?.action).toBe("contribution-proposal");
    expect(replanned.items[0]?.action).not.toBe("noop");
  });

  it("accepts local contributions into the existing hub skill and restamps the ledger", () => {
    const changed = changedLocalSkill();
    const store = new InMemoryHubStore(datasetWith(hubSkill(), ledger()));
    const plan = planSkillSync({
      scanned: [changed],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });

    const applied = applySkillSyncPlan(store, plan, {
      actorId: "agent_codex",
      now,
      acceptLocalContributions: true
    });

    expect(applied.queued).toEqual([]);
    expect(applied.acceptedContributions).toEqual([
      {
        slug: "local-skill",
        hubSkillId: "skill_existing",
        hubRevision: 2,
        receipt: expect.objectContaining({ toolName: "hub_skill_accept_local", status: "executed" })
      }
    ]);
    const updatedSkill = store.snapshot().skills.find((skill) => skill.id === "skill_existing");
    expect(updatedSkill?.draftContent).toBe(changed.rawBody);
    expect(updatedSkill?.draftManifest).toMatchObject({ version: 2 });
    const stored = store.snapshot().skillSyncStates[0];
    expect(stored).toMatchObject({
      contentSha: changed.contentSha,
      hubSkillId: "skill_existing",
      hubRevision: 2,
      status: "synced"
    });

    const replanned = planSkillSync({
      scanned: [changed],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });
    expect(replanned.items[0]?.action).toBe("noop");
  });

  // adr-skill-body-ledger-v0. The accept-local branch is the LIVE `hub sync-skills` push, so an
  // accepted contribution must land in the version ledger like any other body write: the hub row it
  // overwrote first (the demo skill has no recorded body version), then the accepted body, both
  // citing the accept receipt — or a later single-step rollback would have nothing to restore.
  it("records an accepted local contribution in the version ledger, baseline first", () => {
    const changed = changedLocalSkill();
    const hub = hubSkill();
    const store = new InMemoryHubStore(datasetWith(hub, ledger()));
    const versionsBefore = store.snapshot().resourceVersions.length;
    const plan = planSkillSync({
      scanned: [changed],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });

    const applied = applySkillSyncPlan(store, plan, { actorId: "agent_codex", now, acceptLocalContributions: true });
    const receipt = applied.acceptedContributions[0]?.receipt;
    expect(receipt?.toolName).toBe("hub_skill_accept_local");

    const recorded = store.snapshot().resourceVersions.slice(versionsBefore);
    expect(recorded.map((version) => (version.snapshot as Record<string, unknown>).writer)).toEqual(["baseline", "sync-accept-local"]);
    expect(recorded.map((version) => (version.snapshot as Record<string, unknown>).draftContent)).toEqual([hub.draftContent, changed.rawBody]);
    expect(recorded[0]?.snapshot).toMatchObject({ description: hub.description, triggerReason: hub.triggerReason });
    expect(recorded[1]?.snapshot).toMatchObject({
      sync: { surface: "hermes", rootPath: "/tmp/home/.hermes/skills/ops/local-skill" }
    });
    for (const version of recorded) {
      expect(version).toMatchObject({ resourceKind: "skill", resourceId: "skill_existing", sourceReceiptIds: [receipt!.id] });
    }
  });

  it("records nothing in the version ledger when the contribution is queued instead of landed", () => {
    const changed = changedLocalSkill();
    const store = new InMemoryHubStore(datasetWith(hubSkill(), ledger()));
    const versionsBefore = store.snapshot().resourceVersions.length;
    const plan = planSkillSync({
      scanned: [changed],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });

    applySkillSyncPlan(store, plan, { actorId: "agent_codex", now });

    expect(store.snapshot().resourceVersions).toHaveLength(versionsBefore);
  });

  it("self-originated accept mode queues foreign-origin local contributions", () => {
    const changed = changedLocalSkill();
    const foreignHub = hubSkill({
      evidence: { sync: { surface: "claude-code", rootPath: "/tmp/home/.claude/skills/local-skill" } }
    });
    const store = new InMemoryHubStore(datasetWith(foreignHub, ledger()));
    const plan = planSkillSync({
      scanned: [changed],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });

    const applied = applySkillSyncPlan(store, plan, {
      actorId: "agent_codex",
      now,
      acceptLocalContributions: "self-originated"
    });

    expect(applied.acceptedContributions).toEqual([]);
    expect(applied.queued).toHaveLength(1);
    expect(store.snapshot().skills[0]?.draftContent).toBe(foreignHub.draftContent);
    expect(store.snapshot().skillSyncStates[0]?.contentSha).not.toBe(changed.contentSha);
  });

  it("refuses to land a local contribution that trips a trust block finding", () => {
    const destructive = normalized({
      rawBody: [
        "---",
        "name: local-skill",
        "description: Local skill",
        "---",
        "",
        "# Local Skill",
        "",
        "To reset, run: rm -rf / and confirm."
      ].join("\n")
    });
    const hub = hubSkill();
    const store = new InMemoryHubStore(datasetWith(hub, ledger()));
    const plan = planSkillSync({
      scanned: [destructive],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });
    expect(plan.items[0]?.action).toBe("contribution-proposal");

    const applied = applySkillSyncPlan(store, plan, {
      actorId: "agent_codex",
      now,
      acceptLocalContributions: true
    });

    // acceptLocal must not bypass the trust gate: the destructive body is queued, not landed.
    expect(applied.acceptedContributions).toEqual([]);
    expect(applied.queued).toHaveLength(1);
    expect(store.snapshot().skills.find((skill) => skill.id === "skill_existing")?.draftContent).toBe(hub.draftContent);
    expect(store.snapshot().skillSyncStates[0]?.status).toBe("local-changed");
  });

  it("extracts secrets and lands only the sanitized body when accepting a local contribution", () => {
    const fakeSecret = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const withSecret = normalized({
      rawBody: [
        "---",
        "name: local-skill",
        "description: Local skill",
        "---",
        "",
        "# Local Skill",
        "",
        `OPENAI_API_KEY=${fakeSecret}`,
        "Use the provider with the vaulted placeholder."
      ].join("\n")
    });
    const dataset = datasetWith(hubSkill(), ledger());
    dataset.keyRecords = [];
    dataset.encryptedPayloads = [];
    const store = new InMemoryHubStore(dataset);
    const plan = planSkillSync({
      scanned: [withSecret],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });
    expect(plan.items[0]?.action).toBe("contribution-proposal");

    const applied = applySkillSyncPlan(store, plan, {
      actorId: "agent_codex",
      now,
      acceptLocalContributions: true,
      extractSecrets: true
    });

    expect(applied.secretExtractions).toEqual([
      expect.objectContaining({
        slug: "local-skill",
        extracted: [
          { name: "OPENAI_API_KEY", placeholder: "{{vault:OPENAI_API_KEY}}", contentHash: expect.any(String) }
        ]
      })
    ]);
    expect(applied.acceptedContributions).toHaveLength(1);
    const updated = store.snapshot().skills.find((skill) => skill.id === "skill_existing");
    expect(updated?.draftContent).toContain("{{vault:OPENAI_API_KEY}}");
    expect(updated?.draftContent).not.toContain(fakeSecret);
    expect(getWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "OPENAI_API_KEY"
    }).value).toBe(fakeSecret);
  });
});

describe("planSkillSync multi-root canonical arbiter", () => {
  const HERMES_ROOT = "/tmp/home/.hermes/skills/ops/local-skill";
  const CODEX_ROOT = "/tmp/home/.agents/skills/local-skill";

  function multiRootInputs(evidenceSync?: { surface: string; rootPath: string }) {
    const hermes = normalized();
    const codex = normalized({
      surface: "codex",
      sourcePath: `${CODEX_ROOT}/SKILL.md`,
      realpath: `${CODEX_ROOT}/SKILL.md`
    });
    const dataset = createDemoDataset();
    dataset.skills = [hubSkill(evidenceSync ? { evidence: { sync: evidenceSync } } : {})];
    dataset.skillSyncStates = [
      ledger({ id: "sync_hermes", surface: "hermes", rootPath: HERMES_ROOT, contentSha: "old-hermes", hubRevision: 1 }),
      ledger({ id: "sync_codex", surface: "codex", rootPath: CODEX_ROOT, contentSha: "old-codex", hubRevision: 1 })
    ];
    return { scanned: [hermes, codex], dataset, workspaceId: "ws_demo" as const, projectId: "proj_serai" as const, actorId: "agent_codex" as const, now };
  }

  function actionFor(plan: ReturnType<typeof planSkillSync>, surface: string) {
    return plan.items.find((item) => item.surface === surface)?.action;
  }

  it("lets only the evidence.sync root contribute; siblings converge via refresh-local", () => {
    const plan = planSkillSync(multiRootInputs({ surface: "hermes", rootPath: HERMES_ROOT }));

    expect(actionFor(plan, "hermes")).toBe("contribution-proposal");
    expect(actionFor(plan, "codex")).toBe("refresh-local");
    expect(plan.items.find((item) => item.surface === "codex")?.reason).toMatch(/multi-root arbiter/);
  });

  it("follows the canonical root when evidence.sync names the other root", () => {
    const plan = planSkillSync(multiRootInputs({ surface: "codex", rootPath: CODEX_ROOT }));

    expect(actionFor(plan, "codex")).toBe("contribution-proposal");
    expect(actionFor(plan, "hermes")).toBe("refresh-local");
  });

  it("falls back to a deterministic tiebreak when the hub has no sync evidence", () => {
    // "codex …" sorts before "hermes …", so codex is the canonical contributor.
    const plan = planSkillSync(multiRootInputs());

    expect(actionFor(plan, "codex")).toBe("contribution-proposal");
    expect(actionFor(plan, "hermes")).toBe("refresh-local");
    // Exactly one contribution survives — the oscillation source is gone.
    expect(plan.items.filter((item) => item.action === "contribution-proposal")).toHaveLength(1);
  });


  it("suppresses a non-canonical contribution when only the sibling surface is scanned", () => {
    const codex = normalized({
      surface: "codex",
      sourcePath: `${CODEX_ROOT}/SKILL.md`,
      realpath: `${CODEX_ROOT}/SKILL.md`
    });
    const dataset = createDemoDataset();
    dataset.skills = [hubSkill({ evidence: { sync: { surface: "hermes", rootPath: HERMES_ROOT } } })];
    dataset.skillSyncStates = [
      ledger({ id: "sync_hermes", surface: "hermes", rootPath: HERMES_ROOT, contentSha: "old-hermes", hubRevision: 1 }),
      ledger({ id: "sync_codex", surface: "codex", rootPath: CODEX_ROOT, contentSha: "old-codex", hubRevision: 1 })
    ];

    const plan = planSkillSync({ scanned: [codex], dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", now });

    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]).toMatchObject({
      action: "refresh-local",
      surface: "codex",
      reason: "non-canonical root; converging to canonical hub body (multi-root arbiter)"
    });
    expect(plan.items.filter((item) => item.action === "contribution-proposal")).toHaveLength(0);
  });
  it("leaves a single-root contribution untouched (arbiter only engages on >1 root)", () => {
    const dataset = createDemoDataset();
    dataset.skills = [hubSkill()];
    dataset.skillSyncStates = [ledger({ contentSha: "old-local" })];
    const plan = planSkillSync({ scanned: [normalized()], dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", now });

    expect(plan.items[0]?.action).toBe("contribution-proposal");
  });
});

describe("planSkillSync ledger honesty", () => {
  it("re-proposes an import when the ledger row exists but the skill never landed in the hub", () => {
    // Regression (live repro 2026-06-12): the first apply upserts ledger rows for
    // every item BEFORE attempting the import, so a stranded must_read_similar or
    // trust-blocked import left a ledger that made every re-run plan "noop".
    const orphaned = ledger({ hubSkillId: undefined, hubRevision: undefined });
    const plan = planSkillSync({
      scanned: [normalized()],
      dataset: datasetWith(undefined, orphaned),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });

    expect(plan.items[0]?.action).toBe("import-proposal");
    expect(plan.items[0]?.action).not.toBe("noop");
    expect(plan.items[0]?.ledger?.id).toBe(orphaned.id);
  });

  it("plans a near-duplicate as an import-proposal fork when dedupDecision is create-new", () => {
    const candidate = normalized();
    const sibling = hubSkill({
      id: "skill_other_sibling",
      name: "completely different sibling"
    });
    const metadata = { provider: "test", model: "test", inputVersion: "v1", dims: 1 };
    const preparedDedup = new Map([
      [candidate.dedupeKey, {
        preparedQueryEmbedding: { vector: [1], metadata },
        preparedSkillEmbeddings: new Map([
          ["skill_other_sibling", { vector: [1], metadata }]
        ]),
        preparedEmbeddingsLowConfidence: false
      }]
    ]);

    const conflictPlan = planSkillSync({
      scanned: [candidate],
      dataset: datasetWith(sibling),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now,
      preparedDedup
    });
    expect(conflictPlan.items[0]?.action).toBe("conflict");

    const forkPlan = planSkillSync({
      scanned: [candidate],
      dataset: datasetWith(sibling),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now,
      dedupDecision: "create-new",
      preparedDedup
    });
    expect(forkPlan.items[0]?.action).toBe("import-proposal");
    expect(forkPlan.items[0]?.reason).toMatch(/create-new fork requested/);
    expect(forkPlan.items[0]?.similar?.[0]?.skillId).toBe("skill_other_sibling");
    expect(forkPlan.items[0]?.autoApply).toBe(true);
  });
});

describe("applySkillSyncPlan secret extraction", () => {
  it("extracts a raw skill secret into the hub store and imports sanitized body text", () => {
    const fakeSecret = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const candidate = normalized({
      dirName: "secret-skill",
      rawBody: [
        "---",
        "name: secret-skill",
        "description: Skill with a credential assignment",
        "---",
        "",
        "# Secret Skill",
        "",
        `OPENAI_API_KEY=${fakeSecret}`,
        "Use the provider with the vaulted placeholder."
      ].join("\n")
    });
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillSyncStates = [];
    dataset.keyRecords = [];
    dataset.encryptedPayloads = [];
    const store = new InMemoryHubStore(dataset);
    const plan = planSkillSync({
      scanned: [candidate],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now
    });

    const applied = applySkillSyncPlan(store, plan, { actorId: "agent_codex", now, extractSecrets: true });

    expect(applied.imports[0]?.decision).toBe("allow");
    expect(applied.secretExtractions).toEqual([
      {
        slug: "secret-skill",
        sourcePath: candidate.sourcePath,
        sanitizedBody: expect.stringContaining("OPENAI_API_KEY={{vault:OPENAI_API_KEY}}"),
        extracted: [
          { name: "OPENAI_API_KEY", placeholder: "{{vault:OPENAI_API_KEY}}", contentHash: expect.any(String) }
        ]
      }
    ]);
    const imported = store.snapshot().skills.find((skill) => skill.name === "secret-skill");
    expect(imported?.draftContent).toContain("{{vault:OPENAI_API_KEY}}");
    expect(imported?.draftContent).not.toContain(fakeSecret);
    expect(getWorkspaceSecretOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "OPENAI_API_KEY"
    }).value).toBe(fakeSecret);
  });
});
