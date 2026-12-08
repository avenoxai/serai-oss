import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDemoDataset,
  createReceipt,
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION,
  InMemoryColdTierObjectStore,
  InMemoryHubStore,
  listColdTierManifests,
  sealColdEvidencePartitionOnStore,
  sha256,
  SYSTEM_MAINTENANCE_ACTOR_ENV
} from "@serai/core";
import { toolLoader } from "../src/server-context.js";
import { registerLifecycleTools } from "../src/tools/lifecycle.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "mcp" as const
};
const REQUEST_FINGERPRINT_VERSION = "janitor-plan-request.v1";

function parseToolResponse<T>(response: { content: Array<{ text: string }> }): T {
  return JSON.parse(response.content[0]!.text) as T;
}

async function invokeTool(
  name:
    | "hub_lifecycle_plan"
    | "hub_lifecycle_apply"
    | "hub_lifecycle_hold_create"
    | "hub_lifecycle_hold_release"
    | "hub_lifecycle_status"
    | "hub_lifecycle_seal"
    | "hub_lifecycle_restore"
    | "hub_lifecycle_drop_hot_partition",
  input: Record<string, unknown>,
  store = new InMemoryHubStore(createDemoDataset())
) {
  const entry = toolLoader.getEntry(name);
  expect(entry).toBeDefined();
  const response = await entry!.handler(input, {
    dataset: store.snapshot(),
    store,
    scopedInput: input
  });
  return parseToolResponse<Record<string, unknown>>(response);
}

async function invokePlan(
  input: Record<string, unknown>,
  store?: InMemoryHubStore
) {
  return invokeTool("hub_lifecycle_plan", input, store) as Promise<{
    plan: {
      id: string;
      hash: string;
      policyVersion?: string;
      policyHash?: string;
      requestFingerprintVersion?: string;
      requestFingerprint?: string;
      actorId: string;
      idempotencyKey: string;
      authority: { kind: string; authorityId?: string };
      scope: { workspaceId: string; projectId?: string; level: string };
      items: Array<{ selectorHash: string }>;
    };
  }>;
}

