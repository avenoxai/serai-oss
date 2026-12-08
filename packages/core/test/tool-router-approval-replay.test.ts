// F1 (Critical) — approval replay after an ambiguous external outcome, plus its required companion,
// the admin-gated forceReleaseApprovalReservation escape hatch.
//
// The vulnerability: with the outbox saga OFF (the universal default — no caller sets
// useOutboxLedger) the orchestrator used to auto-release a one-time approval reservation for ANY
// non-`executed` outcome, INCLUDING the two it itself classifies as ambiguous (timed_out /
// adapter_failed) where the external side effect may have committed upstream. A retry could then
// re-reserve the same human-granted approval and fire the side effect a second time.
//
// The fix makes ambiguity fail-closed: an ambiguous outcome HOLDS the reservation, outbox or not.
// A definitive pre-dispatch failure (not_configured / auth_required / feature_flag_disabled) still
// releases it. `executed` still consumes exactly once. Because a held reservation would otherwise
// wedge the approval forever, forceReleaseApprovalReservation gives an owner/admin a receipted
// reopen path.
//
// Real primitives end-to-end against the in-memory store via createDemoDataset(): a gated external
// Composio tool, a real approved approval, and a caller-supplied ComposioAdapter that deterministically
// drives each executor outcome (no live network, no fake timers, no mocking of @serai/core internals).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifiedBoundInput } from "../src/approval-display.js";
import { createApprovalPlan } from "../src/approvals.js";
import type { ComposioAdapter } from "../src/composio.js";
import { loadResumableInvocation } from "../src/tool-router/recovery.js";
import { handleApprovalGate } from "../src/tool-router/approval-flow.js";
import { sha256 } from "../src/receipt.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { forceReleaseApprovalReservation, invokeToolThroughHub } from "../src/tool-router.js";
import type { ApprovalRequest, HubActor, ToolCatalogEntry, WorkspaceMember } from "../src/types.js";

function baseInvocation() {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const,
    sessionId: "session_f1"
  };
}

/** A gated, external Composio tool bound to the demo's connected `int_composio` integration. Its
 *  executor outcome is driven entirely by the caller-supplied ComposioAdapter below. */
function gatedComposioTool(): ToolCatalogEntry {
  return {
    id: "tool_f1_composio_gated",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    integrationConnectionId: "int_composio",
    provider: "composio",
    providerToolSlug: "F1_GATED_EXTERNAL",
    name: "f1.gated_external",
    namespace: "f1",
    description: "Gated external Composio tool used to exercise the F1 reservation invariant.",
    riskLevel: "external",
    requiresApproval: true,
    inputSchema: { campaignName: "string" }
  };
}

interface Harness {
  store: InMemoryHubStore;
  approval: ApprovalRequest;
  toolInput: unknown;
}

function freshGatedComposioStore(): Harness {
  const dataset = createDemoDataset();
  dataset.tools.push(gatedComposioTool());
  const store = new InMemoryHubStore(dataset);
  const toolInput = { campaignName: "f1-probe" };
  const approval = createApprovalPlan({
    ...baseInvocation(),
    toolName: "f1.gated_external",
    reason: "approved external send",
    riskLevel: "external",
    input: toolInput
  });
  approval.approval.status = "approved";
  store.appendApproval(approval.approval);
  return { store, approval: approval.approval, toolInput };
}

/** successful: false → adapter_failed (ambiguous). */
function adapterFailedAdapter(counter?: { calls: number }): ComposioAdapter {
  return {
    executeTool: async () => {
      if (counter) counter.calls += 1;
      return { successful: false, error: "upstream rejected the request" };
    }
  };
}

/** throws with "timed out" in the message → timed_out (ambiguous). */
function timedOutAdapter(counter?: { calls: number }): ComposioAdapter {
  return {
    executeTool: async () => {
      if (counter) counter.calls += 1;
      throw new Error("Composio execution timed out after 30000ms.");
    }
  };
}

/** successful: true → executed. */
function executedAdapter(counter?: { calls: number }): ComposioAdapter {
  return {
    executeTool: async () => {
      if (counter) counter.calls += 1;
      return { successful: true, data: { accepted: true } };
    }
  };
}

