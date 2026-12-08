import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applySkillPull,
  createDemoDataset,
  createSkillCandidate,
  normalizeImportedSkill,
  planSkillPull,
  sha256,
  type HubDataset,
  type ImportedSkillCandidate,
  type ImportSurface,
  type SkillCandidate,
  type SkillSyncState
} from "../src/index.js";
import { InMemoryHubStore } from "../src/store.js";

const now = "2026-06-12T00:00:00.000Z";

function body(text: string): string {
  return [
    "---",
    "name: pull-skill",
    "description: Pull skill",
    "---",
    "",
    "# Pull Skill",
    "",
    text
  ].join("\n");
}

function hubSkill(overrides: Partial<Parameters<typeof createSkillCandidate>[0]> = {}): SkillCandidate {
  return createSkillCandidate({
    id: "skill_pull",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    name: "Pull Skill",
    description: "Pull skill",
    triggerReason: "Hub-owned pull fixture",
    status: "active",
    origin: "imported",
    draftContent: body("Original hub body."),
    draftManifest: { version: 1 },
    ...overrides
  });
}

function localSkill(rawBody = body("Original hub body."), surface: ImportSurface = "codex"): ImportedSkillCandidate {
  const sourcePath =
    surface === "claude-code"
      ? "/tmp/home/.claude/skills/pull-skill/SKILL.md"
      : "/tmp/home/.agents/skills/pull-skill/SKILL.md";
  const result = normalizeImportedSkill({
    scanned: {
      surface,
      dirName: "pull-skill",
      sourcePath,
      realpath: sourcePath,
      rawBody
    },
    workspaceId: "ws_demo",
    now
  });
  if (!result.ok) throw new Error(result.reason);
  return result.candidate;
}

function ledger(overrides: Partial<SkillSyncState> = {}): SkillSyncState {
  const local = localSkill();
  return {
    id: "sync_pull_1",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    surface: local.surface,
    rootPath: dirname(local.sourcePath),
    slug: local.slug,
    contentSha: local.contentSha,
    hubSkillId: "skill_pull",
    hubRevision: 1,
    lastSyncedAt: "2026-06-11T00:00:00.000Z",
    status: "synced",
    createdAt: "2026-06-11T00:00:00.000Z",
    updatedAt: "2026-06-11T00:00:00.000Z",
    ...overrides
  };
}

function dataset(skill: SkillCandidate, state?: SkillSyncState): HubDataset {
  const out = createDemoDataset();
  out.skills = [skill];
  out.skillSyncStates = state ? [state] : [];
  return out;
}

