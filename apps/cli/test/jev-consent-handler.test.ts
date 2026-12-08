import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { JEV_CONSENT_DISCLOSURE, JEV_DISCLOSURE_VERSION } from "@serai/core/jev";
import { handleJevConsentCommand } from "../src/handlers/jev-consent.js";

const WS = "ws_demo";
const OWNER_AGENT = "agent_codex";
const VIEWER_AGENT = "agent_readonly";

type Status = { jevConsent: { enabled: boolean; disclosureVersion: string; disclosure: string; controlProfileId?: string; decision?: { receiptId: string; actorId: string }; receiptId?: string; recording: { available: boolean; blockers: string[]; detail: string[] } } };

const PROJECT_ROOT = "/tmp/serai-jev-consent-project";

function run(store: InMemoryHubStore, argv: string[], options: { actorId?: string; flags?: Record<string, unknown>; flush?: () => Promise<void>; invalidateSessionStartMirror?: (workspaceId: string, projectRoot: string) => boolean } = {}) {
  return handleJevConsentCommand({
    argv,
    flags: options.flags ?? {},
    runtimeStore: store,
    workspaceId: WS,
    ...(options.actorId ? { actorId: options.actorId } : {}),
    flush: options.flush ?? (async () => undefined),
    projectRoot: PROJECT_ROOT,
    invalidateSessionStartMirror: options.invalidateSessionStartMirror ?? (() => false)
  }) as Promise<Status>;
}

describe("hub jev-consent", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-09-23T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });

  it("status reads without writing and shows the disclosure, for any seat", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = JSON.stringify(store.snapshot());
    for (const argv of [["jev-consent"], ["jev-consent", "status"]]) {
      const result = await run(store, argv, { actorId: VIEWER_AGENT });
      expect(result.jevConsent).toMatchObject({ enabled: false, disclosureVersion: JEV_DISCLOSURE_VERSION, disclosure: JEV_CONSENT_DISCLOSURE });
      expect(result.jevConsent.decision).toBeUndefined();
      // The demo workspace holds no workspace-scoped key, and status says so before anyone opts in.
      expect(result.jevConsent.recording).toMatchObject({ available: false, blockers: ["consent-off", "no-workspace-key"] });
    }
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });

  it("on a windowed backend, status and the flip both say nothing will be recorded", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const supabaseShaped = new Proxy(store, {
      get(target, property, receiver) {
        if (property === "capabilities") return { ...target.capabilities, backendKind: "supabase" };
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    const on = await run(supabaseShaped, ["jev-consent", "on"], { actorId: OWNER_AGENT, flags: { acknowledge: JEV_DISCLOSURE_VERSION } });
    expect(on.jevConsent.enabled).toBe(true);
    expect(on.jevConsent.recording).toMatchObject({ available: false, blockers: ["backend-not-wired"] });
    expect(on.jevConsent.recording.detail.join(" ")).toMatch(/supabase.*nothing is sent or recorded/);
  });

  it("refuses to enable without the disclosure acknowledged, and writes nothing", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = JSON.stringify(store.snapshot());
    await expect(run(store, ["jev-consent", "on"], { actorId: OWNER_AGENT })).rejects.toThrow(/--acknowledge jev-consent\.v1\. Nothing was written\./);
    await expect(run(store, ["jev-consent", "on"], { actorId: OWNER_AGENT, flags: { acknowledge: "jev-consent.v0" } })).rejects.toThrow(/Nothing was written/);
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });

  it("an owner turns it on and off; each flip is one flushed hub_jev_consent receipt and status reports it", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    let flushes = 0;
    const flush = async () => { flushes += 1; };
    const on = await run(store, ["jev-consent", "on"], { actorId: OWNER_AGENT, flags: { acknowledge: JEV_DISCLOSURE_VERSION }, flush });
    expect(on.jevConsent.enabled).toBe(true);
    expect(flushes).toBeGreaterThan(0);
    const consentReceipts = () => store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_jev_consent");
    expect(consentReceipts().map((receipt) => receipt.id)).toEqual([on.jevConsent.receiptId]);
    const status = await run(store, ["jev-consent", "status"], { actorId: VIEWER_AGENT });
    expect(status.jevConsent).toMatchObject({ enabled: true, decision: { receiptId: on.jevConsent.receiptId, actorId: OWNER_AGENT } });
    expect(status.jevConsent.controlProfileId).toBe(on.jevConsent.controlProfileId);
    const off = await run(store, ["jev-consent", "off"], { actorId: OWNER_AGENT, flush });
    expect(off.jevConsent.enabled).toBe(false);
    expect(consentReceipts()).toHaveLength(2);
  });

  it("a viewer seat cannot flip it, and nothing is written", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = JSON.stringify(store.snapshot());
    await expect(run(store, ["jev-consent", "on"], { actorId: VIEWER_AGENT, flags: { acknowledge: JEV_DISCLOSURE_VERSION } })).rejects.toThrow(/owner or admin/);
    await expect(run(store, ["jev-consent", "off"], { actorId: VIEWER_AGENT })).rejects.toThrow(/owner or admin/);
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });

  // Review finding F2 (prland-0923): every other harness-profile rule writer drops the warm
  // session-start mirror, so the next session-start cannot serve the previous posture. A consent
  // flip changes the served agent-first contract, so it must drop it too.
  it("each flip drops the warm session-start mirror; status and refused writes leave it alone", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const invalidateSessionStartMirror = vi.fn(() => true);
    await run(store, ["jev-consent", "status"], { actorId: OWNER_AGENT, invalidateSessionStartMirror });
    await expect(run(store, ["jev-consent", "on"], { actorId: OWNER_AGENT, invalidateSessionStartMirror })).rejects.toThrow(/Nothing was written/);
    await expect(run(store, ["jev-consent", "on"], { actorId: VIEWER_AGENT, flags: { acknowledge: JEV_DISCLOSURE_VERSION }, invalidateSessionStartMirror })).rejects.toThrow(/owner or admin/);
    expect(invalidateSessionStartMirror).not.toHaveBeenCalled();
    const on = await run(store, ["jev-consent", "on"], { actorId: OWNER_AGENT, flags: { acknowledge: JEV_DISCLOSURE_VERSION }, invalidateSessionStartMirror }) as Status & { mirrorInvalidated?: boolean };
    expect(invalidateSessionStartMirror).toHaveBeenCalledOnce();
    expect(invalidateSessionStartMirror).toHaveBeenLastCalledWith(WS, PROJECT_ROOT);
    expect(on.mirrorInvalidated).toBe(true);
    const off = await run(store, ["jev-consent", "off"], { actorId: OWNER_AGENT, invalidateSessionStartMirror: vi.fn(() => { throw new Error("cache directory is read-only"); }) }) as Status & { mirrorInvalidated?: boolean };
    // Cleanup is best effort: the durable flip stands and the surviving cache is reported honestly.
    expect(off.jevConsent.enabled).toBe(false);
    expect(off.mirrorInvalidated).toBe(false);
  });

  it.each([
    [["jev-consent", "enable"], /requires status, on, or off/],
    [["jev-consent", "on"], /identified owner or admin actor/]
  ] as const)("rejects %j", async (argv, message) => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(run(store, [...argv], { flags: { acknowledge: JEV_DISCLOSURE_VERSION } })).rejects.toThrow(message);
  });
});
