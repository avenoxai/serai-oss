import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COLD_TIER_DROP_TOOL,
  coldTierDropInputHash,
  createDemoDataset,
  createReceipt,
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION,
  hydrationSectionsForCliCommand,
  InMemoryColdTierObjectStore,
  InMemoryColdTierRestoreTarget,
  InMemoryHubStore,
  sha256,
  SYSTEM_MAINTENANCE_ACTOR_ENV,
  sealColdEvidencePartitionOnStore,
  BENCH_SPAN_RETENTION_MIN_DAYS,
  BENCH_SPAN_RETENTION_OFF,
  type BenchSpanRetentionSelector,
  type BenchSpanRetentionStore,
  type LifecyclePlan
} from "@serai/core";
import { asCliProblem } from "../src/cli-problem.js";
import { assertJanitorPlanningOnlyFlags, handleJanitorCommand } from "../src/handlers/janitor.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};
const REQUEST_FINGERPRINT_VERSION = "janitor-plan-request.v1";

afterEach(() => {
  vi.unstubAllEnvs();
});

function run(flags: Record<string, unknown> = {}) {
  return handleJanitorCommand({
    command: "janitor",
    flags,
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    ...SCOPE,
    argv: ["janitor", "run"]
  });
}

describe("hub janitor run", () => {
  it("defaults to a frozen plan and emits a JSON-safe report shape", async () => {
    const result = await run({ json: true, benchDays: 21, eventDays: 60 });
    const json = JSON.parse(JSON.stringify(result)) as Record<string, unknown>;

    expect(json).toMatchObject({
      command: "janitor:run",
      mode: "plan",
      plan: {
        policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
        policyHash: DATA_LIFECYCLE_POLICY_HASH,
        requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
        requestFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        totals: { eligibleRows: expect.any(Number), estimatedBytes: expect.any(Number) }
      }
    });
    const items = (json.plan as { items: { registryId: string }[] }).items;
    // Pin the composition rather than a bare count: the count alone says nothing about which
    // registry ids the CLI surfaces, and rots on every plan item added.
    expect([...new Set(items.map((item) => item.registryId))].sort()).toEqual([
      "table:agent_enrollments",
      "table:approval_requests",
      "table:bench_latency_spans",
      "table:delegation_messages",
      "table:encrypted_payloads",
      "table:hook_events",
      "table:policy_decision_events",
      "table:runs",
      "table:workflow_tasks"
    ]);
    // Ten, not nine: table:bench_latency_spans carries two items since HUBREV-P9. The valve is off
    // unless the caller explicitly opens it, and this in-memory backend has no bounded-delete
    // capability, so the item is a refused report line.
    expect(items).toHaveLength(10);
    const retention = (items as Array<{ registryId: string; operation: string; applyEnabled: boolean; metadata?: Record<string, unknown> }>)
      .find((item) => item.operation === "expire-raw-bench-window");
    expect(retention).toMatchObject({ registryId: "table:bench_latency_spans", applyEnabled: false });
    expect(retention?.metadata).toMatchObject({
      applyBlock: "backend-has-no-bench-span-retention",
      benchSpanRetention: { mode: "off", retentionDays: 21 }
    });
  });

  it("binds the normalized request fingerprint into the CLI plan receipt envelope", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await handleJanitorCommand({
      command: "janitor",
      flags: {
        surface: "cli",
        benchPurge: "blocked",
        benchDays: 14,
        eventDays: 90,
        expiresInMinutes: 15,
        idempotencyKey: "cli-request-fingerprint"
      },
      runtimeStore: store,
      ...SCOPE,
      argv: ["janitor", "plan"]
    });
    const plan = result.plan as LifecyclePlan & {
      requestFingerprintVersion: string;
      requestFingerprint: string;
    };
    const receipt = store.snapshot().receipts.find((candidate) => candidate.id === plan.id)!;

    expect(plan).toMatchObject({
      requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
      requestFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(receipt.inputHash).toBe(sha256({
      policyVersion: plan.policyVersion,
      policyHash: plan.policyHash,
      requestFingerprintVersion: plan.requestFingerprintVersion,
      requestFingerprint: plan.requestFingerprint,
      authority: plan.authority.kind,
      scope: plan.scope,
      itemSelectorHashes: plan.items.map((item) => item.selectorHash)
    }));
    expect(receipt.metadata).toMatchObject({
      requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
      requestFingerprint: plan.requestFingerprint
    });
  });

  it("forwards the manual --benchSpanRetention valve only on planning verbs", async () => {
    const result = await run({ benchSpanRetention: "bounded" });
    const retention = (result.plan as LifecyclePlan).items.find(
      (item) => item.operation === "expire-raw-bench-window"
    );
    expect(retention?.metadata).toMatchObject({
      benchSpanRetention: { mode: "bounded" }
    });

    const store = new InMemoryHubStore(createDemoDataset());
    await expect(handleJanitorCommand({
      command: "janitor",
      flags: { benchSpanRetention: "bounded" },
      runtimeStore: store,
      ...SCOPE,
      argv: ["janitor", "status"]
    })).rejects.toThrow(/--benchSpanRetention is not accepted.*only `hub janitor plan` and `hub janitor run` read it/s);
  });

  it("lets core reject an invalid manual bench-span retention posture", async () => {
    await expect(run({ benchSpanRetention: "unbounded" })).rejects.toThrow(
      'benchSpanRetention must be "bounded" or "off"; got unbounded.'
    );
  });

  it("uses --apply as a plan-and-consume compatibility path", async () => {
    const result = await run({ apply: true });
    expect(result).toMatchObject({
      command: "janitor:run",
      mode: "plan-and-apply",
      plan: {
        hash: expect.any(String),
        policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
        policyHash: DATA_LIFECYCLE_POLICY_HASH
      },
      execution: {
        planHash: expect.any(String),
        policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
        policyHash: DATA_LIFECYCLE_POLICY_HASH
      }
    });
  });

  it("never treats caller-controlled CLI environment as system-maintenance authority", async () => {
    vi.stubEnv(SYSTEM_MAINTENANCE_ACTOR_ENV, SCOPE.actorId);

    const legacy = await run({ systemAuthority: true });
    expect(legacy).toMatchObject({
      command: "janitor:run",
      plan: {
        authority: { kind: "tenant-lifecycle" },
        scope: {
          workspaceId: SCOPE.workspaceId,
          projectId: SCOPE.projectId,
          level: "project"
        }
      }
    });

    const tenantPlan = await run();
    expect(tenantPlan).toMatchObject({
      plan: {
        authority: { kind: "tenant-lifecycle" },
        scope: {
          workspaceId: SCOPE.workspaceId,
          projectId: SCOPE.projectId,
          level: "project"
        }
      }
    });

    await expect(run({ global: true })).rejects.toThrow(
      /System-global lifecycle maintenance is not supported by `hub janitor`.*caller-controlled.*server-hosted MCP/s
    );
  });

  it("rejects --global apply even when the caller names itself in the maintenance env", async () => {
    vi.stubEnv(SYSTEM_MAINTENANCE_ACTOR_ENV, SCOPE.actorId);
    const store = new InMemoryHubStore(createDemoDataset());
    const planned = await handleJanitorCommand({
      command: "janitor",
      flags: {},
      runtimeStore: store,
      ...SCOPE,
      argv: ["janitor", "plan"]
    });
    const plan = planned.plan as { id: string; hash: string };

    await expect(handleJanitorCommand({
      command: "janitor",
      flags: { planId: plan.id, planHash: plan.hash },
      runtimeStore: store,
      ...SCOPE,
      argv: ["janitor", "apply"]
    })).resolves.toMatchObject({
      command: "janitor:apply",
      execution: { planId: plan.id, planHash: plan.hash }
    });

    await expect(handleJanitorCommand({
      command: "janitor",
      flags: { global: true, planId: plan.id, planHash: plan.hash },
      runtimeStore: store,
      ...SCOPE,
      argv: ["janitor", "apply"]
    })).rejects.toThrow(/System-global lifecycle maintenance is not supported by `hub janitor`/);
  });

  it("supports inspect/status and requires a frozen plan for explicit apply", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const base = {
      command: "janitor",
      flags: {},
      runtimeStore: store,
      ...SCOPE
    };
    await expect(handleJanitorCommand({ ...base, argv: ["janitor", "inspect"] }))
      .resolves.toMatchObject({
        command: "janitor:inspect",
        policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
        policyHash: DATA_LIFECYCLE_POLICY_HASH
      });
    await expect(handleJanitorCommand({ ...base, argv: ["janitor", "status"] }))
      .resolves.toMatchObject({ command: "janitor:status", plans: [], executions: [] });
    await expect(handleJanitorCommand({ ...base, argv: ["janitor", "apply"] }))
      .rejects.toThrow(/requires --planId and --planHash/);
  });

  it("keeps a persisted stale plan visible but refuses explicit apply until re-plan", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const base = {
      command: "janitor",
      flags: {},
      runtimeStore: store,
      ...SCOPE
    };
    const planned = await handleJanitorCommand({ ...base, argv: ["janitor", "plan"] });
    const current = planned.plan as LifecyclePlan;
    const {
      hash: _hash,
      policyVersion: _policyVersion,
      policyHash: _policyHash,
      ...rest
    } = current;
    const payload = {
      ...rest,
      policyVersion: "data-lifecycle.v1",
      policyHash: "f".repeat(64)
    };
    const stale = { ...payload, hash: sha256(payload) } as LifecyclePlan;
    const requestBound = stale as LifecyclePlan & {
      requestFingerprintVersion?: string;
      requestFingerprint?: string;
    };
    const receiptIndex = store.snapshot().receipts.findIndex((candidate) => candidate.id === current.id);
    store.snapshot().receipts[receiptIndex] = createReceipt({
      id: stale.id,
      workspaceId: stale.scope.workspaceId,
      projectId: stale.scope.projectId,
      actorId: stale.actorId,
      toolName: "hub_lifecycle_plan",
      riskLevel: "read",
      status: "planned",
      idempotencyKey: stale.idempotencyKey,
      outputHash: stale.hash,
      input: {
        policyVersion: stale.policyVersion,
        policyHash: stale.policyHash,
        ...(requestBound.requestFingerprintVersion && requestBound.requestFingerprint ? {
          requestFingerprintVersion: requestBound.requestFingerprintVersion,
          requestFingerprint: requestBound.requestFingerprint
        } : {}),
        authority: stale.authority.kind,
        scope: stale.scope,
        itemSelectorHashes: stale.items.map((item) => item.selectorHash)
      },
      metadata: {
        lifecyclePlan: stale,
        policyVersion: stale.policyVersion,
        policyHash: stale.policyHash,
        ...(requestBound.requestFingerprintVersion && requestBound.requestFingerprint ? {
          requestFingerprintVersion: requestBound.requestFingerprintVersion,
          requestFingerprint: requestBound.requestFingerprint
        } : {}),
        ...stale.totals
      }
    });

    await expect(handleJanitorCommand({ ...base, argv: ["janitor", "status"] }))
      .resolves.toMatchObject({
        command: "janitor:status",
        plans: [expect.objectContaining({ id: stale.id, policyVersion: "data-lifecycle.v1" })]
      });
    await expect(handleJanitorCommand({
      ...base,
      flags: { planId: stale.id, planHash: stale.hash },
      argv: ["janitor", "apply"]
    })).rejects.toThrow(/re-plan required.*policy identity mismatched/i);
  });

  it("rejects contradictory modes and invalid nested verbs", async () => {
    await expect(run({ apply: true, dryRun: true })).rejects.toThrow(/either --dryRun or --apply/);
    await expect(handleJanitorCommand({
      command: "janitor",
      flags: {},
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      ...SCOPE,
      argv: ["janitor"]
    })).rejects.toThrow(/requires inspect, plan, apply, status, evidence, read, seal, restore, drop, hold-create, hold-release, cost-snapshot, or run/);
    await expect(run({ benchDays: 0 })).rejects.toThrow(/zero-day/);
  });

  it("creates and releases a receipt-backed lifecycle hold", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = await handleJanitorCommand({
      command: "janitor",
      flags: {
        registryId: "table:tool_call_receipts",
        reason: "legal preservation"
      },
      runtimeStore: store,
      ...SCOPE,
      argv: ["janitor", "hold-create"]
    });
    expect(created).toMatchObject({
      command: "janitor:hold-create",
      hold: { registryId: "table:tool_call_receipts", reason: "legal preservation" }
    });
    const holdId = String((created.hold as { id: string }).id);
    const released = await handleJanitorCommand({
      command: "janitor",
      flags: { holdId, reason: "case closed" },
      runtimeStore: store,
      ...SCOPE,
      argv: ["janitor", "hold-release"]
    });
    expect(released).toMatchObject({
      command: "janitor:hold-release",
      holdId,
      receipt: { toolName: "hub_lifecycle_hold_release", status: "executed" }
    });
  });

  it("restores a verified cold manifest through the same core semantics", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const objects = new InMemoryColdTierObjectStore();
    const sealed = await sealColdEvidencePartitionOnStore(store, objects, {
      ...SCOPE,
      surface: "cli",
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: [{
        id: "receipt_a",
        occurredAt: "2025-01-01T00:00:00.000Z",
        receiptHash: "hash_a"
      }],
      sourceReceiptIds: ["receipt_a"],
      now: "2026-07-24T00:00:00.000Z"
    });
    const result = await handleJanitorCommand({
      command: "janitor",
      flags: { manifestId: sealed.manifest.id, restoreTarget: "isolated:cli-smoke" },
      runtimeStore: store,
      coldTierObjectStore: objects,
      coldTierRestoreTargetFactory: (id) => new InMemoryColdTierRestoreTarget(id),
      ...SCOPE,
      argv: ["janitor", "restore"]
    });
    expect(result).toMatchObject({
      command: "janitor:restore",
      manifest: {
        status: "restore-verified",
        lastRestore: { targetId: "isolated:cli-smoke", rowCount: 1 }
      }
    });
  });

  it("seals a closed receipt partition from the production store reader contract", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receipt = store.snapshot().receipts.find((candidate) =>
      candidate.workspaceId === SCOPE.workspaceId &&
      candidate.projectId === SCOPE.projectId
    )!;
    const partitionKey = receipt.startedAt.slice(0, 7);
    const result = await handleJanitorCommand({
      command: "janitor",
      flags: {
        registryId: "table:tool_call_receipts",
        partitionKey
      },
      runtimeStore: store,
      coldTierObjectStore: new InMemoryColdTierObjectStore(),
      ...SCOPE,
      argv: ["janitor", "seal"]
    });
    expect(result).toMatchObject({
      command: "janitor:seal",
      manifest: {
        registryId: "table:tool_call_receipts",
        partitionKey,
        status: "upload-verified"
      }
    });
  });

  it.each(["manifest-503", "manifest-timeout", "service unavailable", "ECONNRESET"])(
    "answers an unknown drop manifest %s as a non-retryable cold_tier_manifest_not_found",
    async (manifestId) => {
      const thrown = await handleJanitorCommand({
        command: "janitor",
        flags: { manifestId },
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        ...SCOPE,
        argv: ["janitor", "drop"]
      }).then(() => undefined, (error: unknown) => error);
      expect(asCliProblem(thrown)).toMatchObject({ code: "cold_tier_manifest_not_found", manifestId, retryable: false });
    }
  );

  it("plans an exact cold receipt drop but rejects CLI apply despite a matching env actor", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const objects = new InMemoryColdTierObjectStore();
    const sealed = await sealColdEvidencePartitionOnStore(store, objects, {
      ...SCOPE,
      surface: "cli",
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: [{ id: "receipt_a", occurredAt: "2025-01-01T00:00:00.000Z", receiptHash: "hash_a" }],
      sourceReceiptIds: ["receipt_a"],
      now: "2026-07-24T00:00:00.000Z"
    });
    const restored = await handleJanitorCommand({
      command: "janitor",
      flags: { manifestId: sealed.manifest.id },
      runtimeStore: store,
      coldTierObjectStore: objects,
      coldTierRestoreTargetFactory: (id) => new InMemoryColdTierRestoreTarget(id),
      ...SCOPE,
      argv: ["janitor", "restore"]
    });
    const manifest = restored.manifest as typeof sealed.manifest;
    const planned = await handleJanitorCommand({
      command: "janitor",
      flags: { manifestId: manifest.id },
      runtimeStore: store,
      ...SCOPE,
      argv: ["janitor", "drop"]
    });
    expect(planned).toMatchObject({
      command: "janitor:drop",
      mode: "approval-plan",
      toolName: COLD_TIER_DROP_TOOL,
      approvalInputHash: coldTierDropInputHash(manifest),
      requirements: expect.arrayContaining([
        "server-hosted MCP system-maintenance authority",
        "hub_lifecycle_drop_hot_partition with apply=true"
      ])
    });

    vi.stubEnv(SYSTEM_MAINTENANCE_ACTOR_ENV, SCOPE.actorId);
    await expect(handleJanitorCommand({
      command: "janitor",
      flags: {
        manifestId: manifest.id,
        approvalId: "approval_exact",
        apply: true
      },
      runtimeStore: store,
      ...SCOPE,
      argv: ["janitor", "drop"]
    })).rejects.toThrow(
      /janitor drop --apply is not supported by the CLI.*caller-controlled.*hub_lifecycle_drop_hot_partition/s
    );
  });

  it("uses the explicit lean hydration diet", () => {
    expect(hydrationSectionsForCliCommand("janitor")).toEqual([
      "kernel", "approvals", "receipts", "executionControl"
    ]);
  });
});

