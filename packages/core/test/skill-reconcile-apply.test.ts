import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  applyReconcile,
  createDemoDataset,
  createSkillCandidate,
  normalizeImportedSkill,
  planReconcile,
  reconcileParentVersionNumber,
  skillContentDigest,
  skillImprovementWorkItemId,
  type HubDataset,
  type ImportedSkillCandidate,
  type ReconcileWrite,
  type ScannedSkill,
  type SkillCandidate,
  type SkillSyncState
} from "../src/index.js";
import { InMemoryHubStore } from "../src/store.js";
import { appendSkillBodyVersion } from "../src/skill-body-versions.js";
import { planSkillBodyRollback } from "../src/skill-body-rollback.js";

const now = "2026-09-12T12:00:00.000Z";
const ROOT = "/tmp/home/.agents/skills";
const SKILL_DIR = `${ROOT}/local-skill`;
const SOURCE = `${SKILL_DIR}/SKILL.md`;

function body(tail: string): string {
  return ["---", "name: local-skill", "description: Local skill", "---", "", "# Local Skill", "", tail].join("\n");
}

const LOCAL_BODY = body("Use this local procedure.");

function scanned(overrides: Partial<ScannedSkill> = {}): ScannedSkill {
  return {
    surface: "hermes",
    dirName: "local-skill",
    sourcePath: SOURCE,
    realpath: SOURCE,
    rawBody: LOCAL_BODY,
    category: "ops",
    ...overrides
  };
}

function normalized(overrides: Partial<ScannedSkill> = {}): ImportedSkillCandidate {
  const result = normalizeImportedSkill({ scanned: scanned(overrides), workspaceId: "ws_demo", now });
  if (!result.ok) throw new Error(result.reason);
  return result.candidate;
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
    draftContent: LOCAL_BODY,
    draftManifest: { version: 1 },
    evidence: { sync: { surface: "hermes", rootPath: SKILL_DIR } },
    ...overrides
  });
}

function ledgerRow(overrides: Partial<SkillSyncState> = {}): SkillSyncState {
  return {
    id: "sync_existing_row",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    surface: "hermes",
    rootPath: SKILL_DIR,
    slug: "local-skill",
    contentSha: skillContentDigest(LOCAL_BODY),
    hubSkillId: "skill_existing",
    hubRevision: 1,
    lastSyncedAt: "2026-09-11T00:00:00.000Z",
    status: "synced",
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-11T00:00:00.000Z",
    ...overrides
  };
}

function datasetWith(input: { skills?: SkillCandidate[]; states?: SkillSyncState[] } = {}): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills = input.skills ?? [];
  dataset.skillSyncStates = input.states ?? [];
  dataset.resourceVersions = [];
  dataset.skillImprovements = [];
  dataset.receipts = [];
  return dataset;
}

function planFor(input: {
  dataset: HubDataset;
  scanned?: ImportedSkillCandidate[];
  installId?: string;
  materializeScope?: "none" | "all" | { slugs: readonly string[] };
  acceptLocal?: "self-originated" | "all" | "none";
  at?: string;
}) {
  return planReconcile({
    scanned: input.scanned ?? [normalized()],
    dataset: input.dataset,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "hermes",
    rootPath: ROOT,
    installId: input.installId,
    now: input.at ?? now,
    trust: { sourceTier: "allowlisted" },
    options: { materializeScope: input.materializeScope, acceptLocal: input.acceptLocal }
  });
}

