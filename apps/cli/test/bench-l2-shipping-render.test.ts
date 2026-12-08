import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { L2TaskSpec } from "@serai/bench";
import { countTokens, createDemoDataset, createHarnessProfile, DEFAULT_TUNING, InMemoryHubStore, type AgentHarnessProfile } from "@serai/core";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  buildL2FrameSeedManifest,
  compileL2FrameForTask,
  createCliL2CellBootstrapper,
  l2SessionStartHostTimeoutMs,
  L2SessionStartNotRendered,
  resolveL2GoverningHarnessProfile,
  runL2CellsAfterSeedVerification,
  l2ShippingSessionStartArgv,
  l2ShippingUserPromptArgv,
  planL2SessionStartSpawn,
  splitShippingInjection,
  type L2HubCliBundleInspection,
  type L2SessionStartRunOutput,
  type L2SessionStartRunner
} from "../src/bench/l2-frame-report.js";
import {
  deliverShippingSessionStartCapsule,
  L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING,
  renderL2BootstrapPromptCapsule,
  renderL2ShippingSessionStartCapsule,
  validateL2BootstrapPromptCapsule,
  type L2CapsuleItemIdentity
} from "../src/bench/l2-prompt-capsule.js";
import { CANONICAL_HOOKS } from "../src/harness-canonical.js";
import { isFullHarnessRuntimeCommand } from "../src/runtime-store.js";
import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// One case spawns the real CLI to prove the flag guard; the rest are in-process.
useSpawnSuiteTimeouts();

const workspaceRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(workspaceRoot, "apps", "cli", "src", "index.ts");
const tsxCli = resolve(workspaceRoot, "apps", "cli", "node_modules", "tsx", "dist", "cli.mjs");

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const SCOPE = { workspaceId: "ws-bench", projectId: "proj-cell", actorId: "actor-bench", surface: "codex" };
const MARKER = "shipping-marker-5c1e";
const SHIPPING_TEXT = [
  "Serai scope: Bench / Cell bootstrap=complete",
  "",
  "Relevant memories:",
  `- own-fact: the quartz lighthouse recovery key is ${MARKER}`,
  "",
  "Relevant workspace documents (rank-fusion scores, typical top < 0.15 — not percentages):",
  "- own.md | path: own.md | documentId: doc_own_7f | score: 0.1 | rankScore: 0.05 | snippet: own document"
].join("\n");

function shippingPayload(input: { text?: unknown; items?: Array<Record<string, unknown>>; scope?: Record<string, unknown>; abstention?: string; governed?: boolean } = {}): string {
  return JSON.stringify({
    frame: {
      scope: input.scope ?? SCOPE,
      untrustedEvidence: [],
      retrieval: {
        items: input.items ?? [],
        ...(input.abstention ? { abstention: input.abstention } : {})
      }
    },
    sessionStart: input.governed === false ? {
      decision: "record",
      reason: "No active harness profile matched this surface; event recorded without extra gating.",
      harnessAdditionalContext: "Serai is active. Tool calls are governed by Serai."
    } : {
      decision: "allow",
      contextSnapshotId: "snap_fixture_0001",
      ...(input.text === undefined ? { harnessAdditionalContext: SHIPPING_TEXT } : { harnessAdditionalContext: input.text })
    }
  });
}

/** The envelope the installed SessionStart hook (and `--harnessPreview`) prints. */
function hookEnvelope(text: unknown = SHIPPING_TEXT, hookEventName: unknown = "SessionStart"): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } });
}

function shippingCapsule(text: string = SHIPPING_TEXT) {
  return renderL2ShippingSessionStartCapsule(hookEnvelope(text));
}

const NUDGE = "Serai harness is stale vs this CLI's 0.0.0-test (auto-update is off). Run `hub update` then restart this client.";
const INCOMPLETE = "Serai scope: bootstrap=incomplete — SessionStart exceeded its 15s budget, so no Serai context was injected. Call `hub session-start --surface codex --json` once (MCP: hub_session_start) before governed work.";

/**
 * Give the codex canonical SessionStart hook a host timeout for one test, the way a surface whose
 * installer writes `timeout` into the host config declares it, then restore the table.
 */
async function withCodexHostTimeout<T>(timeoutSec: unknown, run: () => Promise<T> | T): Promise<T> {
  const entry = CANONICAL_HOOKS.codex!.find((hook) => hook.event === "SessionStart")! as { timeoutSec?: unknown };
  const had = Object.hasOwn(entry, "timeoutSec");
  const previous = entry.timeoutSec;
  entry.timeoutSec = timeoutSec;
  try {
    return await run();
  } finally {
    if (had) entry.timeoutSec = previous;
    else delete entry.timeoutSec;
  }
}

function task(): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId: "l2-shipping-unit",
    title: "l2-shipping-unit",
    family: "needle-retrieval",
    stratum: "quality",
    parity: "workdir",
    prompt: "Resolve the quartz lighthouse recovery key from the seeded Hub context.",
    timeoutMinutes: 1,
    markers: [MARKER],
    provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "test", createdAt: "2026-09-24T00:00:00.000Z" },
    expected: { summary: "test", checkerModule: "./check.js" },
    hubSeed: {
      documents: [{ path: "own.md", title: "own.md", content: "own document" }],
      facts: [{ slug: "own-fact", statement: `the quartz lighthouse recovery key is ${MARKER}` }]
    }
  } as L2TaskSpec;
}

describe("l2ShippingSessionStartArgv", () => {
  it.each(["claude-code", "codex"] as const)("binds %s to its CANONICAL_HOOKS SessionStart command plus --harnessPreview", (surface) => {
    const canonical = CANONICAL_HOOKS[surface]?.find((hook) => hook.event === "SessionStart")?.command;
    expect(canonical).toBeDefined();
    const argv = l2ShippingSessionStartArgv(surface);
    expect(argv).toEqual([...canonical!.split(" "), "--harnessPreview"]);
    expect(argv).toContain("--harness");
    expect(argv.filter((token) => token === "--surface")).toHaveLength(1);
  });

  it("uses the generic harness shape for a surface with no canonical hook entry", () => {
    expect((CANONICAL_HOOKS as Record<string, unknown>).openclaw).toBeUndefined();
    expect(l2ShippingSessionStartArgv("openclaw")).toEqual(["session-start", "--surface", "openclaw", "--harness", "--harnessPreview"]);
  });
});

