import { gateApprovalLifetimeMarker } from "../src/approvals.js";
import { applyGraphMutation } from "../src/graph-mutations.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import {
  activeWorkspaceTuningOverride,
  applyTuningOverrides,
  DEFAULT_TUNING,
  listWorkspaceTuningOverridesFromRecords,
  PROMOTED_TUNING_OVERRIDE_KEYS,
  resolveWorkspaceTuning,
  type HubTuning,
  type WorkspaceTuningOverrideRecord
} from "../src/tuning/index.js";
import {
  classifyTuningInterventions,
  deprecatedAliasSuccessors,
  expandAliasKnob,
  isDeprecatedAliasKnob,
  resolvedKnobValue,
  tuningInterventionKeys,
  tuningSearchDomain
} from "../src/tuning/intervention.js";
import { resolveAuthorityGates } from "../src/retrieval/index.js";
import {
  buildWorkspaceTuningOverrideRow,
  mapWorkspaceTuningOverrideRow,
  SupabaseHubStore
} from "../src/supabase-store.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const DECIDER_ID = "user_avenox";

const MUTABLE_VALUES = { "embedding.defaultBatchConcurrency": 3 };
const GOVERNANCE_VALUES = { "modes.defaultModeTtlMs": 7_200_000 };

async function approve(store: InMemoryHubStore | JsonlHubStore, approvalId: string): Promise<void> {
  store.decideApproval({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    approvalId,
    decision: "approved",
    decidedBy: DECIDER_ID,
    ownerOverride: true
  });
}

async function proposeApproved(
  store: InMemoryHubStore | JsonlHubStore,
  values: Record<string, unknown> = MUTABLE_VALUES
): Promise<WorkspaceTuningOverrideRecord> {
  const proposed = await store.proposeWorkspaceTuningOverride({
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: ACTOR_ID,
    surface: "codex",
    values,
    reason: "bench candidate"
  });
  await approve(store, proposed.approval.id);
  return proposed.override;
}