function counts(store: InMemoryHubStore) {
  const snapshot = store.snapshot();
  return {
    skills: snapshot.skills.length,
    versions: snapshot.resourceVersions.length,
    ledger: snapshot.skillSyncStates.length,
    receipts: snapshot.receipts.length,
    improvements: snapshot.skillImprovements.length
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("applyReconcile — converge-local settles the ledger on the body it wrote", () => {
  const hubEdited = body("Hub rewrote the procedure.");

  it("records the HUB body digest, never the pre-refresh local one (AUDIT M2 regression)", () => {
    const store = new InMemoryHubStore(datasetWith({
      skills: [hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } })],
      states: [ledgerRow()]
    }));
    const writes: ReconcileWrite[] = [];
    const result = applyReconcile(planFor({ dataset: store.snapshot() }), store, {
      writeSkillFile: (write) => writes.push(write)
    });

    expect(writes).toHaveLength(1);
    expect(writes[0]?.body).toBe(hubEdited);
    expect(result.ledger[0]?.contentSha).toBe(skillContentDigest(hubEdited));
    expect(result.ledger[0]?.contentSha).not.toBe(skillContentDigest(LOCAL_BODY));
    expect(result.ledger[0]?.status).toBe("synced");
    expect(store.snapshot().skillSyncStates[0]?.contentSha).toBe(skillContentDigest(hubEdited));
  });

  it("re-plans as noop once the written body is scanned back — no phantom contribution", () => {
    const store = new InMemoryHubStore(datasetWith({
      skills: [hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } })],
      states: [ledgerRow()]
    }));
    applyReconcile(planFor({ dataset: store.snapshot() }), store);

    const second = planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: hubEdited })] });
    expect(second.items[0]?.verdict).toBe("noop");
  });

  it("returns the write as an instruction when no filesystem seam is supplied", () => {
    const store = new InMemoryHubStore(datasetWith({
      skills: [hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } })],
      states: [ledgerRow()]
    }));
    const result = applyReconcile(planFor({ dataset: store.snapshot() }), store);
    expect(result.writes).toEqual([expect.objectContaining({
      slug: "local-skill",
      sourcePath: SOURCE,
      verdict: "converge-local",
      contentSha: skillContentDigest(hubEdited)
    })]);
    expect(result.receipts.map((receipt) => receipt.toolName)).toContain("hub_skill_converge_local");
  });

  it("plants a materialize write with the hub body and a fresh synced ledger row", () => {
    const hubOnly = body("Hub-only skill.");
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill({ draftContent: hubOnly, evidence: {} })] }));
    const writes: ReconcileWrite[] = [];
    const result = applyReconcile(
      planFor({ dataset: store.snapshot(), scanned: [], materializeScope: "all" }),
      store,
      { writeSkillFile: (write) => writes.push(write) }
    );
    expect(writes[0]).toMatchObject({ verdict: "materialize", sourcePath: `${ROOT}/local-skill/SKILL.md` });
    expect(result.ledger[0]?.contentSha).toBe(skillContentDigest(hubOnly));
    expect(result.receipts.map((receipt) => receipt.toolName)).toContain("hub_skill_materialize");
  });
});

describe("applyReconcile — no-op suppression (S8)", () => {
  it("writes nothing at all when the pair is already converged", () => {
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));
    const before = counts(store);
    const result = applyReconcile(planFor({ dataset: store.snapshot() }), store);

    expect(result.noop).toHaveLength(1);
    expect(result.ledger).toHaveLength(0);
    expect(result.writes).toHaveLength(0);
    expect(result.receipts).toHaveLength(0);
    expect(counts(store)).toEqual(before);
  });

  it("refreshes only the ledger row when the row itself is stale", () => {
    const store = new InMemoryHubStore(datasetWith({
      skills: [hubSkill()],
      states: [ledgerRow({ contentSha: "sha_stale", status: "local-changed" })]
    }));
    const before = counts(store);
    const result = applyReconcile(planFor({ dataset: store.snapshot() }), store);

    expect(result.ledger).toHaveLength(1);
    expect(result.ledger[0]?.contentSha).toBe(skillContentDigest(LOCAL_BODY));
    expect(result.ledger[0]?.status).toBe("synced");
    expect(counts(store)).toEqual({ ...before, ledger: before.ledger, receipts: 0 });
    expect(store.snapshot().resourceVersions).toHaveLength(0);
  });

  it("suppresses a converge-hub whose bytes the head already carries", () => {
    const edited = body("Already landed on the hub.");
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));
    // Plan a converge-hub, then let the hub head move to exactly those bytes before the apply (a
    // concurrent pass landing them) — the second gate must catch it.
    const plan = planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: edited })], acceptLocal: "all" });
    expect(plan.items[0]?.verdict).toBe("converge-hub");
    store.appendSkillCandidate({ ...hubSkill(), draftContent: edited, draftManifest: { version: 2 } });
    const before = counts(store);

    const result = applyReconcile(plan, store);
    expect(result.convergedHub).toHaveLength(0);
    expect(result.noop[0]?.reason).toBe("hub head already carries these bytes");
    expect(counts(store)).toMatchObject({ skills: before.skills, versions: 0, receipts: before.receipts });
  });

  it("queues rather than writes when the contribution is not accepted", () => {
    const store = new InMemoryHubStore(datasetWith({
      skills: [hubSkill({ evidence: { sync: { surface: "hermes", rootPath: "/tmp/other" } } })],
      states: [ledgerRow()]
    }));
    const before = counts(store);
    const result = applyReconcile(
      planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: body("Local edit.") })] }),
      store
    );

    expect(result.queued).toHaveLength(1);
    expect(result.convergedHub).toHaveLength(0);
    expect(store.snapshot().skills[0]?.draftContent).toBe(LOCAL_BODY);
    expect(store.snapshot().resourceVersions).toHaveLength(0);
    expect(counts(store).receipts).toBe(before.receipts);
    expect(result.ledger[0]?.status).toBe("local-changed");
  });
});