// B-JANITOR-SEAT-GATE. A janitor apply executes tenant mutations (approval and delegation expiry,
// ciphertext deletion, run settlement, orphan-receipt repair, bench-span deletion). Core refuses a
// seat below editor before the plan is loaded; `run --apply` checks the same rule before it plans,
// so a refused run leaves no plan behind either. Planning alone stays open to every seat.
describe("hub janitor seat gate", () => {
  const VIEWER = { ...SCOPE, actorId: "agent_readonly" };
  const EDITOR = { ...SCOPE, actorId: "agent_cli_seat_editor" };
  const VIEWER_REFUSAL =
    "Janitor apply requires a write-privileged seat (owner, admin, or editor); got viewer. " +
    "Read-only seats may plan or dry-run the janitor but cannot apply it.";

  function seatedStore(): InMemoryHubStore {
    const dataset = createDemoDataset();
    const template = dataset.actors.find((candidate) => candidate.id === "agent_readonly")!;
    // user_ayse is the demo editor seat; give it an agent.
    dataset.actors.push({ ...structuredClone(template), id: EDITOR.actorId, ownerId: "user_ayse" });
    return new InMemoryHubStore(dataset);
  }

  function lifecycleReceipts(store: InMemoryHubStore) {
    return store.snapshot().receipts.filter((receipt) => receipt.toolName.startsWith("hub_lifecycle_"));
  }

  it("refuses a viewer's `janitor apply` without writing", async () => {
    const store = seatedStore();
    const planned = await handleJanitorCommand({
      command: "janitor",
      flags: {},
      runtimeStore: store,
      ...VIEWER,
      argv: ["janitor", "plan"]
    });
    const plan = planned.plan as { id: string; hash: string };
    const receipts = store.snapshot().receipts.length;

    await expect(handleJanitorCommand({
      command: "janitor",
      flags: { planId: plan.id, planHash: plan.hash },
      runtimeStore: store,
      ...VIEWER,
      argv: ["janitor", "apply"]
    })).rejects.toThrow(VIEWER_REFUSAL);
    expect(store.snapshot().receipts).toHaveLength(receipts);
  });

  it("refuses a viewer's `janitor run --apply` before it plans", async () => {
    const store = seatedStore();
    const receipts = store.snapshot().receipts.length;

    await expect(handleJanitorCommand({
      command: "janitor",
      flags: { apply: true },
      runtimeStore: store,
      ...VIEWER,
      argv: ["janitor", "run"]
    })).rejects.toThrow(VIEWER_REFUSAL);
    expect(lifecycleReceipts(store)).toEqual([]);
    expect(store.snapshot().receipts).toHaveLength(receipts);
  });

  it.each([["run"], ["plan"]])("still lets a viewer `janitor %s` without --apply", async (verb) => {
    const store = seatedStore();
    const result = await handleJanitorCommand({
      command: "janitor",
      flags: {},
      runtimeStore: store,
      ...VIEWER,
      argv: ["janitor", verb]
    });
    expect(result).toMatchObject({ mode: "plan", plan: { actorId: VIEWER.actorId } });
    const toolNames = lifecycleReceipts(store).map((receipt) => receipt.toolName);
    expect(toolNames).toContain("hub_lifecycle_plan");
    expect(toolNames.filter((name) => name.startsWith("hub_lifecycle_apply"))).toEqual([]);
  });

  it("keeps `janitor run --apply` and `janitor apply` working for an editor", async () => {
    const store = seatedStore();
    const ran = await handleJanitorCommand({
      command: "janitor",
      flags: { apply: true },
      runtimeStore: store,
      ...EDITOR,
      argv: ["janitor", "run"]
    });
    expect(ran).toMatchObject({
      command: "janitor:run",
      mode: "plan-and-apply",
      execution: { actorId: EDITOR.actorId }
    });

    const planned = await handleJanitorCommand({
      command: "janitor",
      flags: { idempotencyKey: "cli-seat-editor-explicit-apply" },
      runtimeStore: store,
      ...EDITOR,
      argv: ["janitor", "plan"]
    });
    const plan = planned.plan as { id: string; hash: string };
    await expect(handleJanitorCommand({
      command: "janitor",
      flags: { planId: plan.id, planHash: plan.hash },
      runtimeStore: store,
      ...EDITOR,
      argv: ["janitor", "apply"]
    })).resolves.toMatchObject({
      command: "janitor:apply",
      existing: false,
      execution: { planId: plan.id, planHash: plan.hash, actorId: EDITOR.actorId }
    });
  });
});

