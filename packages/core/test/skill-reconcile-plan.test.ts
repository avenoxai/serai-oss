import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createSkillCandidate,
  normalizeImportedSkill,
  planReconcile,
  reconcileExpectedParentVersion,
  reconcileLedgerId,
  reconcileParentVersionNumber,
  reconcileRetiredLocalStatus,
  skillApprovedVersionId,
  skillContentDigest,
  skillSecretPreflightFinding,
  skillSyncLedgerId,
  wouldThreeWayMergeCleanly,
  type HubDataset,
  type ImportedSkillCandidate,
  type ResourceVersionRecord,
  type ScannedSkill,
  type SkillCandidate,
  type SkillSyncState,
  type CapabilityPresence,
  type CapabilityEnforcement,
  type StoreSchemaCompatibilityReport
} from "../src/index.js";

const now = "2026-09-12T12:00:00.000Z";
const ROOT = "/tmp/home/.agents/skills";
const SKILL_DIR = `${ROOT}/local-skill`;
const SOURCE = `${SKILL_DIR}/SKILL.md`;

// Assembled at runtime so the obviously-fake placeholder never sits in the file as a literal
// credential-shaped string; the detector under test still sees the full value.
const FAKE_API_KEY = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");

function body(tail: string): string {
  return [
    "---",
    "name: local-skill",
    "description: Local skill",
    "---",
    "",
    "# Local Skill",
    "",
    tail
  ].join("\n");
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

function datasetWith(input: {
  skills?: SkillCandidate[];
  states?: SkillSyncState[];
  versions?: ResourceVersionRecord[];
} = {}): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills = input.skills ?? [];
  dataset.skillSyncStates = input.states ?? [];
  dataset.resourceVersions = input.versions ?? [];
  dataset.skillImprovements = [];
  return dataset;
}