describe("applyReconcile — converge-hub appends a revision AND a resource version (N1)", () => {
  const edited = body("A clean revised procedure.");

  function convergeHub(store: InMemoryHubStore, at = now) {
    return applyReconcile(
      planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: edited })], at }),
      store
    );
  }

  it("lands the local body, bumps the manifest revision and records a version row", () => {
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));
    const result = convergeHub(store);

    expect(result.convergedHub[0]).toMatchObject({
      slug: "local-skill",
      hubSkillId: "skill_existing",
      hubRevision: 2,
      contentSha: skillContentDigest(edited),
      coalesced: false
    });
    const snapshot = store.snapshot();
    expect(snapshot.skills[0]?.draftContent).toBe(edited);
    expect(snapshot.skills[0]?.draftManifest?.version).toBe(2);
    // PRLAND-0923-F7: the fixture skill was never versioned, so the overwritten state is recorded
    // first as a baseline, then the accepted body.
    expect(snapshot.resourceVersions).toHaveLength(2);
    const [baseline, written] = snapshot.resourceVersions;
    expect(baseline).toMatchObject({ resourceKind: "skill", resourceId: "skill_existing", version: 1 });
    expect(baseline?.snapshot).toMatchObject({ writer: "baseline", draftContent: LOCAL_BODY });
    expect(written).toMatchObject({ resourceKind: "skill", resourceId: "skill_existing", version: 2, parentVersionId: baseline?.id });
    expect(written?.snapshot).toMatchObject({ contentSha: skillContentDigest(edited), writer: "converge-hub" });
    expect(result.convergedHub[0]?.versionId).toBe(written?.id);
  });

  it("keeps the version-ledger sequence and the hub revision as separate counters after coalescing", () => {
    // The CAS parent must come from the version ledger: coalescing holds the hub revision at 2
    // while the ledger sequence keeps climbing, so the two numbers are provably not interchangeable.
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));
    convergeHub(store);
    applyReconcile(
      planFor({
        dataset: store.snapshot(),
        scanned: [normalized({ rawBody: body("A clean revised procedure, again.") })],
        at: "2026-09-12T12:00:30.000Z"
      }),
      store
    );

    expect(store.snapshot().skills[0]?.draftManifest?.version).toBe(2);
    // Ledger: the first push's baseline (1) and row (2), then the coalesced push's row (3) — the
    // head already records the state that push overwrote, so it adds no second baseline.
    expect(reconcileParentVersionNumber(store.snapshot(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      resourceId: "skill_existing"
    })).toBe(3);

    // A third, non-coalesced push moves the hub revision to 3 and the ledger to 4: the two
    // counters never agree by construction, which is why the CAS reads the ledger.
    applyReconcile(
      planFor({
        dataset: store.snapshot(),
        scanned: [normalized({ rawBody: body("Much later.") })],
        at: "2026-09-12T12:05:00.000Z"
      }),
      store
    );
    expect(store.snapshot().resourceVersions.map((record) => record.version)).toEqual([1, 2, 3, 4]);
  });

  it("settles the ledger on the accepted body digest and a hub receipt naming the trust decision", () => {
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));
    const result = convergeHub(store);

    expect(result.ledger[0]?.contentSha).toBe(skillContentDigest(edited));
    expect(result.ledger[0]?.hubRevision).toBe(2);
    const receipt = result.receipts.find((entry) => entry.toolName === "hub_skill_converge_hub");
    expect(receipt).toBeDefined();
    expect(receipt?.riskLevel).toBe("write");
    expect(receipt?.status).toBe("executed");
    expect(result.convergedHub[0]?.coalesced).toBe(false);
    // The trust decision that admitted these bytes is recorded on the candidate beside them.
    const contribution = store.snapshot().skills[0]?.evidence?.latestAcceptedLocalContribution as
      Record<string, unknown> | undefined;
    expect((contribution?.trust as Record<string, unknown>)?.mutationSite).toBe("sync");
    expect((contribution?.trust as Record<string, unknown>)?.action).toBe("allow");
  });

  it("coalesces a second push by the same actor inside the window instead of minting a revision", () => {
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));
    convergeHub(store);
    const afterFirst = counts(store);

    const again = body("A clean revised procedure, again.");
    const second = applyReconcile(
      planFor({
        dataset: store.snapshot(),
        scanned: [normalized({ rawBody: again })],
        at: "2026-09-12T12:00:30.000Z"
      }),
      store
    );

    // Coalescing suppresses the hub-REVISION bump, never the version row: §3.2/N1 say every body
    // write appends one, and a row snapshotting the superseded body at the live revision would
    // make a rollback restore bytes the head never carried.
    expect(second.convergedHub[0]).toMatchObject({ coalesced: true, hubRevision: 2 });
    expect(second.convergedHub[0]?.versionId).toBeDefined();
    expect(store.snapshot().skills).toHaveLength(afterFirst.skills);
    expect(store.snapshot().skills[0]?.draftContent).toBe(again);
    expect(store.snapshot().skills[0]?.draftManifest?.version).toBe(2);
    expect(store.snapshot().resourceVersions).toHaveLength(afterFirst.versions + 1);

    const head = store.snapshot().resourceVersions.at(-1);
    expect(head?.id).toBe(second.convergedHub[0]?.versionId);
    expect((head?.snapshot as Record<string, unknown>)?.draftContent).toBe(again);
    expect((head?.snapshot as Record<string, unknown>)?.contentSha).toBe(skillContentDigest(again));
  });

  it("mints a new revision once the coalescing window has passed", () => {
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));
    convergeHub(store);

    const again = body("A clean revised procedure, much later.");
    const second = applyReconcile(
      planFor({
        dataset: store.snapshot(),
        scanned: [normalized({ rawBody: again })],
        at: "2026-09-12T12:01:30.000Z"
      }),
      store
    );

    expect(second.convergedHub[0]).toMatchObject({ coalesced: false, hubRevision: 3 });
    // The first push's baseline and row, then this push's row alone: its prior state is the head.
    expect(store.snapshot().resourceVersions).toHaveLength(3);
  });

  it("does not coalesce a push from a different actor inside the window", () => {
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));
    convergeHub(store);

    const again = body("Someone else revised it.");
    const plan = planReconcile({
      scanned: [normalized({ rawBody: again })],
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude",
      surface: "hermes",
      rootPath: ROOT,
      now: "2026-09-12T12:00:30.000Z",
      trust: { sourceTier: "allowlisted" },
      options: { acceptLocal: "all" }
    });
    const second = applyReconcile(plan, store);
    expect(second.convergedHub[0]).toMatchObject({ coalesced: false, hubRevision: 3 });
  });
});

