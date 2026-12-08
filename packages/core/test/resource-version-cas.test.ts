import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { SupabaseStoreContext } from "../src/supabase/context.js";
import {
  RESOURCE_VERSION_CAS_SQLSTATE,
  ResourceVersionConflictError,
  appendResourceVersion,
  persistResourceVersion
} from "../src/supabase/repositories/versioning.js";
import {
  isSchemaCapabilityPresent,
  markSchemaCapability,
  resetSchemaCapabilities,
  schemaCapabilityState,
  schemaCapabilityCompatibility
} from "../src/supabase/schema-capabilities.js";
import { ResourceVersionCapabilityError } from "../src/store/schema-compatibility.js";
import { isTransientStoreError } from "../src/store/transient-retry.js";
import type { ResourceVersionRecord } from "../src/types.js";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const OWNER = "33333333-3333-4333-8333-333333333333";
const RESOURCE = "66666666-6666-4666-8666-666666666666";
const VERSION_ID = "77777777-7777-4777-8777-777777777777";
const NOW = "2026-09-12T12:00:00.000Z";

interface RpcCall {
  fn: string;
  params: Record<string, unknown>;
}

function version(overrides: Partial<ResourceVersionRecord> = {}): ResourceVersionRecord {
  return {
    id: VERSION_ID,
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    scope: "project",
    resourceKind: "skill",
    resourceId: RESOURCE,
    resourceName: "deployment-verification",
    version: 5,
    operation: "update",
    status: "active",
    sourceReceiptIds: [],
    contentHash: "hash-5",
    snapshot: {},
    changeSummary: "converge-hub",
    createdAt: NOW,
    ...overrides
  } as ResourceVersionRecord;
}

function storedRow(params: Record<string, unknown>, version: number): Record<string, unknown> {
  return {
    id: params.p_id,
    workspace_id: WORKSPACE,
    project_id: PROJECT,
    owner_id: OWNER,
    scope: "project",
    resource_kind: "skill",
    resource_id: RESOURCE,
    resource_name: "deployment-verification",
    version,
    operation: "update",
    status: "active",
    actor_id: null,
    parent_version_id: null,
    source_receipt_ids: [],
    content_hash: "hash-5",
    previous_content_hash: null,
    snapshot: {},
    change_summary: "converge-hub",
    created_at: NOW
  };
}

function stubContext(
  respond: (call: RpcCall, attempt: number) => { data?: unknown; error?: { message: string; code?: string } }
): { ctx: SupabaseStoreContext; calls: RpcCall[]; queued: Array<() => Promise<void>> } {
  const calls: RpcCall[] = [];
  const queued: Array<() => Promise<void>> = [];
  const ctx = {
    client: {
      rpc: async (fn: string, params: Record<string, unknown>) => {
        calls.push({ fn, params: structuredClone(params) });
        const result = respond({ fn, params }, calls.length);
        return { data: result.data ?? null, error: result.error ?? null };
      }
    } as unknown as SupabaseClient,
    dataset: { resourceVersions: [] as ResourceVersionRecord[] },
    idAliases: new Map<string, string>(),
    resolveScope: async () => ({ workspaceId: WORKSPACE, projectId: PROJECT, ownerId: OWNER }),
    resolveActorRefs: async () => ({ workspaceId: WORKSPACE, projectId: PROJECT, ownerId: OWNER, actorId: OWNER }),
    recordStoreWrite: () => undefined,
    enqueue: (task: () => Promise<void>) => queued.push(task)
  } as unknown as SupabaseStoreContext;
  return { ctx, calls, queued };
}

beforeEach(() => {
  resetSchemaCapabilities();
});

afterEach(() => {
  resetSchemaCapabilities();
});

