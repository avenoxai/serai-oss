import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { createApprovalPlan, createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleGovernanceCommand } from "../src/handlers/governance.js";

// F1 escape hatch (security-audit-consolidated-2026-07-06 §F1): `approval:release-reservation` reopens a
// one-time approval whose reservation was left held by the fail-closed ambiguous-outcome path. It is
// owner/admin-gated and receipted. Demo actors: `agent_codex` → user_avenox (workspace owner, privileged);
// `agent_readonly` → user_reader (viewer, unprivileged).
const WS = "ws_demo";
const PROJECT = "proj_serai";
const OWNER_ACTOR = "agent_codex";
const VIEWER_ACTOR = "agent_readonly";

function baseInput(
  command: string,
  flags: Record<string, unknown>,
  store: InMemoryHubStore,
  actorId = OWNER_ACTOR
) {
  return { command, flags, runtimeStore: store, workspaceId: WS, projectId: PROJECT, actorId };
}

/** Create an approval and wedge a held consumption reservation on it (the F1 stuck state). */
function seedWedgedApproval(store: InMemoryHubStore): { approvalId: string; reservationId: string } {
  store.snapshot().approvals = [];
  const plan = createApprovalPlan({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: OWNER_ACTOR,
    toolName: "github.push_branch",
    reason: "gated push",
    riskLevel: "write"
  });
  store.appendApproval(plan.approval);
  // Human approvals must be approved before a consumption reservation can be held.
  store.decideApproval({ workspaceId: WS, projectId: PROJECT, actorId: OWNER_ACTOR,
    approvalId: plan.approval.id, decision: "approved", ownerOverride: true });
  const reservationId = randomUUID();
  // Reserving in-memory sets consumptionReservationId — the same wedge the orchestrator leaves behind
  // when an ambiguous executor outcome fail-closes without auto-releasing.
  expect(store.consumeApproval(plan.approval.id, reservationId)).toBeDefined();
  return { approvalId: plan.approval.id, reservationId };
}

describe("handleGovernanceCommand — approval:release-reservation", () => {
  it("owner/admin releases a wedged reservation and reports the audit receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { approvalId, reservationId } = seedWedgedApproval(store);

    const result = (await handleGovernanceCommand(
      baseInput(
        "approval:release-reservation",
        { approval: approvalId, reason: "adapter timed out; verified upstream no-op" },
        store
      )
    )) as {
      released: { approvalId: string; receiptId: string; reason: string };
      approval: { id: string };
      receipt: { id: string };
    };

    expect(result.released.approvalId).toBe(approvalId);
    expect(result.released.receiptId).toBe(result.receipt.id);
    expect(result.released.reason).toBe("adapter timed out; verified upstream no-op");

    // The reservation is actually cleared so the approval can be re-reserved by an intentional retry.
    const approvalAfter = store.snapshot().approvals.find((item) => item.id === approvalId);
    expect(approvalAfter?.consumptionReservationId).toBeUndefined();
    expect(approvalAfter?.consumedReceiptId).toBeUndefined();

    // A WORM audit receipt names who released it and marks it as the F1 wedged-reservation reopening.
    const receipt = store.snapshot().receipts.find((item) => item.id === result.receipt.id);
    expect(receipt?.toolName).toBe("hub_force_release_approval_reservation");
    expect(receipt?.metadata?.forcedReleaseOfWedgedReservation).toBe(true);
    expect(receipt?.metadata?.releasedReservationId).toBe(reservationId);
    expect(receipt?.metadata?.reason).toBe("adapter timed out; verified upstream no-op");
  });

  it("rejects a viewer actor with the governance-privilege error (no release, no receipt)", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { approvalId } = seedWedgedApproval(store);

    await expect(
      handleGovernanceCommand(
        baseInput(
          "approval:release-reservation",
          { approval: approvalId, reason: "not my call to make" },
          store,
          VIEWER_ACTOR
        )
      )
    ).rejects.toThrow(/Only workspace owners or admins can force-release an approval reservation\./);

    // The wedge survives — a rejected actor changed nothing.
    const approvalAfter = store.snapshot().approvals.find((item) => item.id === approvalId);
    expect(approvalAfter?.consumptionReservationId).toBeDefined();
    expect(
      store.snapshot().receipts.some((item) => item.toolName === "hub_force_release_approval_reservation")
    ).toBe(false);
  });

  it("requires --approval <id>", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(
      handleGovernanceCommand(baseInput("approval:release-reservation", { reason: "why" }, store))
    ).rejects.toThrow(/approval release-reservation requires --approval <id>\./);
  });

  it("requires a non-blank --reason", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { approvalId } = seedWedgedApproval(store);
    await expect(
      handleGovernanceCommand(
        baseInput("approval:release-reservation", { approval: approvalId, reason: "   " }, store)
      )
    ).rejects.toThrow(/approval release-reservation requires --reason/);
  });

  it("surfaces a clean error for an unknown approval id", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().approvals = [];
    const missing = randomUUID();
    await expect(
      handleGovernanceCommand(
        baseInput("approval:release-reservation", { approval: missing, reason: "release it" }, store)
      )
    ).rejects.toThrow(new RegExp(`Approval ${missing} not found in scope\\.`));
  });

  it("surfaces a clean error when the approval has no held reservation", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.snapshot().approvals = [];
    const plan = createApprovalPlan({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: OWNER_ACTOR,
      toolName: "github.push_branch",
      reason: "gated push",
      riskLevel: "write"
    });
    store.appendApproval(plan.approval); // appended but never reserved → nothing to release

    await expect(
      handleGovernanceCommand(
        baseInput("approval:release-reservation", { approval: plan.approval.id, reason: "release it" }, store)
      )
    ).rejects.toThrow(/has no held reservation to release\./);
  });
});
