import "../src/scheduler-runners.js";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApprovalPlan } from "../src/approvals.js";
import { createDemoDataset } from "../src/fixtures.js";
import { persistContextArtifacts } from "../src/context.js";
import { evaluateHookEvent } from "../src/harness.js";
import { openAgentHandoff, loadAgentHandoff } from "../src/handoff.js";
import { createMemoryRecord } from "../src/memory.js";
import { createReceipt, hashReceipt } from "../src/receipt.js";
import { createSkillForgeObservation } from "../src/skill-forge.js";
import { storedSessionIntentFromValue } from "../src/session-intent.js";
import { createSkillCandidate } from "../src/skills.js";
import { createEmptyDataset, createRuntimeStore, InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import * as storeBarrel from "../src/store.js";
import { createResourceVersion } from "../src/versioning.js";
import type {
  HubStoreAgentLifecycleFacet,
  HubStoreCapabilitiesFacet,
  HubStoreComposedFacets,
  HubStoreExecutionFacet,
  HubStoreGovernanceFacet,
  HubStoreHostFacet,
  HubStoreKernelFacet,
  HubStoreKnowledgeFacet,
  HubStoreWorkspaceFacet
} from "../src/store.js";
import { hasSupabaseRuntimeEnv } from "../src/supabase-store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { HealthScoreSnapshot, ResourceVersionRecord, SkillOutcomeEvent, SkillSyncState, SkillUsageRecord } from "../src/types.js";

const providerAck = (suffix: string) => ({
  eventId: `evt_${suffix}`,
  status: "succeeded" as const,
  providerStatus: "SUCCEEDED",
  externalMemoryIds: [`mem_${suffix}`],
  attempts: 1
});

/**
 * The demo approval (`approval_github_push`) carries a request lifetime that ended on 2026-05-19,
 * and a lapsed pending approval can no longer be GRANTED (B-C3-LAPSED-APPROVAL-DECISION). The tests
 * that use it are about the decision itself, so they decide it while its request is still live.
 */
function demoDatasetWithLiveApproval() {
  const dataset = createDemoDataset();
  for (const approval of dataset.approvals) {
    if (approval.status === "pending" && approval.expiresAt) approval.expiresAt = "2099-01-01T00:00:00.000Z";
  }
  return dataset;
}

describe("HubStore runtime behavior", async () => {
  function makeResourceVersion(overrides: Partial<ResourceVersionRecord> = {}): ResourceVersionRecord {
    const { version } = createResourceVersion({
      dataset: createEmptyDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      resourceKind: "document",
      resourceId: "doc_append_only_probe",
      resourceName: "Append-only probe",
      snapshot: { body: "initial" },
      changeSummary: "Initial version."
    });
    return {
      ...version,
      id: "rv_append_only_probe",
      ...overrides
    };
  }

  function expectStoreFacetCompatibility(store: HubStoreComposedFacets) {
    const kernel: HubStoreKernelFacet = store;
    const knowledge: HubStoreKnowledgeFacet = store;
    const governance: HubStoreGovernanceFacet = store;
    const execution: HubStoreExecutionFacet = store;
    const capabilities: HubStoreCapabilitiesFacet = store;
    const workspace: HubStoreWorkspaceFacet = store;
    const lifecycle: HubStoreAgentLifecycleFacet = store;
    const host: HubStoreHostFacet = store;

    expect(kernel.snapshot().workspaces.length).toBeGreaterThan(0);
    expect(typeof knowledge.getContext).toBe("function");
    expect(typeof governance.requestApproval).toBe("function");
    expect(typeof execution.runDueWorkflowSchedules).toBe("function");
    expect(typeof capabilities.validateRecipe).toBe("function");
    expect(typeof workspace.appendWorkspaceMember).toBe("function");
    expect(typeof lifecycle.enrollAgent).toBe("function");
    expect(typeof host.recordRunEvent).toBe("function");
  }

  it("exports typed store facets while preserving the composed store surface", async () => {
    expect(storeBarrel.hubStoreFacetNames).toEqual([
      "kernel",
      "knowledge",
      "governance",
      "execution",
      "capabilities",
      "workspace",
      "agentLifecycle",
      "host"
    ]);

    expectStoreFacetCompatibility(new InMemoryHubStore(createDemoDataset()));

    const tempDir = mkdtempSync(join(tmpdir(), "serai-store-facets-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      expectStoreFacetCompatibility(new JsonlHubStore(createDemoDataset(), filePath));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("exposes backend approval reservation capability levels", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-store-capabilities-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const inMemory = new InMemoryHubStore(createDemoDataset());
      const jsonl = new JsonlHubStore(createDemoDataset(), filePath);

      expect(inMemory.capabilities).toMatchObject({
        backendKind: "in-memory",
        approvalReservationAtomicity: "process-local"
      });
      expect(jsonl.capabilities).toMatchObject({
        backendKind: "jsonl",
        approvalReservationAtomicity: "local-file-linearizable"
      });
      expect(typeof jsonl.reserveApprovalConsumption).toBe("function");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps resource version appends append-only and idempotent in-memory", async () => {
    const store = new InMemoryHubStore(createEmptyDataset());
    const version = makeResourceVersion();

    store.appendResourceVersion(version);
    const replay = store.appendResourceVersion({ ...version });

    expect(replay).toEqual(version);
    expect(store.snapshot().resourceVersions).toEqual([version]);
    expect(() => store.appendResourceVersion({ ...version, changeSummary: "tampered replay" })).toThrow(/resource version .* append-only/i);
    expect(store.snapshot().resourceVersions).toEqual([version]);
  });

  it("serves exact version ids and scoped lineage history from the in-memory ledger", async () => {
    const store = new InMemoryHubStore(createEmptyDataset());
    const first = makeResourceVersion({ id: "rv_history_1", resourceId: "doc_history", version: 1 });
    const second = makeResourceVersion({
      id: "rv_history_2",
      resourceId: "doc_history",
      version: 2,
      parentVersionId: first.id,
      previousContentHash: first.contentHash
    });
    const otherProject = makeResourceVersion({ id: "rv_other_project", projectId: "proj_other", resourceId: "doc_history", version: 3 });
    store.appendResourceVersion(first);
    store.appendResourceVersion(second);
    store.appendResourceVersion(otherProject);

    await expect(store.ensureResourceVersionsLoaded([second.id, "rv_missing", first.id, second.id])).resolves.toEqual([second, first]);
    await expect(store.listResourceVersionHistory({
      workspaceId: first.workspaceId,
      projectId: first.projectId,
      resourceKind: first.resourceKind,
      resourceId: first.resourceId,
      limit: 1
    })).resolves.toEqual([second]);
  });

  it("keeps resource version appends append-only and idempotent in JSONL replay", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-resource-version-worm-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const store = new JsonlHubStore(createEmptyDataset(), filePath);
      const version = makeResourceVersion();

      store.appendResourceVersion(version);
      store.appendResourceVersion({ ...version });

      const lines = readFileSync(filePath, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(new JsonlHubStore(createEmptyDataset(), filePath).snapshot().resourceVersions).toEqual([version]);

      appendFileSync(filePath, `${JSON.stringify({ type: "resource_version", record: version })}\n`);
      expect(new JsonlHubStore(createEmptyDataset(), filePath).snapshot().resourceVersions).toEqual([version]);

      const divergent = { ...version, changeSummary: "tampered replay" };
      appendFileSync(filePath, `${JSON.stringify({ type: "resource_version", record: divergent })}\n`);
      expect(() => new JsonlHubStore(createEmptyDataset(), filePath)).toThrow(/resource version .* append-only/i);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("persists memory writes into later context reads in the same runtime", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { memory, receipt } = store.recordMemory({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.fact",
      subject: "Store spine",
      content: "A write is an insert.",
      confidence: 0.95
    });

    const bundle = store.getContext({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });

    expect(bundle.memories.map((item) => item.id)).toContain(memory.id);
    expect(bundle.receipts.map((item) => item.id)).toContain(receipt.id);
    expect(receipt.sequence).toBeGreaterThan(0);
    expect(receipt.receiptHash).toBeDefined();
  });

  it("rejects secret-looking memory content before persistence", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    expect(() => store.recordMemory({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.fact",
      subject: "Do not store raw credentials",
      content: "Use vault refs instead of sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx."
    })).toThrow(/secret-looking material/);

    expect(store.snapshot().memories.some((memory) => memory.subject === "Do not store raw credentials")).toBe(false);
  });

  it("rejects transient procedural memory content before persistence", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    expect(() => store.recordMemory({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.fact",
      subject: "Deploy runbook dump",
      content: "# Deploy runbook\n1. Run pnpm build\n2. SSH into Contabo\n3. Run docker compose up -d --build"
    })).toThrow(/procedural or runbook content/);

    expect(store.snapshot().memories.some((memory) => memory.subject === "Deploy runbook dump")).toBe(false);
  });

  it("P5.R4: a contradicting write supersedes the prior live record and surfaces it on the receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;
    const ns = { namespace: "project.decision", subject: "deploy target" };

    const first = store.recordMemory({ ...scope, ...ns, content: "Deploy to Vercel." });
    // The first write has no prior → no supersededIds metadata.
    expect(first.receipt.metadata?.supersededIds).toBeUndefined();
    expect(first.memory.supersedes).toBeUndefined();

    const second = store.recordMemory({ ...scope, ...ns, content: "Actually deploy to Contabo via the tunnel." });
    expect(second.memory.supersedes).toEqual([first.memory.id]);
    expect(second.receipt.metadata?.supersededIds).toEqual([first.memory.id]);

    const memories = store.snapshot().memories;
    const priorNow = memories.find((m) => m.id === first.memory.id)!;
    expect(priorNow.invalidAt).toBe(second.memory.createdAt);
    // Only the current record is live for that (namespace, subject).
    const live = memories.filter((m) => m.namespace === ns.namespace && m.subject === ns.subject && !m.invalidAt);
    expect(live.map((m) => m.id)).toEqual([second.memory.id]);
  });

  it("P5.R2/G02: confirmMemoryOffload acknowledges the provider and proposes governed acceptance", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { candidate } = store.createMem0OffloadCandidate({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.fact",
      subject: "offload spine",
      content: "Confirmed offloads must reach dataset.memories."
    });
    expect(candidate.status).toBe("candidate");

    const result = store.confirmMemoryOffload({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      candidateId: candidate.id,
      actorId: "agent_codex",
      providerAck: providerAck("store")
    });
    expect(result.idempotent).toBe(false);
    expect(result.memory).toBeUndefined();
    expect(result.candidate.status).toBe("offloaded");
    expect(result.receipt?.toolName).toBe("hub_confirm_memory_offload");
    expect(result.reconciliationProposal).toMatchObject({
      operation: "ADD",
      candidate: {
        namespace: "project.fact",
        subject: "offload spine",
        content: "Confirmed offloads must reach dataset.memories.",
        source: "integration"
      }
    });
    expect(result.reconciliationProposal?.sourceReceiptIds).toContain(result.receipt?.id);
    expect(store.snapshot().memories.some((m) => m.content === candidate.content)).toBe(false);
  });

  it("P5.R2/G02: provider acknowledgement cannot supersede an existing hub memory", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;
    const prior = store.recordMemory({ ...scope, namespace: "project.fact", subject: "runtime", content: "Runtime is demo-backed." });

    const { candidate } = store.createMem0OffloadCandidate({
      dataset: store.snapshot(),
      ...scope,
      namespace: "project.fact",
      subject: "runtime",
      content: "Runtime is Supabase-backed now."
    });
    const result = store.confirmMemoryOffload({ ...scope, candidateId: candidate.id, providerAck: providerAck("supersede") });

    expect(result.memory).toBeUndefined();
    expect(result.reconciliationProposal).toMatchObject({ operation: "ADD", priors: [] });
    const priorNow = store.snapshot().memories.find((m) => m.id === prior.memory.id)!;
    expect(priorNow.invalidAt).toBeUndefined();
  });

  it("P5.R2: confirming an already-offloaded candidate is idempotent (no duplicate memory)", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { candidate } = store.createMem0OffloadCandidate({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.fact",
      subject: "idempotent offload",
      content: "Confirm twice, store once."
    });

    const first = store.confirmMemoryOffload({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      candidateId: candidate.id,
      providerAck: providerAck("idempotent")
    });
    const countAfterFirst = store.snapshot().memories.length;
    const second = store.confirmMemoryOffload({ workspaceId: "ws_demo", projectId: "proj_serai", candidateId: candidate.id });

    expect(second.idempotent).toBe(true);
    expect(second.memory).toBeUndefined();
    expect(second.receipt).toBeUndefined();
    expect(second.reconciliationProposal).toEqual(first.reconciliationProposal);
    expect(second.reconciliationProposal?.sourceReceiptIds).toContain(first.receipt?.id);
    expect(store.snapshot().memories.length).toBe(countAfterFirst);
  });

  it("JsonlHubStore keeps confirmed memory offloads idempotent after replay", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-offload-replay-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;
      const subject = "jsonl replay idempotent offload";
      const { candidate } = first.createMem0OffloadCandidate({
        dataset: first.snapshot(),
        ...scope,
        namespace: "project.fact",
        subject,
        content: "A replayed offload candidate must not promote twice."
      });

      const confirmed = first.confirmMemoryOffload({
        ...scope,
        candidateId: candidate.id,
        providerAck: providerAck("jsonl")
      });
      expect(confirmed.idempotent).toBe(false);
      const countAfterFirst = first.snapshot().memories.filter((item) => item.namespace === "project.fact" && item.subject === subject).length;
      expect(countAfterFirst).toBe(0);

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const replayed = second.confirmMemoryOffload({ ...scope, candidateId: candidate.id });
      const countAfterReplay = second.snapshot().memories.filter((item) => item.namespace === "project.fact" && item.subject === subject).length;

      expect(replayed.idempotent).toBe(true);
      expect(replayed.reconciliationProposal).toEqual(confirmed.reconciliationProposal);
      expect(replayed.reconciliationProposal?.sourceReceiptIds).toContain(confirmed.receipt?.id);
      expect(countAfterReplay).toBe(countAfterFirst);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("JsonlHubStore upgrades a placeholder mem0 connection in place and replays without duplicating", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-mem0-upgrade-replay-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_claude_code" } as const;
      const countConns = (store: JsonlHubStore) =>
        store.snapshot().memoryProviderConnections.filter(
          (connection) =>
            connection.provider === "mem0" &&
            connection.workspaceId === scope.workspaceId &&
            connection.projectId === scope.projectId &&
            connection.actorId === scope.actorId
        );

      const first = new JsonlHubStore(createDemoDataset(), filePath);
      // Step 1: plan-only bootstrap -> placeholder connection (status "missing", no credentialRef).
      const planned = first.bootstrapMem0Agent({ dataset: first.snapshot(), ...scope, ownerEmail: "owner@example.com" });
      expect(planned.connection.status).toBe("missing");
      expect(countConns(first)).toHaveLength(1);
      expect(countConns(first)[0]?.credentialRef).toBeUndefined();

      // Step 2: capture the key -> upgrade the placeholder IN PLACE (no duplicate row).
      const captured = first.bootstrapMem0Agent({
        dataset: first.snapshot(),
        ...scope,
        apiKey: "mem0_test_123456789abcdef",
        ownerEmail: "owner@example.com"
      });
      expect(captured.upgraded).toBe(true);
      expect(captured.connection.id).toBe(planned.connection.id);
      expect(countConns(first)).toHaveLength(1);
      expect(countConns(first)[0]?.credentialRef).toBeTruthy();

      // Replay from the append-log: the upgrade event must REPLACE the placeholder, not add a row.
      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const replayed = countConns(second);
      expect(replayed).toHaveLength(1);
      expect(replayed[0]?.id).toBe(planned.connection.id);
      expect(replayed[0]?.credentialRef).toBeTruthy();
      expect(replayed[0]?.status).toBe("owner-claim-pending");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("P5.R2: confirmMemoryOffload throws for an unknown candidate id", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() => store.confirmMemoryOffload({ workspaceId: "ws_demo", projectId: "proj_serai", candidateId: "cand_missing" })).toThrow(/Unknown memory offload candidate/);
  });

  it("P5.R2: confirmMemoryOffload refuses candidates outside the requested scope", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { candidate } = store.createMem0OffloadCandidate({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.fact",
      subject: "scoped offload refusal",
      content: "This candidate must stay in its original project."
    });

    expect(() => store.confirmMemoryOffload({ workspaceId: "ws_demo", projectId: "proj_other", candidateId: candidate.id, actorId: "agent_codex" })).toThrow(/Unknown memory offload candidate in scope/);
    expect(store.snapshot().memoryOffloadCandidates.find((item) => item.id === candidate.id)?.status).toBe("candidate");
    expect(store.snapshot().memories.some((memory) => memory.subject === "scoped offload refusal")).toBe(false);
  });

  it("P5.R4: JSONL replay self-heals the supersession chain across store instances", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-supersede-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const a = first.recordMemory({
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
        namespace: "project.decision", subject: "db", content: "Postgres."
      });
      const b = first.recordMemory({
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
        namespace: "project.decision", subject: "db", content: "Supabase Postgres + pgvector."
      });

      // Reopen from the ledger: appendMemory re-runs supersession deterministically on replay.
      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const replayed = second.snapshot().memories;
      const priorAfterReplay = replayed.find((m) => m.id === a.memory.id)!;
      const nextAfterReplay = replayed.find((m) => m.id === b.memory.id)!;
      expect(priorAfterReplay.invalidAt).toBe(b.memory.createdAt);
      expect(nextAfterReplay.supersedes).toEqual([a.memory.id]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("P5.R4: a stale JSONL writer leaves exactly the latest memory live after replay", () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-stale-supersede-")));
    const filePath = join(tempDir, "events.jsonl");
    try {
      // Open both stores before either append so `staleWriter` must catch up through the real
      // JSONL mutation path before it can decide which same-subject memory to supersede.
      const firstWriter = new JsonlHubStore(createEmptyDataset(), filePath);
      const staleWriter = new JsonlHubStore(createEmptyDataset(), filePath);
      const first = createMemoryRecord({
        workspaceId: "ws_demo", projectId: "proj_serai",
        namespace: "project.decision", subject: "stale-writer-db", content: "Postgres."
      });
      firstWriter.appendMemory(first);
      const latest = createMemoryRecord({
        workspaceId: "ws_demo", projectId: "proj_serai",
        namespace: "project.decision", subject: "stale-writer-db", content: "Supabase Postgres."
      });
      staleWriter.appendMemory(latest);

      const replayed = new JsonlHubStore(createEmptyDataset(), filePath)
        .snapshot().memories.filter((memory) => memory.subject === "stale-writer-db");
      expect(replayed).toHaveLength(2);
      expect(replayed.filter((memory) => !memory.invalidAt).map((memory) => memory.id)).toEqual([latest.id]);
      expect(replayed.find((memory) => memory.id === first.id)?.invalidAt).toBe(latest.createdAt);
      expect(replayed.find((memory) => memory.id === latest.id)?.supersedes).toEqual([first.id]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("JsonlHubStore preserves goal profiles and resource links after replay", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-goal-replay-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const created = first.createGoalProfile({
        dataset: first.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        name: "JSONL replay goal",
        status: "active"
      });
      const linked = first.linkResourceToGoal({
        dataset: first.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        goalId: created.profile.id,
        resourceKind: "tool",
        resourceId: "tool_smartlead_campaign",
        boost: 2
      });

      expect(first.snapshot().goalProfiles.some((item) => item.id === created.profile.id)).toBe(true);
      expect(first.snapshot().goalResourceLinks.some((item) => item.id === linked.link.id)).toBe(true);

      const second = new JsonlHubStore(createDemoDataset(), filePath);

      expect(second.snapshot().goalProfiles.some((item) => item.id === created.profile.id)).toBe(true);
      expect(second.snapshot().goalResourceLinks.some((item) => item.id === linked.link.id)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("JsonlHubStore ignores only a torn final JSONL segment during replay", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-jsonl-torn-final-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      first.appendFact({
        id: "fact_before_torn_tail",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        entityType: "store",
        entityId: "jsonl",
        predicate: "committed",
        value: "survives torn tail",
        source: "agent",
        confidence: 0.9,
        createdAt: new Date().toISOString()
      });
      appendFileSync(filePath, "{\"type\":\"fact\",\"record\":{\"id\":\"fact_torn\"");

      expect(() => new JsonlHubStore(createDemoDataset(), filePath)).not.toThrow();
      const reopened = new JsonlHubStore(createDemoDataset(), filePath);
      expect(reopened.snapshot().facts.some((item) => item.id === "fact_before_torn_tail")).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("JsonlHubStore appends after a torn final JSONL segment without making replay corrupt", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-jsonl-torn-catchup-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const writer = new JsonlHubStore(createDemoDataset(), filePath);
      writer.appendFact({
        id: "fact_before_torn_catchup",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        entityType: "store",
        entityId: "jsonl",
        predicate: "committed",
        value: "survives before torn catchup",
        source: "agent",
        confidence: 0.9,
        createdAt: new Date().toISOString()
      });
      appendFileSync(filePath, "{\"type\":\"fact\",\"record\":{\"id\":\"fact_torn_catchup\"");

      writer.appendFact({
        id: "fact_after_torn_catchup",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        entityType: "store",
        entityId: "jsonl",
        predicate: "committed",
        value: "survives after torn catchup",
        source: "agent",
        confidence: 0.9,
        createdAt: new Date().toISOString()
      });

      expect(() => new JsonlHubStore(createDemoDataset(), filePath)).not.toThrow();
      const reopened = new JsonlHubStore(createDemoDataset(), filePath);
      expect(reopened.snapshot().facts.some((item) => item.id === "fact_before_torn_catchup")).toBe(true);
      expect(reopened.snapshot().facts.some((item) => item.id === "fact_after_torn_catchup")).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("JsonlHubStore still rejects corrupt non-final JSONL lines", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-jsonl-corrupt-middle-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      first.appendFact({
        id: "fact_before_corrupt_middle",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        entityType: "store",
        entityId: "jsonl",
        predicate: "committed",
        value: "does not mask middle corruption",
        source: "agent",
        confidence: 0.9,
        createdAt: new Date().toISOString()
      });
      appendFileSync(filePath, "{\"type\":\"fact\"\n");
      appendFileSync(filePath, `${JSON.stringify({
        type: "receipt",
        record: createReceipt({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          toolName: "hub.corrupt_middle_guard",
          riskLevel: "read",
          status: "planned",
          input: {}
        })
      })}\n`);

      expect(() => new JsonlHubStore(createDemoDataset(), filePath)).toThrow(SyntaxError);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("records retrieval receipts whenever context is compiled through the store", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const bundle = store.getContext({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "receipt retrieval audit",
      budget: "low"
    });

    expect(bundle.retrievalReceiptId).toBe(bundle.retrievalReceipt.id);
    expect(store.snapshot().retrievalReceipts.map((item) => item.id)).toContain(bundle.retrievalReceiptId);
    expect(bundle.retrievalReceipt.citationIds).toEqual(bundle.citations.map((citation) => citation.id));
  });

  it("overrides caller-supplied receipt chain fields with the immediate ledger predecessor", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const sessionId = "session_skeleton";
    const first = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId,
      toolName: "hub.receipt_chain_guard",
      riskLevel: "write",
      status: "planned",
      input: { step: "first" }
    }));
    const forged = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId,
      toolName: "hub.receipt_chain_guard",
      riskLevel: "write",
      status: "planned",
      previousReceiptHash: "forged_previous_hash",
      sequence: 4242,
      input: { step: "second" }
    }));

    expect(forged.sequence).toBe((first.sequence ?? 0) + 1);
    expect(forged.previousReceiptHash).toBe(first.receiptHash);
    expect(forged.previousReceiptHash).not.toBe("forged_previous_hash");
  });

  it("scopes receipt idempotency to the same project and session as the ledger", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const idempotencyKey = "receipt-scope-boundary";
    const first = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_scope_a",
      toolName: "hub.receipt_scope_guard",
      riskLevel: "write",
      status: "planned",
      idempotencyKey,
      input: { project: "serai", session: "a" }
    }));
    const duplicate = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_scope_a",
      toolName: "hub.receipt_scope_guard",
      riskLevel: "write",
      status: "planned",
      idempotencyKey,
      input: { project: "serai", session: "a", replay: true }
    }));
    const otherProject = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      sessionId: "session_scope_a",
      toolName: "hub.receipt_scope_guard",
      riskLevel: "write",
      status: "planned",
      idempotencyKey,
      input: { project: "avenoxos", session: "a" }
    }));
    const otherSession = store.appendReceipt(createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_scope_b",
      toolName: "hub.receipt_scope_guard",
      riskLevel: "write",
      status: "planned",
      idempotencyKey,
      input: { project: "serai", session: "b" }
    }));

    expect(duplicate.id).toBe(first.id);
    expect(otherProject.id).not.toBe(first.id);
    expect(otherSession.id).not.toBe(first.id);
    expect(store.snapshot().receipts.filter((item) => item.idempotencyKey === idempotencyKey)).toHaveLength(3);
  });

  it("compares-and-sets approval consumption reservations", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = createApprovalPlan({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "github.push_branch",
      reason: "compare-and-set consumption",
      riskLevel: "write",
      input: { branch: "main" }
    });
    store.appendApproval({ ...plan.approval, status: "approved" });

    const first = store.consumeApproval(plan.approval.id, "receipt_first");
    expect(first?.consumedReceiptId).toBe("receipt_first");
    expect(store.consumeApproval(plan.approval.id, "receipt_second")).toBeUndefined();
    expect(store.consumeApproval(plan.approval.id, "receipt_first")?.consumedReceiptId).toBe("receipt_first");
    expect(store.releaseApprovalConsumption(plan.approval.id, "receipt_second")).toBeUndefined();
    expect(store.releaseApprovalConsumption(plan.approval.id, "receipt_first")?.consumedReceiptId).toBeUndefined();
  });

  it("replays JSONL store events across store instances", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-store-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      first.recordMemory({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        namespace: "project.fact",
        subject: "JSONL spine",
        content: "Cross-process dogfood uses append-only JSONL."
      });

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const bundle = second.getContext({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex"
      });

      expect(bundle.memories.some((item) => item.subject === "JSONL spine")).toBe(true);
      expect(second.snapshot().retrievalReceipts.some((item) => item.id === bundle.retrievalReceiptId)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("folds a concurrent writer's receipts in before deduping a stale process's append (finding #17)", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-receipt-race-"));
    const filePath = join(tempDir, "events.jsonl");
    const idempotencyKey = "cross-process-receipt";
    const receiptInput = (replay: boolean) => createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      toolName: "hub.receipt_race_guard",
      riskLevel: "write",
      status: "planned",
      idempotencyKey,
      input: { replay }
    });
    try {
      // Two long-lived store instances hydrate from the same empty file, then both write the
      // same idempotency key. staleSecondProcess never saw firstProcess's append in memory.
      const firstProcess = new JsonlHubStore(createDemoDataset(), filePath);
      const staleSecondProcess = new JsonlHubStore(createDemoDataset(), filePath);

      const firstReceipt = firstProcess.appendReceipt(receiptInput(false));
      const secondReceipt = staleSecondProcess.appendReceipt(receiptInput(true));

      // catchUpFromDisk under the lock makes the stale process observe firstProcess's receipt,
      // so its idempotent append returns the existing record rather than forging a duplicate.
      expect(secondReceipt.id).toBe(firstReceipt.id);

      // And no duplicate line was persisted: exactly one receipt event carries the key on disk.
      const persistedReceiptLines = readFileSync(filePath, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as { type: string; record?: { idempotencyKey?: string } })
        .filter((event) => event.type === "receipt" && event.record?.idempotencyKey === idempotencyKey);
      expect(persistedReceiptLines).toHaveLength(1);

      // A fresh full replay agrees — one receipt for the key, no chain corruption on reload.
      const replayed = new JsonlHubStore(createDemoDataset(), filePath);
      expect(
        replayed.snapshot().receipts.filter((item) => item.idempotencyKey === idempotencyKey)
      ).toHaveLength(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("persists an idempotent receipt retry after the first journal append fails", () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-receipt-retry-")));
    const filePath = join(tempDir, "events.jsonl");
    const input = createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_skeleton",
      toolName: "hub.receipt_retry_guard",
      riskLevel: "write",
      status: "planned",
      idempotencyKey: "receipt-retry-after-append-failure",
      input: { attempt: "same-effect" }
    });

    try {
      const store = new JsonlHubStore(createEmptyDataset(), filePath);
      // A dangling symlink into a directory that does not exist fails the append the same way
      // on every POSIX host; /dev/full exists only on Linux.
      symlinkSync(join(tempDir, "missing", "events.jsonl"), filePath);

      expect(() => store.appendReceipt(input)).toThrow(/ENOENT/);

      rmSync(filePath);
      const retried = store.appendReceipt(input);
      const reopened = new JsonlHubStore(createEmptyDataset(), filePath);
      const durable = reopened.snapshot().receipts.filter(
        (receipt) => receipt.idempotencyKey === input.idempotencyKey
      );

      expect(retried.id).toBe(input.id);
      expect(durable.map((receipt) => receipt.id)).toEqual([input.id]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("deduplicates a receipt replay by identity without an idempotency key", () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-receipt-identity-")));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const store = new JsonlHubStore(createDemoDataset(), filePath);
      const receipt = createReceipt({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId: "session_skeleton",
        toolName: "hub.receipt_identity_guard",
        riskLevel: "write",
        status: "executed",
        input: { replay: true }
      });

      const first = store.appendReceipt(receipt);
      const replay = store.appendReceipt(receipt);
      const persisted = readFileSync(filePath, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as { type: string; record?: { id?: string } })
        .filter((event) => event.type === "receipt" && event.record?.id === receipt.id);

      expect(replay).toEqual(first);
      expect(persisted).toHaveLength(1);
      expect(new JsonlHubStore(createDemoDataset(), filePath).snapshot().receipts
        .filter((item) => item.id === receipt.id)).toHaveLength(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("chains a retried receipt after a peer's append, never after the receipt whose journal append failed", () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-receipt-retry-chain-")));
    const filePath = join(tempDir, "events.jsonl");
    const scope = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_retry_chain"
    };
    const ledger = (store: JsonlHubStore) => store.snapshot().receipts
      .filter((receipt) => receipt.sessionId === scope.sessionId)
      .map((receipt) => [receipt.id, receipt.sequence, receipt.previousReceiptHash, receipt.receiptHash]);

    try {
      const failing = new JsonlHubStore(createEmptyDataset(), filePath);
      const peer = new JsonlHubStore(createEmptyDataset(), filePath);
      const lost = createReceipt({
        ...scope, toolName: "hub.retry_chain_lost", riskLevel: "write", status: "planned", input: { order: 1 }
      });
      symlinkSync(join(tempDir, "missing", "events.jsonl"), filePath);
      expect(() => failing.appendReceipt(lost)).toThrow(/ENOENT/);
      expect(ledger(failing)).toEqual([]);
      rmSync(filePath);

      const peerReceipt = peer.appendReceipt(createReceipt({
        ...scope, toolName: "hub.retry_chain_peer", riskLevel: "write", status: "planned", input: { order: 2 }
      }));
      const retried = failing.appendReceipt(lost);

      expect(peerReceipt.sequence).toBe(1);
      expect(retried).toMatchObject({ id: lost.id, sequence: 2, previousReceiptHash: peerReceipt.receiptHash });
      const durable = ledger(new JsonlHubStore(createEmptyDataset(), filePath));
      expect(durable).toEqual([
        [peerReceipt.id, 1, undefined, peerReceipt.receiptHash],
        [lost.id, 2, peerReceipt.receiptHash, retried.receiptHash]
      ]);
      // The process that failed and retried holds the same chain the journal does.
      expect(ledger(failing)).toEqual(durable);
      expect(ledger(peer)).toEqual(durable.slice(0, 1));
      peer.syncFromDisk();
      expect(ledger(peer)).toEqual(durable);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("appends a different keyless receipt that reuses a held id instead of swallowing it", () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-receipt-identity-collision-")));
    const filePath = join(tempDir, "events.jsonl");
    const scope = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_identity_collision"
    };
    try {
      const store = new JsonlHubStore(createEmptyDataset(), filePath);
      const original = createReceipt({
        ...scope, toolName: "hub.receipt_identity_guard", riskLevel: "write", status: "executed", input: { amount: 1 }
      });
      const colliding = createReceipt({
        ...scope, id: original.id, toolName: "hub.receipt_identity_guard", riskLevel: "write", status: "executed",
        input: { amount: 1000 }
      });
      expect(colliding.inputHash).not.toBe(original.inputHash);

      const held = store.appendReceipt(original);
      const second = store.appendReceipt(colliding);

      // Same id, different payload: not a replay. It lands as its own chained row, so the
      // collision stays visible in the ledger instead of returning the first receipt as if
      // the second call had been recorded.
      expect(second.inputHash).toBe(colliding.inputHash);
      expect(second).toMatchObject({ sequence: 2, previousReceiptHash: held.receiptHash });

      // The caller's original and either stored row handed back are replays: no new journal line.
      expect(store.appendReceipt(original)).toEqual(held);
      expect(store.appendReceipt(held)).toEqual(held);
      expect(store.appendReceipt(second)).toEqual(second);
      const reopened = new JsonlHubStore(createEmptyDataset(), filePath).snapshot().receipts
        .filter((receipt) => receipt.id === original.id);
      expect(reopened.map((receipt) => [receipt.sequence, receipt.inputHash, receipt.receiptHash])).toEqual([
        [1, original.inputHash, held.receiptHash],
        [2, colliding.inputHash, second.receiptHash]
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("replays a journal that holds two keyless rows under one id without re-sequencing the ledger", () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-receipt-identity-history-")));
    const filePath = join(tempDir, "events.jsonl");
    const scope = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "session_identity_history"
    };
    const chained = (receipt: ReturnType<typeof createReceipt>, prior: ReturnType<typeof createReceipt>) => {
      const { receiptHash: _unchained, ...rest } = receipt;
      const row = { ...rest, previousReceiptHash: prior.receiptHash, sequence: (prior.sequence ?? 0) + 1 };
      return { ...row, receiptHash: hashReceipt(row) };
    };
    try {
      // Before keyless identity dedup existed, re-appending a keyless receipt journaled a second
      // row under the same id. Those rows are committed history: every later receipt in the
      // ledger chains through them, so replay must keep them or the recorded hashes stop matching.
      const first = new JsonlHubStore(createEmptyDataset(), filePath).appendReceipt(createReceipt({
        ...scope, toolName: "hub.receipt_history", riskLevel: "write", status: "executed", input: { step: 1 }
      }));
      const duplicate = chained(first, first);
      const later = chained(createReceipt({
        ...scope, toolName: "hub.receipt_history", riskLevel: "write", status: "executed", input: { step: 2 }
      }), duplicate);
      appendFileSync(filePath, [duplicate, later]
        .map((record) => `${JSON.stringify({ type: "receipt", record })}\n`).join(""));

      const replayed = new JsonlHubStore(createEmptyDataset(), filePath).snapshot().receipts
        .filter((receipt) => receipt.sessionId === scope.sessionId);
      expect(replayed.map((receipt) => [receipt.id, receipt.sequence, receipt.receiptHash])).toEqual([
        [first.id, 1, first.receiptHash],
        [first.id, 2, duplicate.receiptHash],
        [later.id, 3, later.receiptHash]
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("persists hook events through the store instead of mutating the dataset side channel", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-hook-store-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const evaluation = evaluateHookEvent(first.snapshot(), {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_skeleton",
        eventName: "PreToolUse",
        toolName: "hub.get_context"
      });
      if (evaluation.receipt) evaluation.receipt = first.appendReceipt(evaluation.receipt);
      if (evaluation.policyDecisionEvent) evaluation.policyDecisionEvent = first.appendPolicyDecisionEvent(evaluation.policyDecisionEvent);
      first.appendHookEvent(evaluation.event);

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const replayed = second.snapshot().hookEvents.find((item) => item.id === evaluation.event.id);
      const policyEvent = second.snapshot().policyDecisionEvents.find((item) => item.id === evaluation.policyDecisionEvent?.id);

      expect(replayed).toMatchObject({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        eventName: "PreToolUse",
        decision: "allow",
        metadata: {
          policyDecisionEventId: evaluation.policyDecisionEvent?.id
        }
      });
      expect(policyEvent).toMatchObject({
        decision: "allow",
        resourceKind: "Tool",
        resourceId: "hub.get_context",
        actionFamily: "execute"
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("persists hook-created context skill views across JSONL store instances", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-hook-usage-store-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const before = first.snapshot().skillUsage.find((item) => item.skillId === "skill_serai_skill_forge")?.viewCount ?? 0;
      const evaluation = evaluateHookEvent(first.snapshot(), {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_skeleton",
        eventName: "SessionStart",
        task: "persist context usage"
      });
      if (evaluation.contextArtifacts ?? evaluation.context) {
        persistContextArtifacts(first, (evaluation.contextArtifacts ?? evaluation.context)!);
      }
      if (evaluation.receipt) evaluation.receipt = first.appendReceipt(evaluation.receipt);
      first.appendHookEvent(evaluation.event);

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const after = second.snapshot().skillUsage.find((item) => item.skillId === "skill_serai_skill_forge")?.viewCount ?? 0;
      expect(after).toBeGreaterThan(before);
      expect(second.snapshot().retrievalReceipts.some((item) => item.id === evaluation.contextArtifacts?.retrievalReceipt.id)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("anchors duplicate approval-request receipts to the existing approval", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "github.push_branch",
      reason: "same approval request",
      riskLevel: "write" as const,
      input: { repo: "avenox/serai", branch: "main" }
    };

    const first = store.requestApproval(input);
    const second = store.requestApproval(input);

    expect(second.approval.id).toBe(first.approval.id);
    expect(first.receipt.approvalId).toBe(first.approval.id);
    expect(second.receipt.approvalId).toBe(first.approval.id);
    expect(store.snapshot().approvals.filter((item) => item.requestHash === first.approval.requestHash)).toHaveLength(1);
    expect(store.snapshot().receipts.filter((item) => item.requestHash === first.approval.requestHash)).toHaveLength(2);
  });

  it("keeps conflicting approval idempotency replays attached to their original receipt", () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-approval-idempotency-")));
    const stores = [
      new InMemoryHubStore(createDemoDataset()),
      new JsonlHubStore(createDemoDataset(), join(tempDir, "events.jsonl")),
      new SqliteHubStore(createDemoDataset(), join(tempDir, "store.sqlite"))
    ];
    try {
      for (const store of stores) {
        const first = store.requestApproval({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          sessionId: "session_conflicting_replay",
          toolName: "github.push_branch",
          reason: "ship the reviewed commit",
          riskLevel: "write",
          input: { repo: "avenox/serai", branch: "main" },
          idempotencyKey: "approval-conflict"
        });
        const before = {
          approvals: store.snapshot().approvals.length,
          receipts: store.snapshot().receipts.length
        };

        // Same tool, risk and input under the same key: the original pair, even though the
        // human-readable reason drifted (which changes requestHash).
        const replay = store.requestApproval({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          sessionId: "session_conflicting_replay",
          toolName: "github.push_branch",
          reason: "ship a different commit",
          riskLevel: "write",
          input: { repo: "avenox/serai", branch: "main" },
          idempotencyKey: "approval-conflict"
        });

        expect(replay).toEqual(first);
        expect(replay.approval.requestReceiptId).toBe(replay.receipt.id);
        expect(replay.receipt.approvalId).toBe(replay.approval.id);

        // A different input under the same key is not a replay: answering it with the original
        // approval would present a decision about `main` as the decision about `release`.
        expect(() => store.requestApproval({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          sessionId: "session_conflicting_replay",
          toolName: "github.push_branch",
          reason: "ship a different commit",
          riskLevel: "write",
          input: { repo: "avenox/serai", branch: "release" },
          idempotencyKey: "approval-conflict"
        })).toThrow(/^Approval idempotency key "approval-conflict" is already held by receipt \S+ for a different tool, risk or input \(approval \S+\); retry with a fresh idempotency key\.$/);
        expect({
          approvals: store.snapshot().approvals.length,
          receipts: store.snapshot().receipts.length
        }).toEqual(before);
      }
    } finally {
      for (const store of stores) if (store instanceof SqliteHubStore) store.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("decides an approval with a decision receipt and run event", async () => {
    const store = new InMemoryHubStore(demoDatasetWithLiveApproval());
    const result = store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: "approval_github_push",
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "Build passed.",
      ownerOverride: true
    });

    expect(result.approval).toMatchObject({
      status: "approved",
      decisionReason: "Build passed.",
      decisionReceiptId: result.receipt.id
    });
    // Solo owner deciding its own agent's request is a self-approval recorded via owner override.
    expect(result.receipt.metadata).toMatchObject({
      selfApprovalOverride: true,
      requesterUserId: "user_avenox"
    });
    expect(result.receipt).toMatchObject({
      toolName: "hub_decide_approval",
      approvalId: "approval_github_push",
      status: "executed"
    });
    expect(store.snapshot().runEvents.some((event) =>
      event.eventType === "ApprovalDecided" &&
      event.approvalId === "approval_github_push" &&
      event.receiptId === result.receipt.id
    )).toBe(true);
  });

  it.each(["approve", "deny", "APPROVED", "yes", ""])(
    "refuses the out-of-vocabulary decision %j at the store boundary (no poison status, no receipt)",
    (decision) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const receiptsBefore = store.snapshot().receipts.length;

      expect(() =>
        store.decideApproval({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          approvalId: "approval_github_push",
          decision: decision as "approved",
          decidedBy: "user_avenox",
          ownerOverride: true
        })
      ).toThrow(/Approval decision must be "approved" or "rejected"/);

      expect(store.snapshot().approvals.find((item) => item.id === "approval_github_push")?.status).toBe("pending");
      expect(store.snapshot().receipts.length).toBe(receiptsBefore);
    }
  );

  it("blocks a self-approval (decider owns the requesting actor) without an owner override", async () => {
    const store = new InMemoryHubStore(demoDatasetWithLiveApproval());
    // approval_github_push was requested by agent_codex, owned by user_avenox. Deciding it as a
    // user_avenox-owned actor is a self-approval and must be refused by default.
    expect(() =>
      store.decideApproval({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        approvalId: "approval_github_push",
        decision: "approved",
        decidedBy: "user_avenox"
      })
    ).toThrow(/Separation of duties/);
    expect(store.snapshot().approvals.find((item) => item.id === "approval_github_push")?.status).toBe("pending");
  });

  it("allows a distinct owner/admin seat to decide without any override", async () => {
    const dataset = demoDatasetWithLiveApproval();
    dataset.members.push({
      id: "member_admin2",
      workspaceId: "ws_demo",
      userId: "user_admin2",
      role: "admin",
      status: "active",
      invitedBy: "user_avenox",
      createdAt: "2026-05-17T12:00:00.000Z"
    });
    dataset.actors.push({
      id: "agent_admin2",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_admin2",
      surface: "cli",
      label: "Admin Seat",
      runtimeFamily: "generic-agent",
      connectionMode: "cli",
      capabilities: ["context-read", "tool-routing", "receipt-write"],
      displayName: "Admin Seat"
    });
    const store = new InMemoryHubStore(dataset);
    const result = store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_admin2",
      approvalId: "approval_github_push",
      decision: "approved",
      decidedBy: "user_admin2"
    });
    expect(result.approval.status).toBe("approved");
    // A genuine separation of duties: requester and decider are different users, no override needed.
    expect(result.receipt.metadata).toMatchObject({
      selfApprovalOverride: false,
      requesterUserId: "user_avenox"
    });
  });

  it("fails closed when the requesting actor cannot be resolved, unless overridden", async () => {
    const dataset = demoDatasetWithLiveApproval();
    // Orphan approval_github_push's requester (agent_codex) — e.g. deleted/cross-workspace after a
    // re-home. The decision can no longer be proven independent, so it must fail closed.
    dataset.actors = dataset.actors.filter((item) => item.id !== "agent_codex");
    const store = new InMemoryHubStore(dataset);
    expect(() =>
      store.decideApproval({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code", // a still-present owner seat satisfies the decider gate
        approvalId: "approval_github_push",
        decision: "approved",
        decidedBy: "user_avenox"
      })
    ).toThrow(/Separation of duties/);
    expect(store.snapshot().approvals.find((item) => item.id === "approval_github_push")?.status).toBe("pending");

    // An explicit owner override still works and is receipted as an override.
    const result = store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      approvalId: "approval_github_push",
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    expect(result.approval.status).toBe("approved");
    expect(result.receipt.metadata).toMatchObject({ selfApprovalOverride: true });
  });

  it("rejects approval decisions from actors without owner/admin authority", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().actors.push({
      id: "agent_editor",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_ayse",
      surface: "cli",
      label: "Editor Agent",
      runtimeFamily: "generic-agent",
      connectionMode: "cli",
      capabilities: ["context-read", "tool-routing", "receipt-write"],
      displayName: "Editor Agent"
    });

    for (const actorId of ["agent_missing", "agent_readonly", "agent_editor"]) {
      expect(() => store.decideApproval({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId,
        approvalId: "approval_github_push",
        decision: "approved",
        decidedBy: "user_avenox"
      })).toThrow(/owner or admin actor/);
    }
    expect(store.snapshot().approvals.find((item) => item.id === "approval_github_push")?.status).toBe("pending");
  });

  it("rejects spoofed approval decision principals", async () => {
    const store = new InMemoryHubStore(createDemoDataset());

    expect(() => store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: "approval_github_push",
      decision: "approved",
      decidedBy: "user_spoofed"
    })).toThrow(/decidedBy must match/);
    expect(store.snapshot().approvals.find((item) => item.id === "approval_github_push")?.status).toBe("pending");
  });

  it("rejects decisions from the wrong project scope", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // agent_codex is pinned to proj_serai, so a sibling-project decision is refused at the
    // current-principal scope check, before the approval lookup can reveal whether the id exists.
    const decideFromSibling = (approvalId: string) => () => store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      approvalId,
      decision: "approved",
      decidedBy: "user_avenox"
    });
    expect(decideFromSibling("approval_github_push")).toThrow("Approval decision principal does not belong to the current scope.");
    expect(decideFromSibling("approval_absent")).toThrow("Approval decision principal does not belong to the current scope.");
    expect(store.snapshot().approvals.find((item) => item.id === "approval_github_push")?.status).toBe("pending");
  });

  it("rejects repeated approval decisions with the exact status error", async () => {
    const store = new InMemoryHubStore(demoDatasetWithLiveApproval());
    store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: "approval_github_push",
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    expect(() => store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: "approval_github_push",
      decision: "rejected",
      decidedBy: "user_avenox"
    })).toThrow("Approval approval_github_push is already approved.");
  });

  it("replays JSONL approval decisions across store instances", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-approval-store-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const result = first.decideApproval({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        approvalId: "approval_github_push",
        decision: "rejected",
        decidedBy: "user_avenox",
        reason: "Not today.",
        ownerOverride: true
      });

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const approval = second.snapshot().approvals.find((item) => item.id === "approval_github_push");
      expect(approval?.status).toBe("rejected");
      expect(approval?.decisionReason).toBe("Not today.");
      expect(approval?.decisionReceiptId).toBe(result.receipt.id);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("persists Soul profile and evolution writes into later context reads", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.createSoulProfile({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Store Soul",
      summary: "A store-backed active profile.",
      body: "Use the persisted Soul record.",
      status: "active"
    });
    const event = store.recordSoulEvolutionEvent({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      profileId: created.profile.id,
      eventType: "human-note",
      summary: "Soul writes must be replayable."
    });

    const bundle = store.getContext({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      limit: 20
    });

    expect(bundle.soul.profile?.id).toBe(created.profile.id);
    expect(bundle.soul.recentEvents.map((item) => item.id)).toContain(event.event.id);
    expect(bundle.receipts.map((item) => item.id)).toEqual(
      expect.arrayContaining([created.receipt.id, event.receipt.id])
    );
  });

  it("replays JSONL Soul writes across store instances", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-soul-store-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      const created = first.createSoulProfile({
        dataset: first.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        name: "JSONL Soul",
        summary: "A replayed active profile.",
        body: "Replay this profile into the next process.",
        status: "active"
      });
      first.recordSoulEvolutionEvent({
        dataset: first.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        profileId: created.profile.id,
        eventType: "agent-reflection",
        summary: "JSONL replay keeps Soul events."
      });

      const second = new JsonlHubStore(createDemoDataset(), filePath);
      const bundle = second.getContext({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        limit: 20
      });

      expect(bundle.soul.profile?.name).toBe("JSONL Soul");
      expect(bundle.soul.recentEvents.some((item) => item.summary === "JSONL replay keeps Soul events.")).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks gated invocation without approval, then consumes an approved input-bound approval once", async () => {
    const dataset = createDemoDataset();
    const contextTool = dataset.tools.find((item) => item.id === "tool_context");
    if (!contextTool) throw new Error("Missing context tool fixture");
    contextTool.riskLevel = "write";
    contextTool.requiresApproval = true;
    const store = new InMemoryHubStore(dataset);
    const toolInput = { task: "approved context compile" };
    const blocked = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.get_context",
      toolInput
    });
    expect(blocked.decision).toBe("needs_approval");

    const plan = createApprovalPlan({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub.get_context",
      reason: "compile approved context",
      riskLevel: "write",
      input: toolInput
    });
    plan.approval.status = "approved";
    store.appendApproval(plan.approval);

    const executed = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.get_context",
      toolInput,
      approvalId: plan.approval.id
    });
    expect(executed.decision).toBe("executed");
    expect(store.snapshot().approvals.find((item) => item.id === plan.approval.id)?.consumedReceiptId).toBe(executed.receipt.id);

    const replay = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.get_context",
      toolInput,
      approvalId: plan.approval.id
    });
    expect(replay.decision).toBe("needs_approval");
    expect(replay.reason).toMatch(/consumed/);
  });

  it("persists native hub.get_context context artifacts through the tool router", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().skillUsage.find((item) => item.skillId === "skill_serai_skill_forge")?.viewCount ?? 0;
    const result = await invokeToolThroughHub({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "hub.get_context",
      toolInput: {
        task: "route context through hub",
        taskHint: "ADR-0013",
        eventName: "UserPromptSubmit",
        budget: { tier: "custom", maxItems: 2, maxTokens: 500 },
        forceRefresh: true
      }
    });

    expect(result.decision).toBe("executed");
    const after = store.snapshot().skillUsage.find((item) => item.skillId === "skill_serai_skill_forge")?.viewCount ?? 0;
    expect(after).toBeGreaterThan(before);
    const output = result.output as { retrievalReceiptId?: string } | undefined;
    expect(output?.retrievalReceiptId).toBeDefined();
    expect(store.snapshot().retrievalReceipts.some((item) => item.id === output?.retrievalReceiptId)).toBe(true);
    const bundle = result.output as { retrieval?: { budget?: { maxItems?: number }; cacheStatus?: string }; retrievalReceipt?: { query?: string; eventName?: string } };
    expect(bundle.retrieval?.budget?.maxItems).toBe(2);
    expect(bundle.retrieval?.cacheStatus).toBe("bypass");
    expect(bundle.retrievalReceipt?.query).toBe("ADR-0013");
    expect(bundle.retrievalReceipt?.eventName).toBe("UserPromptSubmit");
  });

  it("opens and loads handoffs with receipt-backed state", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const opened = openAgentHandoff({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      sourceActorId: "agent_codex",
      targetSurface: "claude-code",
      task: "continue store hardening",
      summary: "Carry approval-consumption context forward.",
      fileRefs: ["packages/core/src/store.ts"]
    });
    store.appendHandoff(opened.handoff);
    store.appendRetrievalReceipt(opened.retrievalReceipt);
    store.appendReceipt(opened.receipt);

    const loaded = loadAgentHandoff({
      dataset: store.snapshot(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_claude_code",
      surface: "claude-code",
      handoffId: opened.handoff.id
    });
    store.appendReceipt(loaded.receipt);
    store.markHandoffLoaded(opened.handoff.id, "agent_claude_code");

    expect(loaded.handoff?.handoffHash).toBe(opened.handoff.handoffHash);
    const stored = store.snapshot().handoffs[0];
    expect(stored).toBeDefined();
    expect(stored?.status).toBe("loaded");
    expect(stored?.loadedByActorId).toBe("agent_claude_code");
    expect(stored?.metadata?.retrievalReceiptId).toBe(opened.retrievalReceipt.id);
    expect(store.snapshot().retrievalReceipts.some((item) => item.id === opened.retrievalReceipt.id)).toBe(true);
  });

  describe("handoff load enforcement (T1-6)", () => {
    function openTargetedHandoff(store: InMemoryHubStore) {
      const opened = openAgentHandoff({
        dataset: store.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        sourceActorId: "agent_codex",
        targetActorId: "agent_claude_code",
        targetSurface: "claude-code",
        task: "recipient-bound handoff"
      });
      store.appendHandoff(opened.handoff);
      return opened;
    }

    it("blocks a same-workspace actor who is not the addressed recipient", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const opened = openTargetedHandoff(store);

      const stolen = loadAgentHandoff({
        dataset: store.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "claude-code",
        handoffId: opened.handoff.id
      });

      expect(stolen.blocked).toBe(true);
      expect(stolen.handoff).toBeUndefined();
      expect(stolen.reason).toBe(`Unknown handoff: ${opened.handoff.id}`);
      expect(stolen.reason).not.toMatch(/addressed/i);
      expect(stolen.receipt.status).toBe("blocked");
    });

    // What a refused caller can observe, without the per-receipt nonce and the fields derived from it.
    function observableRefusal(result: ReturnType<typeof loadAgentHandoff>) {
      const { id, requestHash, receiptHash, startedAt, ...receipt } = result.receipt;
      expect(id).toEqual(expect.any(String));
      expect(requestHash).toEqual(expect.any(String));
      expect(receiptHash).toEqual(expect.any(String));
      expect(startedAt).toEqual(expect.any(String));
      return { ...result, receipt };
    }

    it.each([
      ["an open handoff", (_store: InMemoryHubStore, _id: string) => undefined, "claude-code" as const],
      ["an open handoff asked for on a surface it is not addressed to", () => undefined, "codex" as const],
      ["a handoff the addressee already loaded", (store: InMemoryHubStore, id: string) => { store.markHandoffLoaded(id, "agent_claude_code"); }, "claude-code" as const]
    ])("answers a non-addressee asking for %s exactly like an id that does not exist", (_label, prepare, surface) => {
      const store = new InMemoryHubStore(createDemoDataset());
      const opened = openTargetedHandoff(store);
      prepare(store, opened.handoff.id);
      const dataset = store.snapshot();
      const base = { dataset, workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", sessionId: "session-probe", surface };
      const absentDataset = { ...dataset, handoffs: dataset.handoffs.filter((handoff) => handoff.id !== opened.handoff.id) };

      const present = loadAgentHandoff({ ...base, handoffId: opened.handoff.id });
      const absent = loadAgentHandoff({ ...base, dataset: absentDataset, handoffId: opened.handoff.id });

      expect(dataset.handoffs.some((handoff) => handoff.id === opened.handoff.id)).toBe(true);
      expect(absentDataset.handoffs.some((handoff) => handoff.id === opened.handoff.id)).toBe(false);
      expect(present.reason).toBe(`Unknown handoff: ${opened.handoff.id}`);
      expect(observableRefusal(present)).toEqual(observableRefusal(absent));
      expect(present.receipt.inputHash).toBe(absent.receipt.inputHash);
      expect(present.receipt.outputHash).toBeUndefined();
      expect(JSON.stringify(present)).not.toContain("recipient-bound handoff");
      expect(JSON.stringify(present)).not.toContain("agent_claude_code");
    });

    it("still names the surface for a handoff that has no addressee", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const opened = openAgentHandoff({
        dataset: store.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        sourceActorId: "agent_codex",
        targetSurface: "claude-code",
        task: "surface-only handoff"
      });
      store.appendHandoff(opened.handoff);

      const wrongSurface = loadAgentHandoff({
        dataset: store.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_hermes",
        surface: "codex",
        handoffId: opened.handoff.id
      });

      expect(opened.handoff.targetActorId).toBeUndefined();
      expect(wrongSurface.blocked).toBe(true);
      expect(wrongSurface.handoff).toBeUndefined();
      expect(wrongSurface.reason).toBe("Handoff is not addressed to this surface.");
    });

    it("blocks the right actor on the wrong surface", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const opened = openTargetedHandoff(store);

      const wrongSurface = loadAgentHandoff({
        dataset: store.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        surface: "codex",
        handoffId: opened.handoff.id
      });

      expect(wrongSurface.blocked).toBe(true);
      expect(wrongSurface.handoff).toBeUndefined();
      expect(wrongSurface.reason).toMatch(/not addressed to this surface/i);
    });

    it("does not reveal an expired targeted handoff to a non-recipient", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const opened = openTargetedHandoff(store);
      opened.handoff.expiresAt = new Date(Date.now() - 60_000).toISOString();

      const stolen = loadAgentHandoff({
        dataset: store.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "claude-code",
        handoffId: opened.handoff.id
      });
      const target = loadAgentHandoff({
        dataset: store.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        surface: "claude-code",
        handoffId: opened.handoff.id
      });

      expect(stolen.blocked).toBe(true);
      expect(stolen.handoff).toBeUndefined();
      expect(stolen.reason).toBe(`Unknown handoff: ${opened.handoff.id}`);
      expect(stolen.reason).not.toMatch(/expired|addressed/i);
      expect(stolen.receipt.outputHash).toBeUndefined();
      expect(target.blocked).toBe(true);
      expect(target.reason).toMatch(/expired/i);
      expect(target.handoff?.status).toBe("expired");
      expect(store.snapshot().handoffs.find((handoff) => handoff.id === opened.handoff.id)?.status).toBe("open");
    });

    it("blocks re-loading a handoff that already transitioned out of open", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const opened = openTargetedHandoff(store);

      const first = loadAgentHandoff({
        dataset: store.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        surface: "claude-code",
        handoffId: opened.handoff.id
      });
      expect(first.blocked).toBeUndefined();
      store.markHandoffLoaded(opened.handoff.id, "agent_claude_code");

      const second = loadAgentHandoff({
        dataset: store.snapshot(),
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        surface: "claude-code",
        handoffId: opened.handoff.id
      });
      expect(second.blocked).toBe(true);
      expect(second.handoff).toBeUndefined();
      expect(second.reason).toMatch(/not open \(status: loaded\)/i);
    });
  });
});