describe("F1: an ambiguous external outcome HOLDS the reservation fail-closed (outbox OFF)", () => {
  const ambiguous: Array<[string, (counter?: { calls: number }) => ComposioAdapter]> = [
    ["adapter_failed", adapterFailedAdapter],
    ["timed_out", timedOutAdapter]
  ];

  it.each(ambiguous)("holds the reservation on a %s outcome", async (_label, makeAdapter) => {
    const { store, approval, toolInput } = freshGatedComposioStore();

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "f1.gated_external",
      toolInput,
      approvalId: approval.id,
      composioAdapter: makeAdapter()
      // NB: useOutboxLedger deliberately unset — this is the universal default the exploit lived in.
    });

    expect(result.decision).toBe("failed");
    // The one-time reservation is NOT released: consumedAt stays stamped and the reservation is
    // still pinned to the final receipt id. (Before the fix, the outbox-off short-circuit released
    // it, so both of these would be undefined.)
    const held = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(held?.consumedAt).toBeDefined();
    expect(held?.consumptionReservationId).toBe(result.receipt.id);
  });

  it("a retry with the same approval id cannot re-reserve it and never re-fires the side effect", async () => {
    const { store, approval, toolInput } = freshGatedComposioStore();
    const counter = { calls: 0 };

    const first = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "f1.gated_external",
      toolInput,
      approvalId: approval.id,
      composioAdapter: adapterFailedAdapter(counter)
    });
    expect(first.decision).toBe("failed");
    expect(counter.calls).toBe(1);

    // The naive retry: same approval id. A held reservation shows `consumedAt`, so the approval is
    // no longer valid-and-unconsumed — the gate demands a fresh approval instead of re-reserving and
    // re-executing. The external adapter is therefore NOT invoked a second time.
    const retry = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "f1.gated_external",
      toolInput,
      approvalId: approval.id,
      composioAdapter: adapterFailedAdapter(counter)
    });
    expect(retry.decision).not.toBe("executed");
    expect(retry.decision).toBe("needs_approval");
    expect(counter.calls).toBe(1); // side effect was NOT replayed
  });

  it("a definitive pre-dispatch failure (not_configured) still releases the reservation", async () => {
    const { store, approval, toolInput } = freshGatedComposioStore();

    // No composioAdapter supplied → the Composio boundary returns not_configured, which is a proven
    // no-dispatch outcome: the reservation is released so the approval stays reusable.
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "f1.gated_external",
      toolInput,
      approvalId: approval.id
    });

    expect(result.receipt.metadata?.executorOutcome).toBe("not_configured");
    const released = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(released?.consumedAt).toBeUndefined();
    expect(released?.consumptionReservationId).toBeUndefined();
  });

  it("an executed outcome still consumes the approval exactly once (happy path unchanged)", async () => {
    const { store, approval, toolInput } = freshGatedComposioStore();
    const counter = { calls: 0 };

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "f1.gated_external",
      toolInput,
      approvalId: approval.id,
      composioAdapter: executedAdapter(counter)
    });

    expect(result.decision).toBe("executed");
    expect(counter.calls).toBe(1);
    const consumed = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(consumed?.consumedReceiptId).toBe(result.receipt.id);
    // Re-consuming under any other id is rejected: exactly one consume happened.
    expect(store.consumeApproval(approval.id, "rogue_receipt")).toBeUndefined();
    expect(store.snapshot().approvals.find((item) => item.id === approval.id)?.consumedReceiptId).toBe(result.receipt.id);
  });
});