registerLifecycleTools();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-24T00:00:00.000Z"));
  vi.stubEnv("SERAI_ALLOW_UNAUTHENTICATED_HUB", "1");
  vi.stubEnv("SERAI_HUB_TOKEN", "");
  vi.stubEnv(SYSTEM_MAINTENANCE_ACTOR_ENV, "");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("lifecycle MCP system-maintenance authority", () => {
  it("publishes explicit systemMaintenance intent only for plan/apply", () => {
    for (const name of ["hub_lifecycle_plan", "hub_lifecycle_apply"]) {
      expect(toolLoader.getEntry(name)?.inputSchema).toHaveProperty("systemMaintenance");
      expect(toolLoader.getEntry(name)?.inputSchema).not.toHaveProperty("systemAuthority");
      expect(toolLoader.getEntry(name)?.inputSchema).not.toHaveProperty("policyVersion");
      expect(toolLoader.getEntry(name)?.inputSchema).not.toHaveProperty("policyHash");
      expect(toolLoader.getEntry(name)?.inputSchema).not.toHaveProperty("requestFingerprintVersion");
      expect(toolLoader.getEntry(name)?.inputSchema).not.toHaveProperty("requestFingerprint");
    }
    expect(toolLoader.getEntry("hub_lifecycle_drop_hot_partition")?.inputSchema)
      .not.toHaveProperty("systemMaintenance");
    expect(toolLoader.getEntry("hub_lifecycle_drop_hot_partition")?.inputSchema)
      .not.toHaveProperty("systemAuthority");
  });

  it("ignores a legacy caller boolean when trusted server configuration is absent", async () => {
    const result = await invokePlan({
      ...SCOPE,
      systemAuthority: true,
      idempotencyKey: "mcp-untrusted-system-authority"
    });

    expect(result.plan).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      authority: { kind: "tenant-lifecycle" },
      scope: {
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        level: "project"
      }
    });
  });

  it("fails closed on untrusted explicit intent", async () => {
    await expect(invokePlan({
      ...SCOPE,
      systemMaintenance: true,
      idempotencyKey: "mcp-untrusted-explicit-system-maintenance"
    })).rejects.toThrow(new RegExp(SYSTEM_MAINTENANCE_ACTOR_ENV));
  });

  it("keeps a trusted actor tenant-scoped without explicit intent", async () => {
    process.env[SYSTEM_MAINTENANCE_ACTOR_ENV] = SCOPE.actorId;
    const result = await invokePlan({
      ...SCOPE,
      idempotencyKey: "mcp-trusted-tenant-authority"
    });

    expect(result.plan).toMatchObject({
      authority: { kind: "tenant-lifecycle" },
      scope: {
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        level: "project"
      }
    });
  });

  it("derives system authority from trusted configuration only after explicit intent", async () => {
    process.env[SYSTEM_MAINTENANCE_ACTOR_ENV] = SCOPE.actorId;
    const result = await invokePlan({
      ...SCOPE,
      systemMaintenance: true,
      idempotencyKey: "mcp-trusted-system-authority"
    });

    expect(result.plan).toMatchObject({
      authority: {
        kind: "system-maintenance",
        authorityId: `system-maintenance:${SCOPE.actorId}`
      },
      scope: {
        workspaceId: SCOPE.workspaceId,
        level: "system"
      }
    });
    expect(result.plan.scope.projectId).toBeUndefined();
  });

  it("requires explicit intent again to select and apply a system plan", async () => {
    process.env[SYSTEM_MAINTENANCE_ACTOR_ENV] = SCOPE.actorId;
    const store = new InMemoryHubStore(createDemoDataset());
    const planned = await invokePlan({
      ...SCOPE,
      systemMaintenance: true,
      idempotencyKey: "mcp-system-plan-for-apply"
    }, store);

    await expect(invokeTool("hub_lifecycle_apply", {
      ...SCOPE,
      planId: planned.plan.id,
      planHash: planned.plan.hash
    }, store)).rejects.toThrow(/not found in scope/);

    await expect(invokeTool("hub_lifecycle_apply", {
      ...SCOPE,
      systemMaintenance: true,
      planId: planned.plan.id,
      planHash: planned.plan.hash
    }, store)).resolves.toMatchObject({
      execution: {
        planId: planned.plan.id,
        planHash: planned.plan.hash,
        policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
        policyHash: DATA_LIFECYCLE_POLICY_HASH
      },
      receipt: {
        inputHash: sha256({
          planId: planned.plan.id,
          planHash: planned.plan.hash,
          policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
          policyHash: DATA_LIFECYCLE_POLICY_HASH
        }),
        metadata: {
          policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
          policyHash: DATA_LIFECYCLE_POLICY_HASH
        }
      }
    });
  });

  it("rejects a same-key MCP request that changes event retention from 90 days to 1", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const input = {
      ...SCOPE,
      now: "2026-07-24T00:00:00.000Z",
      expiresInMinutes: 15,
      idempotencyKey: "mcp-request-fingerprint",
      eventRetentionDays: 90
    };
    const first = await invokePlan(input, store);
    const before = {
      receipts: store.snapshot().receipts.length,
      metrics: store.snapshot().metricSnapshots.length
    };

    await expect(invokePlan({ ...input, eventRetentionDays: 1 }, store))
      .rejects.toThrow(/request fingerprint|idempotency collision|re-plan required/i);
    expect(store.snapshot().receipts).toHaveLength(before.receipts);
    expect(store.snapshot().metricSnapshots).toHaveLength(before.metrics);
    expect(first.plan).toMatchObject({
      requestFingerprintVersion: REQUEST_FINGERPRINT_VERSION,
      requestFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
  });

  it("propagates the compiled identity and refuses a coherently rehashed stale plan", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const planned = await invokePlan({
      ...SCOPE,
      now: "2026-07-24T00:00:00.000Z",
      idempotencyKey: "mcp-policy-identity"
    }, store);
    expect(planned.plan).toMatchObject({
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    });
    const current = planned.plan as typeof planned.plan & Record<string, unknown>;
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
    const stale = { ...payload, hash: sha256(payload) };
    const requestFingerprintVersion = typeof stale.requestFingerprintVersion === "string"
      ? stale.requestFingerprintVersion
      : undefined;
    const requestFingerprint = typeof stale.requestFingerprint === "string"
      ? stale.requestFingerprint
      : undefined;
    const receiptIndex = store.snapshot().receipts.findIndex((candidate) => candidate.id === planned.plan.id);
    store.snapshot().receipts[receiptIndex] = createReceipt({
      id: stale.id,
      workspaceId: stale.scope.workspaceId,
      projectId: stale.scope.projectId,
      actorId: String(stale.actorId),
      toolName: "hub_lifecycle_plan",
      riskLevel: "read",
      status: "planned",
      idempotencyKey: String(stale.idempotencyKey),
      outputHash: stale.hash,
      input: {
        policyVersion: stale.policyVersion,
        policyHash: stale.policyHash,
        ...(requestFingerprintVersion && requestFingerprint ? {
          requestFingerprintVersion,
          requestFingerprint
        } : {}),
        authority: stale.authority.kind,
        scope: stale.scope,
        itemSelectorHashes: Array.isArray(stale.items)
          ? stale.items.map((item) => (item as { selectorHash: string }).selectorHash)
          : []
      },
      metadata: {
        lifecyclePlan: stale,
        policyVersion: stale.policyVersion,
        policyHash: stale.policyHash,
        ...(requestFingerprintVersion && requestFingerprint ? {
          requestFingerprintVersion,
          requestFingerprint
        } : {})
      }
    });

    await expect(invokeTool("hub_lifecycle_apply", {
      ...SCOPE,
      now: "2026-07-24T00:00:00.000Z",
      planId: planned.plan.id,
      planHash: stale.hash
    }, store)).rejects.toThrow(/re-plan required.*policy identity mismatched/i);
  });
});