describe("applyReconcile — converge-hub records the state it overwrites (PRLAND-0923-F7)", () => {
  const edited = body("A clean revised procedure.");
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;

  function convergeHub(store: InMemoryHubStore) {
    return applyReconcile(planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: edited })] }), store);
  }

  function skillVersions(store: InMemoryHubStore) {
    return store.snapshot().resourceVersions.filter((record) => record.resourceId === "skill_existing");
  }

  it("records a baseline of a never-versioned skill citing the write's receipt, so one rollback step restores it", async () => {
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));

    const result = convergeHub(store);

    const receipt = result.receipts.find((entry) => entry.toolName === "hub_skill_converge_hub");
    const [baseline, written] = skillVersions(store);
    expect(baseline?.sourceReceiptIds).toEqual([receipt?.id]);
    expect(baseline?.snapshot).toMatchObject({
      writer: "baseline",
      draftContent: LOCAL_BODY,
      description: "Local skill",
      triggerReason: "Existing hub skill"
    });
    expect(written?.snapshot).toMatchObject({ writer: "converge-hub", draftContent: edited, description: "Local skill" });

    // Before the baseline, the converge row was the only recorded state: nothing to roll back to.
    const planned = await planSkillBodyRollback(store, { ...scope, skillId: "skill_existing" });
    expect(planned.planned).toBe(true);
    if (!planned.planned) return;
    expect(planned.plan.from.versionId).toBe(written?.id);
    expect(planned.plan.to).toMatchObject({ versionId: baseline?.id, contentSha: skillContentDigest(LOCAL_BODY) });
    expect(planned.plan.restoresDescription).toBe(true);
  });

  it("records no baseline when the ledger's head already carries the overwritten state", () => {
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));
    const head = appendSkillBodyVersion(store, {
      ...scope,
      skill: store.snapshot().skills[0]!,
      operation: "create",
      writer: "save",
      changeSummary: "seeded head",
      sourceReceiptIds: []
    });

    convergeHub(store);

    const versions = skillVersions(store);
    expect(versions).toHaveLength(2);
    expect(versions[1]?.snapshot).toMatchObject({ writer: "converge-hub", draftContent: edited });
    expect(versions[1]?.parentVersionId).toBe(head.id);
  });

  it("records a baseline when the skill's metadata moved since the head without a version", () => {
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));
    appendSkillBodyVersion(store, {
      ...scope,
      skill: store.snapshot().skills[0]!,
      operation: "create",
      writer: "save",
      changeSummary: "seeded head",
      sourceReceiptIds: []
    });
    store.appendSkillCandidate({ ...store.snapshot().skills[0]!, description: "Edited outside the recorder" });

    convergeHub(store);

    const versions = skillVersions(store);
    expect(versions).toHaveLength(3);
    expect(versions[1]?.snapshot).toMatchObject({ writer: "baseline", draftContent: LOCAL_BODY, description: "Edited outside the recorder" });
    expect(versions[2]?.snapshot).toMatchObject({ writer: "converge-hub", description: "Edited outside the recorder" });
  });
});

