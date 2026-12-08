import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECT_VERIFICATION_TASK, MirrorSnapshotStore, persistMirrorSnapshot, loadMirrorSnapshot, createDemoDataset, evaluateHookEvent, type StoreBackendKind, type ToolCallReceipt } from "@serai/core";
import {
  hasGovernedSessionStartReceipt,
  isHostedEnrollmentBackend,
  resolveConnectState,
  type ConnectNextAction,
  type ConnectSurface
} from "../src/connect-state.js";

const surfaces: ConnectSurface[] = ["codex", "claude-code", "hermes", "flowly", "mcp"];

function expectExactlyOneAction(action: ConnectNextAction): void {
  expect(Boolean(action.command) !== Boolean(action.instruction)).toBe(true);
}

describe("resolveConnectState", () => {
  it.each(surfaces)("%s resolves every condition to exactly one next action", (surface) => {
    const cases = [
      resolveConnectState({ surface, claimed: false, wiringComplete: false, restartRequired: false, hasSessionStartReceipt: false }),
      resolveConnectState({ surface, claimed: true, wiringComplete: false, restartRequired: false, hasSessionStartReceipt: false }),
      resolveConnectState({ surface, claimed: true, wiringComplete: true, restartRequired: true, hasSessionStartReceipt: false }),
      resolveConnectState({ surface, claimed: true, wiringComplete: true, restartRequired: false, hasSessionStartReceipt: false }),
      resolveConnectState({ surface, claimed: true, wiringComplete: true, restartRequired: false, hasSessionStartReceipt: true })
    ];

    for (const result of cases) expectExactlyOneAction(result.nextAction);
    expect(cases.map((result) => result.state)).toEqual([
      "claim",
      "restart",
      "restart",
      surface === "codex" ? "trust-hooks" : surface === "mcp" ? "reconnect" : "restart",
      "ready"
    ]);
  });

  it("treats Codex hooks_untrusted as a first-class incomplete state with the literal /hooks instruction", () => {
    const result = resolveConnectState({
      surface: "codex",
      claimed: true,
      wiringComplete: true,
      restartRequired: false,
      hooksUntrusted: true,
      hasSessionStartReceipt: true
    });

    expect(result).toEqual({
      state: "trust-hooks",
      nextAction: { label: "Trust Serai hooks", instruction: "/hooks" }
    });
  });

  it("carries one email-invitation browser continuation through the claim nextAction", () => {
    const browserUrl = "https://app.serai.run/agents?invite=SERAI-JOIN-FAKE#code=SERAI-FAKE";
    const result = resolveConnectState({
      surface: "codex",
      claimed: false,
      wiringComplete: false,
      restartRequired: false,
      hasSessionStartReceipt: false,
      claimAction: { label: "Continue in browser", instruction: browserUrl }
    });

    expect(result).toEqual({
      state: "claim",
      nextAction: { label: "Continue in browser", instruction: browserUrl }
    });
    expectExactlyOneAction(result.nextAction);
  });

  it.each(surfaces)("%s skips only the claim step when no claim is required", (surface) => {
    const steps = [
      { wiringComplete: false, restartRequired: false, hasSessionStartReceipt: false },
      { wiringComplete: true, restartRequired: true, hasSessionStartReceipt: false },
      { wiringComplete: true, restartRequired: false, hasSessionStartReceipt: false },
      { wiringComplete: true, restartRequired: false, hasSessionStartReceipt: true }
    ];
    for (const step of steps) {
      const unclaimed = { surface, claimed: false, ...step };
      expect(resolveConnectState(unclaimed).state).toBe("claim");
      expect(resolveConnectState({ ...unclaimed, claimRequired: true }).state).toBe("claim");
      // Every later step keeps its order and its next action, as for a claimed identity.
      expect(resolveConnectState({ ...unclaimed, claimRequired: false })).toEqual(resolveConnectState({ ...unclaimed, claimed: true }));
    }
  });
});

describe("isHostedEnrollmentBackend", () => {
  // The claim is an identity step: a store that writes the enrollment into the hosted workspace
  // must keep it. A mirror is a local replica that writes through to Supabase, so it is hosted.
  it.each([
    ["supabase", true],
    ["mirror", true],
    ["sqlite", false],
    ["jsonl", false],
    ["in-memory", false]
  ] as const satisfies readonly (readonly [StoreBackendKind, boolean])[])("%s hosted=%s", (kind, hosted) => {
    expect(isHostedEnrollmentBackend(kind)).toBe(hosted);
  });

  it.each(["supabase", "mirror"] as const)("an unclaimed %s enrollment still stops at the claim on every surface", (kind) => {
    for (const surface of surfaces) {
      const result = resolveConnectState({
        surface,
        claimed: false,
        claimRequired: isHostedEnrollmentBackend(kind),
        wiringComplete: true,
        restartRequired: false,
        hasSessionStartReceipt: true
      });
      expect(result.state).toBe("claim");
      expect(result.nextAction.label).toBe("Claim this agent");
    }
  });

  it.each(["sqlite", "jsonl"] as const)("an unclaimed %s enrollment moves past the claim to the next real step", (kind) => {
    const result = resolveConnectState({
      surface: "claude-code",
      claimed: false,
      claimRequired: isHostedEnrollmentBackend(kind),
      wiringComplete: true,
      restartRequired: false,
      hasSessionStartReceipt: true
    });
    expect(result.state).toBe("ready");
  });
});

