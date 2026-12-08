import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore, setWorkspaceSecretOnStore, type HubStore } from "@serai/core";
import { guardMirrorReadStore } from "../src/mirror-reads.js";
import { deferUntilAfterOutput, drainPostOutputTasks } from "../src/post-output-tasks.js";
import { JEV_DISCLOSURE_VERSION } from "@serai/core/jev";
import { handleJevConsentCommand } from "../src/handlers/jev-consent.js";
import { handleReceiptsCommand } from "../src/handlers/receipts-listing.js";
import { handleReceiptsListCommand } from "../src/handlers/scratchpad.js";
import { buildReceiptAuditResult, ensureReceiptAuditTargetLoaded } from "../src/receipts-audit.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const NOW = new Date("2026-09-23T12:00:00.000Z");
const ARGV = ["receipts"];
const FLAGS = { json: true };

/** The listing exactly as `hub receipts` composed it before the seam existed. */
async function listingWithoutSeam(store: InMemoryHubStore) {
  const exactReceiptTarget = await ensureReceiptAuditTargetLoaded(store as HubStore, FLAGS, { workspaceId: WS, projectId: PROJECT, actorId: ACTOR });
  const defaultResult = handleReceiptsListCommand({ argv: ARGV, flags: FLAGS, runtimeStore: store, workspaceId: WS, projectId: PROJECT });
  return buildReceiptAuditResult({ argv: ARGV, flags: FLAGS, dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, defaultReceipts: defaultResult.receipts, exactReceiptTarget, now: NOW, json: true });
}