// B-JANITOR-SEAT-GATE. hub_lifecycle_apply executes tenant mutations, so core now refuses a seat
// below editor before the plan is loaded. hub_lifecycle_plan stays a report any seat may request.
describe("lifecycle MCP apply seat gate", () => {
  const VIEWER = { ...SCOPE, actorId: "agent_readonly" };
  const VIEWER_REFUSAL =
    "Janitor apply requires a write-privileged seat (owner, admin, or editor); got viewer. " +
    "Read-only seats may plan or dry-run the janitor but cannot apply it.";

  it("lets a viewer plan but refuses its apply without a receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const planned = await invokePlan({ ...VIEWER, idempotencyKey: "mcp-viewer-plan" }, store);
    expect(planned.plan).toMatchObject({ actorId: VIEWER.actorId, authority: { kind: "tenant-lifecycle" } });
    const receipts = store.snapshot().receipts.length;

    await expect(invokeTool("hub_lifecycle_apply", {
      ...VIEWER,
      planId: planned.plan.id,
      planHash: planned.plan.hash
    }, store)).rejects.toThrow(VIEWER_REFUSAL);
    expect(store.snapshot().receipts).toHaveLength(receipts);
  });

  it("does not let a host-configured viewer apply a system plan", async () => {
    process.env[SYSTEM_MAINTENANCE_ACTOR_ENV] = VIEWER.actorId;
    const store = new InMemoryHubStore(createDemoDataset());
    const planned = await invokePlan({
      ...VIEWER,
      systemMaintenance: true,
      idempotencyKey: "mcp-viewer-system-plan"
    }, store);
    expect(planned.plan.authority.kind).toBe("system-maintenance");

    await expect(invokeTool("hub_lifecycle_apply", {
      ...VIEWER,
      systemMaintenance: true,
      planId: planned.plan.id,
      planHash: planned.plan.hash
    }, store)).rejects.toThrow(VIEWER_REFUSAL);
  });

  it("keeps the owner's tenant apply working", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const planned = await invokePlan({ ...SCOPE, idempotencyKey: "mcp-owner-plan" }, store);
    await expect(invokeTool("hub_lifecycle_apply", {
      ...SCOPE,
      planId: planned.plan.id,
      planHash: planned.plan.hash
    }, store)).resolves.toMatchObject({
      existing: false,
      execution: { planId: planned.plan.id, actorId: SCOPE.actorId }
    });
  });
});