// B-LIFECYCLE-HOLD-SEAT. A lifecycle hold is the brake on destructive lifecycle work: releasing it
// lets the next janitor apply delete what it protected. Core refuses hold creation and release for
// a seat below editor before it reads or writes anything, and refuses an editor releasing a hold
// another member created; owner and admin may release any hold. `janitor status` stays open.
describe("hub janitor hold seat gate", () => {
  const OWNER = SCOPE;
  const VIEWER = { ...SCOPE, actorId: "agent_readonly" };
  const EDITOR = { ...SCOPE, actorId: "agent_cli_hold_editor" };
  const refusal = (action: "creation" | "release", got: string) =>
    `Lifecycle hold ${action} requires a write-privileged seat (owner, admin, or editor); got ${got}. ` +
    "Read-only seats may read lifecycle holds but cannot create or release them.";

  function seatedStore(): InMemoryHubStore {
    const dataset = createDemoDataset();
    const template = dataset.actors.find((candidate) => candidate.id === "agent_readonly")!;
    // user_ayse is the demo editor seat; give it an agent.
    dataset.actors.push({ ...structuredClone(template), id: EDITOR.actorId, ownerId: "user_ayse" });
    return new InMemoryHubStore(dataset);
  }

  function holdVerb(store: InMemoryHubStore, actor: typeof SCOPE, verb: "hold-create" | "hold-release" | "status", flags: Record<string, unknown> = {}) {
    return handleJanitorCommand({ command: "janitor", flags, runtimeStore: store, ...actor, argv: ["janitor", verb] });
  }

  async function ownerHold(store: InMemoryHubStore): Promise<string> {
    const created = await holdVerb(store, OWNER, "hold-create", { registryId: "table:approval_requests", reason: "legal preservation" });
    return String((created.hold as { id: string }).id);
  }

  async function activeHoldIds(store: InMemoryHubStore, actor: typeof SCOPE = VIEWER): Promise<string[]> {
    const status = await holdVerb(store, actor, "status");
    return (status.holds as Array<{ id: string }>).map((hold) => hold.id);
  }

  function holdReceipts(store: InMemoryHubStore) {
    return store.snapshot().receipts.filter((receipt) => receipt.toolName.startsWith("hub_lifecycle_hold_"));
  }

  it("refuses a viewer's `janitor hold-create` without writing", async () => {
    const store = seatedStore();
    const receipts = store.snapshot().receipts.length;

    await expect(holdVerb(store, VIEWER, "hold-create", { registryId: "table:approval_requests", reason: "stop the janitor" }))
      .rejects.toThrow(refusal("creation", "viewer"));
    expect(store.snapshot().receipts).toHaveLength(receipts);
    expect(await activeHoldIds(store)).toEqual([]);
  });

  it("refuses a viewer's `janitor hold-release` of the owner's hold, which stays active", async () => {
    const store = seatedStore();
    const holdId = await ownerHold(store);
    const receipts = store.snapshot().receipts.length;

    await expect(holdVerb(store, VIEWER, "hold-release", { holdId, reason: "unblock the janitor" }))
      .rejects.toThrow(refusal("release", "viewer"));
    expect(store.snapshot().receipts).toHaveLength(receipts);
    // The viewer still reads the hold through status.
    expect(await activeHoldIds(store)).toEqual([holdId]);
  });

  it("refuses an editor's `janitor hold-release` of the owner's hold", async () => {
    const store = seatedStore();
    const holdId = await ownerHold(store);

    await expect(holdVerb(store, EDITOR, "hold-release", { holdId, reason: "unblock the janitor" }))
      .rejects.toThrow(`Lifecycle hold ${holdId} was created by another member; only an owner or admin may release it (got editor).`);
    expect(holdReceipts(store).map((receipt) => receipt.toolName)).toEqual(["hub_lifecycle_hold_create"]);
    expect(await activeHoldIds(store)).toEqual([holdId]);
  });

  it("keeps an editor's own hold-create and hold-release, and the owner's release of any hold", async () => {
    const store = seatedStore();
    const created = await holdVerb(store, EDITOR, "hold-create", { registryId: "table:approval_requests", reason: "editor preservation" });
    expect(created).toMatchObject({
      command: "janitor:hold-create",
      hold: { createdBy: EDITOR.actorId, registryId: "table:approval_requests" },
      receipt: { toolName: "hub_lifecycle_hold_create", status: "executed" }
    });
    const editorHoldId = String((created.hold as { id: string }).id);
    await expect(holdVerb(store, EDITOR, "hold-release", { holdId: editorHoldId, reason: "case closed" })).resolves.toMatchObject({
      command: "janitor:hold-release",
      holdId: editorHoldId,
      receipt: { toolName: "hub_lifecycle_hold_release", status: "executed", actorId: EDITOR.actorId }
    });

    const second = await holdVerb(store, EDITOR, "hold-create", { registryId: "table:approval_requests", reason: "second hold" });
    const secondId = String((second.hold as { id: string }).id);
    await expect(holdVerb(store, OWNER, "hold-release", { holdId: secondId, reason: "owner override" })).resolves.toMatchObject({
      command: "janitor:hold-release",
      holdId: secondId,
      receipt: { actorId: OWNER.actorId }
    });
    expect(await activeHoldIds(store)).toEqual([]);
  });
});

