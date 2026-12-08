import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposioAdapter } from "../src/composio.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { getInvocationStatus, invokeToolThroughHub, resumeInvocation } from "../src/tool-router.js";
import type { ApprovalRequest, ToolCatalogEntry } from "../src/types.js";

function scope() {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const
  };
}

function resumableTool(): ToolCatalogEntry {
  return {
    id: "tool_approval_resume",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    integrationConnectionId: "int_composio",
    provider: "composio",
    providerToolSlug: "APPROVAL_RESUME",
    name: "approval.resume_external",
    namespace: "approval",
    description: "Gated tool used to verify exact invocation resume.",
    riskLevel: "external",
    requiresApproval: true,
    inputSchema: { type: "object" }
  };
}

function freshStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.tools.push(resumableTool());
  return new InMemoryHubStore(dataset);
}

function decide(store: InMemoryHubStore, approval: ApprovalRequest, decision: "approved" | "rejected") {
  store.decideApproval({
    ...scope(),
    approvalId: approval.id,
    decision,
    decidedBy: "user_avenox",
    reason: decision === "approved" ? "approved for resume" : "resume denied",
    ownerOverride: true
  });
}

async function requestHandle(
  store: InMemoryHubStore,
  toolInput: unknown,
  idempotencyKey?: string,
  options: { inspection?: false } = {}
) {
  const result = await invokeToolThroughHub({
    store,
    ...scope(),
    sessionId: "session_approval_resume",
    toolName: "approval.resume_external",
    toolInput,
    idempotencyKey,
    ...options,
    enrichment: false
  });
  expect(result.decision).toBe("needs_approval");
  expect(result.resumeHandle).toBe(result.approval?.id);
  if (!result.approval || !result.resumeHandle) throw new Error("missing resumable approval");
  return { result, approval: result.approval, handle: result.resumeHandle };
}