describe("createEmptyDataset (dogfood-recon R3 — fail-closed seed)", () => {
  it("declares every collection present and empty", () => {
    const empty = createEmptyDataset();
    const values = Object.values(empty);
    expect(values.length).toBeGreaterThan(0);
    for (const [key, value] of Object.entries(empty)) {
      expect(Array.isArray(value), `${key} should be an array`).toBe(true);
      expect((value as unknown[]).length, `${key} should be empty`).toBe(0);
    }
  });

  it("carries the exact same collection key set as the demo dataset", () => {
    // Resilient guard: if a collection is added to HubDataset, createDemoDataset
    // and createEmptyDataset must both gain it, or the runtime fail-closed seed
    // silently drops a collection. Compare key sets rather than pinning a count.
    const emptyKeys = Object.keys(createEmptyDataset()).sort();
    const demoKeys = Object.keys(createDemoDataset()).sort();
    expect(emptyKeys).toEqual(demoKeys);
  });

  it("produces a functional but empty in-memory store (no demo gravity)", () => {
    const store = new InMemoryHubStore(createEmptyDataset());
    const snapshot = store.snapshot();
    expect(snapshot.workspaces).toHaveLength(0);
    expect(snapshot.actors).toHaveLength(0);
    expect(snapshot.receipts).toHaveLength(0);

    // Collections still exist, so append paths that read them do not throw.
    const receipt = createReceipt({
      workspaceId: "ws_real",
      projectId: "proj_real",
      actorId: "agent_real",
      toolName: "demo.noop",
      riskLevel: "read",
      status: "planned",
      input: { step: "first write into an empty store" }
    });
    const appended = store.appendReceipt(receipt);
    expect(appended.sequence).toBe(1);
    expect(appended.previousReceiptHash).toBeUndefined();
    expect(store.snapshot().receipts).toHaveLength(1);
  });
});