describe("WorkspaceTuningOverrideRepository", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-12T09:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempStorePath(): string {
    const dir = mkdtempSync(join(tmpdir(), "serai-tuning-overrides-"));
    tempDirs.push(dir);
    return join(dir, "hub.jsonl");
  }

  it.each(["workflow", "tool", "recipe", "graph"] as const)("applies activated approval lifetimes to new %s gates", async (site) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const scope = { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID, surface: "codex" as const };
    const override = await proposeApproved(store, {
      "approvals.gateRequestTtlMinutes": 60,
      "approvals.gateGrantTtlMinutes": 5
    });
    await store.activateWorkspaceTuningOverride({ ...scope, revisionId: override.id, approvalId: override.approvalId! });
    let approval;
    if (site === "workflow") {
      approval = store.createWorkflowTask({ ...scope, kind: "manual", title: "Tuned gate", requiresApproval: true }).approval;
    } else if (site === "tool") {
      const result = await invokeToolThroughHub({ ...scope, store, sessionId: "session_router",
        toolName: "github.push_branch", toolInput: { repo: "avenox/serai", branch: "tuned-gate" },
        enrichment: false, inspection: false });
      expect(result.decision).toBe("needs_approval");
      approval = result.approval;
    } else if (site === "recipe") {
      const imported = store.importRecipe({ ...scope, publish: true, manifest: {
        version: "serai.recipe.v1", title: "Tuned Recipe", description: "A gated recipe", purpose: "Test approved tuning",
        params: [], requiredTools: [], approvalPolicy: { mode: "always", reason: "Operator gate", riskLevel: "destructive" },
        receiptPolicy: { mode: "standard", required: true }, retryPolicy: { maxAttempts: 1 }, targetSurfaces: ["codex"],
        steps: [{ id: "approve", title: "Approve", type: "approval" }]
      } });
      approval = store.planRecipeRun({ ...scope, recipeId: imported.recipe.id, paramValues: {} }).approval;
    } else {
      const result = applyGraphMutation(store, { ...scope, mutationType: "request_approval",
        params: { surface: "codex", toolName: "github.push_branch", riskLevel: "write", reason: "Tuned graph gate", input: {} } });
      approval = store.snapshot().approvals.find((item) => item.id === result.resourceId);
    }
    expect(approval).toBeDefined();
    expect(Date.parse(approval!.expiresAt!) - Date.parse(approval!.requestedAt)).toBe(60 * 60_000);
    if (site === "workflow" || site === "tool") {
      expect(gateApprovalLifetimeMarker(approval!)).toEqual({ kind: "gate", grantTtlMinutes: 5 });
    } else {
      expect(gateApprovalLifetimeMarker(approval!)).toBeUndefined();
    }
    // Activation affects only newly-created requests, never the deadline of an existing one.
    const replacement = await proposeApproved(store, { "approvals.gateRequestTtlMinutes": 120, "approvals.gateGrantTtlMinutes": 10 });
    await store.activateWorkspaceTuningOverride({ ...scope, revisionId: replacement.id, approvalId: replacement.approvalId! });
    expect(Date.parse(approval!.expiresAt!) - Date.parse(approval!.requestedAt)).toBe(60 * 60_000);
  });

  it.each(["workflow", "recipe"] as const)("refreshes peer activation before planning a JSONL %s gate", async (site) => {
    const path = tempStorePath();
    const reader = new JsonlHubStore(createDemoDataset(), path);
    const writer = new JsonlHubStore(createDemoDataset(), path);
    const scope = { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID, surface: "codex" as const };
    const imported = writer.importRecipe({ ...scope, publish: true, manifest: {
      version: "serai.recipe.v1", title: "Peer Recipe", description: "A gated recipe", purpose: "Test peer activation",
      params: [], requiredTools: [], approvalPolicy: { mode: "always", reason: "Operator gate", riskLevel: "destructive" },
      receiptPolicy: { mode: "standard", required: true }, retryPolicy: { maxAttempts: 1 }, targetSurfaces: ["codex"],
      steps: [{ id: "approve", title: "Approve", type: "approval" }]
    } });
    const override = await proposeApproved(writer, { "approvals.gateRequestTtlMinutes": 60, "approvals.gateGrantTtlMinutes": 5 });
    await writer.activateWorkspaceTuningOverride({ ...scope, revisionId: override.id, approvalId: override.approvalId! });

    const approval = site === "workflow"
      ? reader.createWorkflowTask({ ...scope, kind: "manual", title: "Peer gate", requiresApproval: true }).approval
      : reader.planRecipeRun({ ...scope, recipeId: imported.recipe.id, paramValues: {} }).approval;
    expect(approval).toBeDefined();
    expect(Date.parse(approval!.expiresAt!) - Date.parse(approval!.requestedAt)).toBe(60 * 60_000);
    if (site === "workflow") expect(gateApprovalLifetimeMarker(approval!)).toEqual({ kind: "gate", grantTtlMinutes: 5 });
    const reopened = new JsonlHubStore(createDemoDataset(), path);
    expect(reopened.snapshot().approvals.find((row) => row.id === approval!.id)).toEqual(approval);
    expect(reopened.snapshot().receipts.some((row) => row.approvalId === approval!.id)).toBe(true);
  });

  it.each([
    { backend: "jsonl", callerTtlMinutes: undefined },
    { backend: "jsonl", callerTtlMinutes: 17 },
    { backend: "sqlite", callerTtlMinutes: undefined },
    { backend: "sqlite", callerTtlMinutes: 17 }
  ] as const)("refreshes peer tuning for $backend graph gates with caller TTL $callerTtlMinutes", async ({ backend, callerTtlMinutes }) => {
    const path = tempStorePath();
    const open = () => backend === "jsonl"
      ? new JsonlHubStore(createDemoDataset(), path)
      : new SqliteHubStore(createDemoDataset(), path);
    const reader = open();
    const writer = open();
    try {
      const scope = { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID, surface: "codex" as const };
      const override = await proposeApproved(writer, { "approvals.gateRequestTtlMinutes": 60, "approvals.gateGrantTtlMinutes": 5 });
      await writer.activateWorkspaceTuningOverride({ ...scope, revisionId: override.id, approvalId: override.approvalId! });
      // Activation has completed in a peer. The original reader has not refreshed itself.
      const result = applyGraphMutation(reader, { ...scope, mutationType: "request_approval", params: {
        surface: "codex", toolName: "github.push_branch", riskLevel: "write", reason: "Peer graph gate", input: {},
        ...(callerTtlMinutes === undefined ? {} : { ttlMinutes: callerTtlMinutes })
      } });
      const approval = reader.snapshot().approvals.find((row) => row.id === result.resourceId)!;
      expect(approval).toBeDefined();
      expect(Date.parse(approval.expiresAt!) - Date.parse(approval.requestedAt)).toBe((callerTtlMinutes ?? 60) * 60_000);
      expect(gateApprovalLifetimeMarker(approval)).toBeUndefined();
      const reopened = open();
      try {
        expect(reopened.snapshot().approvals.find((row) => row.id === approval.id)).toEqual(approval);
      } finally {
        if (reopened instanceof SqliteHubStore) reopened.close();
      }
    } finally {
      if (reader instanceof SqliteHubStore) reader.close();
      if (writer instanceof SqliteHubStore) writer.close();
    }
  });

  it("refreshes tuning sidecars during explicit JSONL polling", async () => {
    const path = tempStorePath();
    const writer = new JsonlHubStore(createDemoDataset(), path);
    const reader = new JsonlHubStore(createDemoDataset(), path);
    const override = await proposeApproved(writer);
    await writer.activateWorkspaceTuningOverride({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID,
      actorId: ACTOR_ID, revisionId: override.id, approvalId: override.approvalId! });
    // Repository reads already consult the sidecar; polling must refresh its snapshot projection too.
    expect((await reader.getActiveWorkspaceTuningOverride(WORKSPACE_ID))?.id).toBe(override.id);
    reader.syncFromDisk();
    expect(reader.snapshot().workspaceTuningOverrides.find((row) => row.id === override.id)?.status).toBe("active");
    reader.syncFromDisk();
    expect(reader.snapshot().workspaceTuningOverrides).toHaveLength(1);
  });

  it("allowlists every current mutable default knob and rejects arbitrary keys before persistence", async () => {
    const expectedPromotedKeys = Object.entries(DEFAULT_TUNING.knobs)
      .filter(([, knob]) => knob.mutable)
      .map(([knobKey]) => knobKey)
      .sort();
    expect(PROMOTED_TUNING_OVERRIDE_KEYS).toEqual(expectedPromotedKeys);

    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const beforeSnapshot = store.snapshot();
    const before = {
      approvals: beforeSnapshot.approvals.length,
      receipts: beforeSnapshot.receipts.length,
      overrides: beforeSnapshot.workspaceTuningOverrides.length
    };

    await expect(store.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      values: { "arbitrary.futureKnob": 1 }
    })).rejects.toThrow(/arbitrary\.futureKnob \(unknown-knob:/i);

    const afterSnapshot = store.snapshot();
    expect(afterSnapshot.approvals).toHaveLength(before.approvals);
    expect(afterSnapshot.receipts).toHaveLength(before.receipts);
    expect(afterSnapshot.workspaceTuningOverrides).toHaveLength(before.overrides);

    for (const knobKey of PROMOTED_TUNING_OVERRIDE_KEYS) {
      const knob = DEFAULT_TUNING.knobs[knobKey];
      if (!knob) throw new Error(`promoted tuning override key ${knobKey} is missing from DEFAULT_TUNING`);
      if (!knob.mutable) continue;
      await expect(store.proposeWorkspaceTuningOverride({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        actorId: ACTOR_ID,
        values: { [knobKey]: knob.value }
      }), knobKey).resolves.toMatchObject({
        override: expect.objectContaining({ values: { [knobKey]: knob.value } })
      });
    }
  });

  it("proposes a validated override and marks governance knobs for the approver", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await store.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      values: GOVERNANCE_VALUES,
      reason: "shorter mode exposure"
    });

    expect(result.override).toMatchObject({
      revision: 1,
      status: "proposed",
      values: GOVERNANCE_VALUES,
      governanceKnobs: ["modes.defaultModeTtlMs"],
      approvalId: result.approval.id,
      proposalReceiptId: result.receipt.id
    });
    expect(result.approval.reason).toContain("[GOVERNANCE_TUNING_OVERRIDE]");
    expect(result.approval.metadata).toMatchObject({ governanceTuningOverride: true });
  });

  it.each([
    ["unknown knob", { "ghost.knob": 1 }, /ghost\.knob \(unknown-knob:/],
    ["immutable knob", { "embedding.geminiBatchLimit": 50 }, /embedding\.geminiBatchLimit \(immutable-knob:/],
    ["out-of-bounds knob", { "embedding.defaultBatchConcurrency": 99 }, /embedding\.defaultBatchConcurrency \(out-of-bounds:/]
  ])("rejects %s at write time with the exact issue code", async (_label, values, message) => {
    const store = new InMemoryHubStore(createDemoDataset());

    await expect(store.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      values
    })).rejects.toThrow(message);
  });

  it("requires an approved matching approval before activation", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const proposed = await store.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      values: MUTABLE_VALUES
    });

    await expect(store.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      revisionId: proposed.override.id,
      approvalId: proposed.approval.id
    })).rejects.toThrow(/not approved/);
  });

  it("activates one revision at a time and supersedes the previous active revision", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first = await proposeApproved(store, { "embedding.defaultBatchConcurrency": 3 });
    const activatedFirst = await store.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      revisionId: first.id,
      approvalId: first.approvalId!
    });

    const second = await proposeApproved(store, { "embedding.defaultBatchConcurrency": 4 });
    const activatedSecond = await store.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      revisionId: second.id,
      approvalId: second.approvalId!
    });

    expect(activatedFirst.override.revision).toBe(1);
    expect(activatedSecond.override.revision).toBe(2);
    expect(activatedSecond.superseded.map((record) => record.id)).toEqual([first.id]);
    await expect(store.listWorkspaceTuningOverrides({ workspaceId: WORKSPACE_ID, status: ["active"] })).resolves.toEqual([
      expect.objectContaining({ id: second.id, status: "active" })
    ]);
    await expect(resolveWorkspaceTuning(store, WORKSPACE_ID)).resolves.toMatchObject({
      tuningVersion: `${DEFAULT_TUNING.tuningVersion}+ws.2`
    });
  });

  it("resolves the mutable skill excerpt cap as a workspace override", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const proposed = await proposeApproved(store, { "hints.skillInstructionExcerptMaxChars": 120 });

    await store.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      revisionId: proposed.id,
      approvalId: proposed.approvalId!
    });

    await expect(resolveWorkspaceTuning(store, WORKSPACE_ID)).resolves.toMatchObject({
      knobs: {
        "hints.skillInstructionExcerptMaxChars": expect.objectContaining({ value: 120 })
      }
    });
  });

  it("allocates distinct revisions for overlapping JSONL proposals", async () => {
    const path = tempStorePath();
    const writers = [new JsonlHubStore(createDemoDataset(), path), new JsonlHubStore(createDemoDataset(), path)];
    const proposals = await Promise.all(writers.map(store => store.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID, values: MUTABLE_VALUES
    })));
    expect(proposals.map(item => item.override.revision).sort()).toEqual([1, 2]);
    const restarted = new JsonlHubStore(createDemoDataset(), path);
    expect((await restarted.listWorkspaceTuningOverrides({ workspaceId: WORKSPACE_ID })).map(item => item.revision).sort()).toEqual([1, 2]);
  });

  it("serializes overlapping activations so only one tuning revision remains active", async () => {
    const path = tempStorePath();
    const setup = new JsonlHubStore(createDemoDataset(), path);
    const proposals = [await proposeApproved(setup), await proposeApproved(setup, { "embedding.defaultBatchConcurrency": 4 })];
    const writers = [new JsonlHubStore(createDemoDataset(), path), new JsonlHubStore(createDemoDataset(), path)];
    await Promise.all(writers.map((store, index) => store.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID,
      revisionId: proposals[index]!.id, approvalId: proposals[index]!.approvalId!
    })));
    const restarted = new JsonlHubStore(createDemoDataset(), path);
    const records = await restarted.listWorkspaceTuningOverrides({ workspaceId: WORKSPACE_ID });
    expect(records.filter(item => item.status === "active")).toHaveLength(1);
    expect(records.filter(item => item.status === "superseded")).toHaveLength(1);
  });

  it("refreshes an approval decided by a peer before activating on a long-lived writer", async () => {
    const path = tempStorePath();
    const owner = new JsonlHubStore(createDemoDataset(), path);
    const proposed = await owner.proposeWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID, values: GOVERNANCE_VALUES
    });
    const stale = new JsonlHubStore(createDemoDataset(), path);
    await approve(owner, proposed.approval.id);
    await expect(stale.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID,
      revisionId: proposed.override.id, approvalId: proposed.approval.id
    })).resolves.toMatchObject({ override: { id: proposed.override.id, status: "active" } });
    const replayed = new JsonlHubStore(createDemoDataset(), path);
    expect((await replayed.listWorkspaceTuningOverrides({ workspaceId: WORKSPACE_ID, status: ["active"] })).map(item => item.id)).toEqual([proposed.override.id]);
  });

  it("persists override ledger state through the JSONL sibling file", async () => {
    const filePath = tempStorePath();
    const firstStore = new JsonlHubStore(createDemoDataset(), filePath);
    const proposed = await proposeApproved(firstStore);

    await firstStore.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      revisionId: proposed.id,
      approvalId: proposed.approvalId!
    });
    const secondStore = new JsonlHubStore(createDemoDataset(), filePath);

    await expect(secondStore.listWorkspaceTuningOverrides({ workspaceId: WORKSPACE_ID })).resolves.toEqual([
      expect.objectContaining({ id: proposed.id, status: "active", revision: 1 })
    ]);
    await expect(resolveWorkspaceTuning(secondStore, WORKSPACE_ID)).resolves.toMatchObject({
      tuningVersion: `${DEFAULT_TUNING.tuningVersion}+ws.1`
    });
  });

  it("computes revision/supersede against the sidecar after a process restart", async () => {
    const filePath = tempStorePath();

    // Process A: propose + activate revision 1.
    const storeA = new JsonlHubStore(createDemoDataset(), filePath);
    const first = await proposeApproved(storeA, { "embedding.defaultBatchConcurrency": 3 });
    await storeA.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      revisionId: first.id,
      approvalId: first.approvalId!
    });

    // Process B: a fresh store over the same files (a restart / second CLI process). Before the
    // fix its in-memory override list was empty, so propose restarted the revision counter at 1
    // and activate could not demote the prior active row.
    const storeB = new JsonlHubStore(createDemoDataset(), filePath);
    const second = await proposeApproved(storeB, { "embedding.defaultBatchConcurrency": 4 });
    expect(second.revision).toBe(2); // not 1 — counter continues from disk

    const activated = await storeB.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      revisionId: second.id,
      approvalId: second.approvalId!
    });
    expect(activated.superseded.map((record) => record.id)).toEqual([first.id]);

    // Exactly one active override across a third fresh store; no duplicate-revision rows.
    const storeC = new JsonlHubStore(createDemoDataset(), filePath);
    const all = await storeC.listWorkspaceTuningOverrides({ workspaceId: WORKSPACE_ID });
    expect(all.filter((record) => record.status === "active")).toEqual([
      expect.objectContaining({ id: second.id, revision: 2 })
    ]);
    expect(all.map((record) => record.revision).sort()).toEqual([1, 2]);
  });

  it("activates a revision proposed by a previous process without 'not found in scope'", async () => {
    const filePath = tempStorePath();
    const storeA = new JsonlHubStore(createDemoDataset(), filePath);
    const proposed = await proposeApproved(storeA); // proposed + approved, NOT activated

    const storeB = new JsonlHubStore(createDemoDataset(), filePath);
    await expect(storeB.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      revisionId: proposed.id,
      approvalId: proposed.approvalId!
    })).resolves.toMatchObject({ override: expect.objectContaining({ id: proposed.id, status: "active" }) });
  });
});