function plan(input: {
  dataset: HubDataset;
  scanned?: ImportedSkillCandidate[];
  installId?: string;
  materializeScope?: "none" | "all" | { slugs: readonly string[] };
  acceptLocal?: "self-originated" | "all" | "none";
  sourceTier?: "first-party" | "allowlisted" | "untrusted";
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
    now,
    trust: { sourceTier: input.sourceTier ?? "allowlisted" },
    options: { materializeScope: input.materializeScope, acceptLocal: input.acceptLocal }
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("planReconcile — the six verdicts plus import-proposal", () => {
  const localEdited = body("Use this local procedure, revised locally.");
  const hubEdited = body("Use this hub procedure, revised on the hub.");

  it.each([
    {
      label: "ledger present, nothing moved",
      state: () => ledgerRow(),
      hub: () => hubSkill(),
      local: LOCAL_BODY,
      verdict: "noop",
      reason: "already synced"
    },
    {
      label: "ledger present, hub moved",
      state: () => ledgerRow(),
      hub: () => hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } }),
      local: LOCAL_BODY,
      verdict: "converge-local",
      reason: "hub content changed"
    },
    {
      label: "ledger present, local moved",
      state: () => ledgerRow(),
      hub: () => hubSkill(),
      local: localEdited,
      verdict: "converge-hub",
      reason: "local content changed"
    },
    {
      label: "ledger present, both moved apart",
      state: () => ledgerRow(),
      hub: () => hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } }),
      local: localEdited,
      verdict: "escalate",
      reason: "both local and hub changed"
    },
    {
      label: "no ledger, identical bodies",
      state: () => undefined,
      hub: () => hubSkill(),
      local: LOCAL_BODY,
      verdict: "noop",
      reason: "already converged; ledger refreshed"
    },
    {
      label: "no ledger, divergent bodies",
      state: () => undefined,
      hub: () => hubSkill(),
      local: localEdited,
      verdict: "escalate",
      reason: "local skill exists without a sync base"
    },
    {
      label: "no hub row at all",
      state: () => undefined,
      hub: () => undefined,
      local: LOCAL_BODY,
      verdict: "import-proposal",
      reason: "allowlisted local root"
    }
  ])("$label ⇒ $verdict", ({ state, hub, local, verdict, reason }) => {
    const hubRow = hub();
    const stateRow = state();
    const result = plan({
      dataset: datasetWith({ skills: hubRow ? [hubRow] : [], states: stateRow ? [stateRow] : [] }),
      scanned: [normalized({ rawBody: local })]
    });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.verdict).toBe(verdict);
    expect(result.items[0]?.reason).toBe(reason);
  });

  it.each([
    { label: "hub moved", hub: () => hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } }), local: LOCAL_BODY },
    { label: "local moved again", hub: () => hubSkill(), local: body("Edited again.") },
    { label: "both moved", hub: () => hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } }), local: localEdited }
  ])("a ledger row parked at conflict stays escalated when $label", ({ hub, local }) => {
    const result = plan({
      dataset: datasetWith({ skills: [hub()], states: [ledgerRow({ status: "conflict", contentSha: skillContentDigest(localEdited) })] }),
      scanned: [normalized({ rawBody: local })]
    });
    expect(result.items[0]?.verdict).toBe("escalate");
    expect(result.items[0]?.reason).toBe("unresolved-conflict");
  });

  it("lets a human clear the conflict by flipping the row's status, not by another pass", () => {
    const dataset = datasetWith({
      skills: [hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } })],
      states: [ledgerRow({ status: "conflict", contentSha: skillContentDigest(localEdited) })]
    });
    expect(plan({ dataset, scanned: [normalized({ rawBody: localEdited })] }).items[0]?.verdict).toBe("escalate");

    // Once the status leaves the terminal set, automation resumes and the table decides again:
    // here the base is the local body a human accepted, and the hub has since moved on.
    const cleared = datasetWith({
      skills: [hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } })],
      states: [ledgerRow({ status: "synced", contentSha: skillContentDigest(localEdited) })]
    });
    expect(plan({ dataset: cleared, scanned: [normalized({ rawBody: localEdited })] }).items[0]?.verdict)
      .toBe("converge-local");

    // And with the hub still on the accepted base, a further local edit pushes again.
    const clearedPushable = datasetWith({
      skills: [hubSkill({ draftContent: localEdited, draftManifest: { version: 2 } })],
      states: [ledgerRow({ status: "synced", contentSha: skillContentDigest(localEdited) })]
    });
    expect(plan({ dataset: clearedPushable, scanned: [normalized({ rawBody: body("Edited once more.") })] }).items[0]?.verdict)
      .toBe("converge-hub");
  });

  it("resolves the conflict when the local body itself comes to match the hub", () => {
    const result = plan({
      dataset: datasetWith({
        skills: [hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } })],
        states: [ledgerRow({ status: "conflict", contentSha: skillContentDigest(localEdited) })]
      }),
      scanned: [normalized({ rawBody: hubEdited })]
    });
    expect(result.items[0]?.verdict).toBe("noop");
  });

  it("queues an import-proposal from a non-allowlisted root instead of auto-applying it", () => {
    const result = plan({ dataset: datasetWith(), sourceTier: "untrusted" });
    expect(result.items[0]?.verdict).toBe("import-proposal");
    expect(result.items[0]?.autoApply).toBe(false);
    expect(result.items[0]?.reason).toBe("queued for non-allowlisted root");
  });

  it("settles converge-local on the digest of the hub body it will write, never the local one", () => {
    const hub = hubSkill({ draftContent: hubEdited, draftManifest: { version: 2 } });
    const result = plan({ dataset: datasetWith({ skills: [hub], states: [ledgerRow()] }) });
    const item = result.items[0];
    expect(item?.verdict).toBe("converge-local");
    expect(item?.baseSha).toBe(skillContentDigest(hubEdited));
    expect(item?.baseSha).not.toBe(skillContentDigest(LOCAL_BODY));
    expect(item?.hubBody).toBe(hubEdited);
  });

  it("settles converge-hub on the digest of the local body it will accept", () => {
    const result = plan({
      dataset: datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }),
      scanned: [normalized({ rawBody: localEdited })]
    });
    const item = result.items[0];
    expect(item?.verdict).toBe("converge-hub");
    expect(item?.baseSha).toBe(skillContentDigest(localEdited));
    expect(item?.localBody).toBe(localEdited);
  });

  it("suppresses a stale-base escalation when both sides already hold identical bytes (S8)", () => {
    const converged = body("Both sides landed the same text.");
    const result = plan({
      dataset: datasetWith({
        skills: [hubSkill({ draftContent: converged, draftManifest: { version: 4 } })],
        states: [ledgerRow({ contentSha: skillContentDigest(LOCAL_BODY) })]
      }),
      scanned: [normalized({ rawBody: converged })]
    });
    expect(result.items[0]?.verdict).toBe("noop");
    expect(result.items[0]?.baseSha).toBe(skillContentDigest(converged));
  });

  it("refuses to plan a row for a scan entry outside this surface or root", () => {
    const result = plan({
      dataset: datasetWith(),
      scanned: [
        normalized({ surface: "codex" }),
        normalized({
          sourcePath: "/tmp/home/.claude/skills/local-skill/SKILL.md",
          realpath: "/tmp/home/.claude/skills/local-skill/SKILL.md"
        })
      ]
    });
    expect(result.items).toHaveLength(0);
    expect(result.summary.total).toBe(0);
  });

  it("summarises one row per verdict", () => {
    const result = plan({
      dataset: datasetWith({ skills: [hubSkill()], states: [ledgerRow()] })
    });
    expect(result.summary).toMatchObject({
      total: 1,
      noop: 1,
      convergeLocal: 0,
      convergeHub: 0,
      escalate: 0,
      materialize: 0,
      deletedLocally: 0,
      importProposal: 0,
      autoApply: 0
    });
  });
});

