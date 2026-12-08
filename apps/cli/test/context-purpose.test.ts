import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contextReadRequirementsForCliCommand, resolveContextReadRequirementsForInput } from "@serai/core";

const cliSource = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const harnessHookCoreSource = readFileSync(new URL("../src/harness-hook-core.ts", import.meta.url), "utf8");
const failureSearchQueueSource = readFileSync(new URL("../src/failure-search-queue.ts", import.meta.url), "utf8");
const hookEntrypointSources = `${cliSource}\n${harnessHookCoreSource}`;
const hookFailureSearchSources = `${hookEntrypointSources}\n${failureSearchQueueSource}`;

describe("context frame purpose CLI contract", () => {
  it("exposes purpose and knownStateHash flags for frame entrypoints", () => {
    expect(cliSource).toContain("purpose: Flags.string");
    expect(cliSource).toContain("knownStateHash: Flags.string");
    expect(cliSource).toContain("parseContextFramePurposeFlag(flags.purpose)");
    expect(cliSource).toContain("framePurpose");
  });

  it("defaults session-start to a real boot frame on every backend (context v3 T0)", () => {
    // The warm-mirror `liveness` default (5e3c19a7) starved first-turn agents of retrieval —
    // liveness now requires an explicit --purpose. Both the dispatch copy (index.ts) and the
    // consuming handler (handlers/session.ts) must agree.
    const sessionHandlerSource = readFileSync(new URL("../src/handlers/session.ts", import.meta.url), "utf8");
    expect(cliSource).toContain('const framePurpose = parseContextFramePurposeFlag(flags.purpose) ?? "boot";');
    expect(sessionHandlerSource).toContain('const framePurpose = parseContextFramePurposeFlag(flags.purpose) ?? "boot";');
    expect(cliSource).not.toContain('backendKind === "mirror" ? "liveness"');
    expect(sessionHandlerSource).not.toContain('backendKind === "mirror" ? "liveness"');
    expect(cliSource).toContain("const framePurpose = parseContextFramePurposeFlag(flags.purpose);");
  });

  it("keeps UserPromptSubmit harness output silent unless staleness metadata exists", () => {
    expect(harnessHookCoreSource).toContain('eventName === "UserPromptSubmit"');
    expect(harnessHookCoreSource).toContain("evaluation.event.metadata?.additionalContext");
    expect(harnessHookCoreSource).toContain(': ""');
  });

  it("keeps failure-shaped hooks local-first and queues semantic anti-pattern lookup for the daemon", () => {
    // Both hook evaluation sites (harness lifecycle + explicit hook verbs) must share the
    // wrapper; failure events default to local lexical precedent recall and enqueue the
    // semantic mem0 lookup for the daemon instead of doing network I/O on the hook path.
    expect(hookEntrypointSources.match(/await evaluateHookWithExternalAntiPatterns\(/g)?.length).toBe(2);
    expect(cliSource).toContain("!hookMem0FailureSearchDebugEnabled()");
    expect(harnessHookCoreSource).toContain("const failureSearchConfig = resolveHookMem0FailureSearchConfig();");
    expect(harnessHookCoreSource).toContain('failureSearchConfig.mode !== "remote-debug"');
    expect(harnessHookCoreSource).toContain("timeoutMs: failureSearchConfig.remoteSearchTimeoutMs");
    expect(hookEntrypointSources.match(/enqueueFailureSearchSignatureBestEffort\(/g)?.length).toBe(2);
    expect(hookFailureSearchSources).toContain("SERAI_HOOK_MEM0_FAILURE_SEARCH");
    // The old synchronous mem0 search is still available, but only as an explicit debug path.
    expect(hookEntrypointSources).toContain("evaluateHookEventWithMem0FailureSearch({");
  });

  it("wires the mem0 live-search fetch through the core orchestrator with the injected deadline", () => {
    // Boot (and reanchor) block/interrupt the agent, so they must not hang on external memory. The
    // deadline policy + env parsing moved to @serai/core (ctx-audit-v1 P2, mem0-host.ts) and the
    // whole assemble-with-mem0 sequence now runs in the shared core orchestrator
    // (buildHostContextBundle), which computes mem0DeadlineForFramePurpose and injects it. The CLI
    // host's fetchHits closure forwards that timeoutMs straight to the network fetch.
    expect(cliSource).toContain("buildHostContextBundle(");
    expect(cliSource).toContain("fetchHits: (request, credential, timeoutMs, signal) => fetchMem0SearchHits({");
    const fetchClosure = cliSource.slice(cliSource.indexOf("fetchHits: (request, credential, timeoutMs, signal)"));
    expect(fetchClosure.slice(0, 200)).toContain("timeoutMs");
    expect(fetchClosure.slice(0, 200)).toContain("signal");
    // Deadline literals no longer live in the CLI dispatch file — they belong to core now.
    expect(cliSource).not.toContain('input.framePurpose === "boot" ? mem0BootTimeoutMs()');
  });

  it("keeps fallback external-memory hydration on the session-start boot diet", () => {
    const boot = resolveContextReadRequirementsForInput({ lifecycle: "session-start" }, "session-start");
    expect(boot).toEqual(contextReadRequirementsForCliCommand("session-start"));
    expect(boot.hydrationBudgetMs).toBe(4_000);
    expect(boot.sections).not.toContain("retrieval");
    const host = cliSource.slice(cliSource.indexOf("async function buildContextWithExternalMemory("), cliSource.indexOf("async function buildContextWithExternalMemory(") + 2_000);
    expect(host).toContain("resolveContextReadRequirementsForInput(input, options.operation)");
    expect(host).toContain("...contextReadHydrationOptions(requirements)");
    expect(host).toContain("enforceContextReadRequirements(runtimeStore.snapshot(), requirements");
    const metadataOnly = resolveContextReadRequirementsForInput({ lifecycle: "session-start", eventName: "SessionStart" });
    expect(metadataOnly.mode).toBe("frame");
    expect(metadataOnly.sections).toEqual(expect.arrayContaining(["retrieval", "policy"]));
  });
});
