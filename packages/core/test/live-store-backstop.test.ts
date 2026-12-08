import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateHookEvent } from "../src/harness.js";
import { createReceipt } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type {
  HealthScoreSnapshot,
  SkillCandidate,
  SkillImprovementRecommendation,
  SkillOutcomeEvent,
  ToolInvocationOutboxRecord
} from "../src/types.js";
import {
  createIsolatedLiveScope,
  createSupabaseTestClient,
  hasDisposableSupabaseEnv,
  type LiveSupabaseScope
} from "./helpers/live-supabase.js";

const describeSupabase = hasDisposableSupabaseEnv() ? describe : describe.skip;

function makeStore() {
  return new SupabaseHubStore(createEmptyDataset(), { client: createSupabaseTestClient() });
}

async function withLiveScope<T>(run: (scope: LiveSupabaseScope) => Promise<T>): Promise<T> {
  const scope = await createIsolatedLiveScope();
  try {
    return await run(scope);
  } finally {
    await scope.cleanup();
  }
}

async function allRows<T extends Record<string, unknown>>(table: string, columns: string, build: (query: any) => any): Promise<T[]> {
  const client = createSupabaseTestClient();
  const rows: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(client.from(table).select(columns)).range(from, from + 999) as {
      data: T[] | null;
      error: { message: string } | null;
    };
    if (error) throw new Error(`${table} select failed: ${error.message}`);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) return rows;
  }
}

function recipeManifest(runId: string) {
  return {
    version: "serai.recipe.v1",
    title: `Live Backstop Recipe ${runId}`,
    description: "Round-trips a governed recipe import on the live store.",
    purpose: "Prove circular recipe/version FK write order remains live-safe.",
    params: [{ name: "branch", type: "string", required: true }],
    requiredTools: [{ name: "hub.get_context", required: true }],
    approvalPolicy: { mode: "inherit" },
    receiptPolicy: { mode: "standard", required: true },
    retryPolicy: { maxAttempts: 1 },
    targetSurfaces: ["codex", "cli"],
    steps: [{ id: "load", title: "Load context", type: "context" }]
  };
}

