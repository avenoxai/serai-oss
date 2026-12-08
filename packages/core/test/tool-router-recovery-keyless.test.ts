// F2 (High) — a crash after an external side effect must never leave the WORM ledger without a
// durable final marker.
//
// Before the fix, persistPostSideEffectRecovery early-returned whenever the invocation had neither
// an idempotencyKey nor an approvalId (the recovery key derived only from those two). So a plain
// keyless external/destructive call that dispatched its side effect and then crashed before the
// final receipt left only a `planned` attempt receipt — the ledger lost the outcome entirely.
//
// The fix makes the recovery marker UNCONDITIONAL for external/destructive tools: with no key to
// derive from, it falls back to an invocation-id-derived key so a "side effect dispatched, outcome
// unknown/committed" record always exists. A keyless retry gets a fresh invocation id and therefore
// (correctly) cannot match the marker — durability is the goal, not dedupe. Keyed calls are
// untouched: same `<key>:recovery` marker, same replay/finalize behavior.
//
// Real primitives end-to-end against the in-memory store via createDemoDataset(): a keyless external
// Composio call is allowed to execute through an owner-confirmed always_allow trust preset, and the
// caller-supplied ComposioAdapter drives the executor outcome.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposioAdapter } from "../src/composio.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { createToolTrustPreset } from "../src/trust-presets.js";
import type { ToolCallReceipt, ToolCatalogEntry } from "../src/types.js";

function baseInvocation() {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex" as const,
    sessionId: "session_f2"
  };
}

/** An external Composio tool bound to the demo's connected `int_composio` integration. */
function externalComposioTool(): ToolCatalogEntry {
  return {
    id: "tool_f2_composio_external",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    integrationConnectionId: "int_composio",
    provider: "composio",
    providerToolSlug: "F2_EXTERNAL",
    name: "f2.external",
    namespace: "f2",
    description: "External Composio tool used to exercise the F2 durable-recovery marker.",
    riskLevel: "external",
    requiresApproval: true,
    inputSchema: { campaignName: "string" }
  };
}

/** Owner-confirmed always_allow preset so the gated external tool can execute keyless. */
function allowExternalKeyless(dataset: ReturnType<typeof createDemoDataset>): void {
  const { preset } = createToolTrustPreset({
    dataset,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex", // owner
    toolPattern: "f2.external",
    riskLevel: "external",
    decision: "always_allow",
    reason: "test-only: allow keyless external execution to exercise the recovery marker",
    adminOwnerConfirmation: true
  });
  dataset.toolTrustPresets.push(preset);
}

function executedAdapter(counter?: { calls: number }): ComposioAdapter {
  return {
    executeTool: async () => {
      if (counter) counter.calls += 1;
      return { successful: true, data: { accepted: true } };
    }
  };
}