describe("Skill store round-trips", () => {
  it("does not poison a stale JSONL writer when a guarded skill write loses its race", () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-skill-guard-race-")));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const stale = new JsonlHubStore(createDemoDataset(), filePath);
      const peer = new JsonlHubStore(createDemoDataset(), filePath);
      const shared = {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        name: "Guarded write race",
        description: "Exercises the durable guarded-write path.",
        triggerReason: "Regression coverage for JSONL catch-up."
      };
      const winner = createSkillCandidate(shared);
      peer.appendSkillCandidate(winner);
      const beforeRejectedWrite = readFileSync(filePath, "utf8").length;

      const loser = createSkillCandidate(shared);
      expect(loser.id).not.toBe(winner.id);
      expect(() => stale.appendSkillCandidate(loser)).toThrow(/canonical-key collision/i);
      expect(readFileSync(filePath, "utf8").length).toBe(beforeRejectedWrite);

      const unrelated = createSkillCandidate({
        ...shared,
        name: "Independent guarded write",
        description: "Must still commit after the rejected race."
      });
      stale.appendSkillCandidate(unrelated);

      const reopened = new JsonlHubStore(createDemoDataset(), filePath);
      const persistedIds = new Set(reopened.snapshot().skills.map((skill) => skill.id));
      expect(persistedIds.has(winner.id)).toBe(true);
      expect(persistedIds.has(loser.id)).toBe(false);
      expect(persistedIds.has(unrelated.id)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("JsonlHubStore preserves skill embeddingMetadata after reload", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-skill-jsonl-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const skill = createSkillCandidate({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        name: "Embedded Skill",
        description: "Carries embedding metadata.",
        triggerReason: "Embedding regression.",
        embedding: [0.1, 0.2, 0.3],
        embeddingMetadata: {
          provider: "deterministic-test",
          model: "test-embedding",
          inputVersion: "skill-forge-v1",
          dims: 3
        }
      });
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      first.appendSkillCandidate(skill);
      const second = new JsonlHubStore(createDemoDataset(), filePath);
      expect(second.snapshot().skills.find((item) => item.id === skill.id)?.embeddingMetadata).toEqual(skill.embeddingMetadata);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("JsonlHubStore preserves skill usage outcomes after reload", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-skill-usage-jsonl-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const record: SkillUsageRecord = {
        id: "usage_jsonl_outcomes",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        skillId: "skill_jsonl_outcomes",
        name: "jsonl-outcomes",
        origin: "agent",
        lifecycleState: "active",
        agentCreated: true,
        pinned: false,
        viewCount: 0,
        useCount: 1,
        patchCount: 0,
        outcomes: { helped: 2, neutral: 1, misled: 0, stale: 1 },
        lastOutcomeAt: "2026-06-11T02:00:00.000Z",
        createdAt: "2026-06-11T01:00:00.000Z",
        updatedAt: "2026-06-11T02:00:00.000Z"
      };
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      first.appendSkillUsage(record);
      const second = new JsonlHubStore(createDemoDataset(), filePath);
      expect(second.snapshot().skillUsage.find((item) => item.id === record.id)?.outcomes).toEqual(record.outcomes);
      expect(second.snapshot().skillUsage.find((item) => item.id === record.id)?.lastOutcomeAt).toBe(record.lastOutcomeAt);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves v2 skill outcome events and health snapshots across in-memory and JSONL stores when the Supabase flag is unset", () => {
    const previous = process.env.SERAI_SCHEMA_V2_WRITES;
    delete process.env.SERAI_SCHEMA_V2_WRITES;
    const outcomeEvent: SkillOutcomeEvent = {
      id: "skill_outcome_event_store_parity",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      skillId: "skill_jsonl_outcomes",
      outcome: "helped",
      recordedAt: "2026-07-02T10:00:00.000Z",
      sessionId: "session_store_parity",
      runId: "run_store_parity",
      receiptId: "receipt_store_parity",
      inferred: false,
      note: "store parity",
      createdAt: "2026-07-02T10:00:00.000Z"
    };
    const snapshot: HealthScoreSnapshot = {
      id: "health_snapshot_store_parity",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      axes: {
        skills: { score: null, status: "insufficient-data" },
        retrieval: { score: 0.75, status: "scored" }
      },
      missingSignals: [{ axis: "skills", signal: "skill outcomes" }],
      computedAt: "2026-07-02T11:00:00.000Z",
      scoreVersion: "hub-health-v1",
      createdAt: "2026-07-02T11:00:00.000Z"
    };

    try {
      const inMemory = new InMemoryHubStore(createDemoDataset());
      expect(inMemory.appendSkillOutcomeEvent(outcomeEvent)).toEqual(outcomeEvent);
      expect(inMemory.appendHealthScoreSnapshot(snapshot)).toEqual(snapshot);
      expect(inMemory.appendSkillOutcomeEvent({ ...outcomeEvent })).toEqual(outcomeEvent);
      expect(inMemory.appendHealthScoreSnapshot({ ...snapshot })).toEqual(snapshot);
      expect(() => inMemory.appendSkillOutcomeEvent({ ...outcomeEvent, outcome: "misled" })).toThrow(/skill outcome event .*cannot be mutated/i);
      expect(() => inMemory.appendHealthScoreSnapshot({ ...snapshot, scoreVersion: "tampered" })).toThrow(/health score snapshot .*cannot be mutated/i);

      const tempDir = mkdtempSync(join(tmpdir(), "serai-v2-history-jsonl-"));
      const filePath = join(tempDir, "events.jsonl");
      try {
        const first = new JsonlHubStore(createDemoDataset(), filePath);
        first.appendSkillOutcomeEvent(outcomeEvent);
        first.appendHealthScoreSnapshot(snapshot);

        const second = new JsonlHubStore(createDemoDataset(), filePath);
        expect(second.snapshot().skillOutcomeEvents.find((item) => item.id === outcomeEvent.id)).toEqual(outcomeEvent);
        expect(second.listHealthScoreSnapshots({ workspaceId: "ws_demo", projectId: "proj_serai", limit: 1 })).toEqual([snapshot]);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    } finally {
      if (previous === undefined) {
        delete process.env.SERAI_SCHEMA_V2_WRITES;
      } else {
        process.env.SERAI_SCHEMA_V2_WRITES = previous;
      }
    }
  });

  it("upserts skill sync state by workspace surface root and slug", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const first: SkillSyncState = {
      id: "sync_one",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      surface: "codex",
      rootPath: "/tmp/skills",
      slug: "demo-skill",
      contentSha: "sha-old",
      lastSyncedAt: "2026-06-11T01:00:00.000Z",
      status: "local-new",
      createdAt: "2026-06-11T01:00:00.000Z",
      updatedAt: "2026-06-11T01:00:00.000Z"
    };
    const second = { ...first, id: "sync_two", contentSha: "sha-new", status: "synced" as const, updatedAt: "2026-06-11T02:00:00.000Z" };
    store.upsertSkillSyncState(first);
    store.upsertSkillSyncState(second);
    const rows = store.listSkillSyncStates({ workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "sync_two", contentSha: "sha-new", status: "synced" });
  });

  it("lists skill sync states with workspace and project scoping", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const base: SkillSyncState = {
      id: "sync_project",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      surface: "codex",
      rootPath: "/tmp/project",
      slug: "project-skill",
      contentSha: "sha-project",
      lastSyncedAt: "2026-06-11T01:00:00.000Z",
      status: "synced",
      createdAt: "2026-06-11T01:00:00.000Z",
      updatedAt: "2026-06-11T01:00:00.000Z"
    };
    store.upsertSkillSyncState(base);
    store.upsertSkillSyncState({
      ...base,
      id: "sync_global",
      projectId: undefined,
      scope: "global",
      rootPath: "/tmp/global",
      slug: "global-skill"
    });
    expect(store.listSkillSyncStates({ workspaceId: "ws_demo", projectId: "proj_serai" }).map((item) => item.slug)).toEqual([
      "project-skill",
      "global-skill"
    ]);
    expect(store.listSkillSyncStates({ workspaceId: "ws_demo" }).map((item) => item.slug)).toEqual(["global-skill"]);
    expect(store.listSkillSyncStates({ workspaceId: "ws_demo", projectId: "proj_other" }).map((item) => item.slug)).toEqual(["global-skill"]);
  });

  it("JsonlHubStore preserves skill sync state after reload", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-skill-sync-jsonl-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const state: SkillSyncState = {
        id: "sync_jsonl",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        surface: "codex",
        rootPath: "/tmp/jsonl",
        slug: "jsonl-skill",
        contentSha: "sha-jsonl",
        hubSkillId: "skill_serai_skill_forge",
        hubRevision: 4,
        lastSyncedAt: "2026-06-11T01:00:00.000Z",
        status: "queued",
        createdAt: "2026-06-11T01:00:00.000Z",
        updatedAt: "2026-06-11T01:00:00.000Z"
      };
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      first.upsertSkillSyncState(state);
      const second = new JsonlHubStore(createDemoDataset(), filePath);
      expect(second.listSkillSyncStates({ workspaceId: "ws_demo", projectId: "proj_serai" }).find((item) => item.id === state.id)).toEqual(state);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("createRuntimeStore seed is optional (dogfood-recon R3)", () => {
  // The in-memory branch is only selected when neither Supabase service-role env
  // nor SERAI_STORE_PATH is configured. Guard so the assertion is meaningful.
  const inMemorySelectable = !hasSupabaseRuntimeEnv() && !process.env.SERAI_STORE_PATH;
  const maybe = inMemorySelectable ? it : it.skip;

  maybe("defaults to an empty dataset when no seed is supplied", () => {
    const store = createRuntimeStore();
    expect(store.snapshot().workspaces).toHaveLength(0);
    expect(store.snapshot().receipts).toHaveLength(0);
  });

  maybe("still seeds when a dataset is passed explicitly", () => {
    const store = createRuntimeStore(createDemoDataset());
    expect(store.snapshot().workspaces.length).toBeGreaterThan(0);
  });
});

describe("store barrel encapsulation (god-file split guard)", () => {
  // store.ts was split into store/{contract,internal,in-memory,jsonl,runtime}.ts behind a shim.
  // The two big classes (InMemoryHubStore, JsonlHubStore) moved whole; internal.ts holds the 3
  // shared privates (cloneDataset/receiptLedgerKey/recomputeReceiptHash) and is NOT barrelled,
  // and the jsonl-only helpers stay module-private. This guard fails if a public symbol is dropped
  // or a private helper leaks through the barrel.
  const publicValueExports = [
    "InMemoryHubStore", "JsonlHubStore", "createEmptyDataset", "createRuntimeStore",
    "resolveApprovalDecisionPrincipal"
  ];
  const mustStayPrivate = [
    "cloneDataset", "receiptLedgerKey", "recomputeReceiptHash", // internal.ts
    "sleepSync", "hasNodeErrorCode", "jsonlLockSleep"           // jsonl.ts module-private
  ];

  it.each(publicValueExports)("re-exports the public value symbol %s", (name) => {
    expect((storeBarrel as Record<string, unknown>)[name]).toBeDefined();
  });

  it.each(mustStayPrivate)("does not leak the private helper %s onto the barrel", (name) => {
    expect(Object.prototype.hasOwnProperty.call(storeBarrel, name)).toBe(false);
  });
});

describe("session intent state binding (M4)", () => {
  const base = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
  const SESSION = "session_skeleton";
  const AT = "2026-05-20T12:00:00.000Z";

  it("writes, surfaces, and clears sessions.state.intent through the store contract", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { session, receipt } = store.setSessionIntentState({
      ...base, sessionId: SESSION, intent: storedSessionIntentFromValue("security review", AT)
    });
    expect(session.state.intent).toMatchObject({ text: "security review", tokens: ["security", "review"] });
    expect(receipt.toolName).toBe("hub_set_session_intent");
    expect((store.snapshot().sessions.find((s) => s.id === SESSION)?.state.intent as { text?: string })?.text).toBe("security review");

    store.setSessionIntentState({ ...base, sessionId: SESSION, intent: null });
    expect(store.snapshot().sessions.find((s) => s.id === SESSION)?.state.intent).toBeUndefined();
  });

  it("never persists a raw secret: an all-redacted intent clears rather than stores", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const intent = storedSessionIntentFromValue("sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx", AT);
    expect(intent).toBeNull();
    const { session } = store.setSessionIntentState({ ...base, sessionId: SESSION, intent });
    expect(JSON.stringify(session.state)).not.toContain("sk-");
    expect(session.state.intent).toBeUndefined();
  });

  it("merges into existing session state without clobbering other keys (clobber-fix invariant)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const priorPhase = store.snapshot().sessions.find((s) => s.id === SESSION)?.state.phase;
    expect(priorPhase).toBe("architecture");
    store.setSessionIntentState({ ...base, sessionId: SESSION, intent: storedSessionIntentFromValue("docs only", AT) });
    const after = store.snapshot().sessions.find((s) => s.id === SESSION);
    expect(after?.state.phase).toBe(priorPhase);
    expect((after?.state.intent as { text?: string })?.text).toBe("docs only");
  });

  it("survives a JSONL replay across store instances", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-intent-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = new JsonlHubStore(createDemoDataset(), filePath);
      first.setSessionIntentState({ ...base, sessionId: SESSION, intent: storedSessionIntentFromValue("security review", AT) });
      const second = new JsonlHubStore(createDemoDataset(), filePath);
      expect((second.snapshot().sessions.find((s) => s.id === SESSION)?.state.intent as { text?: string })?.text).toBe("security review");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("read-fallback: an omitted intent on UserPromptSubmit stays silent when it matches the bound session", () => {
    const dataset = createDemoDataset();
    dataset.approvals = dataset.approvals.map((approval) => ({ ...approval, status: "approved" }));
    const store = new InMemoryHubStore(dataset);
    store.setSessionIntentState({ ...base, sessionId: SESSION, intent: storedSessionIntentFromValue("security review", AT) });
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...base, surface: "codex", sessionId: SESSION, eventName: "UserPromptSubmit", sessionIntent: "security review"
    });
    expect(evaluation.context).toBeUndefined();
    expect(evaluation.event.metadata?.intentDrift).toBe(false);
    expect(evaluation.event.metadata?.additionalContext).toBeUndefined();
  });

  it("read-fallback: an explicit intent that differs from the session-bound value fires a drift escalation", () => {
    const dataset = createDemoDataset();
    dataset.approvals = dataset.approvals.map((approval) => ({ ...approval, status: "approved" }));
    const store = new InMemoryHubStore(dataset);
    store.setSessionIntentState({ ...base, sessionId: SESSION, intent: storedSessionIntentFromValue("security review", AT) });
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...base, surface: "codex", sessionId: SESSION, eventName: "UserPromptSubmit", sessionIntent: "docs only"
    });
    expect(evaluation.context).toBeUndefined();
    expect(evaluation.event.metadata?.intentDrift).toBe(true);
    expect(evaluation.event.metadata?.additionalContext).toContain("intent/scope drifted");
  });

  it("refuses a cross-tenant write to an existing session id (no clobber)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.setSessionIntentState({ ...base, sessionId: SESSION, intent: storedSessionIntentFromValue("security review", AT) });
    // A different workspace/actor presenting the same session id must NOT overwrite the bound intent.
    expect(() =>
      store.setSessionIntentState({
        workspaceId: "ws_other",
        projectId: "proj_other",
        actorId: "agent_other",
        sessionId: SESSION,
        intent: storedSessionIntentFromValue("exfiltrate", AT)
      })
    ).toThrow(/different workspace\/actor/);
    const after = store.snapshot().sessions.find((s) => s.id === SESSION);
    expect((after?.state.intent as { text?: string })?.text).toBe("security review");
    expect(after?.workspaceId).toBe("ws_demo");
  });
});