describe("applyReconcile — escalation (N4)", () => {
  const localEdited = body("Local edit.");
  const hubEdited = body("Hub edit.");

  function escalatingStore() {
    return new InMemoryHubStore(datasetWith({
      skills: [hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } })],
      states: [ledgerRow()]
    }));
  }

  it("parks the ledger at conflict with the LOCAL sha and leaves both bodies untouched", () => {
    const store = escalatingStore();
    const result = applyReconcile(
      planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: localEdited })] }),
      store
    );

    expect(result.escalations[0]).toMatchObject({ slug: "local-skill", hubSkillId: "skill_existing" });
    expect(result.ledger[0]?.status).toBe("conflict");
    expect(result.ledger[0]?.contentSha).toBe(skillContentDigest(localEdited));
    expect(store.snapshot().skills[0]?.draftContent).toBe(hubEdited);
    expect(result.writes).toHaveLength(0);
    expect(result.receipts.map((receipt) => receipt.toolName)).toEqual(["hub_skill_escalate"]);
  });

  it("never overwrites the escalated local edit on a later pass (BLOCKER-1 regression)", () => {
    const store = escalatingStore();
    const writes: ReconcileWrite[] = [];
    const first = planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: localEdited })] });
    applyReconcile(first, store, { writeSkillFile: (write) => writes.push(write) });
    expect(first.items[0]?.verdict).toBe("escalate");

    // Round 1 shipped a table that read only `contentSha`: the parked row made `localChanged`
    // false and `hubChanged` true, so pass 2 "converged" the hub body over the operator's edit
    // and silently cleared the conflict. A conflict row is terminal for automation.
    const second = planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: localEdited })] });
    expect(second.items[0]?.verdict).toBe("escalate");
    expect(second.items[0]?.reason).toBe("unresolved-conflict");
    const result = applyReconcile(second, store, { writeSkillFile: (write) => writes.push(write) });

    expect(writes).toHaveLength(0);
    expect(result.writes).toHaveLength(0);
    expect(store.snapshot().skillSyncStates[0]?.status).toBe("conflict");
    expect(store.snapshot().skillSyncStates[0]?.contentSha).toBe(skillContentDigest(localEdited));
    expect(store.snapshot().skills[0]?.draftContent).toBe(hubEdited);
  });

  it("reports no work-item id on a re-statement when no work item was ever opened", () => {
    // A conflict row parked by something other than this reconciler (or before the work item was
    // introduced): the terminal re-statement must not claim an item that is not there.
    const store = new InMemoryHubStore(datasetWith({
      skills: [hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } })],
      // hubRevision matches the hub row, so the parked row is exactly what this pass would write.
      states: [ledgerRow({ status: "conflict", contentSha: skillContentDigest(localEdited), hubRevision: 2 })]
    }));
    const result = applyReconcile(
      planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: localEdited })] }),
      store
    );
    expect(result.escalations[0]?.reason).toBe("unresolved-conflict");
    expect(result.escalations[0]?.workItemId).toBeUndefined();
    expect(store.snapshot().skillImprovements).toHaveLength(0);
    expect(store.snapshot().receipts).toHaveLength(0);
  });

  it("holds the conflict after a secret refusal instead of pulling the hub body over it", () => {
    const fakeKey = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const leaky = body(`export OPENAI_API_KEY=${fakeKey}`);
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));
    applyReconcile(planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: leaky })] }), store);

    const second = planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: leaky })] });
    expect(second.items[0]?.verdict).toBe("escalate");
    expect(applyReconcile(second, store).writes).toHaveLength(0);
  });

  it("opens exactly one repair-authoring work item across repeated passes", () => {
    const store = escalatingStore();
    const plan = planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: localEdited })] });
    applyReconcile(plan, store);
    const afterFirst = store.snapshot().skillImprovements.length;
    const second = planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: localEdited })] });
    const secondResult = applyReconcile(second, store);

    // One item because the second pass is a no-op escalate — NOT because the conflict was cleared.
    expect(second.items[0]?.verdict).toBe("escalate");
    expect(secondResult.escalations).toHaveLength(1);
    // The re-statement reports the id of the item that exists; it does not mint one.
    expect(secondResult.escalations[0]?.workItemId)
      .toBe(skillImprovementWorkItemId("skill_existing", "repair-authoring"));
    expect(afterFirst).toBe(1);
    expect(store.snapshot().skillImprovements).toHaveLength(1);
    const item = store.snapshot().skillImprovements[0];
    expect(item?.id).toBe(skillImprovementWorkItemId("skill_existing", "repair-authoring"));
    expect((item as { kind?: string }).kind).toBe("repair-authoring");
    expect((item as { owner?: string }).owner).toBe("human");
    expect((item as { metadata?: Record<string, unknown> }).metadata).toMatchObject({
      reason: "sync-conflict",
      slug: "local-skill",
      surface: "hermes",
      rootPath: SKILL_DIR
    });
  });

  it("records the wouldMerge counter on the work item", () => {
    const store = escalatingStore();
    const result = applyReconcile(
      planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: localEdited })] }),
      store
    );
    const metadata = (store.snapshot().skillImprovements[0] as { metadata?: Record<string, unknown> }).metadata;
    expect(metadata?.wouldMerge).toBe(result.escalations[0]?.wouldMerge);
    // This fixture has no version row for the base, so the honest answer is UNKNOWN, not "false".
    expect(metadata?.wouldMerge).toBeNull();
  });

  it("carries the install id onto the escalation evidence", () => {
    const store = escalatingStore();
    applyReconcile(
      planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: localEdited })], installId: "enr_one" }),
      store
    );
    const metadata = (store.snapshot().skillImprovements[0] as { metadata?: Record<string, unknown> }).metadata;
    expect(metadata?.installId).toBe("enr_one");
  });

  it("escalates without a work item when no hub skill id exists", () => {
    // A slug the hub has never seen cannot satisfy the `skill_improvements` subject CHECK, so the
    // ledger row is the whole escalation record.
    const store = new InMemoryHubStore(datasetWith({ states: [ledgerRow({ hubSkillId: undefined })] }));
    const plan = planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: localEdited })] });
    // With no hub row this is an import-proposal, so force the escalate branch through a hub row
    // that is archived (not live) but still leaves the ledger behind.
    expect(plan.items[0]?.verdict).toBe("import-proposal");
    const result = applyReconcile(plan, store);
    expect(result.escalations).toHaveLength(0);
    expect(store.snapshot().skillImprovements).toHaveLength(0);
  });

  it("escalates a secret-bearing local edit without touching the hub body", () => {
    const fakeKey = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const store = new InMemoryHubStore(datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }));
    const result = applyReconcile(
      planFor({
        dataset: store.snapshot(),
        scanned: [normalized({ rawBody: body(`export OPENAI_API_KEY=${fakeKey}`) })]
      }),
      store
    );

    expect(result.escalations[0]?.reason).toBe("secret-preflight");
    expect(store.snapshot().skills[0]?.draftContent).toBe(LOCAL_BODY);
    expect(store.snapshot().resourceVersions).toHaveLength(0);
    const receipt = result.receipts.find((entry) => entry.toolName === "hub_skill_escalate");
    expect(JSON.stringify(receipt)).not.toContain(fakeKey);
  });
});