function agentTemplateManifest(runId: string) {
  return {
    version: "serai.template.v1",
    id: `live-backstop-template-${runId}`,
    templateVersion: "1.0.0",
    displayName: `Live Backstop Template ${runId}`,
    description: "Round-trips a governed agent-template import on the live store.",
    targetSurfaces: ["codex", "cli"]
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describeSupabase("SupabaseHubStore live Postgres backstop invariants", () => {
  it("projects only the latest resource-version row without weakening the chain guard", async () => {
    await withLiveScope(async (scope) => {
      const store = makeStore();
      await store.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId });
      const resourceId = randomUUID();
      const first = store.createResourceVersion({
        dataset: store.snapshot(),
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        resourceKind: "document",
        resourceId,
        resourceName: "Heads view live backstop",
        snapshot: { revision: 1 },
        changeSummary: "Create live heads-view probe."
      }).version;
      const second = store.createResourceVersion({
        dataset: store.snapshot(),
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        resourceKind: "document",
        resourceId,
        resourceName: "Heads view live backstop",
        snapshot: { revision: 2 },
        changeSummary: "Advance live heads-view probe."
      }).version;
      await store.flush();

      const heads = await allRows<{ id: string; version: number }>("resource_version_heads", "id, version", (query) =>
        query.eq("workspace_id", scope.workspaceId).eq("resource_kind", "document").eq("resource_id", resourceId)
      );
      expect(heads).toEqual([{ id: second.id, version: 2 }]);

      const client = createSupabaseTestClient();
      const { data: priorRow, error: priorError } = await client
        .from("resource_versions")
        .select("*")
        .eq("id", second.id)
        .single();
      if (priorError || !priorRow) throw new Error(`resource_versions probe read failed: ${priorError?.message ?? "missing row"}`);
      const { error } = await client.from("resource_versions").insert({
        ...priorRow,
        id: randomUUID(),
        version: 3,
        parent_version_id: first.id,
        previous_content_hash: first.contentHash,
        content_hash: "1".repeat(64),
        snapshot: { revision: 3 },
        change_summary: "Intentionally invalid predecessor for chain-guard backstop.",
        created_at: new Date().toISOString()
      });
      expect(error?.code).toBe("23514");
    });
  }, 30_000);

  it("keeps run_events sequence authority unique after the hydration window is exceeded", async () => {
    await withLiveScope(async (scope) => {
      const left = makeStore();
      const right = makeStore();
      await Promise.all([
        left.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId }),
        right.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId })
      ]);

      const run = left.startRun({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        surface: "codex",
        title: "run event sequence backstop",
        task: "seed more events than the live hydration window"
      }).run;
      for (let index = 0; index < 2005; index += 1) {
        left.recordRunEvent({
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          actorId: scope.actorId,
          runId: run.id,
          eventType: "ContextCompiled",
          title: `seed ${index}`,
          idempotencyKey: `${run.id}:seed:${index}`
        });
      }
      await left.flush();

      await right.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId });
      const afterWindow = right.recordRunEvent({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        runId: run.id,
        eventType: "ToolRequested",
        title: "after window",
        idempotencyKey: `${run.id}:after-window`
      });
      await right.flush();

      const rows = await allRows<{ sequence: number }>("run_events", "sequence", (query) =>
        query.eq("run_id", run.id).order("sequence", { ascending: true })
      );
      expect(rows).toHaveLength(2007);
      expect(afterWindow.sequence).toBe(2007);
      expect(new Set(rows.map((row) => row.sequence)).size).toBe(rows.length);
      expect(rows.at(-1)?.sequence).toBe(2007);
    });
  }, 45_000);

  it("deduplicates receipt idempotency keys and approval request hashes across instances", async () => {
    await withLiveScope(async (scope) => {
      const left = makeStore();
      const right = makeStore();
      await Promise.all([
        left.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId }),
        right.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId })
      ]);

      const runId = randomUUID();
      const idempotencyKey = `live-backstop-receipt-${runId}`;
      const receiptA = left.appendReceipt(createReceipt({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        toolName: "hub.live_backstop_idempotency",
        riskLevel: "write",
        status: "planned",
        idempotencyKey,
        input: { runId }
      }));
      const receiptB = right.appendReceipt(createReceipt({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        toolName: "hub.live_backstop_idempotency",
        riskLevel: "write",
        status: "planned",
        idempotencyKey,
        input: { runId }
      }));
      const approvalInput = {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        surface: "codex" as const,
        toolName: "hub.live_backstop_approval",
        riskLevel: "write" as const,
        reason: "Live backstop approval request hash should deduplicate.",
        input: { runId }
      };
      const approvalA = left.requestApproval(approvalInput);
      const approvalB = right.requestApproval(approvalInput);

      await Promise.all([left.flush(), right.flush()]);
      expect(receiptB.id).toBe(receiptA.id);
      expect(approvalB.approval.id).toBe(approvalA.approval.id);

      const receiptRows = await allRows<{ id: string }>("tool_call_receipts", "id", (query) =>
        query.eq("workspace_id", scope.workspaceId).eq("idempotency_key", idempotencyKey)
      );
      const approvalRows = await allRows<{ id: string }>("approval_requests", "id", (query) =>
        query.eq("workspace_id", scope.workspaceId).eq("request_hash", approvalA.approval.requestHash)
      );
      expect(receiptRows).toHaveLength(1);
      expect(approvalRows).toHaveLength(1);
    });
  }, 30_000);

  it("allows exactly one concurrent approval reservation to consume a pending approval", async () => {
    await withLiveScope(async (scope) => {
      const seed = makeStore();
      await seed.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId });
      const approval = seed.requestApproval({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        surface: "codex",
        toolName: "hub.live_backstop_single_consume",
        riskLevel: "write",
        reason: "Live backstop approval should be reserved once.",
        input: { runId: randomUUID() }
      }).approval;
      await seed.flush();

      const left = makeStore();
      const right = makeStore();
      await Promise.all([
        left.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId }),
        right.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId })
      ]);
      const reservationA = randomUUID();
      const reservationB = randomUUID();
      const [winnerA, winnerB] = await Promise.all([
        left.reserveApprovalConsumption(approval.id, reservationA),
        right.reserveApprovalConsumption(approval.id, reservationB)
      ]);

      expect([winnerA, winnerB].filter(Boolean)).toHaveLength(1);
      const rows = await allRows<{ consumption_reservation_id: string | null; consumed_at: string | null }>(
        "approval_requests",
        "consumption_reservation_id, consumed_at",
        (query) => query.eq("id", approval.id)
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.consumed_at).toEqual(expect.any(String));
      expect([reservationA, reservationB]).toContain(rows[0]?.consumption_reservation_id);
    });
  }, 30_000);

  it("round-trips circular recipe and agent-template imports through live FK write order", async () => {
    await withLiveScope(async (scope) => {
      const store = makeStore();
      await store.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId });
      const runId = randomUUID();

      const recipe = store.importRecipe({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        manifest: recipeManifest(runId)
      });
      const template = store.importAgentTemplate({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        manifest: agentTemplateManifest(runId)
      });
      await store.flush();
      await store.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId });

      const snapshot = store.snapshot();
      expect(snapshot.recipes.some((item) => item.id === recipe.recipe.id && item.currentVersionId === recipe.version.id)).toBe(true);
      expect(snapshot.recipeVersions.some((item) => item.id === recipe.version.id && item.recipeId === recipe.recipe.id)).toBe(true);
      expect(snapshot.agentTemplates.some((item) => item.id === template.template.id && item.currentVersionId === template.version.id)).toBe(true);
      expect(snapshot.agentTemplateVersions.some((item) => item.id === template.version.id && item.templateId === template.template.id)).toBe(true);
    });
  }, 30_000);

  it("hydrates saga final_receipt_id without requiring the final receipt row to exist first", async () => {
    await withLiveScope(async (scope) => {
      const store = makeStore();
      await store.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId });
      const now = new Date().toISOString();
      const record: ToolInvocationOutboxRecord = {
        id: randomUUID(),
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        actorId: scope.actorId,
        toolName: "github.create_issue",
        provider: "composio",
        inputHash: "deadbeefdeadbeefdeadbeefdeadbeef",
        idempotent: false,
        finalReceiptId: randomUUID(),
        state: "pending_effect",
        attemptCount: 1,
        createdAt: now,
        updatedAt: now
      };

      store.appendToolInvocationOutboxRecord(record);
      await store.flush();
      await store.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId });

      const persisted = (store.snapshot().toolInvocationOutbox ?? []).find((item) => item.id === record.id);
      expect(persisted?.finalReceiptId).toBe(record.finalReceiptId);
      expect(persisted?.finalReceiptId).not.toBe(record.id);
    });
  }, 30_000);

  it("materializes auth/session parents before persisting a UUID harness hook session", async () => {
    await withLiveScope(async (scope) => {
      const store = makeStore();
      await store.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId });
      const harnessSessionId = randomUUID();

      const evaluation = evaluateHookEvent(store.snapshot(), {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        surface: "codex",
        sessionId: harnessSessionId,
        eventName: "SessionStart"
      });
      if (evaluation.receipt) evaluation.receipt = store.appendReceipt(evaluation.receipt);
      store.appendHookEvent(evaluation.event);
      await expect(store.flush()).resolves.not.toThrow();
      await store.refresh({ workspaceId: scope.workspaceId, projectId: scope.projectId });

      expect(store.snapshot().sessions.some((item) => item.id === harnessSessionId && item.actorId === scope.actorId)).toBe(true);
      expect(store.snapshot().hookEvents.some((item) => item.id === evaluation.event.id && item.sessionId === harnessSessionId)).toBe(true);
    });
  }, 30_000);

  it("round-trips all three schema-v2 surfaces across append, flush, and refresh", async () => {
    vi.stubEnv("SERAI_SCHEMA_V2_WRITES", "1");
    await withLiveScope(async (scope) => {
      const store = makeStore();
      const now = "2026-07-28T12:00:00.000Z";
      const skill: SkillCandidate = {
        id: randomUUID(),
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        actorId: scope.actorId,
        name: `Schema v2 live backstop ${randomUUID()}`,
        description: "FK parent for schema-v2 durable history.",
        triggerReason: "Prove schema-v2 activation readiness.",
        status: "candidate",
        origin: "agent",
        sourceReceiptIds: [],
        evidence: {},
        createdAt: now,
        updatedAt: now
      };
      const outcome: SkillOutcomeEvent = {
        id: randomUUID(),
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        skillId: skill.id,
        outcome: "helped",
        recordedAt: now,
        inferred: false,
        note: "schema-v2 live outcome",
        createdAt: now
      };
      const health: HealthScoreSnapshot = {
        id: randomUUID(),
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        axes: { durability: { score: 1, status: "scored" } },
        missingSignals: [],
        scoreVersion: "schema-v2-live-backstop",
        computedAt: now,
        createdAt: now
      };
      const improvement: SkillImprovementRecommendation = {
        id: randomUUID(),
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        skillId: skill.id,
        skillName: skill.name,
        sources: [{ kind: "curation", detail: "Schema-v2 live transition backstop." }],
        verdict: { kind: "keep", reason: "Live evidence remains useful.", decidedAt: now },
        status: "resolved",
        inProgressAt: "2026-07-28T11:58:00.000Z",
        resolvedAt: now,
        createdAt: "2026-07-28T11:57:00.000Z",
        updatedAt: now
      };

      store.appendSkillCandidate(skill);
      store.appendSkillOutcomeEvent(outcome);
      store.appendHealthScoreSnapshot(health);
      store.appendSkillImprovement(improvement);
      await store.flush();

      const [outcomeRows, healthRows, improvementRows] = await Promise.all([
        allRows<{ id: string }>("skill_outcome_events", "id", (query) =>
          query.eq("workspace_id", scope.workspaceId).eq("id", outcome.id)
        ),
        allRows<{ id: string }>("health_score_snapshots", "id", (query) =>
          query.eq("workspace_id", scope.workspaceId).eq("id", health.id)
        ),
        allRows<{
          id: string;
          status: string;
          verdict: Record<string, unknown> | null;
          in_progress_at: string | null;
          resolved_at: string | null;
        }>(
          "skill_improvements",
          "id,status,verdict,in_progress_at,resolved_at",
          (query) => query.eq("workspace_id", scope.workspaceId).eq("id", improvement.id)
        )
      ]);
      expect(outcomeRows).toEqual([{ id: outcome.id }]);
      expect(healthRows).toEqual([{ id: health.id }]);
      expect(improvementRows).toEqual([{
        id: improvement.id,
        status: "resolved",
        verdict: improvement.verdict,
        in_progress_at: improvement.inProgressAt,
        resolved_at: improvement.resolvedAt
      }]);

      const refreshed = makeStore();
      await refreshed.refresh(
        { workspaceId: scope.workspaceId, projectId: scope.projectId },
        { sections: ["skills", "skillUsage", "executionControl"] }
      );
      expect(
        refreshed.snapshot().skillOutcomeEvents.find((item) => item.id === outcome.id)
      ).toMatchObject({ outcome: "helped", note: outcome.note });
      expect(
        refreshed.snapshot().healthScoreSnapshots.find((item) => item.id === health.id)
      ).toMatchObject({ scoreVersion: health.scoreVersion, axes: health.axes });
      // Old improvement reads and the schema-v2 transition reads must survive together.
      expect(
        refreshed.snapshot().skillImprovements.find((item) => item.id === improvement.id)
      ).toMatchObject({
        skillName: skill.name,
        status: "resolved",
        verdict: improvement.verdict,
        inProgressAt: improvement.inProgressAt,
        resolvedAt: improvement.resolvedAt
      });
    });
  }, 30_000);

  it("classifies pgvector timeout pressure without unhandled rejection and recovers under normal timeout", async () => {
    await withLiveScope(async (scope) => {
      const previousTimeout = process.env.SERAI_SUPABASE_TIMEOUT_MS;
      try {
        process.env.SERAI_SUPABASE_TIMEOUT_MS = "1";
        const lowTimeout = makeStore();
        await expect(lowTimeout.getContextAsync({
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          actorId: scope.actorId,
          surface: "codex",
          taskHint: `live pgvector timeout ${randomUUID()}`,
          budget: { tier: "custom", maxItems: 2, maxTokens: 500 },
          forceRefresh: true,
          limit: 10
        })).resolves.toMatchObject({ workspace: { id: scope.workspaceId } });
      } finally {
        if (previousTimeout === undefined) {
          delete process.env.SERAI_SUPABASE_TIMEOUT_MS;
        } else {
          process.env.SERAI_SUPABASE_TIMEOUT_MS = previousTimeout;
        }
      }

      const normal = makeStore();
      const bundle = await normal.getContextAsync({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        surface: "codex",
        taskHint: `live pgvector normal ${randomUUID()}`,
        budget: { tier: "custom", maxItems: 2, maxTokens: 500 },
        forceRefresh: true,
        limit: 10
      });
      await normal.flush();
      expect(bundle.workspace.id).toBe(scope.workspaceId);
      expect(bundle.retrievalReceipt.query).toMatch(/live pgvector normal/);
    });
  }, 30_000);
});