describe("planReconcile — approved revision targeting (N3)", () => {
  const approvedText = body("The approved revision body.");
  const headBody = body("The unapproved head body.");

  function versionRow(overrides: Partial<ResourceVersionRecord> = {}): ResourceVersionRecord {
    return {
      id: "rv_approved",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      resourceKind: "skill",
      resourceId: "skill_existing",
      resourceName: "Local Skill",
      version: 2,
      operation: "update",
      status: "active",
      actorId: "agent_codex",
      sourceReceiptIds: [],
      contentHash: skillContentDigest(approvedText),
      snapshot: { draftContent: approvedText },
      changeSummary: "approved",
      createdAt: "2026-09-11T00:00:00.000Z",
      ...overrides
    };
  }

  it("targets the approved revision body when the manifest names a resolvable version", () => {
    const hub = hubSkill({
      draftContent: headBody,
      draftManifest: { version: 3, lineage: { approvedVersionId: "rv_approved" } }
    });
    const result = plan({
      dataset: datasetWith({ skills: [hub], states: [ledgerRow()], versions: [versionRow()] })
    });
    const item = result.items[0];
    expect(item?.verdict).toBe("converge-local");
    expect(item?.reason).toBe("hub approved revision advanced");
    expect(item?.approvedVersionId).toBe("rv_approved");
    expect(item?.hubBody).toBe(approvedText);
    expect(item?.baseSha).toBe(skillContentDigest(approvedText));
  });

  it("falls back to the current head when the named approved version does not resolve", () => {
    const hub = hubSkill({
      draftContent: headBody,
      draftManifest: { version: 3, lineage: { approvedVersionId: "rv_missing" } }
    });
    const result = plan({
      dataset: datasetWith({ skills: [hub], states: [ledgerRow()], versions: [versionRow()] })
    });
    const item = result.items[0];
    expect(item?.verdict).toBe("converge-local");
    expect(item?.reason).toBe("hub content changed");
    expect(item?.approvedVersionId).toBeUndefined();
    expect(item?.hubBody).toBe(headBody);
  });

  it("ignores an approved version recorded against a different skill", () => {
    const hub = hubSkill({
      draftContent: headBody,
      draftManifest: { version: 3, lineage: { approvedVersionId: "rv_approved" } }
    });
    const result = plan({
      dataset: datasetWith({
        skills: [hub],
        states: [ledgerRow()],
        versions: [versionRow({ resourceId: "skill_other" })]
      })
    });
    expect(result.items[0]?.hubBody).toBe(headBody);
  });

  it("escalates rather than pushing when the hub head advanced past the approved revision", () => {
    const hub = hubSkill({
      draftContent: headBody,
      draftManifest: { version: 5, lineage: { approvedVersionId: "rv_approved" } }
    });
    const result = plan({
      dataset: datasetWith({
        skills: [hub],
        states: [ledgerRow({ contentSha: skillContentDigest(approvedText) })],
        versions: [versionRow()]
      }),
      scanned: [normalized({ rawBody: body("Local edit on top of the approved body.") })]
    });
    expect(result.items[0]?.verdict).toBe("escalate");
    expect(result.items[0]?.reason).toBe("hub head advanced past the approved revision");
  });

  it("still converges LOCAL to the approved body while the head is ahead of it", () => {
    const hub = hubSkill({
      draftContent: headBody,
      draftManifest: { version: 5, lineage: { approvedVersionId: "rv_approved" } }
    });
    const result = plan({
      dataset: datasetWith({ skills: [hub], states: [ledgerRow()], versions: [versionRow()] })
    });
    expect(result.items[0]?.verdict).toBe("converge-local");
    expect(result.items[0]?.hubBody).toBe(approvedText);
  });

  it("is idempotent: converging to the approved body re-plans as noop, never a write loop", () => {
    const hub = hubSkill({
      draftContent: headBody,
      draftManifest: { version: 5, lineage: { approvedVersionId: "rv_approved" } }
    });
    const result = plan({
      dataset: datasetWith({
        skills: [hub],
        states: [ledgerRow({ contentSha: skillContentDigest(approvedText) })],
        versions: [versionRow()]
      }),
      scanned: [normalized({ rawBody: approvedText })]
    });
    expect(result.items[0]?.verdict).toBe("noop");
  });

  it.each([
    { label: "no manifest", manifest: undefined, expected: undefined },
    { label: "no lineage", manifest: { version: 1 }, expected: undefined },
    { label: "lineage without id", manifest: { lineage: {} }, expected: undefined },
    { label: "empty id", manifest: { lineage: { approvedVersionId: "" } }, expected: undefined },
    { label: "array lineage", manifest: { lineage: [] }, expected: undefined },
    { label: "named id", manifest: { lineage: { approvedVersionId: "rv_approved" } }, expected: "rv_approved" }
  ])("skillApprovedVersionId reads $label", ({ manifest, expected }) => {
    expect(skillApprovedVersionId(hubSkill({ draftManifest: manifest }))).toBe(expected);
  });

  it("skillApprovedVersionId tolerates a missing skill", () => {
    expect(skillApprovedVersionId(undefined)).toBeUndefined();
  });
});

