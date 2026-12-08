import { describe, expect, it } from "vitest";
import {
  applyReconcile,
  applySkillSyncPlan,
  createDemoDataset,
  createSkillCandidate,
  normalizeImportedSkill,
  planReconcile,
  planSkillSync,
  reservedAddSkillSlugRefusal,
  reservedSkillSlugMirror,
  reservedSkillSlugRefusal,
  reservedSkillVerbNames,
  saveSkillBody,
  slugifySkillName,
  type HubDataset,
  type ImportedSkillCandidate,
  type ReconcilePlan,
  type SkillSyncPlan,
  type SkillTrustSourceTier
} from "../src/index.js";
import { InMemoryHubStore } from "../src/store.js";

// The doors that write a skill row must agree on which slugs a `hub skill` sub-verb owns
// (rev-skill A-5, w7-skill-save-evidence round 2). `saveSkillBody`, the `add_skill` graph mutation
// and the native bodyless path already refuse; this file pins the remaining doors.

const workspaceId = "ws_demo";
const projectId = "proj_serai";
const actorId = "agent_codex";
const now = "2026-10-04T01:00:00.000Z";

function reservedSentence(slug: string): string {
  return `"${slug}" is a reserved skill sub-verb (${reservedSkillVerbNames.join(", ")}); a skill cannot claim that slug.`;
}

function emptySkillDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills = [];
  dataset.skillUsage = [];
  dataset.skillSyncStates = [];
  return dataset;
}

function mergeSources(dataset: HubDataset): string[] {
  const sources = ["quartz ledger rotation", "harbor manifest audit"].map((name, index) =>
    createSkillCandidate({
      id: `skill_reserved_source_${index}`,
      workspaceId,
      projectId,
      actorId,
      name,
      description: `${name} description`,
      triggerReason: `${name} trigger`,
      status: "active",
      origin: "agent",
      draftContent: `# ${name}\n\nBody number ${index}.`
    })
  );
  dataset.skills.push(...sources);
  return sources.map((skill) => skill.id);
}

describe("reserved skill slug — one sentence on every door", () => {
  it("mirrors the list skill-save.ts owns, in the same order", () => {
    expect([...reservedSkillSlugMirror]).toEqual([...reservedSkillVerbNames]);
  });

  it.each([
    ["", undefined],
    ["   ", undefined],
    ["saved", undefined],
    ["save deploy", undefined],
    ["constructor", undefined],
    ["__proto__", undefined],
    ["toString", undefined],
    ["hasOwnProperty", undefined],
    ["SAVE", "save"],
    [" get ", "get"],
    ["--Doctor--", "doctor"],
    // A name that only DISPLAYS as a sub-verb: the invisible character slugs to a separator
    // (`sa-ve`), so the name is judged by what it reads as. Built from code points.
    [`sa${String.fromCodePoint(0x200b)}ve`, "save"],
    [`Li${String.fromCodePoint(0xad)}st`, "list"],
    [`${String.fromCodePoint(0xfeff)}for${String.fromCodePoint(0x2060)}ge`, "forge"],
    // An invisible character that does not make the name read as a sub-verb changes nothing.
    [`sa${String.fromCodePoint(0x200b)}ved`, undefined],
    [`no${String.fromCodePoint(0x200b)}te`, undefined],
    [String.fromCodePoint(0x200b), undefined]
  ])("reservedSkillSlugRefusal(%j) names slug %j", (name, slug) => {
    expect(reservedSkillSlugRefusal(name)?.slug).toBe(slug);
    // The shared add-door helper agrees on every input, reserved or not.
    expect(reservedSkillSlugRefusal(name)).toEqual(reservedAddSkillSlugRefusal(name));
  });

  it.each([...reservedSkillVerbNames])("merge, save and add refuse %s with the same sentence", async (reserved) => {
    const dataset = emptySkillDataset();
    const targetIds = mergeSources(dataset);
    const store = new InMemoryHubStore(dataset, { clone: false });

    let mergeMessage = "";
    try {
      store.mergeSkills({
        workspaceId,
        projectId,
        actorId,
        targetIds,
        mergedName: reserved,
        mergedDescription: "Combined runbook for the two sources.",
        mergedBody: "# Combined\n\nA newly authored combined procedure.",
        now
      });
    } catch (error) {
      mergeMessage = error instanceof Error ? error.message : String(error);
    }
    const saved = await saveSkillBody({
      store,
      workspaceId,
      projectId,
      actorId,
      slug: reserved,
      body: `---\nname: ${reserved}\ndescription: Reserved probe\n---\n\n# Probe\n\nA body.`,
      now
    });

    expect(mergeMessage).toBe(reservedSentence(reserved));
    expect(saved.error?.message).toBe(reservedSentence(reserved));
    expect(reservedAddSkillSlugRefusal(reserved)?.reason).toBe(reservedSentence(reserved));
    expect(dataset.skills.some((skill) => slugifySkillName(skill.name) === reserved)).toBe(false);
  });
});