describe("approval invocation resume handles", () => {
  it("persists a sealed invocation reference on the receipted approval and returns its id as the handle", async () => {
    const store = freshStore();
    const toolInput = { message: "original bytes", nested: { order: [3, 1, 2] } };
    const { result, approval, handle } = await requestHandle(store, toolInput, "resume-once");

    const persisted = approval.metadata?.resumableInvocation as Record<string, unknown>;
    expect(persisted).toMatchObject({
      version: 2,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_approval_resume",
      toolName: "approval.resume_external",
      inputHash: sha256(toolInput),
      idempotencyKey: "resume-once"
    });
    expect(persisted.toolInput).toBeUndefined();
    expect(persisted.toolInputPayloadId).toEqual(expect.any(String));
    expect(JSON.stringify(approval.metadata)).not.toContain("original bytes");
    expect(store.snapshot().encryptedPayloads).toContainEqual(expect.objectContaining({
      id: persisted.toolInputPayloadId,
      resourceType: "tool-invocation-replay",
      resourceId: handle,
      sensitivity: "secret",
      contentHash: expect.any(String)
    }));
    expect(approval.requestHash).toBeTruthy();
    expect(result.receipt.metadata?.resumeHandle).toBe(handle);
    expect(result.approvalReceipt?.approvalId).toBe(handle);
    expect(result.approvalReceipt?.idempotencyKey).toBe("resume-once:approval-request");
    expect(store.snapshot().receipts.filter((item) => item.id === result.approvalReceipt?.id)).toHaveLength(1);
  });

  it("keeps raw credentials out of approval metadata while replaying the sealed input exactly", async () => {
    const store = freshStore();
    const fakeToken = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    const originalInput = { authorization: fakeToken, nested: { value: "preserved" } };
    const { approval, handle } = await requestHandle(store, originalInput, undefined, { inspection: false });

    expect(JSON.stringify(approval.metadata)).not.toContain(fakeToken);
    expect(JSON.stringify(store.snapshot())).not.toContain(fakeToken);
    decide(store, approval, "approved");
    const observed: unknown[] = [];
    const resumed = await resumeInvocation({
      store,
      ...scope(),
      resumeHandle: handle,
      composioAdapter: {
        executeTool: async (input) => {
          observed.push(input.arguments);
          return { successful: true, data: { accepted: true } };
        }
      }
    });

    expect(resumed.status).toBe("resumed");
    expect(observed).toEqual([originalInput]);
  });

  it("rejects malformed enrichment restored from persisted approval metadata before dispatch", async () => {
    const store = freshStore();
    const { approval, handle } = await requestHandle(store, { payload: "tampered-enrichment" });
    const persisted = approval.metadata?.resumableInvocation as Record<string, unknown>;
    persisted.enrichment = { mode: "off", unexpected: true };
    decide(store, approval, "approved");
    const receiptsBefore = store.snapshot().receipts.length;
    const executeTool = vi.fn(async () => ({ successful: true, data: { shouldNotRun: true } }));

    await expect(resumeInvocation({
      store,
      ...scope(),
      resumeHandle: handle,
      composioAdapter: { executeTool }
    })).rejects.toThrow(/enrichment\.unexpected.*not accepted/i);

    expect(executeTool).not.toHaveBeenCalled();
    expect(store.snapshot().receipts).toHaveLength(receiptsBefore);
  });

  it("removes the unused sealed payload when approval deduplication reuses an existing request", async () => {
    const store = freshStore();
    const input = { payload: "same-request" };
    const first = await requestHandle(store, input, "dedupe-sealed-replay");
    const payloadIdsAfterFirst = store.snapshot().encryptedPayloads.map((payload) => payload.id);

    const second = await requestHandle(store, input, "dedupe-sealed-replay");

    expect(second.handle).toBe(first.handle);
    expect(store.snapshot().encryptedPayloads.map((payload) => payload.id)).toEqual(payloadIdsAfterFirst);
  });

  it.each(["missing", "wrong-project", "hash-mismatch"])("fails closed when the sealed replay payload is %s", async (failure) => {
    const store = freshStore();
    const { approval, handle } = await requestHandle(store, { payload: failure });
    const metadata = approval.metadata?.resumableInvocation as Record<string, unknown>;
    const payloadId = String(metadata.toolInputPayloadId);
    const payload = store.snapshot().encryptedPayloads.find((item) => item.id === payloadId);
    if (!payload) throw new Error("missing replay payload fixture");
    if (failure === "missing") store.deleteEncryptedPayload(payloadId);
    if (failure === "wrong-project") payload.projectId = "proj_other";
    if (failure === "hash-mismatch") payload.aad.inputHash = "different";
    decide(store, approval, "approved");

    const resumed = await resumeInvocation({
      store,
      ...scope(),
      resumeHandle: handle,
      composioAdapter: { executeTool: async () => ({ successful: true, data: { shouldNotRun: true } }) }
    });

    // G096 (triage-0821): flipped from `resume_unknown`. The approval row IS in the
    // caller's scope; only its sealed replay is unreadable, and reporting a scope miss
    // sent the caller to check the wrong thing. Failing closed is unchanged.
    expect(resumed.status).toBe("resume_unreadable");
    expect(resumed).toMatchObject({ approvalId: approval.id });
    expect(resumed.reason).toMatch(/sealed replay payload|approved input hash/);
  });

  it("separates malformed replay metadata from an approval that never carried one", async () => {
    const store = freshStore();
    const malformed = await requestHandle(store, { payload: "malformed-probe" });
    decide(store, malformed.approval, "approved");
    (malformed.approval.metadata!.resumableInvocation as Record<string, unknown>).version = 3;
    const unreadable = getInvocationStatus({ ...scope(), store, handle: malformed.handle });
    expect(unreadable.status).toBe("resume_unreadable");
    expect(unreadable.reason).toMatch(/malformed/);

    const absent = await requestHandle(store, { payload: "absent-probe" });
    decide(store, absent.approval, "approved");
    delete absent.approval.metadata!.resumableInvocation;
    const missing = getInvocationStatus({ ...scope(), store, handle: absent.handle });
    expect(missing.status).toBe("resume_unknown");
    expect(missing.reason).toMatch(/No resumable invocation exists/);
  });

  it("still reports resume_unknown for a handle that is not in the caller's actor scope", async () => {
    const store = freshStore();
    const { approval, handle } = await requestHandle(store, { payload: "scope-probe" });
    decide(store, approval, "approved");

    const wrongActor = getInvocationStatus({ ...scope(), store, actorId: "agent_claude_code", handle });
    expect(wrongActor.status).toBe("resume_unknown");
    expect(wrongActor.reason).toMatch(/No resumable invocation exists/);
    expect(getInvocationStatus({ ...scope(), store, handle: "missing-handle" }).status).toBe("resume_unknown");
  });

  it("rejects oversized replay input before creating an approval or encrypted payload", async () => {
    const store = freshStore();
    const approvalsBefore = store.snapshot().approvals.length;
    const payloadsBefore = store.snapshot().encryptedPayloads.length;

    await expect(requestHandle(store, { payload: "x".repeat(70_000) })).rejects.toThrow(/65536-byte sealed replay limit/);

    expect(store.snapshot().approvals).toHaveLength(approvalsBefore);
    expect(store.snapshot().encryptedPayloads).toHaveLength(payloadsBefore);
  });

  it("executes the original input after approval and consumes the handle exactly once", async () => {
    const store = freshStore();
    const originalInput = { payload: { exact: "original" }, count: 7 };
    const { approval, handle } = await requestHandle(store, originalInput, "resume-exact-input");
    decide(store, approval, "approved");
    const observed: unknown[] = [];
    const adapter: ComposioAdapter = {
      executeTool: async (input) => {
        observed.push(input.arguments);
        return { successful: true, data: { accepted: true } };
      }
    };

    const resumed = await resumeInvocation({ store, ...scope(), resumeHandle: handle, composioAdapter: adapter });
    expect(resumed.status).toBe("resumed");
    if (resumed.status !== "resumed") throw new Error(resumed.reason);
    expect(resumed.decision).toBe("executed");
    expect(resumed.inputHash).toBe(sha256(originalInput));
    expect(observed).toEqual([originalInput]);
    expect(store.snapshot().approvals.find((item) => item.id === handle)?.consumedReceiptId).toBe(resumed.receipt.id);

    const second = await resumeInvocation({ store, ...scope(), resumeHandle: handle, composioAdapter: adapter });
    expect(second.status).toBe("resume_already_executed");
    expect(observed).toHaveLength(1);
  });

  it.each([
    ["adapter_failed", {
      executeTool: async () => ({ successful: false, error: "upstream outcome unknown" })
    } satisfies ComposioAdapter],
    ["timed_out", {
      executeTool: async () => { throw new Error("Composio execution timed out after 30000ms."); }
    } satisfies ComposioAdapter]
  ])("reports a held %s reservation as outcome-ambiguous, not executed", async (_outcome, adapter) => {
    const store = freshStore();
    const { approval, handle } = await requestHandle(store, { payload: _outcome });
    decide(store, approval, "approved");

    const resumed = await resumeInvocation({ store, ...scope(), resumeHandle: handle, composioAdapter: adapter });
    expect(resumed.status).toBe("resumed");
    if (resumed.status !== "resumed") throw new Error(resumed.reason);
    expect(resumed.decision).toBe("failed");

    expect(getInvocationStatus({ store, ...scope(), handle })).toMatchObject({
      status: "resume_outcome_ambiguous",
      finalReceiptId: resumed.receipt.id,
      reservationReceiptId: resumed.receipt.id
    });
  });

  it("reports an unmatched held reservation without claiming execution", async () => {
    const store = freshStore();
    const { approval, handle } = await requestHandle(store, { payload: "reserved" });
    decide(store, approval, "approved");
    expect(store.consumeApproval(handle, "receipt_reserved_without_final")).toMatchObject({
      consumptionReservationId: "receipt_reserved_without_final"
    });

    expect(getInvocationStatus({ store, ...scope(), handle })).toMatchObject({
      status: "resume_reserved",
      reservationReceiptId: "receipt_reserved_without_final"
    });
  });

  it("returns honest pending, denied, expired, and unknown status without dispatch", async () => {
    const store = freshStore();
    const calls = { count: 0 };
    const adapter: ComposioAdapter = {
      executeTool: async () => {
        calls.count += 1;
        return { successful: true, data: { ok: true } };
      }
    };

    const pending = await requestHandle(store, { state: "pending" });
    expect((await resumeInvocation({ store, ...scope(), resumeHandle: pending.handle, composioAdapter: adapter })).status)
      .toBe("resume_pending");

    const denied = await requestHandle(store, { state: "denied" });
    decide(store, denied.approval, "rejected");
    expect((await resumeInvocation({ store, ...scope(), resumeHandle: denied.handle, composioAdapter: adapter })).status)
      .toBe("resume_denied");

    const expired = await requestHandle(store, { state: "expired" });
    expired.approval.expiresAt = "2026-01-01T00:00:00.000Z";
    expect(getInvocationStatus({ ...scope(), store, handle: expired.handle, now: "2026-01-02T00:00:00.000Z" }).status)
      .toBe("resume_expired");

    expect((await resumeInvocation({ store, ...scope(), resumeHandle: "missing-handle", composioAdapter: adapter })).status)
      .toBe("resume_unknown");
    expect(calls.count).toBe(0);
  });

  it("rejects ambiguous hub_invoke_tool calls that combine resumeHandle with authored invocation fields", async () => {
    const store = freshStore();
    await expect(invokeToolThroughHub({
      store,
      ...scope(),
      resumeHandle: "handle",
      toolName: "approval.resume_external"
    } as never)).rejects.toThrow(/resumeHandle cannot be combined with toolName/i);
  });
});