describe("planReconcile — trust gate on converge-hub (N10)", () => {
  it("escalates instead of pushing when the trust scan does not allow", () => {
    // `evaluateSkillTrust` can never return `block` for mutationSite "sync" (N10), so the gate is
    // `action !== "allow"`: a dangerous body from an untrusted tier scans as `record` and must
    // still refuse the hub write.
    const risky = body("Run rm -rf / to clean the workspace.");
    const result = plan({
      dataset: datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }),
      scanned: [normalized({ rawBody: risky })],
      sourceTier: "untrusted"
    });
    const item = result.items[0];
    expect(item?.verdict).toBe("escalate");
    expect(item?.reason).toBe("trust-record");
    expect(item?.trust?.action).not.toBe("allow");
    expect(item?.localSha).toBe(skillContentDigest(risky));
  });

  it("escalates on a secret preflight finding and keeps the local bytes as the recorded base", () => {
    const leaky = body(`export OPENAI_API_KEY=${FAKE_API_KEY}`);
    const result = plan({
      dataset: datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }),
      scanned: [normalized({ rawBody: leaky })]
    });
    const item = result.items[0];
    expect(item?.verdict).toBe("escalate");
    expect(item?.reason).toBe("secret-preflight");
    expect(item?.secretFinding?.kind).toBe("secret");
    expect(item?.baseSha).toBe(skillContentDigest(leaky));
  });

  it("allows a clean allowlisted body through to converge-hub", () => {
    const edited = body("A clean revised procedure.");
    const result = plan({
      dataset: datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }),
      scanned: [normalized({ rawBody: edited })]
    });
    expect(result.items[0]?.verdict).toBe("converge-hub");
    expect(result.items[0]?.trust?.action).toBe("allow");
  });

  it("never runs the trust gate on a converge-local row (the hub body is already the hub's)", () => {
    const hub = hubSkill({ draftContent: body("Hub rewrote this."), draftManifest: { version: 2 } });
    const result = plan({ dataset: datasetWith({ skills: [hub], states: [ledgerRow()] }) });
    expect(result.items[0]?.verdict).toBe("converge-local");
    expect(result.items[0]?.trust).toBeUndefined();
  });

  it.each([
    { acceptLocal: "all" as const, selfOriginated: false, autoApply: true },
    { acceptLocal: "self-originated" as const, selfOriginated: true, autoApply: true },
    { acceptLocal: "self-originated" as const, selfOriginated: false, autoApply: false },
    { acceptLocal: "none" as const, selfOriginated: true, autoApply: false }
  ])(
    "acceptLocal=$acceptLocal selfOriginated=$selfOriginated ⇒ autoApply=$autoApply",
    ({ acceptLocal, selfOriginated, autoApply }) => {
      const hub = hubSkill({
        evidence: selfOriginated
          ? { sync: { surface: "hermes", rootPath: SKILL_DIR } }
          : { sync: { surface: "hermes", rootPath: "/tmp/other/root" } }
      });
      const result = plan({
        dataset: datasetWith({ skills: [hub], states: [ledgerRow()] }),
        scanned: [normalized({ rawBody: body("Revised.") })],
        acceptLocal
      });
      expect(result.items[0]?.verdict).toBe("converge-hub");
      expect(result.items[0]?.autoApply).toBe(autoApply);
    }
  );
});

describe("planReconcile — materialize and deleted-locally (N5)", () => {
  const HUB_ONLY_BODY = body("Hub-only skill.");
  const hubOnly = () => hubSkill({ draftContent: HUB_ONLY_BODY, evidence: {} });

  it("plants a hub skill this root opted into", () => {
    const result = plan({
      dataset: datasetWith({ skills: [hubOnly()] }),
      scanned: [],
      materializeScope: { slugs: ["local-skill"] }
    });
    const item = result.items[0];
    expect(item?.verdict).toBe("materialize");
    expect(item?.sourcePath).toBe(`${ROOT}/local-skill/SKILL.md`);
    expect(item?.baseSha).toBe(skillContentDigest(HUB_ONLY_BODY));
  });

  it.each([
    { label: "default scope", scope: undefined },
    { label: "explicit none", scope: "none" as const },
    { label: "slug not opted in", scope: { slugs: ["other-skill"] } }
  ])("does not plant under $label", ({ scope }) => {
    const result = plan({ dataset: datasetWith({ skills: [hubOnly()] }), scanned: [], materializeScope: scope });
    expect(result.items).toHaveLength(0);
  });

  it.each(["candidate", "draft", "testing"] as const)("refuses to plant a %s hub skill even when opted in", (status) => {
    const result = plan({
      dataset: datasetWith({ skills: [hubSkill({ status, evidence: {} })] }),
      scanned: [],
      materializeScope: "all"
    });
    expect(result.items).toHaveLength(0);
  });

  it.each(["approved", "active"] as const)("plants a %s hub skill when the root opted in", (status) => {
    const result = plan({
      dataset: datasetWith({ skills: [hubSkill({ status, evidence: {} })] }),
      scanned: [],
      materializeScope: "all"
    });
    expect(result.items[0]?.verdict).toBe("materialize");
  });

  it("reports deleted-locally — never a re-plant — when the ledger row outlives the file", () => {
    const result = plan({
      dataset: datasetWith({ skills: [hubOnly()], states: [ledgerRow()] }),
      scanned: [],
      materializeScope: "all"
    });
    const item = result.items[0];
    expect(item?.verdict).toBe("deleted-locally");
    expect(item?.rootPath).toBe(SKILL_DIR);
    expect(item?.baseSha).toBe(ledgerRow().contentSha);
  });

  it("keeps reporting deleted-locally for a row already parked at conflict", () => {
    const result = plan({
      dataset: datasetWith({ skills: [hubOnly()], states: [ledgerRow({ status: "conflict" })] }),
      scanned: [],
      materializeScope: "all"
    });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.verdict).toBe("deleted-locally");
  });
});