describe("applySkillSyncPlan — an on-disk skill named after a reserved sub-verb", () => {
  function onDisk(name: string): ImportedSkillCandidate {
    const result = normalizeImportedSkill({
      scanned: {
        surface: "hermes",
        dirName: name,
        sourcePath: `/tmp/home/.hermes/skills/ops/${name}/SKILL.md`,
        realpath: `/tmp/home/.hermes/skills/ops/${name}/SKILL.md`,
        rawBody: [
          "---",
          `name: ${name}`,
          "description: Quartz ledger rotation notes kept on disk",
          "---",
          "",
          "# Quartz ledger rotation",
          "",
          "Rotate the quartz ledger before the harbor manifest closes."
        ].join("\n"),
        category: "ops"
      },
      workspaceId,
      now
    });
    if (!result.ok) throw new Error(result.reason);
    return result.candidate;
  }

  function planFor(name: string) {
    const dataset = emptySkillDataset();
    const store = new InMemoryHubStore(dataset, { clone: false });
    const plan = planSkillSync({ scanned: [onDisk(name)], dataset, workspaceId, projectId, actorId, now });
    return { dataset, store, plan };
  }

  /** A plan is caller input: the same plan with the import forced to auto-apply. */
  function forcedImport(plan: SkillSyncPlan): SkillSyncPlan {
    return { ...plan, items: plan.items.map((item) => ({ ...item, autoApply: true, status: "local-new" as const })) };
  }

  it("positive control: a non-reserved name under the allowlisted root is planned and imported", () => {
    const { dataset, store, plan } = planFor("quartz-ledger-rotation");
    expect(plan.items[0]).toMatchObject({ action: "import-proposal", autoApply: true, status: "local-new", reason: "allowlisted local root" });
    const applied = applySkillSyncPlan(store, plan, { actorId, now });
    expect(applied.imports).toHaveLength(1);
    expect(applied.imports[0]).toMatchObject({ decision: "allow" });
    expect(dataset.skills.map((skill) => slugifySkillName(skill.name))).toEqual(["quartz-ledger-rotation"]);
  });

  it.each([...reservedSkillVerbNames])("plans %s as queued, never auto-applied, and the apply writes no row", (reserved) => {
    const { dataset, store, plan } = planFor(reserved);
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]).toMatchObject({
      action: "import-proposal",
      autoApply: false,
      status: "queued",
      reason: reservedSentence(reserved)
    });
    const receiptsBefore = dataset.receipts.length;

    const applied = applySkillSyncPlan(store, plan, { actorId, now });

    expect(applied.imports).toEqual([]);
    expect(applied.queued.map((item) => item.slug)).toEqual([reserved]);
    expect(dataset.skills).toEqual([]);
    // Only the sync run's own summary receipt: no add attempt was made.
    expect(dataset.receipts.slice(receiptsBefore).map((receipt) => receipt.toolName)).toEqual(["hub_sync_skills"]);
  });

  it.each([...reservedSkillVerbNames])("refuses %s at the apply step when a plan forces the import", (reserved) => {
    const { dataset, store, plan } = planFor(reserved);
    const receiptsBefore = dataset.receipts.length;

    const applied = applySkillSyncPlan(store, forcedImport(plan), { actorId, now });

    expect(dataset.skills).toEqual([]);
    expect(applied.imports).toHaveLength(1);
    expect(applied.imports[0]).toMatchObject({ slug: reserved, decision: "block", reason: reservedSentence(reserved) });
    expect(applied.imports[0]!.candidate).toBeUndefined();
    expect(applied.imports[0]!.receipt).toMatchObject({
      toolName: "hub_add_skill",
      status: "blocked",
      metadata: { refusal: "reserved_slug", kinds: ["reserved-slug"] }
    });
    const written = dataset.receipts.slice(receiptsBefore);
    expect(written.filter((receipt) => receipt.toolName === "hub_add_skill")).toHaveLength(1);
    // The ledger row for a refused import carries no hub skill, like any other blocked import.
    expect(dataset.skillSyncStates.every((state) => state.hubSkillId === undefined)).toBe(true);
  });

  it("refuses a forced import whose display name only slugs to a reserved verb", () => {
    const { dataset, store, plan } = planFor("quartz-ledger-rotation");
    const forged: SkillSyncPlan = {
      ...plan,
      items: plan.items.map((item) => ({ ...item, candidate: item.candidate ? { ...item.candidate, name: "  SAVE!! " } : undefined }))
    };
    const applied = applySkillSyncPlan(store, forged, { actorId, now });
    expect(dataset.skills).toEqual([]);
    expect(applied.imports[0]).toMatchObject({ decision: "block", reason: reservedSentence("save") });
  });

  it("answers a seat without write with addAgentSkill's own refusal, not the reserved rule", () => {
    const { dataset, store, plan } = planFor("save");
    const applied = applySkillSyncPlan(store, forcedImport(plan), { actorId: "agent_readonly", now });
    expect(dataset.skills).toEqual([]);
    expect(applied.imports[0]).toMatchObject({
      decision: "block",
      reason: "Adding skills requires an editor-capable agent identity."
    });
    expect(applied.imports[0]!.receipt.metadata?.refusal).toBeUndefined();
  });
});