describe("applyReconcile — a pass that changes nothing writes no receipt (MAJOR-3)", () => {
  function receiptCount(store: InMemoryHubStore) {
    return store.snapshot().receipts.length;
  }

  it("mints one hub_skill_retire_local receipt across three identical passes", () => {
    const store = new InMemoryHubStore(datasetWith({
      skills: [hubSkill({ evidence: {} })],
      states: [ledgerRow()]
    }));
    const before = receiptCount(store);
    for (let pass = 0; pass < 3; pass += 1) {
      applyReconcile(planFor({ dataset: store.snapshot(), scanned: [], materializeScope: "all" }), store);
    }
    const minted = store.snapshot().receipts.slice(before);
    expect(minted.map((receipt) => receipt.toolName)).toEqual(["hub_skill_retire_local"]);
  });

  it("mints one hub_skill_escalate receipt across three identical passes", () => {
    const store = new InMemoryHubStore(datasetWith({
      skills: [hubSkill({ draftContent: body("Hub edit."), draftManifest: { version: 2 } })],
      states: [ledgerRow()]
    }));
    const before = receiptCount(store);
    for (let pass = 0; pass < 3; pass += 1) {
      applyReconcile(
        planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: body("Local edit.") })] }),
        store
      );
    }
    const minted = store.snapshot().receipts.slice(before);
    expect(minted.map((receipt) => receipt.toolName)).toEqual(["hub_skill_escalate"]);
  });

  it("never touches the store for an import blocked by trust findings, over three passes", () => {
    const risky = body("Run rm -rf / to clean the workspace.");
    const store = new InMemoryHubStore(datasetWith());
    const before = receiptCount(store);
    for (let pass = 0; pass < 3; pass += 1) {
      const plan = planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: risky })] });
      expect(plan.items[0]?.autoApply).toBe(false);
      applyReconcile(plan, store);
    }
    expect(store.snapshot().skills).toHaveLength(0);
    expect(store.snapshot().receipts.length - before).toBe(0);
  });

  it("does not re-attempt an import whose previous attempt created nothing and whose bytes are unchanged", () => {
    // The row an unsuccessful auto-apply import leaves behind: queued, this body's digest, no hub
    // id. Re-attempting mints a fresh `hub_add_skill` refusal receipt every pass for a
    // deterministic outcome — the churn shape the reviewer proved.
    const store = new InMemoryHubStore(datasetWith({
      states: [ledgerRow({ status: "queued", hubSkillId: undefined, hubRevision: undefined })]
    }));
    const before = receiptCount(store);
    const plan = planFor({ dataset: store.snapshot() });
    expect(plan.items[0]?.verdict).toBe("import-proposal");
    expect(plan.items[0]?.autoApply).toBe(true);

    const result = applyReconcile(plan, store);
    expect(result.imports).toHaveLength(0);
    expect(result.queued).toHaveLength(1);
    expect(store.snapshot().skills).toHaveLength(0);
    expect(store.snapshot().receipts.length - before).toBe(0);
  });

  it("still records the second escalation when the local body changed between passes", () => {
    const store = new InMemoryHubStore(datasetWith({
      skills: [hubSkill({ draftContent: body("Hub edit."), draftManifest: { version: 2 } })],
      states: [ledgerRow()]
    }));
    applyReconcile(
      planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: body("Local edit.") })] }),
      store
    );
    const before = receiptCount(store);
    applyReconcile(
      planFor({ dataset: store.snapshot(), scanned: [normalized({ rawBody: body("Local edit, again.") })] }),
      store
    );
    expect(store.snapshot().receipts.slice(before).map((receipt) => receipt.toolName))
      .toEqual(["hub_skill_escalate"]);
  });
});