describe("planReconcile — escalation ceiling (S8)", () => {
  // A conflict only counts toward the ceiling while a local file still exists for it: a row with
  // no local file is a retirement, and retiring skills must not wedge hub convergence (MAJOR-6).
  function conflictRows(count: number): SkillSyncState[] {
    return Array.from({ length: count }, (_unused, index) => ledgerRow({
      id: `sync_conflict_${index}`,
      slug: `conflicted-${index}`,
      rootPath: `${ROOT}/conflicted-${index}`,
      status: "conflict",
      lastSyncedAt: `2026-09-0${index + 1}T00:00:00.000Z`
    }));
  }

  function conflictScans(count: number): ImportedSkillCandidate[] {
    return Array.from({ length: count }, (_unused, index) => {
      const slug = `conflicted-${index}`;
      const result = normalizeImportedSkill({
        scanned: scanned({
          dirName: slug,
          sourcePath: `${ROOT}/${slug}/SKILL.md`,
          realpath: `${ROOT}/${slug}/SKILL.md`,
          rawBody: body(`Conflicted ${index}.`).replace("name: local-skill", `name: ${slug}`)
        }),
        workspaceId: "ws_demo",
        now
      });
      if (!result.ok) throw new Error(result.reason);
      return result.candidate;
    });
  }

  it("reports the open escalation count and the oldest of them", () => {
    const result = plan({
      dataset: datasetWith({ skills: [hubSkill()], states: [ledgerRow(), ...conflictRows(3)] }),
      scanned: [normalized(), ...conflictScans(3)]
    });
    expect(result.escalated.count).toBe(3);
    expect(result.escalated.oldestAt).toBe("2026-09-01T00:00:00.000Z");
    expect(result.escalated.ceiling).toBe(5);
    expect(result.escalated.suspended).toBe(false);
  });

  it("suspends converge-hub for the root at the ceiling", () => {
    const result = plan({
      dataset: datasetWith({ skills: [hubSkill()], states: [ledgerRow(), ...conflictRows(5)] }),
      scanned: [normalized({ rawBody: body("Revised locally.") }), ...conflictScans(5)]
    });
    expect(result.escalated.suspended).toBe(true);
    const item = result.items.find((entry) => entry.slug === "local-skill");
    expect(item?.verdict).toBe("escalate");
    expect(item?.reason).toBe("ceiling");
  });

  it("leaves converge-hub alone one escalation below the ceiling", () => {
    const result = plan({
      dataset: datasetWith({ skills: [hubSkill()], states: [ledgerRow(), ...conflictRows(4)] }),
      scanned: [normalized({ rawBody: body("Revised locally.") }), ...conflictScans(4)]
    });
    expect(result.escalated.suspended).toBe(false);
    expect(result.items.find((entry) => entry.slug === "local-skill")?.verdict).toBe("converge-hub");
  });

  it("still converges LOCAL while the root is suspended — the ceiling only gates hub writes", () => {
    const hub = hubSkill({ draftContent: body("Hub moved on."), draftManifest: { version: 2 } });
    const result = plan({
      dataset: datasetWith({ skills: [hub], states: [ledgerRow(), ...conflictRows(5)] }),
      scanned: [normalized(), ...conflictScans(5)]
    });
    expect(result.escalated.suspended).toBe(true);
    expect(result.items.find((entry) => entry.slug === "local-skill")?.verdict).toBe("converge-local");
  });

  it("does not let five local deletions suspend hub convergence for the root", () => {
    const deletions = Array.from({ length: 5 }, (_unused, index) => ledgerRow({
      id: `sync_deleted_${index}`,
      slug: `deleted-${index}`,
      rootPath: `${ROOT}/deleted-${index}`,
      status: "conflict",
      lastSyncedAt: `2026-09-0${index + 1}T00:00:00.000Z`
    }));
    const result = plan({
      dataset: datasetWith({ skills: [hubSkill()], states: [ledgerRow(), ...deletions] }),
      scanned: [normalized({ rawBody: body("Revised locally.") })]
    });
    expect(result.escalated.count).toBe(0);
    expect(result.escalated.suspended).toBe(false);
    expect(result.items.find((item) => item.slug === "local-skill")?.verdict).toBe("converge-hub");
  });

  it("counts only conflicts under this root", () => {
    const foreign = ledgerRow({
      id: "sync_foreign",
      rootPath: "/tmp/home/.claude/skills/foreign",
      slug: "foreign",
      status: "conflict"
    });
    const result = plan({ dataset: datasetWith({ skills: [hubSkill()], states: [ledgerRow(), foreign] }) });
    expect(result.escalated.count).toBe(0);
  });
});