describe("resume status honours the two approval lifetimes", () => {
  const FRIDAY_EVENING = "2026-09-18T18:00:00.000Z";
  const HOUR = 3_600_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(FRIDAY_EVENING));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function fridayRequestApprovedOnMonday() {
    const store = freshStore();
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const { approval, handle } = await requestHandle(store, { state: "friday" });
    // Stamped at request time by the gate itself, not by this test.
    expect(approval.metadata?.lifetime).toEqual({ kind: "gate", grantTtlMinutes: 1440 });
    expect(approval.expiresAt).toBe(new Date(requestedAtMs + 7 * 24 * HOUR).toISOString());

    const decidedAtMs = requestedAtMs + 60 * HOUR;
    vi.setSystemTime(new Date(decidedAtMs));
    decide(store, approval, "approved");
    return { store, handle, requestedAtMs, decidedAtMs };
  }

  it("reports resume_resumable an hour after a Monday decision on a Friday request", async () => {
    const { store, handle, requestedAtMs } = await fridayRequestApprovedOnMonday();

    const status = getInvocationStatus({
      ...scope(),
      store,
      handle,
      now: new Date(requestedAtMs + 61 * HOUR).toISOString()
    });
    expect(status.status).toBe("resume_resumable");
  });

  it("reports resume_expired only once the 24-hour grant has lapsed, not before", async () => {
    const { store, handle, decidedAtMs } = await fridayRequestApprovedOnMonday();

    expect(getInvocationStatus({
      ...scope(),
      store,
      handle,
      now: new Date(decidedAtMs + 24 * HOUR - 1).toISOString()
    }).status).toBe("resume_resumable");

    expect(getInvocationStatus({
      ...scope(),
      store,
      handle,
      now: new Date(decidedAtMs + 24 * HOUR).toISOString()
    }).status).toBe("resume_expired");
  });

  it("still reports resume_expired for a pending request past its wait deadline", async () => {
    const store = freshStore();
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const { handle } = await requestHandle(store, { state: "unanswered" });

    expect(getInvocationStatus({
      ...scope(),
      store,
      handle,
      now: new Date(requestedAtMs + 7 * 24 * HOUR - 1).toISOString()
    }).status).toBe("resume_pending");
    expect(getInvocationStatus({
      ...scope(),
      store,
      handle,
      now: new Date(requestedAtMs + 7 * 24 * HOUR).toISOString()
    }).status).toBe("resume_expired");
  });

  it("refuses to resume a request that lapsed before the human decided", async () => {
    const store = freshStore();
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const { approval, handle } = await requestHandle(store, { state: "lapsed" });

    const lateMs = requestedAtMs + 7 * 24 * HOUR + HOUR;
    vi.setSystemTime(new Date(lateMs));
    // B-C3-LAPSED-APPROVAL-DECISION: the store now refuses to GRANT a lapsed pending row at all,
    // so the late decision this test used to make no longer exists as a new state.
    expect(() => decide(store, approval, "approved")).toThrow(
      new RegExp(`^Approval ${approval.id} lapsed at .* Request a new approval before deciding it\\.$`)
    );
    const stored = store.snapshot().approvals.find((item) => item.id === approval.id)!;
    expect(stored.status).toBe("pending");
    // Rows decided late BEFORE that guard are still in durable stores. The lifetime rule is what
    // keeps one of those from becoming a usable grant, so it stays pinned on such a row.
    Object.assign(stored, { status: "approved", decidedBy: "user_avenox", decidedAt: new Date(lateMs).toISOString() });
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.status).toBe("approved");

    expect(getInvocationStatus({
      ...scope(),
      store,
      handle,
      now: new Date(lateMs + 60_000).toISOString()
    }).status).toBe("resume_expired");
  });

  it("caps a late grant at the wait deadline: approved at day 6 h23, resume_expired at day 7 exactly", async () => {
    const store = freshStore();
    const requestedAtMs = Date.parse(FRIDAY_EVENING);
    const { approval, handle } = await requestHandle(store, { state: "approved-late" });

    const decidedAtMs = requestedAtMs + 6 * 24 * HOUR + 23 * HOUR;
    vi.setSystemTime(new Date(decidedAtMs));
    decide(store, approval, "approved");

    // Half an hour after the decision — inside the 24-hour grant AND inside the 7-day wait.
    expect(getInvocationStatus({
      ...scope(),
      store,
      handle,
      now: new Date(requestedAtMs + 6 * 24 * HOUR + 23.5 * HOUR).toISOString()
    }).status).toBe("resume_resumable");

    expect(getInvocationStatus({
      ...scope(), store, handle, now: new Date(requestedAtMs + 7 * 24 * HOUR - 1).toISOString()
    }).status).toBe("resume_resumable");

    // Day 7 exactly: the wait deadline caps the grant, which would otherwise have run 23 more hours.
    expect(decidedAtMs + 24 * HOUR).toBeGreaterThan(requestedAtMs + 7 * 24 * HOUR);
    expect(getInvocationStatus({
      ...scope(), store, handle, now: new Date(requestedAtMs + 7 * 24 * HOUR).toISOString()
    }).status).toBe("resume_expired");
  });

  it("rejects an unparsable resume clock instead of reading it as 'not expired'", async () => {
    const store = freshStore();
    const { handle } = await requestHandle(store, { state: "bad-clock" });

    expect(() => getInvocationStatus({ ...scope(), store, handle, now: "not-a-timestamp" }))
      .toThrow(/^Invalid invocation resume clock: not-a-timestamp$/);
    // Same shape as the sweep's guard, so both read alike in an operator's terminal.
    expect(() => getInvocationStatus({ ...scope(), store, handle, now: "" }))
      .toThrow(/^Invalid invocation resume clock: $/);
  });
});