function recoveryMarkers(receipts: ToolCallReceipt[]): ToolCallReceipt[] {
  return receipts.filter(
    (receipt) =>
      receipt.metadata?.attemptStage === "after_execution" &&
      receipt.metadata?.attemptPurpose === "post_side_effect_recovery"
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

describe("F2: keyless external call gets a durable recovery marker", () => {
  it("writes an invocation-id-keyed recovery marker plus the final receipt for a keyless external execute", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(externalComposioTool());
    allowExternalKeyless(dataset);
    const store = new InMemoryHubStore(dataset);

    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "f2.external",
      toolInput: { campaignName: "keyless" },
      composioAdapter: executedAdapter()
      // No idempotencyKey, no approvalId — the exact "plain keyless external call" F2 is about.
    });

    expect(result.decision).toBe("executed");

    const markers = recoveryMarkers(store.snapshot().receipts);
    expect(markers).toHaveLength(1);
    const marker = markers[0]!;
    // The marker is keyed on the invocation id (there was no caller key to derive from) …
    expect(marker.idempotencyKey).toMatch(/^invocation:[0-9a-f-]+:recovery$/);
    expect(marker.status).toBe("planned");
    // …and it pins the same final receipt the durable execution record was appended under.
    expect(marker.metadata?.finalReceiptId).toBe(result.receipt.id);
    expect(marker.metadata?.receiptStatus).toBe("executed");
    // The final (durable-truth) receipt exists alongside the marker.
    expect(store.snapshot().receipts.some((receipt) => receipt.id === result.receipt.id)).toBe(true);
  });

  it("does not match a keyless retry (new invocation id) when inspection allows re-execution", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(externalComposioTool());
    allowExternalKeyless(dataset);
    const store = new InMemoryHubStore(dataset);
    const counter = { calls: 0 };

    const first = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "f2.external",
      toolInput: { campaignName: "keyless" },
      composioAdapter: executedAdapter(counter)
    });
    expect(first.decision).toBe("executed");
    expect(counter.calls).toBe(1);

    // A keyless retry cannot be matched against the prior marker by definition (fresh invocation id),
    // so clean inspection lets it execute again rather than recover a prior finalization. Isolate
    // recovery from repetition's approval gate, covered below with the default inspectors.
    const second = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "f2.external",
      toolInput: { campaignName: "keyless" },
      inspection: { inspectorKinds: ["credential_exposure", "egress", "destructive_shell", "prompt_injection"] },
      composioAdapter: executedAdapter(counter)
    });
    expect(second.decision).toBe("executed");
    expect(counter.calls).toBe(2);
    expect(second.receipt.id).not.toBe(first.receipt.id);
    expect(recoveryMarkers(store.snapshot().receipts)).toHaveLength(2);
  });

  it("requires approval for a repeated keyless input despite an always_allow preset", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(externalComposioTool());
    allowExternalKeyless(dataset);
    const store = new InMemoryHubStore(dataset);
    const counter = { calls: 0 };
    const invocation = {
      store,
      ...baseInvocation(),
      toolName: "f2.external",
      toolInput: { campaignName: "keyless" },
      composioAdapter: executedAdapter(counter)
    };
    const first = await invokeToolThroughHub(invocation);
    expect(first.decision).toBe("executed");

    const second = await invokeToolThroughHub(invocation);

    expect(second.inspection.summary.hasRepetition).toBe(true);
    expect(second.inspection.summary.recommendedAction).toBe("needs_approval");
    expect(second.decision).toBe("needs_approval");
    expect(counter.calls).toBe(1);
    expect(recoveryMarkers(store.snapshot().receipts)).toHaveLength(1);
  });
});

describe("F2: keyed and non-external behavior is unchanged", () => {
  it("keeps the keyed `<key>:recovery` marker and idempotent replay for a keyed external call", async () => {
    const dataset = createDemoDataset();
    dataset.tools.push(externalComposioTool());
    allowExternalKeyless(dataset);
    const store = new InMemoryHubStore(dataset);
    const counter = { calls: 0 };
    const idempotencyKey = "f2-key-abc";

    const first = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "f2.external",
      toolInput: { campaignName: "keyed" },
      idempotencyKey,
      composioAdapter: executedAdapter(counter)
    });
    expect(first.decision).toBe("executed");
    expect(counter.calls).toBe(1);

    // The marker is keyed on the caller key exactly as before the fix — NOT the invocation id.
    const markers = recoveryMarkers(store.snapshot().receipts);
    expect(markers).toHaveLength(1);
    expect(markers[0]!.idempotencyKey).toBe(`${idempotencyKey}:recovery`);

    // A same-key retry finalizes idempotently WITHOUT re-dispatching the side effect.
    const retry = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "f2.external",
      toolInput: { campaignName: "keyed" },
      idempotencyKey,
      composioAdapter: executedAdapter(counter)
    });
    expect(retry.decision).toBe("executed");
    expect(counter.calls).toBe(1); // no second side effect
    expect(retry.receipt.id).toBe(first.receipt.id);
  });

  it("writes NO recovery marker for a keyless read call (the external/destructive gate)", async () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);

    // hub.get_context is a native read tool (riskLevel read, no approval) — it executes keyless and
    // reaches the same finalization seam, but the F2 marker is deliberately scoped to
    // external/destructive tools, so no marker is written. Behavior for non-external tools is byte-
    // identical to before the fix.
    const result = await invokeToolThroughHub({
      store,
      ...baseInvocation(),
      toolName: "hub.get_context",
      toolInput: { task: "keyless read" }
    });

    expect(result.decision).toBe("executed");
    expect(recoveryMarkers(store.snapshot().receipts)).toHaveLength(0);
  });
});