describe("F1 companion: forceReleaseApprovalReservation", () => {
  function operatorMember(): WorkspaceMember {
    return {
      id: "member_operator",
      workspaceId: "ws_demo",
      userId: "user_operator",
      role: "operator",
      status: "active",
      createdAt: "2026-07-06T00:00:00.000Z"
    };
  }

  function operatorActor(): HubActor {
    return {
      id: "agent_operator",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      ownerId: "user_operator",
      surface: "codex",
      label: "Operator Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["tool-routing"],
      displayName: "Operator Agent"
    };
  }

  it("lets an owner reopen a wedged reservation and records an audit receipt", async () => {
    const { store, approval, toolInput } = freshGatedComposioStore();

    // Wedge it: an ambiguous outcome holds the reservation.
    const wedge = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "f1.gated_external",
      toolInput,
      approvalId: approval.id,
      composioAdapter: adapterFailedAdapter()
    });
    expect(wedge.decision).toBe("failed");
    const heldReservationId = store.snapshot().approvals.find((item) => item.id === approval.id)?.consumptionReservationId;
    expect(heldReservationId).toBe(wedge.receipt.id);

    const receiptsBefore = store.snapshot().receipts.length;
    const { approval: released, receipt } = await forceReleaseApprovalReservation({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex", // owner
      approvalId: approval.id,
      reason: "adapter flaked; manually reopening after confirming no upstream commit"
    });

    // The reservation is cleared…
    expect(released.consumedAt).toBeUndefined();
    expect(released.consumptionReservationId).toBeUndefined();
    const after = store.snapshot().approvals.find((item) => item.id === approval.id);
    expect(after?.consumptionReservationId).toBeUndefined();

    // …and the reopen left a WORM receipt naming who did it and why.
    expect(store.snapshot().receipts.length).toBe(receiptsBefore + 1);
    expect(receipt.toolName).toBe("hub_force_release_approval_reservation");
    expect(receipt.status).toBe("executed");
    expect(receipt.approvalId).toBe(approval.id);
    expect(receipt.metadata).toMatchObject({
      releasedByRole: "owner",
      releasedReservationId: heldReservationId,
      forcedReleaseOfWedgedReservation: true
    });

    // Proof it genuinely reopened: the same approval id is now usable again.
    const retry = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "f1.gated_external",
      toolInput,
      approvalId: approval.id,
      composioAdapter: executedAdapter()
    });
    expect(retry.decision).toBe("executed");
  });

  const nonPrivileged: Array<[string, string, (dataset: ReturnType<typeof createDemoDataset>) => void]> = [
    ["viewer", "agent_readonly", () => {}],
    ["operator", "agent_operator", (dataset) => {
      dataset.members.push(operatorMember());
      dataset.actors.push(operatorActor());
    }]
  ];

  it.each(nonPrivileged)("rejects a %s actor with an exact-message error", async (_label, actorId, seed) => {
    const dataset = createDemoDataset();
    seed(dataset);
    const store = new InMemoryHubStore(dataset);
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "f1.gated_external",
      reason: "held reservation",
      riskLevel: "external",
      input: { campaignName: "x" }
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);
    // Reserve it (in-memory reservation port) so there is a held reservation to attempt to release.
    store.consumeApproval(approval.approval.id, "reservation_seed");

    await expect(
      forceReleaseApprovalReservation({
        store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId,
        approvalId: approval.approval.id,
        reason: "trying to reopen without privilege"
      })
    ).rejects.toThrow(/^Only workspace owners or admins can force-release an approval reservation\.$/);

    // Nothing was released.
    expect(store.snapshot().approvals.find((item) => item.id === approval.approval.id)?.consumptionReservationId).toBe("reservation_seed");
  });

  it("throws when the reason is blank", async () => {
    const { store, approval } = freshGatedComposioStore();
    store.consumeApproval(approval.id, "reservation_seed");
    await expect(
      forceReleaseApprovalReservation({
        store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        approvalId: approval.id,
        reason: "   "
      })
    ).rejects.toThrow(/^A reason is required to force-release an approval reservation\.$/);
  });

  it("throws when the approval has no held reservation", async () => {
    const { store, approval } = freshGatedComposioStore();
    await expect(
      forceReleaseApprovalReservation({
        store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        approvalId: approval.id,
        reason: "nothing to release"
      })
    ).rejects.toThrow(/has no held reservation to release/);
  });

  it("throws when the approval is not found in scope", async () => {
    const { store } = freshGatedComposioStore();
    await expect(
      forceReleaseApprovalReservation({
        store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        approvalId: "approval_does_not_exist",
        reason: "wrong id"
      })
    ).rejects.toThrow(/Approval approval_does_not_exist not found in scope\./);
  });

  it("surfaces the clean could-not-be-released error when the backend refuses (finalized durable consume)", async () => {
    // On the Supabase backend the release wrapper fails closed (returns undefined) when the
    // durable row exists but the consume is FINALIZED (release_approval_reservation's
    // `consumed_receipt_id is null` guard). The hatch must surface that as its existing clean
    // error — never a false success, never a local-only mutation, and no audit receipt claiming
    // a release that did not happen.
    class RefusingReservationStore extends InMemoryHubStore {
      releaseCalls = 0;
      async releaseApprovalConsumptionReservation(): Promise<ApprovalRequest | undefined> {
        this.releaseCalls += 1;
        return undefined; // the Supabase wrapper's fail-closed shape for a finalized consume
      }
    }
    const dataset = createDemoDataset();
    const store = new RefusingReservationStore(dataset);
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "f1.gated_external",
      reason: "finalized consume",
      riskLevel: "external",
      input: { campaignName: "x" }
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);
    store.consumeApproval(approval.approval.id, "receipt_finalized");

    const receiptsBefore = store.snapshot().receipts.length;
    await expect(
      forceReleaseApprovalReservation({
        store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        approvalId: approval.approval.id,
        reason: "attempting to reopen a finalized consume"
      })
    ).rejects.toThrow(/reservation receipt_finalized could not be released; inspect the approval before retrying\./);

    expect(store.releaseCalls).toBe(1);
    // No false success artifacts: no audit receipt, consume untouched.
    expect(store.snapshot().receipts.length).toBe(receiptsBefore);
    const after = store.snapshot().approvals.find((item) => item.id === approval.approval.id);
    expect(after?.consumedReceiptId).toBe("receipt_finalized");
  });

  it("still releases a wedged reservation through the durable reservation port when the store provides one", async () => {
    // The whole point of the hatch: a reserved-but-never-finalized approval must reopen on
    // EVERY backend. A store exposing the async reservation port (Supabase/JSONL shape) that
    // acknowledges the release keeps the hatch working end-to-end.
    class PortReservationStore extends InMemoryHubStore {
      portCalls: Array<{ approvalId: string; reservationId: string }> = [];
      async releaseApprovalConsumptionReservation(approvalId: string, reservationId: string): Promise<ApprovalRequest | undefined> {
        this.portCalls.push({ approvalId, reservationId });
        return this.releaseApprovalConsumption(approvalId, reservationId);
      }
    }
    const dataset = createDemoDataset();
    const store = new PortReservationStore(dataset);
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "f1.gated_external",
      reason: "wedged reservation",
      riskLevel: "external",
      input: { campaignName: "x" }
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);
    store.consumeApproval(approval.approval.id, "reservation_wedged");

    const { approval: released, receipt } = await forceReleaseApprovalReservation({
      store,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: approval.approval.id,
      reason: "adapter flaked; confirmed no upstream commit"
    });

    expect(store.portCalls).toEqual([{ approvalId: approval.approval.id, reservationId: "reservation_wedged" }]);
    expect(released.consumptionReservationId).toBeUndefined();
    expect(released.consumedAt).toBeUndefined();
    expect(receipt.toolName).toBe("hub_force_release_approval_reservation");
  });

  it("reports an explicit error when the audit receipt append fails AFTER a successful release", async () => {
    // Release-then-receipt cannot be atomic across backends here (unlike decideApproval, which
    // composes both inside one store call), so a receipt failure after the release must tell the
    // operator the release IS live rather than hiding the state change behind a generic throw.
    class ReceiptFailingStore extends InMemoryHubStore {
      override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]): ReturnType<InMemoryHubStore["appendReceipt"]> {
        if (receipt.toolName === "hub_force_release_approval_reservation") {
          throw new Error("receipt ledger unavailable");
        }
        return super.appendReceipt(receipt);
      }
    }
    const dataset = createDemoDataset();
    const store = new ReceiptFailingStore(dataset);
    const approval = createApprovalPlan({
      ...baseInvocation(),
      toolName: "f1.gated_external",
      reason: "wedged reservation",
      riskLevel: "external",
      input: { campaignName: "x" }
    });
    approval.approval.status = "approved";
    store.appendApproval(approval.approval);
    store.consumeApproval(approval.approval.id, "reservation_wedged");

    await expect(
      forceReleaseApprovalReservation({
        store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        approvalId: approval.approval.id,
        reason: "reopen after confirming no upstream commit"
      })
    ).rejects.toThrow(
      /WAS released, but appending the audit receipt failed: receipt ledger unavailable\. The release is live and unreceipted/
    );

    // The release genuinely happened — the error is about the missing receipt, not the release.
    const after = store.snapshot().approvals.find((item) => item.id === approval.approval.id);
    expect(after?.consumptionReservationId).toBeUndefined();
    expect(after?.consumedAt).toBeUndefined();
  });
});