describe("resolveWorkspaceTuning", () => {
  it("returns DEFAULT_TUNING when no active override exists or storage fails", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    await expect(resolveWorkspaceTuning(store, WORKSPACE_ID)).resolves.toBe(DEFAULT_TUNING);
    await expect(resolveWorkspaceTuning({
      async getActiveWorkspaceTuningOverride() {
        throw new Error("storage down");
      }
    }, WORKSPACE_ID)).resolves.toBe(DEFAULT_TUNING);
  });
});

describe("Supabase workspace tuning override activation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-12T09:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());

  class RefusingConsumptionStore extends SupabaseHubStore {
    override consumeApproval(): undefined { return undefined; }
  }

  function offlineStore(dataset: ReturnType<typeof createDemoDataset>, refusesConsumption = false): SupabaseHubStore {
    function makeBuilder(): Record<string, unknown> {
      let single = false;
      const base: Record<string, unknown> = {
        maybeSingle: () => { single = true; return proxy; },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve({ data: single ? null : [], error: null }).then(onFulfilled, onRejected)
      };
      const proxy = new Proxy(base, {
        get(target, property, receiver) {
          if (property in target) return Reflect.get(target, property, receiver);
          return () => proxy;
        }
      });
      return proxy;
    }
    const Store = refusesConsumption ? RefusingConsumptionStore : SupabaseHubStore;
    return new Store(dataset, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
      client: { from: () => makeBuilder() } as unknown as SupabaseClient
    });
  }

  it.each([
    "2026-06-12T08:59:59.999Z",
    "2026-06-12T09:00:00.000Z",
    "not-a-date"
  ])("refuses an expired or malformed approval (%s) before recording activation", async (expiresAt) => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const override = await proposeApproved(seed);
    seed.snapshot().approvals.find((row) => row.id === override.approvalId)!.expiresAt = expiresAt;
    const store = offlineStore(seed.snapshot());
    const before = structuredClone(store.snapshot());
    const error = new RegExp("^Approval " + override.approvalId + " expired at " + expiresAt.replaceAll(".", "\\.")
      + "; request a new tuning override approval\\.$");
    const batch = store.beginTrackedWriteBatch();
    await expect(store.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID,
      revisionId: override.id, approvalId: override.approvalId!
    })).rejects.toThrow(error);
    expect(store.snapshot().approvals).toEqual(before.approvals);
    expect(store.snapshot().workspaceTuningOverrides).toEqual(before.workspaceTuningOverrides);
    expect(store.snapshot().resourceVersions).toEqual(before.resourceVersions);
    expect(store.snapshot().receipts).toEqual(before.receipts);
    expect(store.sealTrackedWriteBatch(batch)).toBe(true);
    expect(store.consumeTrackedWriteBatch(batch)).toEqual({ outcomes: [] });
  });

  it("refuses activation when the store refuses approval consumption", async () => {
    const seed = new InMemoryHubStore(createDemoDataset());
    const override = await proposeApproved(seed);
    const store = offlineStore(seed.snapshot(), true);
    const before = structuredClone(store.snapshot());
    await expect(store.activateWorkspaceTuningOverride({
      workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, actorId: ACTOR_ID,
      revisionId: override.id, approvalId: override.approvalId!
    })).rejects.toThrow(new RegExp("^Approval " + override.approvalId + " could not be consumed\\.$"));
    expect(store.snapshot().approvals).toEqual(before.approvals);
    expect(store.snapshot().workspaceTuningOverrides).toEqual(before.workspaceTuningOverrides);
    expect(store.snapshot().resourceVersions).toEqual(before.resourceVersions);
  });
});