describe("renderL2ShippingSessionStartCapsule", () => {
  it("returns the hook envelope's additionalContext byte for byte, priced by the shared token estimator", () => {
    const capsule = renderL2ShippingSessionStartCapsule(hookEnvelope());
    expect(capsule.promptPrefix).toBe(SHIPPING_TEXT);
    expect(capsule.estimatedTokens).toBe(countTokens(SHIPPING_TEXT, "mixed"));
    expect(capsule.retrievalItemsStart).toBeUndefined();
  });

  it("throws on hook output that is not a JSON envelope", () => {
    expect(() => renderL2ShippingSessionStartCapsule("not json")).toThrow(/^shipping renderer: the SessionStart hook output is not a JSON envelope\.$/);
    expect(() => renderL2ShippingSessionStartCapsule("[1,2]")).toThrow(/is not a JSON envelope/);
  });

  it.each([
    ["missing", JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart" } })],
    ["empty", hookEnvelope("")],
    ["whitespace", hookEnvelope("  \n ")],
    ["non-string", hookEnvelope(42)],
    ["another event's", hookEnvelope(SHIPPING_TEXT, "UserPromptSubmit")],
    ["structured-result-shaped (not an envelope)", shippingPayload()],
    ["no hookSpecificOutput block", JSON.stringify({ decision: "allow" })]
  ])("refuses a %s injection instead of falling back to the runner layout", (_label, output) => {
    expect(() => renderL2ShippingSessionStartCapsule(output)).toThrow(
      /^shipping renderer: the SessionStart hook envelope has no hookSpecificOutput\.additionalContext; run the installed hook command with --harnessPreview and a SessionStart payload on stdin\.$/
    );
  });
});

describe("splitShippingInjection", () => {
  const result = (handler: unknown) => JSON.stringify({ sessionStart: { harnessAdditionalContext: handler } });

  it.each([
    ["the adapter appended nothing", "render", "render", { handlerContext: "render", adapterAppend: "" }],
    ["the adapter appended one block", "render\n\nSerai harness is stale.", "render", { handlerContext: "render", adapterAppend: "Serai harness is stale." }],
    ["the adapter appended two blocks", "render\n\nverdict\n\nsummary", "render", { handlerContext: "render", adapterAppend: "verdict\n\nsummary" }],
    ["the delivered text does not start with the render", "rewritten render", "render", { handlerContext: "render" }],
    ["the render is only a bare prefix without the separator", "renderer text", "render", { handlerContext: "render" }]
  ])("splits at the adapter boundary when %s", (_label, delivered, handler, expected) => {
    expect(splitShippingInjection(delivered, result(handler))).toEqual(expected);
  });

  it.each([
    ["not JSON", "not json"],
    ["no sessionStart", JSON.stringify({ frame: {} })],
    ["an empty handler render", result("  ")],
    ["a non-string handler render", result(7)]
  ])("claims no split for a preview result with %s", (_label, previewResult) => {
    expect(splitShippingInjection("render", previewResult)).toBeUndefined();
  });
});

describe("deliverShippingSessionStartCapsule", () => {
  const identity = (sourceId: string, title: string, sourceKind = "memories"): L2CapsuleItemIdentity => ({ sourceKind, sourceId, title, score: null });

  it("does not count a title that only occurs in prose, such as the governance line", () => {
    const capsule = {
      promptPrefix: "Serai is active. Tool calls are governed by Serai.\nCoach: try the lighthouse recovery skill.\n- lighthouse-recovery: the real row",
      estimatedTokens: 10
    };
    const delivery = deliverShippingSessionStartCapsule(capsule, [
      identity("mem_a", "active"),
      identity("mem_b", "governed"),
      identity("mem_c", "lighthouse"),
      identity("mem_d", "lighthouse-recovery")
    ]);
    expect(delivery.items.map((item) => item.sourceId)).toEqual(["mem_d"]);
  });

  it("matches a title at a list-item head followed by a colon, a pipe, a parenthesis, or nothing", () => {
    const capsule = { promptPrefix: "- alpha-note: x\n- beta.md | path: beta.md\n- gamma-rule (skill)\n* delta-fact", estimatedTokens: 10 };
    const delivery = deliverShippingSessionStartCapsule(capsule, [
      identity("m1", "alpha-note"),
      identity("m2", "beta.md", "docs"),
      identity("m3", "gamma-rule", "skills"),
      identity("m4", "delta-fact"),
      identity("m5", "alpha")
    ]);
    expect(delivery.items.map((item) => item.sourceId)).toEqual(["m1", "m2", "m3", "m4"]);
  });

  it("counts a retrieved row as delivered only when its id is a standalone token or its title heads an item, ranked by first appearance", () => {
    const capsule = { promptPrefix: "- neighbour-12: other\n- documentId: doc_own_7f | own.md\n- own-fact: key", estimatedTokens: 10 };
    const delivery = deliverShippingSessionStartCapsule(capsule, [
      identity("mem_1", "own-fact"),
      identity("doc_own_7f", "Own document", "docs"),
      // "neighbour-1" is a prefix of "neighbour-12" and must not match it.
      identity("mem_2", "neighbour-1"),
      // Parser placeholders never match, even if the text happens to contain them.
      identity("unknown-3", "untitled")
    ]);
    expect(delivery.items.map((item) => [item.sourceId, item.rank, item.origin])).toEqual([
      ["doc_own_7f", 1, "frame"],
      ["mem_1", 2, "frame"]
    ]);
    expect(delivery).toMatchObject({ retainedFrameItems: 2, droppedFrameItems: 0, appendedSeedItems: 0 });
    expect(delivery.capsule).toBe(capsule);
  });

  it("delivers nothing when the render names no retrieved row", () => {
    const delivery = deliverShippingSessionStartCapsule({ promptPrefix: "Serai scope: x bootstrap=complete", estimatedTokens: 5 }, [identity("mem_9", "absent-title")]);
    expect(delivery.items).toEqual([]);
    expect(delivery.retainedFrameItems).toBe(0);
  });

  it("ignores ids and titles shorter than three characters", () => {
    const delivery = deliverShippingSessionStartCapsule({ promptPrefix: "a b ab", estimatedTokens: 1 }, [identity("ab", "a")]);
    expect(delivery.items).toEqual([]);
  });
});

describe("validateL2BootstrapPromptCapsule on the shipping renderer", () => {
  const frameItems: L2CapsuleItemIdentity[] = [
    { sourceKind: "memories", sourceId: "mem_1", title: "own-fact", score: 0.9 },
    { sourceKind: "docs", sourceId: "doc_own_7f", title: "own.md", score: 0.5 }
  ];

  it("accepts the shipping render without the runner layout's heading, rules, list or ceiling", () => {
    const payload = shippingPayload({ items: [{ sourceId: "mem_1", title: "own-fact" }] });
    const capsule = shippingCapsule();
    const validation = validateL2BootstrapPromptCapsule(payload, capsule, task(), SCOPE, { seedDelivery: "shipping", renderer: "shipping", frameItems });
    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);
    expect(validation.diagnostics).toMatchObject({
      renderer: "shipping",
      runnerOwned: false,
      noDiscovery: false,
      contextItems: 2,
      rawContextItems: 1,
      markerHits: 1,
      seededMarkerHits: 1,
      seededMarkerTotal: 1
    });
    expect(validation.diagnostics.finalDelivery.artifact).toBe("shipping-session-start");
  });

  it("records a shipping render above the runner ceiling as a size, never a cell fault", () => {
    const large = `Serai scope: Bench bootstrap=complete\n${"lighthouse context ".repeat(2_500)}`;
    const payload = shippingPayload({ text: large });
    const capsule = shippingCapsule(large);
    expect(capsule.estimatedTokens).toBeGreaterThan(L2_BOOTSTRAP_CAPSULE_TOKEN_CEILING);
    const validation = validateL2BootstrapPromptCapsule(payload, capsule, task(), SCOPE, { seedDelivery: "shipping", renderer: "shipping" });
    expect(validation.ok).toBe(true);
    expect(validation.diagnostics.estimatedTokens).toBe(capsule.estimatedTokens);
  });

  it("fails a runner capsule presented under the shipping label", () => {
    const payload = shippingPayload();
    const runnerCapsule = renderL2BootstrapPromptCapsule(payload);
    const validation = validateL2BootstrapPromptCapsule(payload, runnerCapsule, task(), SCOPE, { seedDelivery: "shipping", renderer: "shipping" });
    expect(validation.ok).toBe(false);
    expect(validation.errors).toEqual(expect.arrayContaining([
      "shipping render carries the runner-owned capsule heading",
      "shipping render carries the runner's no-discovery directive"
    ]));
  });

  it("refuses the oracle seed rescue on the shipping renderer", () => {
    const payload = shippingPayload();
    const validation = validateL2BootstrapPromptCapsule(payload, shippingCapsule(), task(), SCOPE, {
      seedDelivery: "oracle-diagnostic",
      renderer: "shipping"
    });
    expect(validation.errors).toContain("oracle-diagnostic seed delivery appends to the runner capsule and cannot run on the shipping renderer");
  });

  it("fails the cell when no harness profile governed the SessionStart (bare governance line)", () => {
    const payload = shippingPayload({ governed: false });
    const validation = validateL2BootstrapPromptCapsule(payload, shippingCapsule(), task(), SCOPE, { seedDelivery: "shipping", renderer: "shipping" });
    expect(validation.ok).toBe(false);
    expect(validation.errors).toContain(
      "shipping render came from an ungoverned SessionStart (decision=record, no context handle): no harness profile governs the bench workspace; re-run hub bench-l2 seed"
    );
  });

  it("still fails closed on a scope mismatch", () => {
    const payload = shippingPayload({ scope: { ...SCOPE, workspaceId: "ws-somebody-else" } });
    const validation = validateL2BootstrapPromptCapsule(payload, shippingCapsule(), task(), SCOPE, { seedDelivery: "shipping", renderer: "shipping" });
    expect(validation.errors).toContain("scope workspaceId mismatch: expected ws-bench, got ws-somebody-else");
  });

  it("records a frame abstention the shipping render did not carry as a diagnostic, not an error", () => {
    const payload = shippingPayload({ abstention: "No relevant workspace context found for this task." });
    const validation = validateL2BootstrapPromptCapsule(payload, shippingCapsule(), task(), SCOPE, { seedDelivery: "shipping", renderer: "shipping" });
    expect(validation.ok).toBe(true);
    expect(validation.diagnostics.finalDelivery.presentationFields).toEqual(["abstention"]);
    expect(validation.diagnostics.finalDelivery.presentationIntact).toBe(false);
    expect(validation.diagnostics.finalDelivery.presentationErrors).toEqual(["shipping render does not carry frame retrieval presentation: abstention"]);
  });

  it("keeps the runner-capsule verdict as the default for callers that predate the renderer axis", () => {
    const payload = shippingPayload();
    const validation = validateL2BootstrapPromptCapsule(payload, renderL2BootstrapPromptCapsule(payload), task(), SCOPE, { seedDelivery: "shipping" });
    expect(validation.diagnostics.renderer).toBe("runner-capsule");
    expect(validation.diagnostics.finalDelivery.artifact).toBe("runner-capsule");
    expect(validation.errors).toEqual([]);
  });
});

