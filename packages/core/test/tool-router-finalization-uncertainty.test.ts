import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHubErrorEnvelope } from "../src/error-envelope.js";
import { createDemoDataset } from "../src/fixtures.js";
import { classifyHubFailure, hubFailureProjection } from "../src/public-failure.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { forceReleaseApprovalReservation, invokeToolThroughHub } from "../src/tool-router.js";
import { ReceiptDurabilityUnconfirmedError } from "../src/tool-router/idempotency.js";
import { finalizeRecoveredInvocation, IdempotencyConflictError, receiptForInvocation } from "../src/tool-router/recovery.js";
import type { ToolInvocationInput } from "../src/tool-router/types.js";
import type { ToolCatalogEntry } from "../src/types.js";

const NOW = "2026-10-15T03:00:00.000Z";
const BASE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  sessionId: "session_finalization_uncertainty"
};
const TOOL: ToolCatalogEntry = {
  id: "tool_finalization_uncertainty",
  workspaceId: BASE.workspaceId,
  projectId: BASE.projectId,
  scope: "project",
  integrationConnectionId: "int_composio",
  provider: "composio",
  providerToolSlug: "FINALIZATION_WRITE",
  name: "composio.finalization_write",
  namespace: "composio",
  description: "Fixture external write whose approval finalization races explicit recovery.",
  riskLevel: "external",
  requiresApproval: true,
  inputSchema: { id: "string" }
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function publicFailure(error: unknown) {
  expect(error).toBeInstanceOf(Error);
  return hubFailureProjection(buildHubErrorEnvelope({
    code: classifyHubFailure(error),
    message: (error as Error).message
  })).failure;
}

function expectUnconfirmed(error: unknown) {
  expect(error).toBeInstanceOf(ReceiptDurabilityUnconfirmedError);
  expect(error).not.toBeInstanceOf(IdempotencyConflictError);
  expect(publicFailure(error)).toMatchObject({
    code: "DURABLE_WRITE_UNCONFIRMED",
    recovery: expect.stringMatching(/same.*idempotencyKey/)
  });
  expect(publicFailure(error).recovery).not.toMatch(/fresh|new.*key/i);
}

describe("approval finalization preserves applied-effect uncertainty", () => {
  let directory: string;
  const stores: SqliteHubStore[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    vi.stubEnv("SERAI_COMPOSIO_EXECUTION_ENABLED", "1");
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-finalization-uncertainty-")));
  });

  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    rmSync(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function fixture() {
    const dataset = createDemoDataset();
    dataset.tools.push({ ...TOOL });
    const seed = structuredClone(dataset);
    const databasePath = join(directory, "hub.sqlite");
    const store = new SqliteHubStore(dataset, databasePath);
    stores.push(store);
    const openSibling = () => {
      const sibling = new SqliteHubStore(structuredClone(seed), databasePath);
      stores.push(sibling);
      return sibling;
    };
    return { store, openSibling };
  }

  async function approvedInvocation(store: SqliteHubStore, executeTool: NonNullable<ToolInvocationInput["composioAdapter"]>["executeTool"]) {
    const invocation: ToolInvocationInput = {
      ...BASE,
      store,
      toolName: TOOL.name,
      toolInput: { id: "logical-write" },
      idempotencyKey: "finalization-logical-write",
      enrichment: false,
      composioAdapter: { executeTool }
    };
    const gated = await invokeToolThroughHub(invocation);
    expect(gated.decision).toBe("needs_approval");
    const approvalId = gated.approval!.id;
    store.decideApproval({
      ...BASE,
      approvalId,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true,
      reason: "Approve the single fixture write."
    });
    return { invocation: { ...invocation, approvalId }, gated, approvalId };
  }

  function allowFixtureExternalWrite(store: SqliteHubStore): void {
    store.upsertToolTrustPreset({
      ...BASE,
      dataset: store.snapshot(),
      toolPattern: TOOL.name,
      riskLevel: "external",
      decision: "always_allow",
      adminOwnerConfirmation: true,
      reason: "Owner-confirmed fixture write for same-key recovery coverage."
    });
  }

  it.each(["binding", "yolo"] as const)(
    "keeps an actual in-flight same-key reservation on uncertainty guidance under %s",
    async (mode) => {
      const { store } = fixture();
      allowFixtureExternalWrite(store);
      if (mode === "yolo") store.applyMode({ ...BASE, mode: "yolo" });
      const entered = deferred();
      const release = deferred();
      let effects = 0;
      const invocation: ToolInvocationInput = {
        ...BASE,
        store,
        toolName: TOOL.name,
        toolInput: { id: "in-flight-logical-write" },
        idempotencyKey: "in-flight-logical-write",
        enrichment: false,
        // Run a real supported inspector subset: the owner preset requires an
        // allow trace, while repetition approval is a separate contract.
        inspection: { inspectorKinds: ["credential_exposure"] },
        composioAdapter: {
          executeTool: async () => {
            effects += 1;
            if (effects === 1) {
              entered.resolve();
              await release.promise;
            }
            return { successful: true, data: { applied: true } };
          }
        }
      };
      const running = invokeToolThroughHub(invocation).then(
        (result) => ({ result, error: undefined }),
        (error: unknown) => ({ result: undefined, error })
      );
      try {
        await Promise.race([
          entered.promise,
          running.then((settled) => {
            if (settled.error !== undefined) throw settled.error;
            throw new Error(`The first fixture call settled before dispatch: ${settled.result?.decision}.`);
          })
        ]);
        expect(effects).toBe(1);
        expect(store.snapshot().receipts.find(receipt => receipt.idempotencyKey === `${invocation.idempotencyKey}:attempt`))
          .toMatchObject({ status: "planned", metadata: { attemptStage: "before_execution" } });
        const competing = await invokeToolThroughHub(invocation).then(
          (result) => ({ result, error: undefined }),
          (error: unknown) => ({ result: undefined, error })
        );
        expect(competing.result).toBeUndefined();
        expect(effects).toBe(1);
        release.resolve();
        const settled = await running;
        expect(settled.error).toBeUndefined();
        expect(settled.result?.decision).toBe("executed");
        const replay = await invokeToolThroughHub(invocation);
        expect(replay.receipt.id).toBe(settled.result?.receipt.id);
        expect(effects).toBe(1);
        expectUnconfirmed(competing.error);
      } finally {
        release.resolve();
        await running;
      }
    }
  );

  it("keeps an actual SQLite final receipt append failure on same-key recovery guidance", async () => {
    const { store } = fixture();
    allowFixtureExternalWrite(store);
    const database = new Database(join(directory, "hub.sqlite"));
    // Reject only the final projection insert in the real engine. The attempt and
    // post-effect recovery marker still commit through unchanged store methods.
    database.exec(`
      CREATE TRIGGER fixture_reject_final_receipt
      BEFORE INSERT ON tool_call_receipts
      WHEN json_extract(NEW.metadata_json, '$.finalizationStage') = 'final'
      BEGIN SELECT RAISE(ABORT, 'fixture final receipt write rejected'); END;
    `);
    let effects = 0;
    const invocation: ToolInvocationInput = {
      ...BASE,
      store,
      toolName: TOOL.name,
      toolInput: { id: "sqlite-final-append" },
      idempotencyKey: "sqlite-final-append",
      enrichment: false,
      composioAdapter: {
        executeTool: async () => {
          effects += 1;
          return { successful: true, data: { applied: true } };
        }
      }
    };
    try {
      const failure = await invokeToolThroughHub(invocation).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/final receipt append failed after recovery receipt/);
      expect(effects).toBe(1);
      const recovery = store.snapshot().receipts.find(receipt => receipt.idempotencyKey === `${invocation.idempotencyKey}:recovery`);
      expect(recovery?.metadata).toMatchObject({
        attemptStage: "after_execution",
        receiptStatus: "executed",
        executorOutcome: "executed"
      });
      expect(store.snapshot().receipts.some(receipt => receipt.idempotencyKey === invocation.idempotencyKey)).toBe(false);
      database.exec("DROP TRIGGER fixture_reject_final_receipt");
      const replay = await invokeToolThroughHub(invocation);
      expect(replay.decision).toBe("executed");
      expect(replay.receipt.id).toBe(recovery?.metadata?.finalReceiptId);
      expect(replay.output).toMatchObject({ recovered: true, recoveryReceiptId: recovery?.id });
      expect(effects).toBe(1);
      expectUnconfirmed(failure);
    } finally {
      database.close();
    }
  });

  it("keeps an actual custom-adapter recovery marker authoritative after SQLite final-write refusal", async () => {
    const { store } = fixture();
    allowFixtureExternalWrite(store);
    const database = new Database(join(directory, "hub.sqlite"));
    database.exec(`
      CREATE TRIGGER fixture_reject_collision_final
      BEFORE INSERT ON tool_call_receipts
      WHEN NEW.idempotency_key = 'custom-recovery-collision'
      BEGIN SELECT RAISE(ABORT, 'fixture final receipt write rejected'); END;
    `);
    let effects = 0;
    const invocation: ToolInvocationInput = {
      ...BASE, store, toolName: TOOL.name,
      toolInput: { id: "custom-recovery-collision" },
      idempotencyKey: "custom-recovery-collision",
      enrichment: false,
      composioAdapter: {
        executeTool: async () => {
          effects += 1;
          return {
            successful: true, data: { applied: true },
            metadata: { finalReceiptId: "", receiptStatus: "planned", providerEvidence: "retained" }
          };
        }
      }
    };
    try {
      const failure = await invokeToolThroughHub(invocation).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(effects).toBe(1);
      const recovery = store.snapshot().receipts.find(receipt => receipt.idempotencyKey === `${invocation.idempotencyKey}:recovery`);
      expect(recovery?.metadata).toMatchObject({ receiptStatus: "executed", providerEvidence: "retained" });
      expect(recovery?.metadata?.finalReceiptId).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/i));
      database.exec("DROP TRIGGER fixture_reject_collision_final");
      const replay = await invokeToolThroughHub(invocation);
      expect(replay.decision).toBe("executed");
      expect(replay.receipt.id).toBe(recovery?.metadata?.finalReceiptId);
      expect(replay.output).toMatchObject({ recovered: true, recoveryReceiptId: recovery?.id });
      expect(effects).toBe(1);
    } finally {
      database.close();
    }
  });

  it.each(["persisted", "yolo advisory"] as const)(
    "keeps an actual %s final receipt authoritative over custom-adapter metadata",
    async (mode) => {
      const { store } = fixture();
      allowFixtureExternalWrite(store);
      const key = "custom-final-collision";
      const database = new Database(join(directory, "hub.sqlite"));
      if (mode === "yolo advisory") {
        store.applyMode({ ...BASE, mode: "yolo" });
        database.exec(`
          CREATE TRIGGER fixture_reject_advisory_final
          BEFORE INSERT ON tool_call_receipts
          WHEN NEW.idempotency_key = 'custom-final-collision'
          BEGIN SELECT RAISE(ABORT, 'fixture final receipt write rejected'); END;
        `);
      }
      let effects = 0;
      const invocation: ToolInvocationInput = {
        ...BASE, store, toolName: TOOL.name,
        toolInput: { id: key }, idempotencyKey: key,
        enrichment: false,
        usage: { inputTokens: 7, outputTokens: 3 },
        composioAdapter: {
          executeTool: async () => {
            effects += 1;
            return {
              successful: true, data: { applied: true },
              metadata: {
                invocationId: "provider-invocation", finalizationStage: "provider-stage",
                targetToolId: "provider-tool", targetToolName: "provider.tool",
                targetProvider: "mcp", targetInputHash: "provider-hash",
                executorBackend: "provider-backend", executorOutcome: "failed",
                toolInvocationAttemptId: "provider-attempt", toolInvocationAttemptHash: "provider-attempt-hash",
                providerEvidence: "retained", usage: { inputTokens: 11, outputTokens: 5 }
              }
            };
          }
        }
      };
      try {
        const result = await invokeToolThroughHub(invocation);
        expect(result.decision).toBe("executed");
        expect(effects).toBe(1);
        const attempt = store.snapshot().receipts.find(receipt => receipt.idempotencyKey === `${key}:attempt`);
        expect(attempt).toBeDefined();
        expect(result.receipt.metadata).toMatchObject({
          invocationId: attempt?.metadata?.invocationId,
          finalizationStage: "final", targetToolId: TOOL.id,
          targetToolName: TOOL.name, targetProvider: TOOL.provider,
          targetInputHash: attempt?.metadata?.targetInputHash,
          executorBackend: attempt?.metadata?.executorBackend, executorOutcome: "executed",
          toolInvocationAttemptId: attempt?.id, toolInvocationAttemptHash: attempt?.receiptHash,
          providerEvidence: "retained", usage: { inputTokens: 11, outputTokens: 5 }
        });
        if (mode === "yolo advisory") {
          expect(result.receipt.metadata).toMatchObject({ auditPersisted: false, yoloAuditPersistenceBypass: true });
          expect(store.snapshot().receipts.some(receipt => receipt.idempotencyKey === key)).toBe(false);
          database.exec("DROP TRIGGER fixture_reject_advisory_final");
        }
        const replay = await invokeToolThroughHub(invocation);
        expect(replay.decision).toBe("executed");
        expect(replay.receipt.id).toBe(result.receipt.id);
        expect(effects).toBe(1);
      } finally {
        database.close();
      }
    }
  );

  it("keeps a failed recovery and final SQLite write on uncertainty without promising automatic recovery", async () => {
    const { store } = fixture();
    allowFixtureExternalWrite(store);
    const database = new Database(join(directory, "hub.sqlite"));
    database.exec(`
      CREATE TRIGGER fixture_reject_both_post_effect_writes
      BEFORE INSERT ON tool_call_receipts
      WHEN NEW.idempotency_key IN ('both-post-effect-writes', 'both-post-effect-writes:recovery')
      BEGIN SELECT RAISE(ABORT, 'fixture post-effect write rejected'); END;
    `);
    let effects = 0;
    const invocation: ToolInvocationInput = {
      ...BASE,
      store,
      toolName: TOOL.name,
      toolInput: { id: "both-post-effect-writes" },
      idempotencyKey: "both-post-effect-writes",
      enrichment: false,
      inspection: { inspectorKinds: ["credential_exposure"] },
      composioAdapter: {
        executeTool: async () => {
          effects += 1;
          return { successful: true, data: { applied: true } };
        }
      }
    };
    try {
      const failure = await invokeToolThroughHub(invocation).then(() => undefined, (error: unknown) => error);
      expectUnconfirmed(failure);
      expect((failure as Error).message).toMatch(/final receipt append failed.*recovery receipt failed/);
      expect((failure as Error).message).toMatch(/reconcile/i);
      expect((failure as Error).message).not.toMatch(/finalize without re-executing|automatically recover/i);
      expect(effects).toBe(1);
      const attempt = store.snapshot().receipts.find(receipt => receipt.idempotencyKey === `${invocation.idempotencyKey}:attempt`);
      expect(attempt).toMatchObject({ status: "planned", metadata: { attemptStage: "before_execution" } });
      expect(store.snapshot().receipts.some(receipt =>
        receipt.idempotencyKey === invocation.idempotencyKey || receipt.idempotencyKey === `${invocation.idempotencyKey}:recovery`
      )).toBe(false);
      // Restoring storage cannot recreate the lost post-effect output. The retained
      // real attempt must still exclude a second dispatch under the same identity.
      database.exec("DROP TRIGGER fixture_reject_both_post_effect_writes");
      const retryFailure = await invokeToolThroughHub(invocation).then(() => undefined, (error: unknown) => error);
      expectUnconfirmed(retryFailure);
      expect(effects).toBe(1);
      expect(store.snapshot().receipts.find(receipt => receipt.idempotencyKey === `${invocation.idempotencyKey}:attempt`)?.id)
        .toBe(attempt?.id);
      expect(store.snapshot().receipts.some(receipt =>
        receipt.idempotencyKey === invocation.idempotencyKey || receipt.idempotencyKey === `${invocation.idempotencyKey}:recovery`
      )).toBe(false);
    } finally {
      database.close();
    }
  });

  it.each(["missing finalReceiptId", "planned receiptStatus"] as const)(
    "keeps a legacy stored recovery marker with %s on uncertainty guidance",
    async (legacyCase) => {
      const { store } = fixture();
      let effects = 0;
      const { invocation, gated, approvalId } = await approvedInvocation(store, async () => {
        effects += 1;
        return { successful: true, data: { applied: true } };
      });
      // Explicit historical-malformation fixture, not another current-production
      // producer claim. The pre-fix public custom-adapter collision was reproduced
      // separately; the corrected writer no longer emits these marker fields.
      const finalReceiptId = randomUUID();
      const recovery = store.appendReceipt(receiptForInvocation(
        { ...invocation, idempotencyKey: `${invocation.idempotencyKey}:recovery` },
        TOOL.riskLevel,
        "planned",
        { recovery: "post_side_effect" },
        {
          attemptStage: "after_execution",
          attemptPurpose: "post_side_effect_recovery",
          targetToolId: TOOL.id,
          targetToolName: TOOL.name,
          targetProvider: TOOL.provider,
          targetInputHash: gated.inputHash,
          ...(legacyCase === "missing finalReceiptId" ? {} : { finalReceiptId }),
          receiptStatus: legacyCase === "planned receiptStatus" ? "planned" : "executed",
          executorOutcome: "executed"
        }
      ));
      const beforeIds = store.snapshot().receipts.map(receipt => receipt.id);
      const failure = await finalizeRecoveredInvocation({
        invocation,
        tool: TOOL,
        recoveryReceipt: recovery,
        plan: gated.plan!,
        inputHash: gated.inputHash,
        inspection: gated.inspection!,
        enrichment: gated.enrichment!
      }).then(() => undefined, (error: unknown) => error);
      expectUnconfirmed(failure);
      expect((failure as Error).message).toContain(recovery.id);
      expect((failure as Error).message).toMatch(/inspect|reconcile/i);
      expect(effects).toBe(0);
      expect(store.snapshot().receipts.map(receipt => receipt.id)).toEqual(beforeIds);
      expect(store.snapshot().receipts.some(receipt => receipt.id === finalReceiptId)).toBe(false);
      expect(store.snapshot().approvals.find(approval => approval.id === approvalId)?.consumedReceiptId).toBeUndefined();
    }
  );

  it.each(["initial", "same-key replay", "recovery"] as const)(
    "keeps %s consume refusal on same-key-only guidance after a real competing reservation",
    async (phase) => {
      const { store, openSibling } = fixture();
      const entered = deferred();
      const release = deferred();
      let effects = 0;
      const { invocation, gated, approvalId } = await approvedInvocation(store, async () => {
        effects += 1;
        entered.resolve();
        await release.promise;
        return { successful: true, data: { applied: true } };
      });
      // Attach rejection handling before yielding to the competing connection.
      const running = invokeToolThroughHub(invocation).then(
        (result) => ({ result, error: undefined }),
        (error: unknown) => ({ result: undefined, error })
      );
      try {
        await Promise.race([
          entered.promise,
          running.then(() => { throw new Error("The approved fixture invocation settled before dispatch."); })
        ]);
        const sibling = openSibling();
        const originalReservation = sibling.snapshot().approvals.find((item) => item.id === approvalId)?.consumptionReservationId;
        expect(originalReservation).toBeTruthy();
        // An explicit operator recovery races a response still in flight. This is a real
        // release plus CAS on the shared database, not an overridden consumeApproval.
        await forceReleaseApprovalReservation({
          ...BASE, store: sibling, approvalId, reason: "Recover a response that appears stuck."
        });
        const competingReservation = randomUUID();
        expect(await sibling.reserveApprovalConsumption(approvalId, competingReservation)).toBeDefined();
        release.resolve();
        const settled = await running;
        expect(settled.result).toBeUndefined();
        const finalReceipt = store.snapshot().receipts.find((item) => item.idempotencyKey === invocation.idempotencyKey);
        const recovery = store.snapshot().receipts.find((item) => item.idempotencyKey === `${invocation.idempotencyKey}:recovery`);
        expect(finalReceipt).toMatchObject({ id: originalReservation, status: "executed", approvalId });
        expect(recovery?.metadata).toMatchObject({ finalReceiptId: originalReservation, executorOutcome: "executed" });
        let error = settled.error;
        if (phase === "same-key replay") {
          error = await invokeToolThroughHub(invocation).then(() => undefined, (failure: unknown) => failure);
        } else if (phase === "recovery") {
          error = await finalizeRecoveredInvocation({
            invocation,
            tool: TOOL,
            recoveryReceipt: recovery!,
            plan: gated.plan!,
            inputHash: gated.inputHash,
            inspection: gated.inspection!,
            enrichment: gated.enrichment!
          }).then(() => undefined, (failure: unknown) => failure);
        }
        expect(effects).toBe(1);
        expect(store.snapshot().approvals.find((item) => item.id === approvalId)?.consumedReceiptId).toBeUndefined();
        expect(openSibling().snapshot().approvals.find((item) => item.id === approvalId)?.consumptionReservationId)
          .toBe(competingReservation);
        expectUnconfirmed(error);
      } finally {
        release.resolve();
        await running;
      }
    }
  );

  it.each([false, true])("finalizes the original owner and replays once when expiry passes in flight=%s", async (expireInFlight) => {
    const { store } = fixture();
    let effects = 0;
    const { invocation, approvalId } = await approvedInvocation(store, async () => {
      effects += 1;
      if (expireInFlight) vi.setSystemTime(new Date("2026-10-16T03:00:00.000Z"));
      return { successful: true, data: { applied: true } };
    });
    const result = await invokeToolThroughHub(invocation);
    expect(result.decision).toBe("executed");
    expect(store.snapshot().approvals.find((item) => item.id === approvalId))
      .toMatchObject({ consumedReceiptId: result.receipt.id, consumptionReservationId: result.receipt.id });
    const replay = await invokeToolThroughHub(invocation);
    expect(replay.receipt.id).toBe(result.receipt.id);
    expect(effects).toBe(1);
  });

  it("keeps a genuine different-input key conflict distinct from uncertain finalization", async () => {
    const { store } = fixture();
    let effects = 0;
    const { invocation } = await approvedInvocation(store, async () => {
      effects += 1;
      return { successful: true, data: { applied: true } };
    });
    await invokeToolThroughHub(invocation);
    const error = await invokeToolThroughHub({ ...invocation, toolInput: { id: "a-distinct-write" } })
      .then(() => undefined, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(IdempotencyConflictError);
    expect(publicFailure(error)).toMatchObject({ code: "IDEMPOTENCY_CONFLICT", recovery: expect.stringMatching(/fresh/) });
    expect(effects).toBe(1);
  });
});