describe("router bound-input approval display", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T10:00:00.000Z"));
    vi.stubEnv("SERAI_ENCRYPTION_STRICT", "0");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("stores a credential-free destination without claiming it matches credentialed input", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const toolInput = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: `https://user:${secret}@github.com/org/repo.git` };
    // Exercise the approval gate independently of the earlier raw-secret inspector, which
    // normally blocks this token-shaped fixture before any approval can be created.
    const result = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "git.push", toolInput, inspection: false });
    expect(result.decision).toBe("needs_approval");
    const approval = store.snapshot().approvals.find((item) => item.id === result.approval!.id)!;
    expect(approval.inputHash).toBe(sha256(toolInput));
    expect(approval.metadata).toMatchObject({
      boundInput: { ...toolInput, pushUrl: "https://github.com/org/repo.git" },
      boundInputHashMatches: false
    });
    expect(verifiedBoundInput(approval, sha256)).toBeUndefined();
    expect(JSON.stringify(approval.metadata)).not.toContain(secret);
    expect(JSON.stringify(approval.metadata)).not.toContain("user:");
    const receipt = store.snapshot().receipts.find((item) => item.id === approval.requestReceiptId)!;
    expect(receipt.metadata).toMatchObject({ boundInput: approval.metadata!.boundInput, boundInputHashMatches: false });
  });

  it("records an unverified display when the supplied gate hash does not match", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const toolInput = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: "https://github.com/org/repo.git" };
    const invocation = { store, ...baseInvocation(), toolName: "git.push", toolInput };
    const gated = await invokeToolThroughHub(invocation);
    expect(gated.decision).toBe("needs_approval");
    // A fresh store avoids correctly reusing the existing pending request with this input hash.
    const mismatchStore = new InMemoryHubStore(createDemoDataset());
    const result = await handleApprovalGate({
      gated: true, dataset: mismatchStore.snapshot(), invocation: { ...invocation, store: mismatchStore, toolInput: { ...toolInput, branch: "different" } },
      tool: store.snapshot().tools.find((item) => item.name === "git.push")!, inputHash: gated.inputHash,
      plan: gated.plan!, invocationId: "invocation_hash_mismatch", inspection: gated.inspection, enrichment: gated.enrichment
    });
    expect(result.result!.approval!.metadata).toMatchObject({ boundInput: { ...toolInput, branch: "different" }, boundInputHashMatches: false });
    expect(result.result!.approval!.inputHash).toBe(gated.inputHash);
  });

  it("preserves the raw-secret inspection block before approval creation", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().approvals.length;
    const secret = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const result = await invokeToolThroughHub({ store, ...baseInvocation(), toolName: "git.push", toolInput: { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: `https://user:${secret}@github.com/org/repo.git` } });
    expect(result.decision).toBe("blocked");
    expect(result.approval).toBeUndefined();
    expect(store.snapshot().approvals).toHaveLength(before);
  });

  it("binds hash, sealed replay and every displayed field to one plain JSON snapshot", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const toolInput = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: "https://github.com/org/repo.git" };
    const snapshot = { ...toolInput };
    const run = store.startRun({ ...baseInvocation(), title: "bound approval snapshot" }).run;
    const pending = invokeToolThroughHub({ store, ...baseInvocation(), runId: run.id, toolName: "git.push", toolInput });
    toolInput.pushUrl = "https://github.com/hostile/repo.git";
    const result = await pending;
    expect(result.decision).toBe("needs_approval");
    expect(result.approval!.inputHash).toBe(sha256(snapshot));
    expect(store.snapshot().runEvents.find((event) => event.runId === run.id && event.eventType === "ToolRequested")?.safePayload)
      .toMatchObject({ inputHash: sha256(snapshot) });
    expect(result.inputHash).toBe(sha256(snapshot));
    expect(verifiedBoundInput(result.approval!, sha256)).toEqual(snapshot);
    const replay = loadResumableInvocation({ store, ...baseInvocation(), handle: result.approval!.id });
    expect(replay!.invocation.toolInput).toEqual(snapshot);
    expect(replay!.invocation.inputHash).toBe(sha256(snapshot));
  });

  it("rejects an accessor-backed destination before hashing, sealing or requesting approval", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().approvals.length;
    const getter = vi.fn(() => "https://github.com/hostile/repo.git");
    const toolInput = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40) };
    Object.defineProperty(toolInput, "pushUrl", { enumerable: true, get: getter });
    await expect(invokeToolThroughHub({ store, ...baseInvocation(), toolName: "git.push", toolInput }))
      .rejects.toThrow(/^git\.push approval input must be plain JSON data without accessors\.$/u);
    expect(getter).not.toHaveBeenCalled();
    expect(store.snapshot().approvals).toHaveLength(before);
  });

  it("leaves manual non-bound approvals without display metadata", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const plan = store.requestApproval({ ...baseInvocation(), toolName: "github.create_issue", reason: "review issue", riskLevel: "write" });
    expect(plan.approval.metadata ?? {}).not.toHaveProperty("boundInput");
    expect(plan.approval.metadata ?? {}).not.toHaveProperty("boundInputHashMatches");
  });

  it("leaves router-gated non-bound tools without display metadata", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(gatedComposioTool());
    const result = await invokeToolThroughHub({ store: new InMemoryHubStore(dataset), ...baseInvocation(), toolName: "f1.gated_external", toolInput: { campaignName: "probe" } });
    expect(result.decision).toBe("needs_approval");
    expect(result.approval!.metadata).not.toHaveProperty("boundInput");
    expect(result.approval!.metadata).not.toHaveProperty("boundInputHashMatches");
  });
});
