import { describe, it, expect } from "vitest";
import { createDemoDataset, createReceipt, InMemoryHubStore } from "@serai/core";
import type { ToolCallReceipt } from "@serai/core";
import {
  buildProbeResult,
  buildUnboundProbeResult,
  createHermesNativeAttestation,
  findProbeReceipt,
  findRecentHermesHookReceipt,
  HERMES_NATIVE_PLUGIN_PROVENANCE,
  HERMES_RUNTIME_OBSERVATION_WINDOW_MS,
  probeInstruction,
  probeRemediation
} from "../src/doctor-probe.js";

const HERMES_ATTESTATION_KEY = "a".repeat(64);
const HERMES_SESSION_ID = "hermes-session-test";
const HERMES_CWD = "/repo";

function nativeHarness(probeNonce?: string): Record<string, string> {
  return {
    source: "serai-hermes-plugin",
    trigger: HERMES_NATIVE_PLUGIN_PROVENANCE,
    hookEventName: "SessionStart",
    cwd: HERMES_CWD,
    nativeAttestation: createHermesNativeAttestation({
      eventName: "SessionStart",
      sessionId: HERMES_SESSION_ID,
      cwd: HERMES_CWD,
      probeNonce
    }, HERMES_ATTESTATION_KEY)!
  };
}

// Real @serai/core receipt primitive — no mocking (test discipline rule #5).
function receipt(opts: {
  workspaceId?: string;
  projectId?: string;
  toolName?: string;
  input?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  sessionId?: string;
} = {}): ToolCallReceipt {
  return createReceipt({
    workspaceId: opts.workspaceId ?? "ws_demo",
    projectId: opts.projectId ?? "proj_serai",
    actorId: "agent_codex",
    sessionId: opts.sessionId,
    toolName: opts.toolName ?? "hub_hook_SessionStart",
    riskLevel: "read",
    status: "executed",
    input: opts.input ?? { eventName: "SessionStart" },
    metadata: opts.metadata
  });
}

describe("doctor-probe — findProbeReceipt (dogfood-recon R11)", () => {
  it("returns the receipt whose metadata.probeNonce matches", () => {
    const stamped = receipt({ metadata: { probeNonce: "n-abc" } });
    const sibling = receipt({ metadata: { harness: { cwd: "/x" } } });
    const found = findProbeReceipt([sibling, stamped], "n-abc");
    expect(found?.id).toBe(stamped.id);
  });

  it("returns undefined when no receipt carries the nonce (-> failed)", () => {
    const receipts = [receipt({ metadata: { probeNonce: "n-other" } }), receipt({})];
    expect(findProbeReceipt(receipts, "n-abc")).toBeUndefined();
    const result = buildProbeResult({ nonce: "n-abc", surface: "codex", found: undefined });
    expect(result.trust).toBe("failed");
    expect(result.remediation).toMatch(/\/hooks/);
  });

  it("is workspace-scoped (fail-closed across workspaces)", () => {
    const a = receipt({ workspaceId: "ws_other", metadata: { probeNonce: "n-abc" } });
    expect(findProbeReceipt([a], "n-abc", { workspaceId: "ws_mine" })).toBeUndefined();
    expect(findProbeReceipt([a], "n-abc")?.id).toBe(a.id);
  });

  it("is project-scoped (fail-closed across projects)", () => {
    const a = receipt({ workspaceId: "ws_mine", projectId: "proj_a", metadata: { probeNonce: "n-abc" } });
    expect(findProbeReceipt([a], "n-abc", { workspaceId: "ws_mine", projectId: "proj_b" })).toBeUndefined();
    expect(findProbeReceipt([a], "n-abc", { workspaceId: "ws_mine", projectId: "proj_a" })?.id).toBe(a.id);
  });

  it.each([
    ["empty nonce", () => findProbeReceipt([receipt({ metadata: { probeNonce: "n-abc" } })], "")],
    ["empty ledger", () => findProbeReceipt([], "n-abc")],
    ["undefined metadata", () => findProbeReceipt([receipt({})], "n-abc")]
  ])("edge case: %s returns undefined without throwing", (_label, run) => {
    expect(run()).toBeUndefined();
  });
});