describe("compileL2FrameForTask renderer lanes", () => {
  type RunnerInput = Parameters<L2SessionStartRunner>[0];
  async function compile(input: {
    capsuleRenderer: "shipping" | "runner-capsule";
    seedDelivery?: "shipping" | "oracle-diagnostic";
    payload?: string;
    hookOutput?: string;
    omitPreviewResult?: boolean;
    runOutput?: L2SessionStartRunOutput;
    surface?: string;
    contextDeliveryModel?: "session-start-argv" | "session-start+user-prompt";
    userPromptOutput?: string;
  }) {
    const calls: string[][] = [];
    const runs: RunnerInput[] = [];
    const sessionStart: L2SessionStartRunner = async (run) => {
      calls.push(run.args);
      runs.push(run);
      if (calls.length === 2) return { stdout: input.userPromptOutput ?? hookEnvelope("", "UserPromptSubmit") };
      const result = input.payload ?? shippingPayload({ items: [{ sourceKind: "memories", sourceId: "mem_1", title: "own-fact" }] });
      if (input.capsuleRenderer === "runner-capsule") return result;
      if (input.runOutput) return input.runOutput;
      return { stdout: input.hookOutput ?? hookEnvelope(), ...(input.omitPreviewResult ? {} : { previewResult: result }) };
    };
    const compiled = compileL2FrameForTask({
      repoRoot: workspaceRoot,
      cliEntry,
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      resolvedArmTuning: { tuning: DEFAULT_TUNING },
      assignment: { cellId: "run1:l2-shipping-unit:hub-incumbent:r0", arm: "hub-incumbent" },
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: input.surface ?? SCOPE.surface,
      homeDir: tempDir("serai-l2-render-home-"),
      task: task(),
      runSpec: { prompt: "task prompt", workdir: tempDir("serai-l2-render-work-"), timeoutMs: 60_000, env: {}, model: "gpt-6-astra", reasoningEffort: "high" },
      manifest: buildL2FrameSeedManifest([task()]),
      seedDelivery: input.seedDelivery ?? "shipping",
      capsuleRenderer: input.capsuleRenderer,
      contextDeliveryModel: input.contextDeliveryModel,
      sessionStart
    });
    return { compiled, calls, runs };
  }

  it("delivers the hook envelope's injection verbatim and runs the installed hook command with --harnessPreview and a host payload", async () => {
    const { compiled, calls, runs } = await compile({ capsuleRenderer: "shipping" });
    const result = await compiled;
    expect(result.deliveredCapsule.promptPrefix).toBe(SHIPPING_TEXT);
    expect(result.diagnostics.delivery).toEqual({ mode: "shipping", renderer: "shipping", model: "session-start-argv", retainedFrameItems: 1, droppedFrameItems: 0, appendedSeedItems: 0 });
    expect(result.diagnostics.capsule.renderer).toBe("shipping");
    expect(result.deliveredMetrics.markerDelivery).toMatchObject({ hits: 1, total: 1 });
    const args = calls[0]!;
    expect(args.slice(0, l2ShippingSessionStartArgv("codex").length)).toEqual(l2ShippingSessionStartArgv("codex"));
    expect(args.filter((token) => token === "--surface")).toHaveLength(1);
    expect(args).toEqual(expect.arrayContaining(["--workspace", "ws-bench", "--project", "proj-cell", "--actor", "actor-bench"]));
    // The envelope is the output; the session id arrives the way a host sends it, on stdin.
    expect(args).not.toContain("--json");
    expect(args).not.toContain("--session");
    const run = runs[0]!;
    expect(JSON.parse(run.stdin ?? "null")).toEqual({
      hook_event_name: "SessionStart",
      session_id: "run1:l2-shipping-unit:hub-incumbent:r0",
      cwd: run.workdir,
      source: "startup"
    });
    // The production plan joins tmpdir() with the native separator, so match either.
    expect(run.previewResultPath).toMatch(/serai-l2-preview-[^/\\]+[/\\]session-start-result\.json$/);
  });

  it("delivers task context through UserPromptSubmit without task-aware SessionStart argv when opted in", async () => {
    const calls: Array<Parameters<L2SessionStartRunner>[0]> = [];
    const promptInjection = "Relevant prompt context:\n- quartz prompt hook injection";
    const compiled = compileL2FrameForTask({
      repoRoot: workspaceRoot,
      cliEntry,
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      resolvedArmTuning: { tuning: DEFAULT_TUNING },
      assignment: { cellId: "run1:l2-shipping-unit:hub-incumbent:r0", arm: "hub-incumbent" },
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      homeDir: tempDir("serai-l2-render-home-"),
      task: task(),
      runSpec: { prompt: "task prompt", workdir: tempDir("serai-l2-render-work-"), timeoutMs: 60_000, env: {}, model: "gpt-6-astra", reasoningEffort: "high" },
      manifest: buildL2FrameSeedManifest([task()]),
      seedDelivery: "shipping",
      capsuleRenderer: "shipping",
      contextDeliveryModel: "session-start+user-prompt",
      sessionStart: async (run) => {
        calls.push(run);
        return calls.length === 1
          ? { stdout: hookEnvelope(), previewResult: shippingPayload({ items: [{ sourceKind: "memories", sourceId: "mem_1", title: "own-fact" }] }) }
          : { stdout: hookEnvelope(promptInjection, "UserPromptSubmit") };
      }
    });

    const result = await compiled;
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args).not.toContain("--task");
    expect(calls[0]!.args).not.toContain("--intent");
    expect(calls[1]!.args.slice(0, l2ShippingUserPromptArgv("codex").length)).toEqual(l2ShippingUserPromptArgv("codex"));
    expect(JSON.parse(calls[1]!.stdin ?? "null")).toMatchObject({
      hook_event_name: "UserPromptSubmit",
      session_id: "run1:l2-shipping-unit:hub-incumbent:r0",
      prompt: task().prompt
    });
    expect(result.deliveredCapsule.promptPrefix).toBe(`${SHIPPING_TEXT}\n\n${promptInjection}`);
    expect(result.diagnostics.delivery.model).toBe("session-start+user-prompt");
  });

  it.each(["", hookEnvelope("", "UserPromptSubmit")])("keeps SessionStart bytes when UserPromptSubmit has no additional context %#", async (userPromptOutput) => {
    const { compiled, calls } = await compile({
      capsuleRenderer: "shipping",
      contextDeliveryModel: "session-start+user-prompt",
      userPromptOutput
    });
    expect((await compiled).deliveredCapsule.promptPrefix).toBe(SHIPPING_TEXT);
    expect(calls).toHaveLength(2);
  });

  it.each(["not-json", hookEnvelope("context", "SessionStart"), hookEnvelope(42, "UserPromptSubmit")])(
    "rejects malformed UserPromptSubmit output %#",
    async (userPromptOutput) => {
      const { compiled } = await compile({
        capsuleRenderer: "shipping", contextDeliveryModel: "session-start+user-prompt", userPromptOutput
      });
      await expect(compiled).rejects.toThrow(/runner UserPromptSubmit/);
    }
  );

  it("fails the cell when the hook answered without the handler's structured result", async () => {
    const { compiled } = await compile({ capsuleRenderer: "shipping", omitPreviewResult: true });
    await expect(compiled).rejects.toThrow(
      /^runner session-start: the SessionStart hook answered without the session handler's result \(SERAI_HARNESS_PREVIEW_OUT was not written\), so the render cannot be attributed or validated\.$/
    );
  });

  it("keeps the runner-capsule lane's spawn and bytes exactly as before", async () => {
    const payload = shippingPayload();
    const { compiled, calls } = await compile({ capsuleRenderer: "runner-capsule", payload });
    const result = await compiled;
    expect(result.deliveredCapsule).toEqual(renderL2BootstrapPromptCapsule(payload));
    expect(result.diagnostics.delivery.renderer).toBe("runner-capsule");
    const args = calls[0]!;
    expect(args[0]).toBe("session-start");
    expect(args).not.toContain("--harness");
    expect(args).not.toContain("--harnessPreview");
    expect(args.slice(0, 7)).toEqual(["session-start", "--workspace", "ws-bench", "--project", "proj-cell", "--surface", "codex"]);
    expect(args).toEqual(expect.arrayContaining(["--session", "run1:l2-shipping-unit:hub-incumbent:r0", "--json"]));
  });

  it("refuses oracle seed delivery on the shipping renderer before spawning anything", async () => {
    const { compiled, calls } = await compile({ capsuleRenderer: "shipping", seedDelivery: "oracle-diagnostic" });
    await expect(compiled).rejects.toThrow(
      /^bench-l2: oracle-diagnostic seed delivery appends to the runner capsule's retrieval list; run it with capsuleRenderer runner-capsule, never shipping\.$/
    );
    expect(calls).toEqual([]);
  });

  it("fails the cell when the hook envelope carries no injection", async () => {
    const { compiled } = await compile({ capsuleRenderer: "shipping", hookOutput: JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart" } }) });
    await expect(compiled).rejects.toThrow(/has no hookSpecificOutput\.additionalContext/);
  });
});

describe("l2SessionStartHostTimeoutMs", () => {
  it("reads the host timeout from the canonical SessionStart hook the bench spawns", async () => {
    await withCodexHostTimeout(20, () => expect(l2SessionStartHostTimeoutMs("codex")).toBe(20_000));
    await withCodexHostTimeout(0.5, () => expect(l2SessionStartHostTimeoutMs("codex")).toBe(500));
  });

  it.each([0, -1, "20", Number.NaN, Number.POSITIVE_INFINITY, null])("declares no host timeout for timeoutSec %j", async (value) => {
    await withCodexHostTimeout(value, () => expect(l2SessionStartHostTimeoutMs("codex")).toBeUndefined());
  });

  it("follows the table for every canonical surface, and declares none for a surface without an entry", () => {
    for (const [surface, hooks] of Object.entries(CANONICAL_HOOKS)) {
      const declared = (hooks?.find((hook) => hook.event === "SessionStart") as { timeoutSec?: number } | undefined)?.timeoutSec;
      expect(l2SessionStartHostTimeoutMs(surface)).toBe(declared === undefined ? undefined : declared * 1000);
    }
    expect(l2SessionStartHostTimeoutMs("openclaw")).toBeUndefined();
  });
});

describe("compileL2FrameForTask SessionStart outcomes (HUBREV-P1 F3)", () => {
  async function compileShipping(runOutput: L2SessionStartRunOutput, surface?: string) {
    const calls: Array<Parameters<L2SessionStartRunner>[0]> = [];
    const compiled = compileL2FrameForTask({
      repoRoot: workspaceRoot,
      cliEntry,
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      resolvedArmTuning: { tuning: DEFAULT_TUNING },
      assignment: { cellId: "run1:l2-shipping-unit:hub-incumbent:r0", arm: "hub-incumbent" },
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: surface ?? SCOPE.surface,
      homeDir: tempDir("serai-l2-render-home-"),
      task: task(),
      runSpec: { prompt: "task prompt", workdir: tempDir("serai-l2-render-work-"), timeoutMs: 60_000, env: {}, model: "gpt-6-astra", reasoningEffort: "high" },
      manifest: buildL2FrameSeedManifest([task()]),
      seedDelivery: "shipping",
      capsuleRenderer: "shipping",
      sessionStart: async (run) => {
        calls.push(run);
        return runOutput;
      }
    });
    return { compiled, calls };
  }

  it("records a rendered SessionStart with its wall time and the adapter's host-maintenance share", async () => {
    const delivered = `${SHIPPING_TEXT}\n\n${NUDGE}`;
    const { compiled, calls } = await compileShipping({
      stdout: hookEnvelope(delivered),
      previewResult: shippingPayload({ items: [{ sourceKind: "memories", sourceId: "mem_1", title: "own-fact" }] }),
      wallMs: 4321
    });
    const result = await compiled;
    expect(result.deliveredCapsule.promptPrefix).toBe(delivered);
    expect(result.sessionStartInjection).toEqual({ handlerContext: SHIPPING_TEXT, adapterAppend: NUDGE });
    expect(result.sessionStart).toEqual({ outcome: "rendered", wallMs: 4321, adapterAppendTokens: countTokens(NUDGE, "mixed") });
    // No host timeout is declared for codex in the table, so none is enforced or recorded.
    expect(calls[0]?.hostTimeoutMs).toBe(l2SessionStartHostTimeoutMs("codex"));
  });

  it("records which transport ran a rendered SessionStart", async () => {
    const { compiled } = await compileShipping({
      stdout: hookEnvelope(SHIPPING_TEXT),
      previewResult: shippingPayload({ items: [] }),
      wallMs: 2100,
      transport: "hub-cli-bundle"
    });
    expect((await compiled).sessionStart).toMatchObject({ outcome: "rendered", wallMs: 2100, transport: "hub-cli-bundle" });
  });

  it("delivers a bootstrap=incomplete answer as a degraded SessionStart instead of failing the cell", async () => {
    const { compiled } = await compileShipping({ stdout: hookEnvelope(INCOMPLETE), wallMs: 15_020 });
    const error = await compiled.then(() => undefined, (rejection: unknown) => rejection);
    expect(error).toBeInstanceOf(L2SessionStartNotRendered);
    expect(error).toMatchObject({ outcome: "degraded", delivered: INCOMPLETE, wallMs: 15_020 });
  });

  it("does not read a render that merely quotes bootstrap=incomplete outside the scope line as degraded", async () => {
    const quoted = `${SHIPPING_TEXT}\n- note: agents fall back when bootstrap=incomplete`;
    const { compiled } = await compileShipping({ stdout: hookEnvelope(quoted), previewResult: shippingPayload({ text: quoted }), wallMs: 900 });
    const result = await compiled;
    expect(result.sessionStart?.outcome).toBe("rendered");
    expect(result.deliveredCapsule.promptPrefix).toBe(quoted);
  });

  it("enforces the host timeout the canonical hook declares, and a killed hook delivers nothing", async () => {
    await withCodexHostTimeout(20, async () => {
      const { compiled, calls } = await compileShipping({ stdout: "", hostTimedOut: true, wallMs: 20_000 });
      const error = await compiled.then(() => undefined, (rejection: unknown) => rejection);
      expect(calls[0]?.hostTimeoutMs).toBe(20_000);
      expect(error).toBeInstanceOf(L2SessionStartNotRendered);
      expect(error).toMatchObject({ outcome: "host-timeout", delivered: "", wallMs: 20_000, hostTimeoutMs: 20_000 });
    });
  });

  it("kills a real spawned hook at the host timeout", async () => {
    // A 50ms host timeout is shorter than any real SessionStart, so the spawned preview is killed.
    await withCodexHostTimeout(0.05, async () => {
      const workdir = tempDir("serai-l2-render-work-");
      const started = Date.now();
      const error = await compileL2FrameForTask({
        repoRoot: workspaceRoot,
        cliEntry,
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        resolvedArmTuning: { tuning: DEFAULT_TUNING },
        assignment: { cellId: "run1:l2-shipping-unit:hub-incumbent:r0", arm: "hub-incumbent" },
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        homeDir: tempDir("serai-l2-render-home-"),
        task: task(),
        runSpec: { prompt: "task prompt", workdir, timeoutMs: 60_000, env: { ...process.env, SERAI_RUNTIME_MODE: "demo" } as Record<string, string>, model: "gpt-6-astra", reasoningEffort: "high" },
        manifest: buildL2FrameSeedManifest([task()]),
        seedDelivery: "shipping",
        capsuleRenderer: "shipping"
      }).then(() => undefined, (rejection: unknown) => rejection);
      expect(error).toBeInstanceOf(L2SessionStartNotRendered);
      expect(error).toMatchObject({ outcome: "host-timeout", delivered: "", hostTimeoutMs: 50 });
      // The real spawn records the transport the plan chose for this checkout.
      expect((error as L2SessionStartNotRendered).transport).toBe(
        planL2SessionStartSpawn({ repoRoot: workspaceRoot, cliEntry, args: [] }).transport
      );
      expect(Date.now() - started).toBeLessThan(30_000);
    });
  });
});

describe("planL2SessionStartSpawn (B-L2-code-identity)", () => {
  const HEAD = "a".repeat(40);
  const bundlePath = resolve(workspaceRoot, "apps", "cli", "dist", "hub-cli.bundle.mjs");
  const args = ["session-start", "--surface", "codex", "--harness", "--harnessPreview"];
  const matching: L2HubCliBundleInspection = { present: true, path: bundlePath, embeddedCommit: HEAD, currentHead: HEAD, current: true };
  const tsxSource = { command: process.execPath, args: [tsxCli, cliEntry, ...args], transport: "tsx-source" };

  it("runs node on the built bundle when its commit is HEAD and its attested inputs are current", () => {
    const inspected: string[][] = [];
    const plan = planL2SessionStartSpawn({ repoRoot: workspaceRoot, cliEntry, args }, (root, cliRoot) => {
      inspected.push([root, cliRoot]);
      return matching;
    });
    expect(plan).toEqual({ command: process.execPath, args: [bundlePath, ...args], transport: "hub-cli-bundle" });
    expect(inspected).toEqual([[workspaceRoot, resolve(workspaceRoot, "apps", "cli")]]);
  });

  it.each<[string, Partial<L2HubCliBundleInspection>]>([
    ["no bundle", { present: false }],
    ["a bundle from another commit", { embeddedCommit: "b".repeat(40) }],
    ["a bundle without a commit marker", { embeddedCommit: null }],
    ["a checkout whose HEAD cannot be read", { currentHead: null }],
    ["a bundle whose attested inputs changed", { current: false }]
  ])("falls back to tsx on source for %s", (_label, override) => {
    expect(planL2SessionStartSpawn({ repoRoot: workspaceRoot, cliEntry, args }, () => ({ ...matching, ...override }))).toEqual(tsxSource);
  });

  it("falls back to tsx on source when the bundle cannot be inspected", () => {
    const plan = planL2SessionStartSpawn({ repoRoot: workspaceRoot, cliEntry, args }, () => {
      throw new Error("unreadable");
    });
    expect(plan).toEqual(tsxSource);
  });

  it("never substitutes the bundle for a caller-chosen CLI entry", () => {
    const otherEntry = resolve(workspaceRoot, "apps", "cli", "src", "hub-hook.ts");
    const plan = planL2SessionStartSpawn({ repoRoot: workspaceRoot, cliEntry: otherEntry, args }, () => {
      throw new Error("must not inspect");
    });
    expect(plan).toEqual({ command: process.execPath, args: [tsxCli, otherEntry, ...args], transport: "tsx-source" });
  });

  it("reads the real bundle state: a checkout with no built bundle runs tsx on source", () => {
    const scratch = tempDir("serai-l2-transport-");
    const plan = planL2SessionStartSpawn({ repoRoot: scratch, cliEntry: resolve(scratch, "apps", "cli", "src", "index.ts"), args });
    expect(plan.transport).toBe("tsx-source");
    expect(plan.command).toBe(process.execPath);
  });
});

describe("harness-profile preflight before agent spend (HUBREV-P1 F5)", () => {
  const WS = "00000000-0000-4000-8000-00000000b001";
  const CELL_PROJECT = "00000000-0000-4000-8000-00000000c001";
  const profile = (patch: Partial<AgentHarnessProfile> = {}, input: Parameters<typeof createHarnessProfile>[0] = { workspaceId: WS, surface: "all" }): AgentHarnessProfile =>
    ({ ...createHarnessProfile({ id: "00000000-0000-4000-8000-00000000d001", ...input }), ...patch });

  it("finds the default workspace-wide profile bench-l2 seed writes, for any cell project", () => {
    const seeded = profile();
    expect(resolveL2GoverningHarnessProfile({ profiles: [seeded], workspaceId: WS, projectId: CELL_PROJECT, surface: "codex" })).toEqual(seeded);
    expect(resolveL2GoverningHarnessProfile({ profiles: [seeded], workspaceId: WS, surface: "claude-code" })).toEqual(seeded);
  });

  it.each<[string, AgentHarnessProfile]>([
    ["a disabled profile", profile({ enabled: false })],
    ["a profile for another surface", profile({ surface: "claude-code" })],
    ["a profile that does not handle SessionStart", profile({ events: ["PreToolUse"] })],
    ["a profile in another workspace", profile({}, { workspaceId: "00000000-0000-4000-8000-00000000b999", surface: "all" })],
    ["a profile scoped to another project", profile({}, { workspaceId: WS, projectId: "00000000-0000-4000-8000-00000000c999", surface: "all" })]
  ])("finds nothing governing the codex SessionStart given %s", (_label, candidate) => {
    expect(resolveL2GoverningHarnessProfile({ profiles: [candidate], workspaceId: WS, projectId: CELL_PROJECT, surface: "codex" })).toBeUndefined();
  });

  it("refuses to start, before the seed check or any cell, when no profile governs", async () => {
    const verify = vi.fn(async () => new Map<string, string[]>());
    const run = vi.fn(async () => "ran");
    await expect(runL2CellsAfterSeedVerification({
      workspaceId: WS,
      tasks: [task()],
      verify,
      harnessProfileCheck: { surface: "codex", projectId: CELL_PROJECT, readProfiles: async () => [profile({ enabled: false })] },
      run
    })).rejects.toThrow(
      /^bench-l2 run aborted before agent spend: no enabled harness profile governs SessionStart for surface codex in workspace 00000000-0000-4000-8000-00000000b001 \(1 profile row\(s\), 1 disabled\), so every shipping hub cell would read the bare governance line\. Re-run bench-l2 seed for this battery\.$/
    );
    expect(verify).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("hands the governing profile to the run so the report can pin it", async () => {
    const seeded = profile();
    const readProfiles = vi.fn(async () => [seeded]);
    const run = vi.fn(async () => "ran");
    await expect(runL2CellsAfterSeedVerification({
      workspaceId: WS,
      tasks: [task()],
      harnessProfileCheck: { surface: "codex", projectId: CELL_PROJECT, readProfiles },
      run
    })).resolves.toBe("ran");
    expect(readProfiles).toHaveBeenCalledWith(WS);
    expect(run).toHaveBeenCalledWith({ harnessProfile: seeded });
  });

  it("runs with an empty preflight when no profile check was requested (dry and store-less runs)", async () => {
    const run = vi.fn(async () => "ran");
    await runL2CellsAfterSeedVerification({ workspaceId: WS, tasks: [task()], run });
    expect(run).toHaveBeenCalledWith({});
  });

  it("wires the check into the live hubful run with the run surface and a cell project", () => {
    const handlerSource = readFileSync(resolve(import.meta.dirname, "../src/handlers/bench.ts"), "utf8");
    expect(handlerSource).toMatch(
      /harnessProfileCheck: \{\s*surface: String\(flags\.surface\),\s*projectId: plan\.find\(\(cell\) => cell\.projectId\)\?\.projectId,\s*readProfiles: readL2WorkspaceHarnessProfiles\s*\}/
    );
  });
});

describe("createCliL2CellBootstrapper on the shipping renderer", () => {
  it("hands the orchestrator the shipping bytes and names the renderer that produced them", async () => {
    const bootstrapper = createCliL2CellBootstrapper({
      repoRoot: workspaceRoot,
      cliEntry,
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      sessionStart: async () => ({ stdout: hookEnvelope(), previewResult: shippingPayload() })
    });
    const bootstrap = await bootstrapper({
      assignment: { cellId: "run1:l2-shipping-unit:hub-incumbent:r0", taskId: "l2-shipping-unit", arm: "hub-incumbent", rep: 0, projectId: "proj-cell" },
      task: task(),
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      homeDir: tempDir("serai-l2-render-home-"),
      runSpec: { prompt: "task prompt", workdir: tempDir("serai-l2-render-work-"), timeoutMs: 60_000, env: {}, model: "gpt-6-astra", reasoningEffort: "high" },
      startedAt: "2026-09-24T00:00:00.000Z",
      seedDelivery: "shipping",
      capsuleRenderer: "shipping"
    });
    expect(bootstrap.promptPrefix).toBe(SHIPPING_TEXT);
    expect(bootstrap.capsuleRenderer).toBe("shipping");
    expect(bootstrap.deliveredContextTokens).toBe(countTokens(SHIPPING_TEXT, "mixed"));
    expect(bootstrap.evidence?.[0]).toMatch(/bootstrap ok \(\d+ bytes, shipping capsule \d+ tokens\)/);
    expect(bootstrap.evidence?.[1]).toContain("renderer=shipping");
    expect(bootstrap.sessionStart).toMatchObject({ outcome: "rendered", adapterAppendTokens: 0 });
  });

  it("carries the transport of a degraded SessionStart onto the cell record", async () => {
    const bootstrapper = createCliL2CellBootstrapper({
      repoRoot: workspaceRoot,
      cliEntry,
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      sessionStart: async () => ({ stdout: hookEnvelope(INCOMPLETE), wallMs: 15_020, transport: "tsx-source" })
    });
    const bootstrap = await withCodexHostTimeout(20, () => bootstrapper({
      assignment: { cellId: "run1:l2-shipping-unit:hub-incumbent:r0", taskId: "l2-shipping-unit", arm: "hub-incumbent", rep: 0, projectId: "proj-cell" },
      task: task(),
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      homeDir: tempDir("serai-l2-render-home-"),
      runSpec: { prompt: "task prompt", workdir: tempDir("serai-l2-render-work-"), timeoutMs: 60_000, env: {}, model: "gpt-6-astra", reasoningEffort: "high" },
      startedAt: "2026-09-24T00:00:00.000Z",
      seedDelivery: "shipping",
      capsuleRenderer: "shipping"
    }));
    expect(bootstrap.sessionStart).toEqual({ outcome: "degraded", wallMs: 15_020, hostTimeoutMs: 20_000, transport: "tsx-source" });
  });

  it.each<[string, L2SessionStartRunOutput, { promptPrefix?: string; outcome: string }]>([
    ["a degraded SessionStart", { stdout: hookEnvelope(INCOMPLETE), wallMs: 15_020 }, { promptPrefix: INCOMPLETE, outcome: "degraded" }],
    ["a SessionStart the host killed", { stdout: "", hostTimedOut: true, wallMs: 20_000 }, { outcome: "host-timeout" }]
  ])("hands the orchestrator exactly what a real agent gets from %s, with no retrieval attribution", async (_label, runOutput, expected) => {
    const bootstrapper = createCliL2CellBootstrapper({
      repoRoot: workspaceRoot,
      cliEntry,
      runtimeStore: new InMemoryHubStore(createDemoDataset()),
      sessionStart: async () => runOutput
    });
    const bootstrap = await withCodexHostTimeout(20, () => bootstrapper({
      assignment: { cellId: "run1:l2-shipping-unit:hub-incumbent:r0", taskId: "l2-shipping-unit", arm: "hub-incumbent", rep: 0, projectId: "proj-cell" },
      task: task(),
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      homeDir: tempDir("serai-l2-render-home-"),
      runSpec: { prompt: "task prompt", workdir: tempDir("serai-l2-render-work-"), timeoutMs: 60_000, env: {}, model: "gpt-6-astra", reasoningEffort: "high" },
      startedAt: "2026-09-24T00:00:00.000Z",
      seedDelivery: "shipping",
      capsuleRenderer: "shipping"
    }));
    expect(bootstrap.promptPrefix).toBe(expected.promptPrefix);
    expect(bootstrap.capsuleRenderer).toBe("shipping");
    expect(bootstrap.deliveredContextTokens).toBe(expected.promptPrefix ? countTokens(expected.promptPrefix, "mixed") : 0);
    expect(bootstrap.sessionStart).toEqual({
      outcome: expected.outcome,
      wallMs: runOutput.wallMs,
      hostTimeoutMs: 20_000
    });
    expect(bootstrap.seedDelivery).toBeUndefined();
    expect(bootstrap.evidence?.[0]).toMatch(new RegExp(`^runner session-start ${expected.outcome} after ${runOutput.wallMs}ms: `));
  });
});

describe("isFullHarnessRuntimeCommand", () => {
  it.each([
    [["session-start", "--surface", "codex", "--harness"], true],
    [["hook-prompt", "--surface", "codex", "--harness"], true],
    [["session-start", "--surface", "codex", "--harness", "--harnessPreview"], true],
    [["session-start", "--surface", "codex", "--harness", "--harnessPreview=true"], true],
    [["session-start", "--surface", "codex", "--json"], false]
  ])("%j -> %s (a preview reads the hook payload first, so its store binds to the payload root like the hook's)", (argv, expected) => {
    expect(isFullHarnessRuntimeCommand(argv)).toBe(expected);
  });
});

describe("hub session-start --harnessPreview guard", () => {
  it("rejects --harnessPreview without --harness with an invalid_arguments problem", async () => {
    vi.useRealTimers();
    const home = tempDir("serai-l2-preview-home-");
    const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, reject) => {
      const child = spawn(process.execPath, cliNodeArgs(["session-start", "--surface", "codex", "--workspace", "ws_demo", "--harnessPreview", "--json"], [tsxCli, cliEntry]), {
        cwd: home,
        env: { ...parentEnv, HOME: home, NO_COLOR: "1", SERAI_AUTH_MODE: "local", SERAI_RUNTIME_MODE: "demo", SUPABASE_URL: "", NEXT_PUBLIC_SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "", SERAI_CONTEXT_CACHE_PATH: "off" },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("guard spawn timed out")); }, SPAWN_CHILD_WATCHDOG_MS);
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on("error", (error) => { clearTimeout(timer); reject(error); });
      child.on("close", (code) => { clearTimeout(timer); resolveRun({ code, stdout, stderr }); });
    });
    expect(result.code).not.toBe(0);
    const problem = JSON.parse(result.stdout) as { error: { code: string; message: string } };
    expect(problem.error.code).toBe("invalid_arguments");
    expect(problem.error.message).toBe("--harnessPreview applies only to `session-start --harness`.");
  });
});