// B-COLDTIER-SEAT. `janitor seal` uploads a closed evidence partition and records its manifest;
// `janitor restore` writes the archive into an isolated target and moves the manifest status the
// hot drop reads. Core refuses both for a seat below editor before it reads or writes anything.
// These pin that the CLI verbs inherit the gate with their JSON shapes unchanged, and that the
// read-only `janitor drop` approval plan stays open to a viewer.
describe("hub janitor cold-tier seat gate", () => {
  const OWNER = SCOPE;
  const VIEWER = { ...SCOPE, actorId: "agent_readonly" };
  const EDITOR = { ...SCOPE, actorId: "agent_cli_cold_editor" };
  const refusal = (action: "seal" | "restore", got: string) =>
    `Cold-tier ${action} requires a write-privileged seat (owner, admin, or editor); got ${got}. ` +
    "Read-only seats may inspect cold-tier manifests but cannot seal or restore them.";

  function seatedStore(): InMemoryHubStore {
    const dataset = createDemoDataset();
    const template = dataset.actors.find((candidate) => candidate.id === "agent_readonly")!;
    // user_ayse is the demo editor seat; give it an agent.
    dataset.actors.push({ ...structuredClone(template), id: EDITOR.actorId, ownerId: "user_ayse" });
    return new InMemoryHubStore(dataset);
  }

  function closedPartition(store: InMemoryHubStore): string {
    const receipt = store.snapshot().receipts.find((candidate) =>
      candidate.workspaceId === SCOPE.workspaceId && candidate.projectId === SCOPE.projectId
    )!;
    return receipt.startedAt.slice(0, 7);
  }

  function coldReceipts(store: InMemoryHubStore) {
    return store.snapshot().receipts.filter((receipt) => receipt.metadata?.coldTierManifest !== undefined);
  }

  async function ownerSealed(store: InMemoryHubStore, objects: InMemoryColdTierObjectStore) {
    return sealColdEvidencePartitionOnStore(store, objects, {
      ...OWNER,
      surface: "cli",
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: [{ id: "receipt_a", occurredAt: "2025-01-01T00:00:00.000Z", receiptHash: "hash_a" }],
      sourceReceiptIds: ["receipt_a"],
      now: "2026-07-24T00:00:00.000Z"
    });
  }

  it("refuses a viewer's `janitor seal` without an upload or a receipt", async () => {
    const store = seatedStore();
    const objects = new InMemoryColdTierObjectStore();
    const receipts = store.snapshot().receipts.length;

    await expect(handleJanitorCommand({
      command: "janitor",
      flags: { registryId: "table:tool_call_receipts", partitionKey: closedPartition(store) },
      runtimeStore: store,
      coldTierObjectStore: objects,
      ...VIEWER,
      argv: ["janitor", "seal"]
    })).rejects.toThrow(refusal("seal", "viewer"));
    expect(objects.objects.size).toBe(0);
    expect(store.snapshot().receipts).toHaveLength(receipts);
    expect(coldReceipts(store)).toEqual([]);
  });

  it("refuses a viewer's `janitor restore` without touching the target, but keeps `janitor drop` readable", async () => {
    const store = seatedStore();
    const objects = new InMemoryColdTierObjectStore();
    const sealed = await ownerSealed(store, objects);
    const receipts = store.snapshot().receipts.length;
    const targets: string[] = [];

    await expect(handleJanitorCommand({
      command: "janitor",
      flags: { manifestId: sealed.manifest.id, restoreTarget: "isolated:viewer-drill" },
      runtimeStore: store,
      coldTierObjectStore: objects,
      coldTierRestoreTargetFactory: (id) => {
        targets.push(id);
        const target = new InMemoryColdTierRestoreTarget(id);
        return { id, isolated: true, read: () => target.read(), write: async (rows) => { targets.push(`write:${id}`); await target.write(rows); } };
      },
      ...VIEWER,
      argv: ["janitor", "restore"]
    })).rejects.toThrow(refusal("restore", "viewer"));
    expect(targets.filter((entry) => entry.startsWith("write:"))).toEqual([]);
    expect(store.snapshot().receipts).toHaveLength(receipts);
    expect([...objects.objects.keys()].filter((path) => path.startsWith("restore-drills/"))).toEqual([]);

    // The read-only approval plan still names the manifest for the viewer.
    await expect(handleJanitorCommand({
      command: "janitor",
      flags: { manifestId: sealed.manifest.id },
      runtimeStore: store,
      ...VIEWER,
      argv: ["janitor", "drop"]
    })).resolves.toMatchObject({
      command: "janitor:drop",
      mode: "approval-plan",
      manifestId: sealed.manifest.id,
      manifestHash: sealed.manifest.manifestHash
    });
    expect(store.snapshot().receipts).toHaveLength(receipts);
  });

  it("keeps `janitor seal` and `janitor restore` working for an editor", async () => {
    const store = seatedStore();
    const objects = new InMemoryColdTierObjectStore();
    const partitionKey = closedPartition(store);

    const sealed = await handleJanitorCommand({
      command: "janitor",
      flags: { registryId: "table:tool_call_receipts", partitionKey },
      runtimeStore: store,
      coldTierObjectStore: objects,
      ...EDITOR,
      argv: ["janitor", "seal"]
    });
    expect(sealed).toMatchObject({
      command: "janitor:seal",
      existing: false,
      manifest: { registryId: "table:tool_call_receipts", partitionKey, status: "upload-verified" },
      receipt: { toolName: "hub_lifecycle_seal_cold_partition", status: "executed", actorId: EDITOR.actorId }
    });

    const manifestId = String((sealed.manifest as { id: string }).id);
    await expect(handleJanitorCommand({
      command: "janitor",
      flags: { manifestId, restoreTarget: "isolated:editor-drill" },
      runtimeStore: store,
      coldTierObjectStore: objects,
      coldTierRestoreTargetFactory: (id) => new InMemoryColdTierRestoreTarget(id),
      ...EDITOR,
      argv: ["janitor", "restore"]
    })).resolves.toMatchObject({
      command: "janitor:restore",
      existing: false,
      manifest: { id: manifestId, status: "restore-verified", lastRestore: { targetId: "isolated:editor-drill", status: "verified" } },
      receipt: { toolName: "hub_lifecycle_restore", status: "executed", actorId: EDITOR.actorId }
    });
  });
});