describe("hasGovernedSessionStartReceipt", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-01T12:00:00Z")); });
  afterEach(() => vi.useRealTimers());

  function boot(task = "real project work"): ToolCallReceipt {
    const receipt = evaluateHookEvent(createDemoDataset(), { ...scope, eventName: "SessionStart", task }).receipt;
    expect(receipt).toBeDefined();
    return receipt!;
  }

  it("accepts a real in-scope SessionStart receipt", () => {
    const receipt = boot();
    expect(receipt).not.toHaveProperty("input");
    expect(receipt).not.toHaveProperty("createdAt");
    expect(hasGovernedSessionStartReceipt([receipt], scope)).toBe(true);
    expect(hasGovernedSessionStartReceipt([], scope)).toBe(false);
  });

  it.each(["real project work", CONNECT_VERIFICATION_TASK])("retains real SessionStart provenance through v3 mirror hydration for %s", (task) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-connect-mirror-"));
    try {
      const dataset = createDemoDataset();
      const receipt = boot(task); // real evaluateHookEvent -> hookReceiptProvenance -> createReceipt
      dataset.receipts.push(receipt);
      const header = persistMirrorSnapshot(dir, dataset, scope);
      expect(header.projectionVersion).toBe(3);
      const loaded = loadMirrorSnapshot(dir, { expectedScope: scope, allowLegacyHeader: false });
      expect(loaded).toBeDefined();
      const hydrated = new MirrorSnapshotStore(createDemoDataset(), dir, { expectedScope: scope, preloaded: loaded });
      const mirrored = hydrated.snapshot().receipts.find((row) => row.id === receipt.id);
      expect(mirrored?.metadata?.hook).toEqual(receipt.metadata?.hook);
      expect(hasGovernedSessionStartReceipt([mirrored!], scope)).toBe(task !== CONNECT_VERIFICATION_TASK);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const negatives: [string, (receipt: ToolCallReceipt) => ToolCallReceipt][] = [
    ["wrong workspace", (r) => ({ ...r, workspaceId: "ws_other" })],
    ["wrong actor", (r) => ({ ...r, actorId: "agent_other" })],
    ["wrong project", (r) => ({ ...r, projectId: "proj_other" })],
    ["global receipt for project scope", (r) => ({ ...r, projectId: undefined })],
    ["wrong surface", (r) => ({ ...r, metadata: { ...r.metadata, hook: { ...r.metadata?.hook as object, surface: "hermes" } } })],
    ["missing hook stamp", (r) => ({ ...r, metadata: { ...r.metadata, hook: undefined } })],
    ["missing surface stamp", (r) => ({ ...r, metadata: { ...r.metadata, hook: { ...r.metadata?.hook as object, surface: undefined } } })],
    ["connect verification marker", (r) => ({ ...r, metadata: { ...r.metadata, hook: { ...r.metadata?.hook as object, connectVerification: true } } })],
    ["failed execution", (r) => ({ ...r, status: "failed" })],
    ["other hook tool", (r) => ({ ...r, toolName: "hub_hook_Stop" })],
    ["other hook event", (r) => ({ ...r, metadata: { ...r.metadata, hook: { ...r.metadata?.hook as object, eventName: "Stop" } } })]
  ];
  it.each(negatives)("rejects %s", (_name, change) => {
    expect(hasGovernedSessionStartReceipt([change(boot())], scope)).toBe(false);
  });

  it("requires exact global scope and accepts a real global boot", () => {
    const globalScope = { ...scope, projectId: undefined };
    expect(hasGovernedSessionStartReceipt([boot()], globalScope)).toBe(false);
    const receipt = evaluateHookEvent(createDemoDataset(), { ...globalScope, eventName: "SessionStart" }).receipt!;
    expect(hasGovernedSessionStartReceipt([receipt], globalScope)).toBe(true);
  });

  it("rejects the real connect-verification writer output", () => {
    expect(hasGovernedSessionStartReceipt([boot(CONNECT_VERIFICATION_TASK)], scope)).toBe(false);
  });

  it.each([
    ["boundary before receipt", "2026-09-01T11:59:59Z", true],
    ["boundary equal to receipt", "2026-09-01T12:00:00Z", false],
    ["boundary after receipt", "2026-09-01T12:00:01Z", false],
    ["non-finite boundary", "invalid", false],
    ["empty boundary", "", false]
  ] as const)("checks %s using startedAt", (_name, after, expected) => {
    expect(hasGovernedSessionStartReceipt([boot()], { ...scope, after })).toBe(expected);
  });

  it("rejects non-finite receipt time when a boundary is provided", () => {
    expect(hasGovernedSessionStartReceipt([{ ...boot(), startedAt: "invalid" }], {
      ...scope, after: "2026-09-01T11:59:59Z"
    })).toBe(false);
  });
});