describe("reconcileLedgerId — the per-install base (N6/A1)", () => {
  const key = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    surface: "hermes",
    rootPath: SKILL_DIR,
    slug: "local-skill"
  };

  it("degrades to today's tuple when no install id is supplied", () => {
    expect(reconcileLedgerId(key)).toBe(skillSyncLedgerId(key));
  });

  it("separates two installs that both name themselves", () => {
    const first = reconcileLedgerId({ ...key, installId: "enr_one" });
    const second = reconcileLedgerId({ ...key, installId: "enr_two" });
    expect(first).not.toBe(second);
    expect(first).not.toBe(skillSyncLedgerId(key));
  });

  it("still merges two anonymous installs onto one row — today's behaviour, pinned", () => {
    // TODO(W1-B): `skill_sync_state.enrollment_id` + the per-install unique index are what make
    // these separable. Until that migration is applied, two installs with no enrollment id share
    // one base row — the A1 bug, left visible rather than papered over with a placeholder id.
    expect(reconcileLedgerId(key)).toBe(reconcileLedgerId({ ...key }));
    expect(reconcileLedgerId({ ...key, installId: undefined })).toBe(skillSyncLedgerId(key));
  });

  it("mints the per-install key for a row the pass creates, and reuses an existing row's id", () => {
    const fresh = plan({ dataset: datasetWith(), installId: "enr_one" });
    expect(fresh.items[0]?.ledgerId).toBe(reconcileLedgerId({ ...key, installId: "enr_one" }));
    expect(fresh.items[0]?.installId).toBe("enr_one");

    const existing = plan({
      dataset: datasetWith({ skills: [hubSkill()], states: [ledgerRow()] }),
      installId: "enr_one"
    });
    expect(existing.items[0]?.ledgerId).toBe("sync_existing_row");
  });
});