// PR #339 follow-up. `--benchSpanRetention` moves a DELETE, so the flag is pinned end to end on a
// backend that can actually delete (the in-memory store above cannot, so there the valve only ever
// shows as a refused report line): off by default, the dry plan names exactly what apply removes,
// the window floor survives any --benchDays, and nothing but the literal `bounded` opens it.
describe("hub janitor --benchSpanRetention on a delete-capable backend", () => {
  const NOW = "2026-09-24T12:00:00.000Z";
  const DAY_MS = 86_400_000;

  interface Span { id: string; workspaceId: string; projectId?: string; at: string; pinned?: boolean }

  function daysAgo(days: number): string {
    return new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
  }

  /** Same predicate the SQL planner uses: strict cutoff, exact scope, pinned rows never match. */
  class SpanBackend implements BenchSpanRetentionStore {
    deleteCalls = 0;
    constructor(public rows: Span[]) {}
    private matches(row: Span, selector: BenchSpanRetentionSelector): boolean {
      if (selector.scope.workspaceId) {
        if (row.workspaceId !== selector.scope.workspaceId) return false;
        if ((row.projectId ?? null) !== (selector.scope.projectId ?? null)) return false;
      }
      return !row.pinned && Date.parse(row.at) < Date.parse(selector.before) &&
        Date.parse(row.at) <= Date.parse(selector.observedThrough) &&
        !(selector.excludeIds ?? []).includes(row.id);
    }
    async listActiveLifecycleHolds() { return []; }
    async countExpiredBenchLatencySpans(selector: BenchSpanRetentionSelector) {
      return this.rows.filter((row) => this.matches(row, selector)).length;
    }
    async listExpiredBenchLatencySpanIds(selector: BenchSpanRetentionSelector & { limit: number }) {
      return this.rows.filter((row) => this.matches(row, selector)).map((row) => row.id).sort().slice(0, selector.limit);
    }
    async deleteExpiredBenchLatencySpans(selector: BenchSpanRetentionSelector & { ids: readonly string[] }) {
      this.deleteCalls += 1;
      const before = this.rows.length;
      this.rows = this.rows.filter((row) => !(selector.ids.includes(row.id) && this.matches(row, selector)));
      return before - this.rows.length;
    }
  }

  const EXPIRED_IN_SCOPE = ["expired-a", "expired-b", "expired-c"];

  function fixture() {
    const backend = new SpanBackend([
      ...EXPIRED_IN_SCOPE.map((id) => ({ id, ...SCOPE_ROW, at: daysAgo(30) })),
      { id: "recent", ...SCOPE_ROW, at: daysAgo(1) },
      { id: "inside-floor", ...SCOPE_ROW, at: daysAgo(BENCH_SPAN_RETENTION_MIN_DAYS - 1) },
      { id: "pinned", ...SCOPE_ROW, at: daysAgo(30), pinned: true },
      { id: "other-project", workspaceId: SCOPE.workspaceId, projectId: "proj_other", at: daysAgo(30) },
      { id: "other-workspace", workspaceId: "ws_other", projectId: SCOPE.projectId, at: daysAgo(30) }
    ]);
    const store = new InMemoryHubStore(createDemoDataset()) as InMemoryHubStore & BenchSpanRetentionStore;
    store.listActiveLifecycleHolds = () => backend.listActiveLifecycleHolds();
    store.countExpiredBenchLatencySpans = (selector) => backend.countExpiredBenchLatencySpans(selector);
    store.listExpiredBenchLatencySpanIds = (selector) => backend.listExpiredBenchLatencySpanIds(selector);
    store.deleteExpiredBenchLatencySpans = (selector) => backend.deleteExpiredBenchLatencySpans(selector);
    return { backend, store, allIds: backend.rows.map((row) => row.id).sort() };
  }
  const SCOPE_ROW = { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId };

  function janitor(store: InMemoryHubStore, verb: string, flags: Record<string, unknown>) {
    return handleJanitorCommand({ command: "janitor", flags, runtimeStore: store, ...SCOPE, argv: ["janitor", verb] });
  }

  function retentionItem(result: Record<string, unknown>) {
    const item = (result.plan as LifecyclePlan).items.find((candidate) => candidate.operation === "expire-raw-bench-window");
    if (!item) throw new Error("plan has no bench-span retention item");
    return item;
  }

  function ids(backend: SpanBackend): string[] {
    return backend.rows.map((row) => row.id).sort();
  }

  // Date only: apply paces its delete requests with real timers.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ["the flag absent", {}],
    ["an explicit off", { benchSpanRetention: "off" }]
  ])("keeps the valve closed with %s: the plan reports the backlog and run --apply deletes nothing", async (_label, flags) => {
    const { backend, store, allIds } = fixture();
    const planned = retentionItem(await janitor(store, "plan", flags));
    expect(planned).toMatchObject({ applyEnabled: false, eligibleRows: EXPIRED_IN_SCOPE.length });
    expect(planned.metadata).toMatchObject({ applyBlock: BENCH_SPAN_RETENTION_OFF, benchSpanRetention: { mode: "off" } });

    await janitor(store, "run", { ...flags, apply: true });
    expect(backend.deleteCalls).toBe(0);
    expect(ids(backend)).toEqual(allIds);
  });

  it("plans without deleting, and the rows the plan counts are exactly the rows run --apply removes", async () => {
    const { backend, store, allIds } = fixture();
    const planned = retentionItem(await janitor(store, "plan", { benchSpanRetention: "bounded" }));
    expect(planned).toMatchObject({ applyEnabled: true, eligibleRows: EXPIRED_IN_SCOPE.length });
    expect(planned.metadata).toMatchObject({
      benchSpanRetention: { mode: "bounded", scopeLevel: "project", plannedRows: EXPIRED_IN_SCOPE.length, deferredRows: 0 }
    });
    expect(planned.metadata).not.toHaveProperty("applyBlock");
    // A plan, and a run without --apply, are reports: nothing is deleted.
    await janitor(store, "run", { benchSpanRetention: "bounded" });
    expect(backend.deleteCalls).toBe(0);
    expect(ids(backend)).toEqual(allIds);

    const applied = await janitor(store, "run", { benchSpanRetention: "bounded", apply: true });
    expect(applied).toMatchObject({ command: "janitor:run", mode: "plan-and-apply" });
    expect(ids(backend)).toEqual(allIds.filter((id) => !EXPIRED_IN_SCOPE.includes(id)));
  });

  it.each([[1], [BENCH_SPAN_RETENTION_MIN_DAYS - 1]])(
    "floors the delete window at the minimum when --benchDays is %i, so a short window cannot widen the delete",
    async (benchDays) => {
      const { backend, store, allIds } = fixture();
      const planned = retentionItem(await janitor(store, "plan", { benchSpanRetention: "bounded", benchDays }));
      expect(planned.metadata).toMatchObject({
        benchSpanRetention: { retentionDays: BENCH_SPAN_RETENTION_MIN_DAYS, requestedRetentionDays: benchDays }
      });
      expect(planned.eligibleRows).toBe(EXPIRED_IN_SCOPE.length);

      await janitor(store, "run", { benchSpanRetention: "bounded", benchDays, apply: true });
      expect(ids(backend)).toEqual(allIds.filter((id) => !EXPIRED_IN_SCOPE.includes(id)));
    }
  );

  it.each([[0], [-1]])("rejects --benchDays %i before planning, with the valve open", async (benchDays) => {
    const { backend, store, allIds } = fixture();
    await expect(janitor(store, "run", { benchSpanRetention: "bounded", benchDays, apply: true }))
      .rejects.toThrow("--benchDays must be a positive integer; zero-day retention is not permitted.");
    expect(backend.deleteCalls).toBe(0);
    expect(ids(backend)).toEqual(allIds);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName.startsWith("hub_lifecycle_"))).toEqual([]);
  });

  it.each([
    ["an empty value", ""],
    ["a different case", "BOUNDED"],
    ["padding", " bounded "],
    ["zero", "0"],
    ["a negative number", "-1"],
    ["a number", 1],
    ["a boolean", true],
    ["a wider-sounding word", "all"],
    ["the neighbouring flag's value", "coverage-gated"]
  ])("refuses %s instead of opening the valve or silently falling back to off", async (_label, value) => {
    const { backend, store, allIds } = fixture();
    for (const verb of ["plan", "run"]) {
      await expect(janitor(store, verb, { benchSpanRetention: value, apply: verb === "run" }))
        .rejects.toThrow(`benchSpanRetention must be "bounded" or "off"; got ${String(value)}.`);
    }
    expect(backend.deleteCalls).toBe(0);
    expect(ids(backend)).toEqual(allIds);
    // The refusal precedes the plan: no plan receipt is left behind to apply later.
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName.startsWith("hub_lifecycle_"))).toEqual([]);
  });

  it("apply executes the posture the named plan froze and refuses a second one by name", async () => {
    const { backend, store, allIds } = fixture();
    const off = await janitor(store, "plan", {});
    const plan = off.plan as LifecyclePlan;
    await expect(janitor(store, "apply", { planId: plan.id, planHash: plan.hash, benchSpanRetention: "bounded" }))
      .rejects.toThrow(/--benchSpanRetention is not accepted by `hub janitor apply`\. Apply executes the frozen plan/);
    // Applying the off plan cannot be turned into a delete after the fact.
    await janitor(store, "apply", { planId: plan.id, planHash: plan.hash });
    expect(backend.deleteCalls).toBe(0);
    expect(ids(backend)).toEqual(allIds);
  });

  it.each(["inspect", "status", "seal", "restore", "drop", "hold-create", "hold-release", "cost-snapshot"])(
    "janitor %s rejects the flag by name rather than dropping it",
    (verb) => {
      expect(() => assertJanitorPlanningOnlyFlags({ benchSpanRetention: "bounded" }, verb))
        .toThrow(`--benchSpanRetention is not accepted by \`hub janitor ${verb}\`; only \`hub janitor plan\` and \`hub janitor run\` read it.`);
    }
  );

  it("refuses run --apply from a read-only seat before any plan exists, valve open or not", async () => {
    const { backend, store, allIds } = fixture();
    await expect(handleJanitorCommand({
      command: "janitor",
      flags: { benchSpanRetention: "bounded", apply: true },
      runtimeStore: store,
      ...SCOPE,
      actorId: "agent_readonly",
      argv: ["janitor", "run"]
    })).rejects.toThrow(/^Janitor apply requires a write-privileged seat \(owner, admin, or editor\); got viewer\./);
    expect(store.snapshot().receipts.filter((receipt) => receipt.toolName.startsWith("hub_lifecycle_"))).toEqual([]);
    expect(backend.deleteCalls).toBe(0);
    expect(ids(backend)).toEqual(allIds);
  });
});