describe("persistResourceVersion — expectedParentVersion", () => {
  it("omits the parameter entirely when the caller does not ask for a CAS", async () => {
    const { ctx, calls } = stubContext((call) => ({ data: storedRow(call.params, 6) }));
    await persistResourceVersion(ctx, version());

    expect(calls).toHaveLength(1);
    expect(calls[0]!.fn).toBe("append_resource_version_atomic");
    expect(calls[0]!.params).not.toHaveProperty("p_expected_parent_version");
    // No probe is recorded either: an unused capability is never proven present.
    expect(schemaCapabilityState("append_resource_version_atomic.p_expected_parent_version", ctx.client)).toBe("unknown");
  });

  it("sends the expected parent when the caller supplies one", async () => {
    const { ctx, calls } = stubContext((call) => ({ data: storedRow(call.params, 6) }));
    await persistResourceVersion(ctx, version(), { expectedParentVersion: 5 });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.params.p_expected_parent_version).toBe(5);
    expect(isSchemaCapabilityPresent("append_resource_version_atomic.p_expected_parent_version", ctx.client)).toBe(true);
    expect(schemaCapabilityCompatibility("append_resource_version_atomic.p_expected_parent_version", ctx.client).enforcement).toBe("unknown");
  });

  it("accepts an empty lineage expectation of 0", async () => {
    const { ctx, calls } = stubContext((call) => ({ data: storedRow(call.params, 1) }));
    await persistResourceVersion(ctx, version({ version: 1 }), { expectedParentVersion: 0 });
    expect(calls[0]!.params.p_expected_parent_version).toBe(0);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses the malformed expectation %s instead of silently appending to head",
    async (expected) => {
      const { ctx, calls } = stubContext((call) => ({ data: storedRow(call.params, 6) }));
      // A guard you can switch off with a typo is not a guard. `Number(undefined)` is `NaN`, and a
      // caller deriving its expectation from a field the unapplied 20260912000200 has not created
      // yet would otherwise get today's append-to-head for the exact write the CAS exists to refuse.
      await expect(
        persistResourceVersion(ctx, version(), { expectedParentVersion: expected })
      ).rejects.toThrow(new RegExp(`expectedParentVersion must be a non-negative integer version.*${String(expected)}`));
      await expect(
        persistResourceVersion(ctx, version(), { expectedParentVersion: expected })
      ).rejects.toBeInstanceOf(RangeError);
      expect(calls).toHaveLength(0);
    }
  );

  it("refuses a malformed expectation synchronously, before the dataset is touched", () => {
    const { ctx, calls } = stubContext((call) => ({ data: storedRow(call.params, 6) }));
    expect(() =>
      appendResourceVersion(ctx, version(), { expectedParentVersion: Number.NaN })
    ).toThrow(RangeError);
    // No half-written state: the in-memory projection must not hold a row no persist will carry.
    expect(ctx.dataset.resourceVersions).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("still treats an absent option as 'no CAS requested', which is not malformed", async () => {
    const { ctx, calls } = stubContext((call) => ({ data: storedRow(call.params, 6) }));
    await persistResourceVersion(ctx, version(), {});
    await persistResourceVersion(ctx, version({ id: "99999999-9999-4999-8999-999999999999" }), {
      expectedParentVersion: undefined
    });
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.params).not.toHaveProperty("p_expected_parent_version");
  });

  it("refuses missing CAS schema without ever retrying an unchecked append", async () => {
    const { ctx, calls } = stubContext((call, attempt) => {
      if (call.params.p_expected_parent_version !== undefined) {
        return {
          error: {
            code: "PGRST202",
            message:
              "Could not find the function public.append_resource_version_atomic(p_expected_parent_version, p_id) in the schema cache"
          }
        };
      }
      return { data: storedRow(call.params, 6 + attempt) };
    });

    await expect(persistResourceVersion(ctx, version(), { expectedParentVersion: 5 }))
      .rejects.toBeInstanceOf(ResourceVersionCapabilityError);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.params.p_expected_parent_version).toBe(5);
    expect(schemaCapabilityState("append_resource_version_atomic.p_expected_parent_version", ctx.client)).toBe("absent");

    // Memoized: later CAS requests refuse before making another call.
    await expect(persistResourceVersion(ctx, version({ id: "88888888-8888-4888-8888-888888888888" }), {
      expectedParentVersion: 6
    })).rejects.toBeInstanceOf(ResourceVersionCapabilityError);
    expect(calls).toHaveLength(1);
    // A caller that never asked for CAS retains the ordinary append API.
    await persistResourceVersion(ctx, version());
    expect(calls).toHaveLength(2);
    expect(calls[1]!.params).not.toHaveProperty("p_expected_parent_version");
  });

  it("surfaces a lost CAS as a typed conflict, not as a generic rpc failure", async () => {
    const { ctx, calls } = stubContext(() => ({
      error: {
        code: RESOURCE_VERSION_CAS_SQLSTATE,
        message: "resource version lineage skill/66666666 expected parent version 5, but the ledger head is 7"
      }
    }));

    const failure = await persistResourceVersion(ctx, version(), { expectedParentVersion: 5 }).catch(
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(ResourceVersionConflictError);
    const conflict = failure as ResourceVersionConflictError;
    expect(conflict.code).toBe("P0007");
    expect(conflict.expectedParentVersion).toBe(5);
    expect(conflict.resourceKind).toBe("skill");
    expect(conflict.resourceId).toBe(RESOURCE);
    expect(conflict.message).toMatch(/expected parent version 5/);
    // A CAS loss must NOT degrade the capability: the parameter worked, the head had moved.
    expect(isSchemaCapabilityPresent("append_resource_version_atomic.p_expected_parent_version", ctx.client)).toBe(true);
    expect(schemaCapabilityCompatibility("append_resource_version_atomic.p_expected_parent_version", ctx.client)).toMatchObject({
      enforcement: "unknown",
      evidence: expect.arrayContaining([expect.objectContaining({ class: "supabase-enforcement", scope: "one-rpc-rejection", state: "observed" })])
    });
    expect(calls).toHaveLength(1);
  });

  it("never classifies a CAS loss as a transient store error", () => {
    const conflict = new ResourceVersionConflictError({
      resourceKind: "skill",
      resourceId: RESOURCE,
      expectedParentVersion: 5,
      detail: "the ledger head is 7"
    });
    // A retry loop would burn the caller's plan against a head that already moved.
    expect(isTransientStoreError(conflict)).toBe(false);
  });

  it("never invents a CAS conflict on a call that carried no expectation", async () => {
    const { ctx } = stubContext(() => ({
      error: { code: "23514", message: "trigger says: expected parent version bookkeeping is broken" }
    }));

    const failure = await persistResourceVersion(ctx, version()).catch((error: unknown) => error);

    // Without an expectation there is no CAS to lose; converting would report a fabricated
    // `expectedParentVersion: 0` the caller never named.
    expect(failure).not.toBeInstanceOf(ResourceVersionConflictError);
    expect((failure as Error).message).toMatch(/append_resource_version_atomic rpc failed/);
  });

  it("propagates an unrelated rpc failure without degrading the capability", async () => {
    const { ctx, calls } = stubContext(() => ({
      error: { code: "42501", message: "permission denied for function append_resource_version_atomic" }
    }));

    await expect(persistResourceVersion(ctx, version(), { expectedParentVersion: 5 })).rejects.toThrow(
      /append_resource_version_atomic rpc failed: permission denied/
    );
    expect(calls).toHaveLength(1);
    expect(schemaCapabilityState("append_resource_version_atomic.p_expected_parent_version", ctx.client)).toBe("unknown");
  });

  it("refuses a known-absent capability before touching the projection or queue", async () => {
    const { ctx, calls, queued } = stubContext((call) => ({ data: storedRow(call.params, 6) }));
    markSchemaCapability("append_resource_version_atomic.p_expected_parent_version", "absent", ctx.client);
    expect(() => appendResourceVersion(ctx, version(), { expectedParentVersion: 5 }))
      .toThrow(ResourceVersionCapabilityError);
    await expect(persistResourceVersion(ctx, version(), { expectedParentVersion: 5 }))
      .rejects.toBeInstanceOf(ResourceVersionCapabilityError);
    expect(calls).toHaveLength(0);
    expect(queued).toHaveLength(0);
    expect(ctx.dataset.resourceVersions).toHaveLength(0);
  });

  it.each(["unknown", "present"] as const)("refuses a prior enforcement-proof requirement when presence is %s", async (presence) => {
    const { ctx, calls, queued } = stubContext((call) => ({ data: storedRow(call.params, 6) }));
    markSchemaCapability("append_resource_version_atomic.p_expected_parent_version", presence, ctx.client);
    const options = { expectedParentVersion: 5, requireEnforcementProof: true };
    expect(() => appendResourceVersion(ctx, version(), options)).toThrow(/enforcement is unknown/);
    await expect(persistResourceVersion(ctx, version(), options)).rejects.toThrow(/enforcement is unknown/);
    expect(calls).toHaveLength(0);
    expect(queued).toHaveLength(0);
    expect(ctx.dataset.resourceVersions).toHaveLength(0);
  });

  it("does not let an absent schema on one client suppress another client's guarded request", async () => {
    const first = stubContext((call) => ({ data: storedRow(call.params, 6) }));
    const second = stubContext((call) => ({ data: storedRow(call.params, 6) }));
    markSchemaCapability("append_resource_version_atomic.p_expected_parent_version", "absent", first.ctx.client);
    await persistResourceVersion(second.ctx, version(), { expectedParentVersion: 5 });
    expect(first.calls).toHaveLength(0);
    expect(second.calls[0]!.params.p_expected_parent_version).toBe(5);
    expect(schemaCapabilityState("append_resource_version_atomic.p_expected_parent_version", first.ctx.client)).toBe("absent");
  });

  it("does not attribute an unrelated missing column to CAS merely because the wrapper names the RPC", async () => {
    const { ctx, calls } = stubContext(() => ({ error: { code: "42703", message: 'column "unrelated_field" does not exist' } }));
    await expect(persistResourceVersion(ctx, version(), { expectedParentVersion: 5 })).rejects.toThrow(/unrelated_field/);
    expect(calls).toHaveLength(1);
    expect(schemaCapabilityState("append_resource_version_atomic.p_expected_parent_version", ctx.client)).toBe("unknown");
  });

  it.each([
    { code: "PGRST202", message: "Could not find the function public.append_resource_version_atomic_helper(p_expected_parent_version) in the schema cache" },
    { code: "42703", message: 'column "p_expected_parent_version" does not exist' },
    { code: "42501", message: "permission denied for function public.append_resource_version_atomic in the schema cache" }
  ])("preserves a CAS call failure without poisoning the capability cache ($code: $message)", async (error) => {
    const { ctx, calls } = stubContext(() => ({ error }));
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(persistResourceVersion(ctx, version(), { expectedParentVersion: 5 }))
        .rejects.toThrow(error.message);
      expect(schemaCapabilityState("append_resource_version_atomic.p_expected_parent_version", ctx.client)).toBe("unknown");
    }
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.params.p_expected_parent_version).toBe(5);
  });

  it("does not invent a typed CAS rejection from untyped error prose", async () => {
    const { ctx } = stubContext(() => ({ error: { code: "23514", message: "expected parent version bookkeeping is broken" } }));
    const failure = await persistResourceVersion(ctx, version(), { expectedParentVersion: 5 }).catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(ResourceVersionConflictError);
    expect(schemaCapabilityCompatibility("append_resource_version_atomic.p_expected_parent_version", ctx.client).enforcement).toBe("unknown");
  });

  it("still writes the database-assigned version back onto the caller's record", async () => {
    const { ctx } = stubContext((call) => ({ data: storedRow(call.params, 6) }));
    const record = version();
    await persistResourceVersion(ctx, record, { expectedParentVersion: 5 });
    expect(record.version).toBe(6);
  });
});