describe("doctor-probe — native Hermes runtime receipts", () => {
  it("accepts a recent nonce-stamped serai-hermes hook receipt from a fake store", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const stamped = receipt({
      workspaceId: "ws_hermes",
      projectId: "proj_hermes",
      sessionId: HERMES_SESSION_ID,
      input: { eventName: "SessionStart", surface: "hermes" },
      metadata: {
        probeNonce: "hermes-nonce",
        harness: nativeHarness("hermes-nonce")
      }
    });
    store.appendReceipt(stamped);

    const found = findProbeReceipt(store.snapshot().receipts, "hermes-nonce", {
      surface: "hermes",
      workspaceId: "ws_hermes",
      projectId: "proj_hermes",
      attestationKey: HERMES_ATTESTATION_KEY
    });
    expect(found?.id).toBe(stamped.id);
    expect(buildProbeResult({ nonce: "hermes-nonce", surface: "hermes", found, attestationKey: HERMES_ATTESTATION_KEY })).toMatchObject({
      trust: "confirmed",
      runtimeObserved: true,
      observationWindowMs: HERMES_RUNTIME_OBSERVATION_WINDOW_MS,
      foundReceiptId: stamped.id
    });
  });

  it("rejects nonce matches that are not native Hermes hook receipts", () => {
    const generic = receipt({ metadata: { probeNonce: "same-nonce" } });
    const wrongSource = receipt({
      metadata: { probeNonce: "same-nonce", harness: { source: "codex-hook" } }
    });
    expect(findProbeReceipt([generic, wrongSource], "same-nonce", { surface: "hermes" })).toBeUndefined();
    expect(buildProbeResult({ nonce: "same-nonce", surface: "hermes", found: generic })).toMatchObject({
      trust: "failed",
      runtimeObserved: false
    });
  });

  it("rejects forged Hermes labels and non-SessionStart receipts without the complete native-plugin provenance stamp", () => {
    const labelledOnly = receipt({
      input: { eventName: "SessionStart", surface: "hermes" },
      metadata: {
        surface: "hermes",
        harness: { source: "serai-hermes-plugin", hookEventName: "SessionStart" }
      }
    });
    const wrongEvent = receipt({
      toolName: "hub_hook_UserPromptSubmit",
      input: { eventName: "UserPromptSubmit", surface: "hermes" },
      metadata: {
        surface: "hermes",
        harness: {
          source: "serai-hermes-plugin",
          trigger: HERMES_NATIVE_PLUGIN_PROVENANCE,
          hookEventName: "UserPromptSubmit"
        }
      }
    });

    const forgedCompleteStamp = receipt({
      sessionId: HERMES_SESSION_ID,
      metadata: {
        harness: { ...nativeHarness(), nativeAttestation: "b".repeat(64) }
      }
    });

    expect(findRecentHermesHookReceipt([labelledOnly, wrongEvent, forgedCompleteStamp], {
      attestationKey: HERMES_ATTESTATION_KEY
    })).toBeUndefined();
  });

  it("rejects stale Hermes receipts outside the runtime-observation window", () => {
    const stale = receipt({
      sessionId: HERMES_SESSION_ID,
      input: { eventName: "SessionStart", surface: "hermes" },
      metadata: {
        harness: nativeHarness()
      }
    });
    stale.startedAt = "2026-07-19T10:00:00.000Z";
    expect(findRecentHermesHookReceipt([stale], {
      nowMs: Date.parse("2026-07-19T10:30:00.000Z"),
      attestationKey: HERMES_ATTESTATION_KEY
    })).toBeUndefined();
  });
});

describe("doctor-probe — result shaping (dogfood-recon R11)", () => {
  it("buildProbeResult confirmed carries foundReceiptId and no remediation", () => {
    const stamped = receipt({ metadata: { probeNonce: "n1" } });
    const result = buildProbeResult({ nonce: "n1", surface: "claude-code", found: stamped });
    expect(result.armed).toBe(true);
    expect(result.trust).toBe("confirmed");
    expect(result.foundReceiptId).toBe(stamped.id);
    expect(result.remediation).toBeUndefined();
    expect(result.instruction).toContain(stamped.id);
    expect(result.runtimeObserved).toBeUndefined();
    expect(result.observationWindowMs).toBeUndefined();
  });

  it("buildUnboundProbeResult fails closed with a connect-first remediation", () => {
    const result = buildUnboundProbeResult("n7");
    expect(result.armed).toBe(true);
    expect(result.trust).toBe("failed");
    expect(result.nonce).toBe("n7");
    expect(result.remediation).toMatch(/hub connect/);
    expect(result.instruction).toMatch(/not bound|unbound|unauthenticated/i);
  });

  it("probeRemediation/probeInstruction are surface-specific", () => {
    expect(probeRemediation("codex")).toMatch(/\/hooks/);
    expect(probeRemediation("claude-code")).toMatch(/quit.*reopen/i);
    // Hermes gets the verifiable native-plugin one-shot, not the stale middleware reload text.
    expect(probeRemediation("hermes")).toMatch(/hermes chat -Q -q/i);
    expect(probeRemediation("hermes")).not.toMatch(/middleware|serai\.json/i);
    expect(probeRemediation("hermes")).not.toMatch(/^Restart the agent session/);
    expect(probeRemediation(undefined)).toMatch(/Restart/i);

    const codexInstruction = probeInstruction("codex", "n9");
    expect(codexInstruction).toContain("SERAI_PROBE_NONCE=n9");
    expect(codexInstruction).toContain("--surface codex");
    expect(codexInstruction).toContain("hub doctor --probe --nonce n9");

    const genericInstruction = probeInstruction(undefined, "n9");
    expect(genericInstruction).toContain("SERAI_PROBE_NONCE=n9");
    expect(genericInstruction).not.toContain("--surface");

    const hermesInstruction = probeInstruction("hermes", "hermes-n9");
    expect(hermesInstruction).toContain('SERAI_PROBE_NONCE="hermes-n9" hermes chat -Q -q');
    expect(hermesInstruction).toContain("Serai doctor acceptance probe hermes-n9");
    expect(hermesInstruction).toContain("hub doctor --probe --nonce hermes-n9 --surface hermes");
  });
});