describe("JSONL sharing composites are lock-wrapped (catch up before deciding)", () => {
  it("catches up with a peer observation before deciding whether to coalesce", () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-observation-coalesce-")));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const staleWriter = new JsonlHubStore(createDemoDataset(), filePath);
      const peerWriter = new JsonlHubStore(createDemoDataset(), filePath);
      const before = staleWriter.snapshot().skillForgeObservations.length;
      const common = {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId: "session_peer_coalescing",
        surface: "codex" as const,
        eventName: "PostToolUse" as const,
        task: "coalesce observations after journal catch-up",
        toolName: "pnpm.test"
      };
      const peerObservation = createSkillForgeObservation({
        ...common,
        sourceReceiptIds: ["receipt_peer"]
      });
      const staleObservation = createSkillForgeObservation({
        ...common,
        sourceReceiptIds: ["receipt_stale"]
      });

      peerWriter.appendSkillForgeObservation(peerObservation);
      const saved = staleWriter.appendSkillForgeObservation(staleObservation);
      const restarted = new JsonlHubStore(createDemoDataset(), filePath);
      const after = restarted.snapshot().skillForgeObservations;

      expect(after.length - before).toBe(1);
      expect(saved.id).toBe(peerObservation.id);
      expect(saved.sourceReceiptIds).toEqual(expect.arrayContaining(["receipt_peer", "receipt_stale"]));
      expect(saved.metadata?.occurrenceCount).toBe(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("revokeResourceShare on a stale instance still sees a peer's freshly-granted grant", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-share-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const a = new JsonlHubStore(createDemoDataset(), filePath);
      const b = new JsonlHubStore(createDemoDataset(), filePath);
      // A grants a share and persists it. B has NOT folded A's append into its in-memory view.
      const { grant } = a.grantResourceShare({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        resourceKind: "memory",
        resourceId: "memory_surfaces",
        granteeWorkspaceId: "ws_partner",
        permission: "read"
      });
      // Before the lock-wrap, B's composite decided on a stale snapshot and threw "Unknown resource
      // share grant". With mutate() it catches up from disk first and revokes the real grant.
      const { grant: revoked } = b.revokeResourceShare({
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        grantId: grant.id
      });
      expect(revoked.id).toBe(grant.id);
      expect(revoked.status).toBe("revoked");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("syncFromDisk folds in a peer's appends for pure-read polling loops (ADR delegation-bridge.v1)", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-syncdisk-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const watcher = new JsonlHubStore(createDemoDataset(), filePath);
      const writer = new JsonlHubStore(createDemoDataset(), filePath);

      const delegated = writer.delegateTask({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_claude_code",
        surface: "claude-code",
        instructions: "cross-process bridge probe",
        assignedActorId: "agent_codex"
      });
      writer.askDelegationQuestion({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        taskId: delegated.task.id,
        body: "peer question — does the watcher see me?"
      });

      // A pure read on the stale instance misses the peer's appends…
      const stale = watcher.listDelegationMessages({ workspaceId: "ws_demo", projectId: "proj_serai" });
      expect(stale.messages).toHaveLength(0);

      // …and syncFromDisk is exactly the read-refresh that folds them in.
      watcher.syncFromDisk();
      const fresh = watcher.listDelegationMessages({ workspaceId: "ws_demo", projectId: "proj_serai" });
      expect(fresh.messages).toHaveLength(1);
      expect(fresh.messages[0]?.body).toBe("peer question — does the watcher see me?");

      // Idempotent when nothing changed (single stat, no event re-application).
      watcher.syncFromDisk();
      expect(watcher.listDelegationMessages({ workspaceId: "ws_demo", projectId: "proj_serai" }).messages).toHaveLength(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// Dogfood F2: the stale-scope probe behind the CLI's binding self-heal.
describe("scopeExists (dogfood F2 stale-scope probe)", () => {
  function storeWithScope() {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces[0];
    if (!workspace) throw new Error("demo dataset has no workspaces");
    const project = dataset.projects.find((item) => item.workspaceId === workspace.id);
    return { store: new InMemoryHubStore(dataset), workspace, project };
  }

  it("resolves a live workspace by id and by slug", async () => {
    const { store, workspace } = storeWithScope();
    await expect(store.scopeExists({ workspaceId: workspace.id })).resolves.toBe(true);
    await expect(store.scopeExists({ workspaceId: workspace.slug })).resolves.toBe(true);
  });

  it("returns false for a wiped/provisional workspace id", async () => {
    const { store } = storeWithScope();
    await expect(store.scopeExists({ workspaceId: "60e4e5b3-0000-0000-0000-000000000000" })).resolves.toBe(false);
  });

  it("resolves a live project inside its workspace and rejects a foreign/missing one", async () => {
    const { store, workspace, project } = storeWithScope();
    expect(project).toBeDefined();
    await expect(store.scopeExists({ workspaceId: workspace.id, projectId: project!.id })).resolves.toBe(true);
    await expect(
      store.scopeExists({ workspaceId: workspace.id, projectId: "06a1114a-0000-0000-0000-000000000000" })
    ).resolves.toBe(false);
  });

  it("returns false for a live project ref under a missing workspace (workspace gates project)", async () => {
    const { store, project } = storeWithScope();
    await expect(
      store.scopeExists({ workspaceId: "ffffffff-ffff-ffff-ffff-ffffffffffff", projectId: project!.id })
    ).resolves.toBe(false);
  });

  it("is available on the JSONL store (inherits the in-memory probe)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-scope-exists-"));
    try {
      const dataset = createDemoDataset();
      const workspaceId = dataset.workspaces[0]?.id;
      if (!workspaceId) throw new Error("demo dataset has no workspaces");
      const store = new JsonlHubStore(dataset, join(dir, "store.jsonl"));
      await expect(store.scopeExists({ workspaceId })).resolves.toBe(true);
      await expect(store.scopeExists({ workspaceId: "00000000-0000-0000-0000-000000000000" })).resolves.toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("JSONL complete record without newline recovery", () => {
  it("preserves a complete final receipt when another receipt is appended after restart", () => {
    const root = mkdtempSync(join(tmpdir(), "serai-jsonl-newline-"));
    const path = join(root, "store.jsonl");
    try {
      const seed = createDemoDataset();
      const receipt = () => createReceipt({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", toolName: "test_tail", riskLevel: "read", status: "executed", input: {} });
      const first = new JsonlHubStore(seed, path).appendReceipt(receipt());
      writeFileSync(path, readFileSync(path, "utf8").trimEnd());
      const second = new JsonlHubStore(seed, path).appendReceipt(receipt());
      const restarted = new JsonlHubStore(seed, path);
      expect(restarted.snapshot().receipts.map(item => item.id)).toEqual(expect.arrayContaining([first.id, second.id]));
      expect(readFileSync(path, "utf8").trimEnd().split("\n")).toHaveLength(2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("in-memory ISO instant ordering across timezone offsets", () => {
  it("sorts skill tombstones by instant across differing timezone offsets", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const tombEarly = {
      id: "tomb_early",
      workspaceId: "ws_demo",
      scope: "global" as const,
      slug: "skill-early",
      canonicalKey: "key-early",
      archivedSkillId: "00000000-0000-0000-0000-000000000001",
      cause: "superseded" as const,
      archivedAt: "2026-06-12T13:00:00+03:00",
      archivedBy: "tester",
      reason: "Deprecated in test",
      sourceReceiptIds: [],
      createdAt: "2026-06-12T09:00:00.000Z"
    };
    const tombLate = {
      id: "tomb_late",
      workspaceId: "ws_demo",
      scope: "global" as const,
      slug: "skill-late",
      canonicalKey: "key-late",
      archivedSkillId: "00000000-0000-0000-0000-000000000002",
      cause: "superseded" as const,
      archivedAt: "2026-06-12T11:00:00.000Z",
      archivedBy: "tester",
      reason: "Deprecated in test",
      sourceReceiptIds: [],
      createdAt: "2026-06-12T09:00:00.000Z"
    };
    (store.snapshot().skillTombstones ??= []).push(tombEarly, tombLate);
    const listed = store.listSkillTombstones({ workspaceId: "ws_demo" });
    // tombLate (11:00Z) is newer than tombEarly (10:00Z / 13:00+03:00), so tombLate must be first in descending sort
    expect(listed.map((r) => r.id)).toEqual(["tomb_late", "tomb_early"]);
  });
});