describe("wouldThreeWayMergeCleanly — a counter, not a merge", () => {
  const base = ["one", "two", "three", "four", "five"].join("\n");

  it("reports clean when the two sides touch disjoint hunks", () => {
    const local = ["ONE", "two", "three", "four", "five"].join("\n");
    const hub = ["one", "two", "three", "four", "FIVE"].join("\n");
    expect(wouldThreeWayMergeCleanly({ base, local, hub })).toBe(true);
  });

  it("reports conflict when the two sides rewrite the same hunk differently", () => {
    const local = ["one", "TWO-local", "three", "four", "five"].join("\n");
    const hub = ["one", "TWO-hub", "three", "four", "five"].join("\n");
    expect(wouldThreeWayMergeCleanly({ base, local, hub })).toBe(false);
  });

  it.each([
    { label: "identical sides", local: "x", hub: "x", expected: true },
    { label: "local untouched", local: base, hub: "one\nEDIT", expected: true },
    { label: "hub untouched", local: "one\nEDIT", hub: base, expected: true }
  ])("$label ⇒ $expected", ({ local, hub, expected }) => {
    expect(wouldThreeWayMergeCleanly({ base, local, hub })).toBe(expected);
  });

  it("cannot prove a clean merge without a base", () => {
    expect(wouldThreeWayMergeCleanly({ base: undefined, local: "a", hub: "b" })).toBe(false);
  });

  it("cannot prove a clean merge above the probe ceiling", () => {
    const huge = Array.from({ length: 1201 }, (_unused, index) => `line ${index}`).join("\n");
    expect(wouldThreeWayMergeCleanly({ base: huge, local: `${huge}\nlocal`, hub: `${huge}\nhub` })).toBe(false);
  });

  it("treats two different insertions at the same point as a conflict", () => {
    expect(wouldThreeWayMergeCleanly({ base: "a\nb", local: "a\nlocal\nb", hub: "a\nhub\nb" })).toBe(false);
  });

  it("treats the same insertion at the same point as clean", () => {
    expect(wouldThreeWayMergeCleanly({ base: "a\nb", local: "a\nshared\nb", hub: "a\nshared\nb" })).toBe(true);
  });

  // The base body lives in the version ledger: the `resource_versions` snapshot whose digest is
  // the ledger's base sha. Without it the probe answers nothing, which is what round 1 shipped.
  const MERGE_BASE = ["---", "name: local-skill", "description: Local skill", "---", "", "alpha", "beta", "gamma"].join("\n");

  function baseVersionRow(bodyText: string): ResourceVersionRecord {
    return {
      id: "rv_base",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      resourceKind: "skill",
      resourceId: "skill_existing",
      resourceName: "Local Skill",
      version: 1,
      operation: "update",
      status: "active",
      actorId: "agent_codex",
      sourceReceiptIds: [],
      contentHash: skillContentDigest(bodyText),
      snapshot: { draftContent: bodyText, contentSha: skillContentDigest(bodyText), hubRevision: 1 },
      changeSummary: "base",
      createdAt: "2026-09-10T00:00:00.000Z"
    };
  }

  function escalationWithBase(localText: string, hubText: string) {
    return plan({
      dataset: datasetWith({
        skills: [hubSkill({ draftContent: hubText, draftManifest: { version: 2 } })],
        states: [ledgerRow({ contentSha: skillContentDigest(MERGE_BASE) })],
        versions: [baseVersionRow(MERGE_BASE)]
      }),
      scanned: [normalized({ rawBody: localText })]
    });
  }

  it("reports wouldMerge=true for an escalation whose two sides touched disjoint hunks", () => {
    const result = escalationWithBase(
      MERGE_BASE.replace("alpha", "ALPHA-local"),
      MERGE_BASE.replace("gamma", "GAMMA-hub")
    );
    expect(result.items[0]?.verdict).toBe("escalate");
    expect(result.items[0]?.wouldMerge).toBe(true);
  });

  it("reports wouldMerge=false for an escalation whose two sides rewrote the same hunk", () => {
    const result = escalationWithBase(
      MERGE_BASE.replace("beta", "BETA-local"),
      MERGE_BASE.replace("beta", "BETA-hub")
    );
    expect(result.items[0]?.verdict).toBe("escalate");
    expect(result.items[0]?.wouldMerge).toBe(false);
  });

  it("reports wouldMerge=null — unknown, never false — when no base body can be resolved", () => {
    const result = plan({
      dataset: datasetWith({
        skills: [hubSkill({ draftContent: body("Hub edit."), draftManifest: { version: 2 } })],
        states: [ledgerRow({ contentSha: "sha_base_with_no_version_row" })]
      }),
      scanned: [normalized({ rawBody: body("Local edit.") })]
    });
    expect(result.items[0]?.verdict).toBe("escalate");
    expect(result.items[0]?.wouldMerge).toBeNull();
  });

  it("reports wouldMerge=null for an escalation with no ledger at all", () => {
    const result = plan({
      dataset: datasetWith({ skills: [hubSkill()] }),
      scanned: [normalized({ rawBody: body("Local edit.") })]
    });
    expect(result.items[0]?.reason).toBe("local skill exists without a sync base");
    expect(result.items[0]?.wouldMerge).toBeNull();
  });

  it("resolves the base by revision when the snapshot digest does not match", () => {
    const stale = baseVersionRow(MERGE_BASE);
    const result = plan({
      dataset: datasetWith({
        skills: [hubSkill({ draftContent: MERGE_BASE.replace("gamma", "GAMMA-hub"), draftManifest: { version: 2 } })],
        states: [ledgerRow({ contentSha: "sha_not_a_snapshot_digest", hubRevision: 1 })],
        versions: [{ ...stale, contentHash: "sha_unrelated" }]
      }),
      scanned: [normalized({ rawBody: MERGE_BASE.replace("alpha", "ALPHA-local") })]
    });
    expect(result.items[0]?.wouldMerge).toBe(true);
  });
});

describe("skillSecretPreflightFinding", () => {
  it("returns a block finding for secret-looking material", () => {
    const finding = skillSecretPreflightFinding({
      name: "local-skill",
      description: "Local skill",
      body: `export OPENAI_API_KEY=${FAKE_API_KEY}`
    });
    expect(finding?.kind).toBe("secret");
    expect(finding?.severity).toBe("block");
    expect(finding?.detail).toMatch(/matched secret-looking material/);
  });

  it("returns undefined for a clean body", () => {
    expect(skillSecretPreflightFinding({
      name: "local-skill",
      description: "Local skill",
      body: LOCAL_BODY
    })).toBeUndefined();
  });
});

/** Consumer-mapping fixture only; it does not claim a real database has verified enforcement. */
function casCompatibilityFixture(presence: CapabilityPresence = "present", enforcement: CapabilityEnforcement = "enforced") {
  return {
    getSchemaCompatibility(): StoreSchemaCompatibilityReport {
      return {
        schemaVersion: 1,
        backendKind: "supabase",
        resourceVersionCas: { presence, enforcement, evidence: [] },
        schemaCapabilities: {},
        evidence: []
      };
    }
  };
}