describe("workspace tuning Supabase mapping", () => {
  it("maps workspace_tuning_overrides rows to and from snake_case", () => {
    const record: WorkspaceTuningOverrideRecord = {
      id: "00000000-0000-4000-8000-000000000501",
      workspaceId: "5e1a0000-0000-4000-8000-00000000a001",
      projectId: "5e1a0000-0000-4000-8000-00000000b002",
      revision: 3,
      values: MUTABLE_VALUES,
      status: "active",
      proposedBy: "5e1a0000-0000-4000-8000-00000000c003",
      approvalId: "00000000-0000-4000-8000-000000000502",
      proposalReceiptId: "00000000-0000-4000-8000-000000000503",
      activationReceiptId: "00000000-0000-4000-8000-000000000504",
      resourceVersionId: "00000000-0000-4000-8000-000000000505",
      proposedAt: "2026-06-12T09:00:00.000Z",
      activatedAt: "2026-06-12T09:01:00.000Z",
      reason: "candidate",
      governanceKnobs: []
    };

    const row = buildWorkspaceTuningOverrideRow(record);

    expect(row).toMatchObject({
      workspace_id: record.workspaceId,
      project_id: record.projectId,
      proposed_by: record.proposedBy,
      proposal_receipt_id: record.proposalReceiptId,
      activation_receipt_id: record.activationReceiptId,
      resource_version_id: record.resourceVersionId
    });
    const { governanceKnobs: _omitted, ...withoutEmptyGovernanceKnobs } = record;
    expect(mapWorkspaceTuningOverrideRow(row)).toEqual(withoutEmptyGovernanceKnobs);
  });
});