// B-LIFECYCLE-HOLD-SEAT. A hold is the brake on destructive lifecycle work, so core refuses hold
// creation and release below an editor seat before it reads or writes anything, and refuses an
// editor releasing another member's hold. These pin that the MCP tools inherit it unchanged.
describe("lifecycle MCP hold seat gate", () => {
  const VIEWER = { ...SCOPE, actorId: "agent_readonly" };
  const EDITOR = { ...SCOPE, actorId: "agent_mcp_hold_editor" };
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

  async function holdAs(store: InMemoryHubStore, actor: typeof SCOPE) {
    const created = await invokeTool("hub_lifecycle_hold_create", {
      ...actor,
      registryId: "table:approval_requests",
      reason: "legal preservation"
    }, store) as { hold: { id: string; createdBy: string }; receipt: { toolName: string } };
    return created;
  }

  async function activeHoldIds(store: InMemoryHubStore): Promise<string[]> {
    const status = await invokeTool("hub_lifecycle_status", { ...VIEWER }, store) as { holds: Array<{ id: string }> };
    return status.holds.map((hold) => hold.id);
  }

  it("refuses a viewer's hub_lifecycle_hold_create without a receipt", async () => {
    const store = seatedStore();
    const receipts = store.snapshot().receipts.length;

    await expect(invokeTool("hub_lifecycle_hold_create", {
      ...VIEWER,
      registryId: "table:approval_requests",
      reason: "stop the janitor"
    }, store)).rejects.toThrow(refusal("creation", "viewer"));
    expect(store.snapshot().receipts).toHaveLength(receipts);
  });

  it("refuses a viewer's hub_lifecycle_hold_release of the owner's hold, which stays active", async () => {
    const store = seatedStore();
    const { hold } = await holdAs(store, SCOPE);
    const receipts = store.snapshot().receipts.length;

    await expect(invokeTool("hub_lifecycle_hold_release", {
      ...VIEWER,
      holdId: hold.id,
      reason: "unblock the janitor"
    }, store)).rejects.toThrow(refusal("release", "viewer"));
    expect(store.snapshot().receipts).toHaveLength(receipts);
    expect(await activeHoldIds(store)).toEqual([hold.id]);
  });

  it("refuses an editor's release of the owner's hold but keeps its own", async () => {
    const store = seatedStore();
    const { hold: ownerHold } = await holdAs(store, SCOPE);

    await expect(invokeTool("hub_lifecycle_hold_release", {
      ...EDITOR,
      holdId: ownerHold.id,
      reason: "unblock the janitor"
    }, store)).rejects.toThrow(
      `Lifecycle hold ${ownerHold.id} was created by another member; only an owner or admin may release it (got editor).`
    );

    const created = await holdAs(store, EDITOR);
    expect(created).toMatchObject({ hold: { createdBy: EDITOR.actorId }, receipt: { toolName: "hub_lifecycle_hold_create" } });
    await expect(invokeTool("hub_lifecycle_hold_release", {
      ...EDITOR,
      holdId: created.hold.id,
      reason: "case closed"
    }, store)).resolves.toMatchObject({
      holdId: created.hold.id,
      receipt: { toolName: "hub_lifecycle_hold_release", status: "executed", actorId: EDITOR.actorId }
    });
    expect(await activeHoldIds(store)).toEqual([ownerHold.id]);
  });

  it("keeps the owner's create and release of any hold", async () => {
    const store = seatedStore();
    const { hold: editorHold } = await holdAs(store, EDITOR);
    const { hold: ownerHold } = await holdAs(store, SCOPE);

    for (const holdId of [editorHold.id, ownerHold.id]) {
      await expect(invokeTool("hub_lifecycle_hold_release", {
        ...SCOPE,
        holdId,
        reason: "owner release"
      }, store)).resolves.toMatchObject({ holdId, receipt: { actorId: SCOPE.actorId } });
    }
    expect(await activeHoldIds(store)).toEqual([]);
  });
});