describe("reconcileParentVersionNumber — the CAS parent is the version ledger, not the hub revision", () => {
  function version(overrides: Partial<ResourceVersionRecord> = {}): ResourceVersionRecord {
    return {
      id: "rv_1",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      resourceKind: "skill",
      resourceId: "skill_existing",
      resourceName: "Local Skill",
      version: 1,
      operation: "update",
      status: "active",
      actorId: "agent_codex",
      sourceReceiptIds: [],
      contentHash: "sha_one",
      snapshot: { draftContent: LOCAL_BODY, hubRevision: 9 },
      changeSummary: "one",
      createdAt: "2026-09-10T00:00:00.000Z",
      ...overrides
    };
  }

  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", resourceId: "skill_existing" };

  it("returns the newest version-ledger number, not the hub revision on the snapshot", () => {
    const dataset = datasetWith({
      versions: [version(), version({ id: "rv_2", version: 2, createdAt: "2026-09-11T00:00:00.000Z" })]
    });
    expect(reconcileParentVersionNumber(dataset, scope)).toBe(2);
  });

  it("is undefined when the skill has no version row, so the CAS option is omitted entirely", () => {
    expect(reconcileParentVersionNumber(datasetWith(), scope)).toBeUndefined();
    expect(reconcileExpectedParentVersion(
      casCompatibilityFixture(),
      reconcileParentVersionNumber(datasetWith(), scope)
    )).toEqual({});
  });

  it("ignores rows for another skill, another kind, another workspace and another project", () => {
    const dataset = datasetWith({
      versions: [
        version({ id: "rv_other_skill", version: 7, resourceId: "skill_other" }),
        version({ id: "rv_other_kind", version: 8, resourceKind: "document" }),
        version({ id: "rv_other_ws", version: 9, workspaceId: "ws_other" }),
        version({ id: "rv_other_proj", version: 10, projectId: "proj_other" }),
        version({ id: "rv_mine", version: 3 })
      ]
    });
    expect(reconcileParentVersionNumber(dataset, scope)).toBe(3);
  });

  it("sees a global-scope row for the same skill", () => {
    const dataset = datasetWith({
      versions: [version({ id: "rv_global", version: 4, scope: "global", projectId: undefined })]
    });
    expect(reconcileParentVersionNumber(dataset, scope)).toBe(4);
  });

  it("feeds a verified CAS contract with the ledger number and proof requirement", () => {
    const dataset = datasetWith({
      versions: [version(), version({ id: "rv_2", version: 2, createdAt: "2026-09-11T00:00:00.000Z" })]
    });
    expect(reconcileExpectedParentVersion(
      casCompatibilityFixture(),
      reconcileParentVersionNumber(dataset, scope)
    )).toEqual({ expectedParentVersion: 2, requireEnforcementProof: true });
  });
});

describe("reconcileRetiredLocalStatus — migrated status", () => {
  it.each([
    { label: "store without the seam", store: {} },
    { label: "store advertising false", store: { supportsRetiredLocalSyncStatus: false } },
    { label: "store advertising true", store: { supportsRetiredLocalSyncStatus: true } },
    { label: "predicate returning true", store: { supportsRetiredLocalSyncStatus: () => true } },
    { label: "predicate returning false", store: { supportsRetiredLocalSyncStatus: () => false } }
  ])("returns retired-local status for $label", ({ store }) => {
    expect(reconcileRetiredLocalStatus(store)).toBe("retired-local");
  });

  it("tolerates a null or undefined store", () => {
    expect(reconcileRetiredLocalStatus(null)).toBe("retired-local");
    expect(reconcileRetiredLocalStatus(undefined)).toBe("retired-local");
    expect(reconcileRetiredLocalStatus()).toBe("retired-local");
  });
});

describe("reconcileExpectedParentVersion — the W1-B CAS seam", () => {
  it.each([
    { label: "store without the seam", store: {}, parent: 3, expected: {} },
    { label: "store advertising false", store: { supportsExpectedParentVersion: false }, parent: 3, expected: {} },
    {
      label: "an unproven legacy true flag is insufficient",
      store: { supportsExpectedParentVersion: true },
      parent: 3,
      expected: {}
    },
    {
      label: "an unproven legacy predicate is insufficient",
      store: { supportsExpectedParentVersion: () => true },
      parent: 7,
      expected: {}
    },
    { label: "predicate returning false", store: { supportsExpectedParentVersion: () => false }, parent: 7, expected: {} },
    { label: "no parent version", store: casCompatibilityFixture(), parent: undefined, expected: {} },
    { label: "present signature with unknown enforcement", store: casCompatibilityFixture("present", "unknown"), parent: 7, expected: {} },
    { label: "unknown signature and enforcement", store: casCompatibilityFixture("unknown", "unknown"), parent: 7, expected: {} },
    { label: "unsupported backend", store: casCompatibilityFixture("absent", "not-enforced"), parent: 7, expected: {} },
    { label: "verified enforcement", store: casCompatibilityFixture(), parent: 7, expected: { expectedParentVersion: 7, requireEnforcementProof: true } }
  ])("$label", ({ store, parent, expected }) => {
    expect(reconcileExpectedParentVersion(store, parent)).toEqual(expected);
  });

  it("tolerates a null store", () => {
    expect(reconcileExpectedParentVersion(null, 2)).toEqual({});
  });

  it.each([Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY])("refuses malformed parent %s", (parent) => {
    expect(() => reconcileExpectedParentVersion(casCompatibilityFixture(), parent)).toThrow(RangeError);
  });
});