const AUTHORITY_ALIAS = "retrieval.authorityContextEnabled";
const AUTHORITY_DEMOTION = "retrieval.authorityDemotionEnabled";
const AUTHORITY_ANNOTATION = "retrieval.authorityAnnotationEnabled";

describe("deprecated tuning alias knobs (W-37-11)", () => {
  it("accepts the retired read ensure interval without discarding other active overrides", () => {
    expect(PROMOTED_TUNING_OVERRIDE_KEYS).toContain("embedding.readEnsureIntervalMs");
    const tuning = applyTuningOverrides(DEFAULT_TUNING, {
      "embedding.readEnsureIntervalMs": 30_000,
      "embedding.defaultBatchConcurrency": 3
    }, 7);
    expect(tuning.knobs["embedding.readEnsureIntervalMs"]?.value).toBe(30_000);
    expect(tuning.knobs["embedding.defaultBatchConcurrency"]?.value).toBe(3);
    expect(tuning.tuningVersion).toContain("+ws.7");
  });

  describe("existing alias behaviour stays intact", () => {
    it("still accepts the alias as a promoted override key", () => {
      expect(PROMOTED_TUNING_OVERRIDE_KEYS).toContain(AUTHORITY_ALIAS);
      expect(() => applyTuningOverrides(DEFAULT_TUNING, { [AUTHORITY_ALIAS]: 1 }, 1)).not.toThrow();
    });

    it("still resolves the alias to BOTH successors when neither successor is explicit", () => {
      const aliasOn = applyTuningOverrides(DEFAULT_TUNING, { [AUTHORITY_ALIAS]: 1 }, 1);
      expect(resolveAuthorityGates(aliasOn)).toEqual({ demotion: true, annotation: true });
      expect(resolveAuthorityGates(DEFAULT_TUNING)).toEqual({ demotion: false, annotation: false });
    });

    it("still lets an explicitly set successor decide its own half, alias or not", () => {
      // A resolved HubTuning carries no override provenance, so "explicit" means "differs from
      // the registry default". Only the successor set to 1 is distinguishable from unset.
      const successorOnly = applyTuningOverrides(DEFAULT_TUNING, { [AUTHORITY_DEMOTION]: 1 }, 1);
      expect(resolveAuthorityGates(successorOnly)).toEqual({ demotion: true, annotation: false });

      const aliasWithRedundantZero = applyTuningOverrides(
        DEFAULT_TUNING,
        { [AUTHORITY_ALIAS]: 1, [AUTHORITY_DEMOTION]: 0 },
        1
      );
      expect(resolveAuthorityGates(aliasWithRedundantZero)).toEqual({ demotion: true, annotation: true });
    });
  });

  describe("isDeprecatedAliasKnob / deprecatedAliasSuccessors", () => {
    it("reports the alias with exactly its two successors", () => {
      expect(isDeprecatedAliasKnob(AUTHORITY_ALIAS)).toBe(true);
      expect(deprecatedAliasSuccessors(AUTHORITY_ALIAS)).toEqual([AUTHORITY_DEMOTION, AUTHORITY_ANNOTATION]);
    });

    it.each([AUTHORITY_DEMOTION, AUTHORITY_ANNOTATION, "retrieval.rrfK", "definitely.notAKnob"])(
      "does not report %s as a deprecated alias",
      (knobKey) => {
        expect(isDeprecatedAliasKnob(knobKey)).toBe(false);
        expect(deprecatedAliasSuccessors(knobKey)).toEqual([]);
      }
    );

    it("keeps the alias a real dimension in a registry minted before the split", () => {
      const preSplit: HubTuning = {
        tuningVersion: "0.9.0",
        knobs: { [AUTHORITY_ALIAS]: DEFAULT_TUNING.knobs[AUTHORITY_ALIAS]! }
      };
      expect(isDeprecatedAliasKnob(AUTHORITY_ALIAS, preSplit)).toBe(false);
      expect(expandAliasKnob(AUTHORITY_ALIAS, preSplit)).toEqual([AUTHORITY_ALIAS]);
      expect(tuningSearchDomain([AUTHORITY_ALIAS], preSplit)).toEqual([AUTHORITY_ALIAS]);
    });
  });

  describe("expandAliasKnob", () => {
    it("expands the alias into its successors and leaves every other key alone", () => {
      expect(expandAliasKnob(AUTHORITY_ALIAS)).toEqual([AUTHORITY_DEMOTION, AUTHORITY_ANNOTATION]);
      expect(expandAliasKnob(AUTHORITY_DEMOTION)).toEqual([AUTHORITY_DEMOTION]);
      expect(expandAliasKnob("definitely.notAKnob")).toEqual(["definitely.notAKnob"]);
    });
  });

  describe("tuningSearchDomain", () => {
    it("excludes the alias while both successors remain eligible", () => {
      const domain = tuningSearchDomain([
        "retrieval.rrfK",
        AUTHORITY_ALIAS,
        AUTHORITY_DEMOTION,
        AUTHORITY_ANNOTATION
      ]);
      expect(domain).toEqual(["retrieval.rrfK", AUTHORITY_DEMOTION, AUTHORITY_ANNOTATION]);
      expect(domain).not.toContain(AUTHORITY_ALIAS);
    });

    it("substitutes the successors so an alias-only domain keeps both dimensions", () => {
      expect(tuningSearchDomain([AUTHORITY_ALIAS])).toEqual([AUTHORITY_DEMOTION, AUTHORITY_ANNOTATION]);
    });

    it("collapses duplicates and preserves first-appearance order", () => {
      expect(tuningSearchDomain([
        AUTHORITY_DEMOTION,
        AUTHORITY_ALIAS,
        "retrieval.rrfK",
        "retrieval.rrfK"
      ])).toEqual([AUTHORITY_DEMOTION, AUTHORITY_ANNOTATION, "retrieval.rrfK"]);
    });

    it("returns an empty domain for an empty key list", () => {
      expect(tuningSearchDomain([])).toEqual([]);
    });
  });
});