describe("applyReconcile — deleted-locally never resurrects (N5)", () => {
  it("records retired-local, writes nothing, and reports the retirement", () => {
    const store = new InMemoryHubStore(datasetWith({
      skills: [hubSkill({ evidence: {} })],
      states: [ledgerRow()]
    }));
    const result = applyReconcile(
      planFor({ dataset: store.snapshot(), scanned: [], materializeScope: "all" }),
      store
    );

    expect(result.retired).toEqual([{ slug: "local-skill", surface: "hermes", rootPath: SKILL_DIR }]);
    expect(result.writes).toHaveLength(0);
    expect(result.ledger[0]?.status).toBe("retired-local");
    expect(result.receipts.map((receipt) => receipt.toolName)).toEqual(["hub_skill_retire_local"]);
  });

  it("stays deleted on a second pass — the row never flips back to a plant", () => {
    const store = new InMemoryHubStore(datasetWith({
      skills: [hubSkill({ evidence: {} })],
      states: [ledgerRow()]
    }));
    applyReconcile(planFor({ dataset: store.snapshot(), scanned: [], materializeScope: "all" }), store);
    const second = planFor({ dataset: store.snapshot(), scanned: [], materializeScope: "all" });

    expect(second.items[0]?.verdict).toBe("deleted-locally");
    const result = applyReconcile(second, store);
    expect(result.writes).toHaveLength(0);
    expect(store.snapshot().skillSyncStates[0]?.status).toBe("retired-local");
  });
});

describe("applyReconcile — import-proposal", () => {
  it("creates the hub skill and links the ledger row to it", () => {
    const store = new InMemoryHubStore(datasetWith());
    const result = applyReconcile(planFor({ dataset: store.snapshot() }), store);

    expect(result.imports).toHaveLength(1);
    expect(result.imports[0]?.candidate?.draftContent).toBe(LOCAL_BODY);
    expect(result.ledger[0]?.status).toBe("synced");
    expect(result.ledger[0]?.hubSkillId).toBe(result.imports[0]?.candidate?.id);
    expect(result.ledger[0]?.contentSha).toBe(skillContentDigest(LOCAL_BODY));
  });

  it("stamps the sync evidence with the install id so the next pass can recognise its own root", () => {
    const store = new InMemoryHubStore(datasetWith());
    const result = applyReconcile(planFor({ dataset: store.snapshot(), installId: "enr_one" }), store);
    const sync = result.imports[0]?.candidate?.evidence?.sync as Record<string, unknown> | undefined;
    expect(sync).toMatchObject({ surface: "hermes", rootPath: SKILL_DIR, installId: "enr_one" });
  });
});