function transport(options: { status?: number } = {}) {
  const calls = { count: 0, bodies: [] as string[] };
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    calls.count += 1;
    calls.bodies.push(String(init?.body));
    if (options.status) return new Response("provider text that must not be kept", { status: options.status });
    const payload = JSON.parse(String(init?.body)) as { model: string; questions: Record<string, { criteria: string[] }> };
    const answers = Object.fromEntries(Object.entries(payload.questions).map(([id, question]) => [id, {
      type: "score", score: 1, probabilities: { "0": 0, "1": 1, "2": 0 }, legend: Object.fromEntries(question.criteria.map((text, index) => [String(index), text])), confidence: 1
    }]));
    return Response.json({ model: payload.model, answers, usage: { input_tokens: 12, output_tokens: 0 } });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

async function listing(store: HubStore, fetch: typeof globalThis.fetch, flush: () => Promise<void> = async () => undefined, flags: Record<string, unknown> = FLAGS) {
  return handleReceiptsCommand({ argv: ARGV, flags, runtimeStore: store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, now: NOW, flush, fetch });
}

const consentCommand = { runtimeStore: undefined as unknown as InMemoryHubStore, workspaceId: WS, actorId: ACTOR, flush: async () => undefined, projectRoot: "/tmp/serai-jev-receipts", invalidateSessionStartMirror: () => false };
async function consentOn(store: InMemoryHubStore) {
  await handleJevConsentCommand({ ...consentCommand, argv: ["jev-consent", "on"], flags: { acknowledge: JEV_DISCLOSURE_VERSION }, runtimeStore: store });
}
const withKey = (store: InMemoryHubStore) => setWorkspaceSecretOnStore(store, { workspaceId: WS, actorId: ACTOR, name: "JEV_API_KEY", value: "sk-FAKE_TEST_TOKEN_jev_cli_seam" });

const scorerReceipts = (store: InMemoryHubStore) => store.snapshot().receipts.filter((receipt) => receipt.toolName === "hub_jev_claim" || receipt.toolName === "hub_jev_draw");

describe("hub receipts with the Jev shadow seam (issue-42)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW);
    vi.stubEnv("SERAI_MASTER_KEK", ""); vi.stubEnv("SERAI_ENCRYPTION_STRICT", "");
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it("off: the output is byte-identical to the pre-seam listing, and nothing is read, written or sent", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const expected = JSON.stringify(await listingWithoutSeam(store));
    const before = JSON.stringify(store.snapshot());
    let flushes = 0;
    const fetch = (async () => { throw new Error("the off arm must never reach a transport"); }) as unknown as typeof globalThis.fetch;
    const actual = await listing(store, fetch, async () => { flushes += 1; });
    expect(JSON.stringify(actual)).toBe(expected);
    expect(JSON.stringify(store.snapshot())).toBe(before);
    expect(flushes).toBe(0);
  });

  it("off after being on: back to byte-identical, still nothing sent", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await consentOn(store);
    await handleJevConsentCommand({ ...consentCommand, argv: ["jev-consent", "off"], flags: {}, runtimeStore: store });
    const expected = JSON.stringify(await listingWithoutSeam(store));
    const before = JSON.stringify(store.snapshot());
    const t = transport();
    expect(JSON.stringify(await listing(store, t.fetch))).toBe(expected);
    expect(JSON.stringify(store.snapshot())).toBe(before);
    expect(t.calls.count).toBe(0);
  });

  it("on: the printed listing is unchanged while one claim and one draw are recorded beside it", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await consentOn(store);
    setWorkspaceSecretOnStore(store, { workspaceId: WS, actorId: ACTOR, name: "JEV_API_KEY", value: "sk-FAKE_TEST_TOKEN_jev_cli_seam" });
    const expected = JSON.stringify(await listingWithoutSeam(store));
    const t = transport();
    const actual = await listing(store, t.fetch);
    expect(JSON.stringify(actual)).toBe(expected);
    expect(t.calls.count).toBe(1);
    expect(scorerReceipts(store).map((receipt) => [receipt.toolName, receipt.riskLevel, receipt.status])).toEqual([
      ["hub_jev_claim", "write", "executed"],
      ["hub_jev_draw", "external", "executed"]
    ]);
    // Only code-owned category labels and counts leave: no receipt ids, tool names, actors or scope.
    const body = t.calls.bodies[0] ?? "";
    for (const leaked of [WS, PROJECT, ACTOR, "hub_jev_consent", ...store.snapshot().receipts.map((receipt) => receipt.id)]) expect(body).not.toContain(leaked);
  });

  // Review finding F4 (prland-0923): a missing key is the common case (a bound repo cannot set the
  // workspace-scoped key), and every listing used to write a claim plus a failed external draw.
  it("on with no workspace key: nothing is claimed, recorded or sent, the listing unchanged", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await consentOn(store);
    const expected = JSON.stringify(await listingWithoutSeam(store));
    const before = JSON.stringify(store.snapshot());
    const t = transport();
    expect(JSON.stringify(await listing(store, t.fetch))).toBe(expected);
    expect(t.calls.count).toBe(0);
    expect(scorerReceipts(store)).toEqual([]);
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });

  it("on: the arm's own claim and draw never fill the next listing, unless asked for by tool", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await consentOn(store);
    withKey(store);
    const first = JSON.stringify(await listingWithoutSeam(store));
    const t = transport();
    expect(JSON.stringify(await listing(store, t.fetch))).toBe(first);
    expect(scorerReceipts(store)).toHaveLength(2);
    // The next two listings see exactly what the first did: the scorer's bookkeeping is not activity.
    for (const _ of [1, 2]) {
      const next = await listing(store, t.fetch) as { receipts: Array<{ toolName: string }> };
      expect(next.receipts.map((receipt) => receipt.toolName)).not.toEqual(expect.arrayContaining(["hub_jev_claim"]));
      expect(next.receipts.some((receipt) => receipt.toolName === "hub_jev_claim" || receipt.toolName === "hub_jev_draw")).toBe(false);
      expect(JSON.stringify(next)).toBe(first);
    }
    // What the scorer scored is the same filtered listing, so its own rows never feed its input.
    for (const body of t.calls.bodies) expect(body).not.toContain("hub_jev");
    const byTool = await listing(store, transport().fetch, async () => undefined, { json: true, tool: "hub_jev_draw" }) as { receipts: Array<{ toolName: string }> };
    expect(byTool.receipts.map((receipt) => receipt.toolName)).toEqual(["hub_jev_draw", "hub_jev_draw", "hub_jev_draw"]);
  });

  it("the vendor wait runs after the listing is returned when the caller defers it", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await consentOn(store);
    withKey(store);
    const expected = JSON.stringify(await listingWithoutSeam(store));
    const t = transport();
    const deferred: Array<() => Promise<void>> = [];
    const actual = await handleReceiptsCommand({ argv: ARGV, flags: FLAGS, runtimeStore: store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, now: NOW, flush: async () => undefined, fetch: t.fetch, deferShadow: (task) => { deferred.push(task); } });
    expect(JSON.stringify(actual)).toBe(expected);
    expect(t.calls.count).toBe(0);
    expect(scorerReceipts(store)).toEqual([]);
    expect(deferred).toHaveLength(1);
    await deferred[0]!();
    expect(t.calls.count).toBe(1);
    expect(scorerReceipts(store)).toHaveLength(2);
  });

  it("post-output tasks run once, in order, and a failing one never stops the next", async () => {
    const ran: string[] = [];
    deferUntilAfterOutput(async () => { ran.push("a"); throw new Error("post-output work never changes the exit"); });
    deferUntilAfterOutput(async () => { ran.push("b"); });
    await drainPostOutputTasks();
    await drainPostOutputTasks();
    expect(ran).toEqual(["a", "b"]);
  });

  // Re-verification follow-up (prland-0923): the CLI renders most failures and returns normally
  // (writeExecution failure, a returned problem), so `Hub.finally` sees no error. A command that
  // rendered a problem must still drop its deferred draw: the one failure renderer discards it.
  it("a command that renders a problem drops its deferred draw (index.ts contract)", () => {
    const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    const wrapper = source.match(/\nfunction renderCliProblem\([\s\S]*?\n}\n/)?.[0] ?? "";
    expect(wrapper).toMatch(/discardPostOutputTasks\(\);[\s\S]*return renderBaseCliProblem\(/);
    // Every failure render in index.ts goes through that wrapper, never the base renderer directly.
    expect(source.match(/renderBaseCliProblem\(/g) ?? []).toHaveLength(1);
    const finallyHook = source.match(/override async finally\([\s\S]*?\n  }\n/)?.[0] ?? "";
    expect(finallyHook).toMatch(/if \(error\) discardPostOutputTasks\(\);\s*else await drainPostOutputTasks\(\);/);
  });

  it("a consent-on listing served from the read-only mirror writes nothing through it", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await consentOn(store);
    withKey(store);
    const expected = JSON.stringify(await listingWithoutSeam(store));
    const before = JSON.stringify(store.snapshot());
    const mirrorShaped = new Proxy(store, {
      get(target, property, receiver) {
        if (property === "capabilities") return { ...target.capabilities, backendKind: "mirror" };
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    const t = transport();
    expect(JSON.stringify(await listing(guardMirrorReadStore(mirrorShaped), t.fetch))).toBe(expected);
    expect(t.calls.count).toBe(0);
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });

  it("on with a failing vendor: one attempt, the fallback recorded, the listing unchanged", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await consentOn(store);
    withKey(store);
    const expected = JSON.stringify(await listingWithoutSeam(store));
    const t = transport({ status: 500 });
    expect(JSON.stringify(await listing(store, t.fetch))).toBe(expected);
    expect(t.calls.count).toBe(1);
    const draw = scorerReceipts(store).find((receipt) => receipt.toolName === "hub_jev_draw");
    expect((draw?.metadata?.jevDraw as { draw?: { fallbackReason?: string } } | undefined)?.draw?.fallbackReason).toBe("http-error");
    expect(JSON.stringify(draw)).not.toContain("provider text that must not be kept");
  });
});