// w8 follow-up F2: the reconciler (`hub skill reconcile`, `hub pull`) is the other importer that
// reaches `addAgentSkill` with an on-disk name. Same rung, same sentence, same receipt shape.
describe("applyReconcile — an on-disk skill named after a reserved sub-verb", () => {
  const ROOT = "/tmp/home/.hermes/skills";

  function onDisk(dirName: string, displayName = dirName): ImportedSkillCandidate {
    const result = normalizeImportedSkill({
      scanned: {
        surface: "hermes",
        dirName,
        sourcePath: `${ROOT}/${dirName}/SKILL.md`,
        realpath: `${ROOT}/${dirName}/SKILL.md`,
        rawBody: [
          "---",
          `name: ${displayName}`,
          "description: Quartz ledger rotation notes kept on disk",
          "---",
          "",
          "# Quartz ledger rotation",
          "",
          "Rotate the quartz ledger before the harbor manifest closes."
        ].join("\n"),
        category: "ops"
      },
      workspaceId,
      now
    });
    if (!result.ok) throw new Error(result.reason);
    return result.candidate;
  }

  function planFor(name: string, sourceTier: SkillTrustSourceTier = "allowlisted", planActor = actorId) {
    const dataset = emptySkillDataset();
    dataset.resourceVersions = [];
    const store = new InMemoryHubStore(dataset, { clone: false });
    const plan = planReconcile({
      scanned: [onDisk(name)],
      dataset,
      workspaceId,
      projectId,
      actorId: planActor,
      surface: "hermes",
      rootPath: ROOT,
      now,
      trust: { sourceTier }
    });
    return { dataset, store, plan };
  }

  /** A plan is caller input: the same plan with the import forced to auto-apply. */
  function forced(plan: ReconcilePlan): ReconcilePlan {
    return { ...plan, items: plan.items.map((item) => ({ ...item, autoApply: true })) };
  }

  const ROOT_KINDS = [
    { root: "allowlisted", sourceTier: "allowlisted" },
    { root: "non-allowlisted", sourceTier: "untrusted" }
  ] as const;
  const matrix = ROOT_KINDS.flatMap((kind) => reservedSkillVerbNames.map((reserved) => ({ ...kind, reserved })));

  it.each(["quartz-ledger-rotation", "save-deploy", "saved", "my-list"])(
    "positive control: %s under the allowlisted root is planned and imported",
    (name) => {
      const { dataset, store, plan } = planFor(name);
      expect(plan.items[0]).toMatchObject({ verdict: "import-proposal", autoApply: true, reason: "allowlisted local root" });
      const applied = applyReconcile(plan, store);
      expect(applied.imports).toHaveLength(1);
      expect(applied.imports[0]).toMatchObject({ decision: "allow" });
      expect(dataset.skills.map((skill) => slugifySkillName(skill.name))).toEqual([name]);
    }
  );

  it.each(matrix)("plans $reserved under the $root root as queued with the reserved sentence; the apply writes no row", ({ reserved, sourceTier }) => {
    const { dataset, store, plan } = planFor(reserved, sourceTier);
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]).toMatchObject({ verdict: "import-proposal", autoApply: false, reason: reservedSentence(reserved) });
    expect(plan.summary.autoApply).toBe(0);
    const receiptsBefore = dataset.receipts.length;

    const applied = applyReconcile(plan, store);

    expect(applied.imports).toEqual([]);
    expect(applied.queued.map((item) => item.slug)).toEqual([reserved]);
    expect(dataset.skills).toEqual([]);
    // No add attempt, so no receipt per plan run.
    expect(dataset.receipts.length).toBe(receiptsBefore);
    expect(applied.receipts).toEqual([]);
    expect(dataset.skillSyncStates.map((state) => [state.slug, state.status, state.hubSkillId])).toEqual([[reserved, "queued", undefined]]);
  });

  it.each(matrix)("refuses $reserved ($root root) at the apply step when a plan forces the import", ({ reserved, sourceTier }) => {
    const { dataset, store, plan } = planFor(reserved, sourceTier);
    const receiptsBefore = dataset.receipts.length;

    const applied = applyReconcile(forced(plan), store);

    expect(dataset.skills).toEqual([]);
    expect(applied.imports).toHaveLength(1);
    expect(applied.imports[0]).toMatchObject({ slug: reserved, decision: "block", reason: reservedSentence(reserved) });
    expect(applied.imports[0]!.candidate).toBeUndefined();
    const written = dataset.receipts.slice(receiptsBefore);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      toolName: "hub_add_skill",
      status: "blocked",
      metadata: { refusal: "reserved_slug", kinds: ["reserved-slug"] }
    });
    expect(applied.receipts).toEqual(written);
    // The receipt carries the name and slug only: never the on-disk body.
    expect(JSON.stringify(written[0])).not.toContain("harbor manifest");
    // The ledger row for a refused import carries no hub skill, like any other blocked import.
    expect(dataset.skillSyncStates.map((state) => [state.slug, state.status, state.hubSkillId])).toEqual([[reserved, "queued", undefined]]);
    expect(applied.queued.map((item) => item.slug)).toEqual([reserved]);
  });

  it("writes the refusal receipt once: a second forced pass over unchanged bytes re-attempts nothing", () => {
    const { dataset, store, plan } = planFor("save");
    applyReconcile(forced(plan), store);
    const receiptsAfterFirst = dataset.receipts.length;
    const replanned = planReconcile({
      scanned: [onDisk("save")], dataset, workspaceId, projectId, actorId, surface: "hermes", rootPath: ROOT, now, trust: { sourceTier: "allowlisted" }
    });
    applyReconcile(forced(replanned), store);
    expect(dataset.skills).toEqual([]);
    expect(dataset.receipts.length).toBe(receiptsAfterFirst);
  });

  it("refuses a forced import whose display name only slugs to a reserved verb", () => {
    const { dataset, store, plan } = planFor("quartz-ledger-rotation");
    const forged: ReconcilePlan = {
      ...plan,
      items: plan.items.map((item) => ({ ...item, candidate: item.candidate ? { ...item.candidate, name: "  SAVE!! " } : undefined }))
    };
    const applied = applyReconcile(forged, store);
    expect(dataset.skills).toEqual([]);
    expect(applied.imports[0]).toMatchObject({ decision: "block", reason: reservedSentence("save") });
  });

  it("answers a seat without write with addAgentSkill's own refusal, not the reserved rule", () => {
    const { dataset, store, plan } = planFor("save", "allowlisted", "agent_readonly");
    const applied = applyReconcile(forced(plan), store);
    expect(dataset.skills).toEqual([]);
    expect(applied.imports[0]).toMatchObject({
      decision: "block",
      reason: "Adding skills requires an editor-capable agent identity."
    });
    expect(applied.receipts).toHaveLength(1);
    expect(applied.receipts[0]!.metadata?.refusal).toBeUndefined();
  });
});