describe("classifyTuningInterventions (W-37-5)", () => {
  const ANCHOR = "retrieval.entityAnchorEnabled";
  const tuning = (values: Record<string, unknown>): HubTuning =>
    Object.keys(values).length === 0 ? DEFAULT_TUNING : applyTuningOverrides(DEFAULT_TUNING, values, 1);

  function comparisonTuning(value: unknown): HubTuning {
    return {
      ...DEFAULT_TUNING,
      knobs: { ...DEFAULT_TUNING.knobs, [ANCHOR]: { ...DEFAULT_TUNING.knobs[ANCHOR]!, value } }
    };
  }

  it.each([
    [NaN, null],
    [NaN, Infinity],
    [Infinity, -Infinity],
    [NaN, "NaN"],
    [NaN, "__serai_nonfinite__:NaN"],
    [Infinity, "Infinity"],
    [1n, "1n"],
    [1n, "__serai_bigint__:1"],
    [1n, 2n],
    [{ nested: [NaN] }, { nested: [null] }],
    [{ nested: [1n] }, { nested: ["1n"] }],
    [() => 1, () => 2],
    [Symbol("same-label"), Symbol("same-label")]
  ])("does not erase typed intervention evidence between %s and %s", (before, after) => {
    const incumbent = comparisonTuning(before);
    const candidate = comparisonTuning(after);
    expect(tuningInterventionKeys(incumbent, candidate)).toEqual([ANCHOR]);
    const table = classifyTuningInterventions({ incumbent, candidate, keys: [ANCHOR] });
    expect(table.result).toBe("CHANGED");
    expect(table.changedKeys).toEqual([ANCHOR]);
  });

  it.each([
    [undefined, null],
    [-0, 0],
    [NaN, NaN],
    [1n, 1n],
    [["first", "second"], ["first", "second"]],
    [{ first: 1, second: ["value"] }, { second: ["value"], first: 1 }],
    [{ first: 1, omitted: undefined }, { first: 1 }]
  ])("preserves equivalent knob values %s and %s", (before, after) => {
    const incumbent = comparisonTuning(before);
    const candidate = comparisonTuning(after);
    expect(tuningInterventionKeys(incumbent, candidate)).toEqual([]);
    expect(classifyTuningInterventions({ incumbent, candidate, keys: [ANCHOR] }).result).toBe("NO_INTERVENTION");
  });

  it("treats distinct cyclic or unreadable values conservatively while preserving identity", () => {
    const left: { self?: unknown } = {};
    left.self = left;
    const right: { self?: unknown } = {};
    right.self = right;
    const unreadable = { get value(): unknown { throw new Error("unreadable fixture"); } };
    expect(tuningInterventionKeys(comparisonTuning(left), comparisonTuning(right))).toEqual([ANCHOR]);
    expect(tuningInterventionKeys(comparisonTuning(unreadable), comparisonTuning({ value: 1 }))).toEqual([ANCHOR]);
    expect(tuningInterventionKeys(comparisonTuning(left), comparisonTuning(left))).toEqual([]);
    expect(() => tuningInterventionKeys({} as HubTuning, DEFAULT_TUNING)).toThrow();
  });

  it("orders declared intervention rows by code units consistently with inferred keys", () => {
    const registry: HubTuning = {
      tuningVersion: "comparison-order",
      knobs: Object.fromEntries(["example.a", "example.Z", "example.A"].map(key =>
        [key, { ...DEFAULT_TUNING.knobs[ANCHOR]!, value: 0 }]))
    };
    const candidate: HubTuning = {
      ...registry,
      knobs: Object.fromEntries(Object.entries(registry.knobs).map(([key, knob]) => [key, { ...knob, value: 1 }]))
    };
    const expected = ["example.A", "example.Z", "example.a"];
    expect(tuningInterventionKeys(registry, candidate)).toEqual(expected);
    expect(classifyTuningInterventions({ incumbent: registry, candidate, registry, keys: Object.keys(registry.knobs) })
      .rows.map(row => row.key)).toEqual(expected);
  });

  it.each([
    [
      "assigning a default-zero knob to zero is not an ablation",
      {}, { [ANCHOR]: 0 }, [ANCHOR],
      "NO_INTERVENTION",
      [{ key: ANCHOR, before: 0, after: 0, intervention: "NO_INTERVENTION" }]
    ],
    [
      "turning a default-zero knob on is a real intervention",
      {}, { [ANCHOR]: 1 }, [ANCHOR],
      "CHANGED",
      [{ key: ANCHOR, before: 0, after: 1, intervention: "CHANGED" }]
    ],
    [
      "the alias with neither successor explicit changes BOTH successors and contributes no row of its own",
      {}, { [AUTHORITY_ALIAS]: 1 }, [AUTHORITY_ALIAS],
      "CHANGED",
      [
        { key: AUTHORITY_ANNOTATION, before: 0, after: 1, intervention: "CHANGED" },
        { key: AUTHORITY_DEMOTION, before: 0, after: 1, intervention: "CHANGED" }
      ]
    ],
    [
      "an explicit successor wins and the alias is not counted as a second intervention",
      { [AUTHORITY_DEMOTION]: 1 }, { [AUTHORITY_ALIAS]: 1 }, [AUTHORITY_ALIAS, AUTHORITY_DEMOTION],
      "CHANGED",
      [
        { key: AUTHORITY_ANNOTATION, before: 0, after: 1, intervention: "CHANGED" },
        { key: AUTHORITY_DEMOTION, before: 1, after: 1, intervention: "NO_INTERVENTION" }
      ]
    ],
    [
      "restating an already-implied alias explicitly changes nothing",
      { [AUTHORITY_ALIAS]: 1 },
      { [AUTHORITY_ALIAS]: 1, [AUTHORITY_DEMOTION]: 1, [AUTHORITY_ANNOTATION]: 1 },
      [AUTHORITY_ALIAS, AUTHORITY_DEMOTION, AUTHORITY_ANNOTATION],
      "NO_INTERVENTION",
      [
        { key: AUTHORITY_ANNOTATION, before: 1, after: 1, intervention: "NO_INTERVENTION" },
        { key: AUTHORITY_DEMOTION, before: 1, after: 1, intervention: "NO_INTERVENTION" }
      ]
    ]
  ] as const)("%s", (_name, incumbentValues, candidateValues, keys, result, rows) => {
    const table = classifyTuningInterventions({
      incumbent: tuning(incumbentValues as Record<string, unknown>),
      candidate: tuning(candidateValues as Record<string, unknown>),
      keys: keys as readonly string[]
    });
    expect(table.rows).toEqual(rows);
    expect(table.result).toBe(result);
    expect(table.declaredKeys).toEqual(keys);
    expect(table.changedKeys).toEqual(rows.filter(row => row.intervention === "CHANGED").map(row => row.key));
  });

  it.each(["incumbent", "candidate"] as const)("uses registry alias metadata for a serialized %s snapshot", (side) => {
    const snapshot = structuredClone(tuning({ [AUTHORITY_ALIAS]: 1 }));
    for (const knob of Object.values(snapshot.knobs)) {
      delete (knob as unknown as Record<string, unknown>).deprecatedAliasFor;
    }
    const table = classifyTuningInterventions({
      incumbent: side === "incumbent" ? snapshot : DEFAULT_TUNING,
      candidate: side === "candidate" ? snapshot : DEFAULT_TUNING,
      keys: [AUTHORITY_ALIAS]
    });
    expect(table.changedKeys).toEqual([AUTHORITY_ANNOTATION, AUTHORITY_DEMOTION]);
    expect(table.rows).toEqual([AUTHORITY_ANNOTATION, AUTHORITY_DEMOTION].map(key => ({
      key, before: side === "incumbent" ? 1 : 0, after: side === "candidate" ? 1 : 0, intervention: "CHANGED"
    })));
  });

  it.todo("an explicitly-zeroed successor cannot outrank the alias: provenance is lost by applyTuningOverrides");

  it("reports NO_INTERVENTION for an empty declared key list instead of an implied zero delta", () => {
    expect(classifyTuningInterventions({ incumbent: DEFAULT_TUNING, candidate: DEFAULT_TUNING, keys: [] }))
      .toEqual({ declaredKeys: [], rows: [], changedKeys: [], result: "NO_INTERVENTION" });
  });

  it.each([
    [["definitely.notAKnob"], /^Unknown tuning knob: definitely\.notAKnob$/],
    [[" "], /^Declared tuning keys must be non-empty strings\.$/],
    [[7 as unknown as string], /^Declared tuning keys must be non-empty strings\.$/]
  ])("refuses the malformed declared key list %s", (keys, message) => {
    expect(() => classifyTuningInterventions({ incumbent: DEFAULT_TUNING, candidate: DEFAULT_TUNING, keys }))
      .toThrow(message);
  });

  it("refuses a non-array declared key list", () => {
    expect(() => classifyTuningInterventions({
      incumbent: DEFAULT_TUNING,
      candidate: DEFAULT_TUNING,
      keys: "retrieval.rrfK" as unknown as string[]
    })).toThrow(/^Declared tuning keys must be an array\.$/);
  });

  describe("resolvedKnobValue", () => {
    it("agrees with resolveAuthorityGates across the alias/successor matrix", () => {
      for (const values of [
        {},
        { [AUTHORITY_ALIAS]: 1 },
        { [AUTHORITY_DEMOTION]: 1 },
        { [AUTHORITY_ANNOTATION]: 1 },
        { [AUTHORITY_ALIAS]: 1, [AUTHORITY_DEMOTION]: 1 },
        { [AUTHORITY_ALIAS]: 1, [AUTHORITY_ANNOTATION]: 1 },
        { [AUTHORITY_DEMOTION]: 1, [AUTHORITY_ANNOTATION]: 1 },
        { [AUTHORITY_ALIAS]: 1, [AUTHORITY_DEMOTION]: 1, [AUTHORITY_ANNOTATION]: 1 }
      ]) {
        const resolved = tuning(values);
        const gates = resolveAuthorityGates(resolved);
        expect({
          demotion: Number(resolvedKnobValue(AUTHORITY_DEMOTION, resolved)) > 0,
          annotation: Number(resolvedKnobValue(AUTHORITY_ANNOTATION, resolved)) > 0
        }, JSON.stringify(values)).toEqual(gates);
      }
    });

    it("reads an unknown-to-this-tuning knob from the registry instead of throwing", () => {
      const partial: HubTuning = { tuningVersion: "0.9.0", knobs: { [AUTHORITY_ALIAS]: DEFAULT_TUNING.knobs[AUTHORITY_ALIAS]! } };
      expect(resolvedKnobValue("retrieval.rrfK", partial)).toBe(DEFAULT_TUNING.knobs["retrieval.rrfK"]!.value);
    });
  });

  describe("tuningInterventionKeys", () => {
    it("names exactly the knobs whose raw values differ", () => {
      expect(tuningInterventionKeys(DEFAULT_TUNING, tuning({ [ANCHOR]: 1, "retrieval.rrfK": 80 })))
        .toEqual(["retrieval.entityAnchorEnabled", "retrieval.rrfK"]);
      expect(tuningInterventionKeys(DEFAULT_TUNING, DEFAULT_TUNING)).toEqual([]);
      expect(tuningInterventionKeys(DEFAULT_TUNING, tuning({ [ANCHOR]: 0 }))).toEqual([]);
    });
  });

  describe("compareWorkspaceTuningOverrides", () => {
    it("orders overrides by instant across differing timezone offsets when revisions match", () => {
      const early: WorkspaceTuningOverrideRecord = {
        id: "rec_early",
        workspaceId: WORKSPACE_ID,
        revision: 1,
        values: {},
        status: "active",
        proposedBy: ACTOR_ID,
        proposedAt: "2026-06-12T13:00:00+03:00"
      };
      const late: WorkspaceTuningOverrideRecord = {
        id: "rec_late",
        workspaceId: WORKSPACE_ID,
        revision: 1,
        values: {},
        status: "active",
        proposedBy: ACTOR_ID,
        proposedAt: "2026-06-12T11:00:00.000Z"
      };

      const listed = listWorkspaceTuningOverridesFromRecords([early, late], { workspaceId: WORKSPACE_ID });
      expect(listed.map((r) => r.id)).toEqual(["rec_late", "rec_early"]);

      const active = activeWorkspaceTuningOverride([early, late], WORKSPACE_ID);
      expect(active?.id).toBe("rec_late");
    });
  });
});