describe("planSkillPull and applySkillPull", () => {
  it("materializes a new hub skill verbatim and stamps the ledger after writing", () => {
    const hubBody = body("Use {{vault:OPENAI_API_KEY}} without substituting it.");
    const store = new InMemoryHubStore(dataset(hubSkill({ draftContent: hubBody })));
    const plan = planSkillPull({
      dataset: store.snapshot(),
      scanned: [],
      surfaceRoots: [{ surface: "codex", rootPath: "/tmp/home/.agents/skills" }],
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now
    });

    const writes: Array<{ sourcePath: string; body: string }> = [];
    const applied = applySkillPull(store, plan, {
      actorId: "agent_codex",
      now,
      writeSkillFile: (write) => writes.push({ sourcePath: write.sourcePath, body: write.body })
    });

    expect(plan.items[0]).toMatchObject({ action: "materialize-new", slug: "pull-skill" });
    expect(writes).toEqual([
      {
        sourcePath: "/tmp/home/.agents/skills/pull-skill/SKILL.md",
        body: hubBody
      }
    ]);
    expect(applied.ledger[0]).toMatchObject({
      contentSha: sha256(hubBody),
      hubSkillId: "skill_pull",
      status: "synced"
    });
    expect(applied.receipts[0]?.toolName).toBe("hub_pull_skill");
  });

  it("updates local only when local still matches the ledger and the hub moved", () => {
    const oldBody = body("Old body.");
    const newBody = body("New hub body.");
    const local = localSkill(oldBody);
    const store = new InMemoryHubStore(dataset(
      hubSkill({ draftContent: newBody, draftManifest: { version: 2 } }),
      ledger({ contentSha: local.contentSha })
    ));
    const plan = planSkillPull({
      dataset: store.snapshot(),
      scanned: [local],
      surfaceRoots: [{ surface: "codex", rootPath: "/tmp/home/.agents/skills" }],
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now
    });

    const writes: string[] = [];
    const applied = applySkillPull(store, plan, {
      actorId: "agent_codex",
      now,
      writeSkillFile: (write) => writes.push(write.body)
    });

    expect(plan.items[0]?.action).toBe("update-local");
    expect(writes).toEqual([newBody]);
    expect(applied.ledger[0]).toMatchObject({ contentSha: sha256(newBody), hubRevision: 2, status: "synced" });
  });

  it("does not overwrite or restamp when both local and hub moved", () => {
    const local = localSkill(body("Local edit."));
    const previous = ledger({ contentSha: sha256(body("Previous body.")) });
    const store = new InMemoryHubStore(dataset(hubSkill({ draftContent: body("Hub edit."), draftManifest: { version: 2 } }), previous));
    const plan = planSkillPull({
      dataset: store.snapshot(),
      scanned: [local],
      surfaceRoots: [{ surface: "codex", rootPath: "/tmp/home/.agents/skills" }],
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now
    });

    let writeCount = 0;
    const applied = applySkillPull(store, plan, {
      actorId: "agent_codex",
      now,
      writeSkillFile: () => { writeCount += 1; }
    });

    expect(plan.items[0]?.action).toBe("conflict");
    expect(writeCount).toBe(0);
    expect(applied.ledger).toEqual([]);
    expect(store.snapshot().skillSyncStates[0]).toEqual(previous);
  });

  it("P8c B5 reconciles equal canonical bodies and advances the ledger without writing", () => {
    const canonical = body("Identical independently updated body.");
    const local = localSkill(canonical);
    const previous = ledger();
    const store = new InMemoryHubStore(dataset(hubSkill({ draftContent: canonical }), previous));
    const makePlan = () => planSkillPull({
      dataset: store.snapshot(), scanned: [local],
      surfaceRoots: [{ surface: "codex", rootPath: "/tmp/home/.agents/skills" }],
      workspaceId: "ws_demo", projectId: "proj_serai", now
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const plan = makePlan();
      expect(plan.items[0]?.action).toBe("noop");
      const result = applySkillPull(store, plan, {
        actorId: "agent_codex", now,
        writeSkillFile: () => { throw new Error("Equal canonical bodies must not be rewritten"); }
      });
      expect(result.writes).toEqual([]);
      expect(result.receipts).toEqual([]);
      expect(result.conflicts).toEqual([]);
      expect(result.ledger).toHaveLength(attempt === 0 ? 1 : 0);
      expect(store.snapshot().skillSyncStates[0]).toMatchObject({ id: previous.id, contentSha: local.contentSha });
    }
  });

  it.each(["archived", "active"] as const)("P8c B5 preserves the baseline for %s local-only changes", (status) => {
    const changed = body("Only the local body changed.");
    const previous = ledger();
    const store = new InMemoryHubStore(dataset(hubSkill({
      status, draftContent: status === "archived" ? changed : body("Original hub body.")
    }), previous));
    const plan = planSkillPull({
      dataset: store.snapshot(), scanned: [localSkill(changed)],
      surfaceRoots: [{ surface: "codex", rootPath: "/tmp/home/.agents/skills" }],
      workspaceId: "ws_demo", projectId: "proj_serai", now
    });
    const result = applySkillPull(store, plan, {
      actorId: "agent_codex", now,
      writeSkillFile: () => { throw new Error("Local changes must be preserved"); }
    });
    expect(result.ledger).toEqual([]);
    expect(store.snapshot().skillSyncStates[0]).toEqual(previous);
  });

  it("P8c B5 does not adopt identical local bodies without a ledger", () => {
    const local = localSkill();
    const plan = planSkillPull({
      dataset: dataset(hubSkill()), scanned: [local],
      surfaceRoots: [{ surface: "codex", rootPath: "/tmp/home/.agents/skills" }],
      workspaceId: "ws_demo", projectId: "proj_serai", now
    });
    expect(plan.items[0]).toMatchObject({ action: "conflict", reason: "local skill exists without sync ledger" });
  });

  it("leaves archived hub skills as noop instead of propagating deletion", () => {
    const store = new InMemoryHubStore(dataset(hubSkill({ status: "archived" })));
    const plan = planSkillPull({
      dataset: store.snapshot(),
      scanned: [],
      surfaceRoots: [{ surface: "codex", rootPath: "/tmp/home/.agents/skills" }],
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now
    });

    const applied = applySkillPull(store, plan, {
      actorId: "agent_codex",
      now,
      writeSkillFile: () => { throw new Error("should not write archived skills"); }
    });

    expect(plan.items[0]).toMatchObject({ action: "noop", reason: expect.stringContaining("archived") });
    expect(applied.noop).toHaveLength(1);
    expect(store.snapshot().skillSyncStates).toEqual([]);
  });

  it.each(["candidate", "draft", "testing", "deprecated"] as const)(
    "does not materialize a non-activated hub skill to local surfaces (status=%s)",
    (status) => {
      // Manual-review and incomplete bodies can leave non-active skills behind; pull must skip
      // every non-activated lifecycle state, not only archived.
      const store = new InMemoryHubStore(dataset(hubSkill({ status })));
      const plan = planSkillPull({
        dataset: store.snapshot(),
        scanned: [],
        surfaceRoots: [{ surface: "codex", rootPath: "/tmp/home/.agents/skills" }],
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        now
      });

      const applied = applySkillPull(store, plan, {
        actorId: "agent_codex",
        now,
        writeSkillFile: () => { throw new Error(`should not materialize ${status} skill`); }
      });

      expect(plan.items[0]).toMatchObject({ action: "noop", reason: expect.stringContaining("not activated") });
      expect(applied.noop).toHaveLength(1);
      expect(store.snapshot().skillSyncStates).toEqual([]);
    }
  );

  it("does not stamp synced when the injected writer fails", () => {
    const store = new InMemoryHubStore(dataset(hubSkill()));
    const plan = planSkillPull({
      dataset: store.snapshot(),
      scanned: [],
      surfaceRoots: [{ surface: "codex", rootPath: "/tmp/home/.agents/skills" }],
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now
    });

    expect(() => applySkillPull(store, plan, {
      actorId: "agent_codex",
      now,
      writeSkillFile: () => { throw new Error("disk full"); }
    })).toThrow(/disk full/);
    expect(store.snapshot().skillSyncStates).toEqual([]);
  });

  it("keeps same-surface same-hash skills as noop", () => {
    const local = localSkill();
    const store = new InMemoryHubStore(dataset(hubSkill(), ledger({ contentSha: local.contentSha })));
    const plan = planSkillPull({
      dataset: store.snapshot(),
      scanned: [local],
      surfaceRoots: [{ surface: "codex", rootPath: "/tmp/home/.agents/skills" }],
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now
    });

    expect(plan.items[0]).toMatchObject({
      action: "noop",
      reason: "already synced"
    });
  });

  it("materializes a hub skill to a selected surface even when another surface has a ledger", () => {
    const codexLedger = ledger();
    const store = new InMemoryHubStore(dataset(hubSkill(), codexLedger));
    const plan = planSkillPull({
      dataset: store.snapshot(),
      scanned: [],
      surfaceRoots: [{ surface: "claude-code", rootPath: "/tmp/home/.claude/skills" }],
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now
    });

    expect(plan.items[0]).toMatchObject({
      action: "materialize-new",
      surface: "claude-code",
      sourcePath: "/tmp/home/.claude/skills/pull-skill/SKILL.md",
      reason: "no local file or sync ledger for this surface"
    });
    expect(plan.items[0]?.hubBody).toBe(body("Original hub body."));
  });
});