// B-COLDTIER-SEAT. hub_lifecycle_seal uploads a closed evidence partition and records its manifest;
// hub_lifecycle_restore writes the archive into an isolated target and moves the manifest status the
// hot drop reads. Core refuses both below an editor seat before it reads or writes anything, so a
// refused call never reaches Supabase Storage. These pin that the MCP tools inherit the gate with
// their schemas unchanged, and that the read-only drop approval plan stays open to a viewer.
describe("lifecycle MCP cold-tier seat gate", () => {
  const VIEWER = { ...SCOPE, actorId: "agent_readonly" };
  const refusal = (action: "seal" | "restore", got: string) =>
    `Cold-tier ${action} requires a write-privileged seat (owner, admin, or editor); got ${got}. ` +
    "Read-only seats may inspect cold-tier manifests but cannot seal or restore them.";

  beforeEach(() => {
    // Only the clock is faked here, so a regression that reaches storage fails fast instead of
    // waiting on a faked timer.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-24T00:00:00.000Z"));
    // The tools build a Supabase Storage adapter before core runs. These fake values point at a
    // closed loopback port; a refused call must never use them.
    vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:1");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", ["sk", "FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx"].join("-"));
    vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", "2000");
  });

  function populatedPartition(store: InMemoryHubStore): string {
    const receipt = store.snapshot().receipts.find((candidate) =>
      candidate.workspaceId === SCOPE.workspaceId && candidate.projectId === SCOPE.projectId
    )!;
    return receipt.startedAt.slice(0, 7);
  }

  async function ownerSealed(store: InMemoryHubStore) {
    const sealed = await sealColdEvidencePartitionOnStore(store, new InMemoryColdTierObjectStore(), {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2025-01",
      schemaVersion: "tool_call_receipts.v1",
      rows: [{ id: "receipt_a", occurredAt: "2025-01-01T00:00:00.000Z", receiptHash: "hash_a" }],
      sourceReceiptIds: ["receipt_a"],
      now: "2026-07-24T00:00:00.000Z"
    });
    expect(sealed.manifest.status).toBe("upload-verified");
    return sealed.manifest;
  }

  it("refuses a viewer's hub_lifecycle_seal the same way for a populated and an empty partition", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receipts = store.snapshot().receipts.length;

    for (const partitionKey of [populatedPartition(store), "2020-01"]) {
      await expect(invokeTool("hub_lifecycle_seal", {
        ...VIEWER,
        registryId: "table:tool_call_receipts",
        partitionKey
      }, store)).rejects.toThrow(refusal("seal", "viewer"));
    }
    expect(store.snapshot().receipts).toHaveLength(receipts);
    expect(listColdTierManifests(store.snapshot(), SCOPE)).toEqual([]);
  });

  it("refuses a viewer's hub_lifecycle_restore the same way for an existing and a missing manifest", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = await ownerSealed(store);
    const receipts = store.snapshot().receipts.length;
    const missingId = manifest.id.replace(/.$/, (last) => (last === "0" ? "1" : "0"));

    for (const manifestId of [manifest.id, missingId]) {
      await expect(invokeTool("hub_lifecycle_restore", {
        ...VIEWER,
        manifestId,
        targetId: "isolated:viewer-drill"
      }, store)).rejects.toThrow(refusal("restore", "viewer"));
    }
    expect(store.snapshot().receipts).toHaveLength(receipts);
    expect(listColdTierManifests(store.snapshot(), SCOPE).find((candidate) => candidate.id === manifest.id)?.status)
      .toBe("upload-verified");

    // The read-only approval plan still names the manifest for the viewer.
    await expect(invokeTool("hub_lifecycle_drop_hot_partition", { ...VIEWER, manifestId: manifest.id }, store))
      .resolves.toMatchObject({ mode: "approval-plan", manifestId: manifest.id, manifestHash: manifest.manifestHash });
  });

  it("lets the owner past the seat gate to the scoped checks", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const manifest = await ownerSealed(store);
    const missingId = manifest.id.replace(/.$/, (last) => (last === "0" ? "1" : "0"));

    await expect(invokeTool("hub_lifecycle_seal", {
      ...SCOPE,
      registryId: "table:tool_call_receipts",
      partitionKey: "2020-01"
    }, store)).rejects.toThrow("Cold-tier partition table:tool_call_receipts 2020-01 has no rows in scope.");
    await expect(invokeTool("hub_lifecycle_restore", { ...SCOPE, manifestId: missingId }, store))
      .rejects.toThrow(`Cold-tier manifest ${missingId} was not found in scope.`);
  });
});
