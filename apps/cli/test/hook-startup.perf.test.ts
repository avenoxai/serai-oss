import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { PERF_TIMING_LANE_HOOK_STARTUP, recordPerfTimingLane } from "./perf-timing-lane.js";

// Slim-hook-entrypoint PRD §6.2 (docs/prd/slim-hook-entrypoint.md). The slim `hub-hook`
// bin resolves the SAME governed decision as the full `hub` CLI (the byte-identical
// guarantee is hook-parity.test.ts) but must START materially faster because it imports
// only the oclif-free decision core, not the ~9.5k-line command graph + @serai/bench +
// every unrelated subsystem index.ts pulls.
//
// Two layers, mirroring hook-latency.perf.test.ts:
//  - The structural guard (always runs, environment-independent) proves the bin's ENTRY
//    module avoids the command graph — the architectural invariant that makes it slim.
//    A future import of index.ts / oclif / @serai/bench into the hot path trips it
//    regardless of machine speed.
//  - The latency gate (skippable, build-gated) measures real `node dist` startup of both
//    entrypoints and asserts the slim bin is faster.
//
// NOTE on the absolute target: the PRD's <150ms / ≥3× bar assumed the oclif graph was the
// dominant cost. Measurement (reports/reviews.md) shows the floor is the shared @serai/core
// barrel import (~280ms warm) — imported by BOTH bins — so the win is the oclif-graph delta
// (~50ms / ~15%), not 3×. Reaching <150ms needs a narrow hook-decision subpath export from
// @serai/core, which §3 explicitly puts out of scope. So this gate asserts the provable
// invariant (slim bin faster than full CLI), and the absolute numbers are recorded, not pinned.

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hubHookSrc = join(cliRoot, "src", "hub-hook.ts");
const hookCoreSrc = join(cliRoot, "src", "harness-hook-core.ts");
const harnessSectionsSrc = join(cliRoot, "src", "harness-sections.ts");
const hookValidatorsSrc = join(cliRoot, "src", "harness-hook-validators.ts");
const runtimeStoreHookSrc = join(cliRoot, "src", "runtime-store-hook.ts");
const cliIndexSrc = join(cliRoot, "src", "index.ts");
const benchColdStartScript = join(cliRoot, "scripts", "bench-cold-start.mjs");
const coreHookSrc = resolve(cliRoot, "..", "..", "packages", "core", "src", "hook.ts");
const corePackageJson = resolve(cliRoot, "..", "..", "packages", "core", "package.json");
const distHubHook = join(cliRoot, "dist", "hub-hook-launcher.mjs");
const distIndex = join(cliRoot, "dist", "index.js");

describe("slim hub-hook entrypoint — structural slimness", () => {
  it("imports the oclif-free decision core, not the command graph", () => {
    const source = readFileSync(hubHookSrc, "utf8");
    // It MUST route through the shared decision core (same code the full CLI delegates to).
    expect(source).toContain('from "./harness-hook-core.js"');
    // It MUST NOT pull the heavy command surface a hook never touches: the oclif entrypoint,
    // the oclif framework itself, the benchmark suite, or the onboarding installer.
    expect(source).not.toContain('from "./index.js"');
    expect(source).not.toContain("@oclif/core");
    expect(source).not.toContain("@serai/bench");
    expect(source).not.toContain('from "./onboard.js"');
  });

  it("keeps SessionStart-only skill sync modules off the per-tool hook import path", () => {
    const source = readFileSync(hookCoreSrc, "utf8");

    expect(source).not.toContain('from "./sync-skills.js"');
    expect(source).not.toContain('from "./harness-session-start.js"');
    expect(source).toContain('const sessionStartModuleName = "./" + "harness-session-start.js"');
    expect(source).toContain("await import(sessionStartModuleName)");
    expect(source).toContain('const skillSyncModuleName = "./" + "sync-skills.js"');
    expect(source).toContain("await import(skillSyncModuleName)");
  });

  it("keeps both SessionStart entrypoints on the same collapsed skills-state sentence", () => {
    const hookSource = readFileSync(hookCoreSrc, "utf8");
    // Revise round 1: on the `session-start --harness` entrypoint the skills state is rendered by
    // the HANDLER, not by index.ts — that is the whole point of review MAJOR-5 (index.ts appended it
    // after the render, outside the token cap; the handler budgets it). So the second source to
    // check is the handler.
    const handlerSource = readFileSync(join(cliRoot, "src", "handlers", "session.ts"), "utf8");

    // W0.2: the two entrypoints used to append `renderSkillSyncDriftNudge(...)` and
    // `renderSkillProvenanceDriftNudge(...)` separately, outside the injection token cap. Both now
    // read the same two probes and hand them to the same collapsing renderer, so the drift signal
    // cannot fork between the fast-bootstrap path and the hook-event path — which is the property
    // this test has always been protecting.
    for (const source of [hookSource, handlerSource]) {
      expect(source).toContain("probeSkillSyncDrift");
      expect(source).toContain("computeSkillProvenanceDrift");
      expect(source).toContain("renderSessionStartSkillsState");
      expect(source).toContain("harnessNudgeReportsAutoUpdateIncomplete");
      // …and both gate the local probes on the skills mode, so hub-owned workspaces never get a
      // local-repair verb beside the hub's own sync summary (review MAJOR-1). The behavioural proof
      // lives in hook-core.test.ts and session-handler.test.ts; this only pins that neither
      // entrypoint lost the gate textually.
      expect(source).toContain('"hub-owned"');
    }
    // index.ts no longer renders the sentence at all: it only hands the handler the auto-update
    // verdict and emits the harness line itself.
    const cliSource = readFileSync(cliIndexSrc, "utf8");
    expect(cliSource).not.toContain("renderSessionStartSkillsState");
    expect(cliSource).toContain("harnessAutoUpdateNudge");
  });

  it("keeps the slim hook on the local hook store except for hook-start seeding", () => {
    const source = readFileSync(hubHookSrc, "utf8");

    expect(source).toContain('from "./runtime-store-hook.js"');
    expect(source).not.toContain('from "./runtime-store.js"');
    expect(source).toContain('hookRuntimeStoreExtrasPromise ??= createHookRuntimeStoreExtras(onModeSelected)');
    expect(source).toContain('const moduleName = "./" + "runtime-store.js"');
  });

  it("keeps hook-local store construction off Supabase and the full core barrel", () => {
    const source = readFileSync(runtimeStoreHookSrc, "utf8");

    expect(source).toContain('from "@serai/core/hook"');
    expect(source).not.toContain('from "@serai/core"');
    expect(source).not.toContain("createRuntimeStore");
    expect(source).not.toContain('from "@serai/core"');
    expect(source).not.toContain("from \"@serai/core\"");
    expect(source).not.toContain("demoDataset,");
    expect(source).not.toContain("SupabaseHubStore");
  });

  it("keeps the hook decision core off the Supabase-backed daemon loop", () => {
    const source = readFileSync(hookCoreSrc, "utf8");

    expect(source).toContain('from "@serai/core/hook"');
    expect(source).toContain('from "./sync-daemon-ensure.js"');
    expect(source).toContain('from "./harness-hook-validators.js"');
    expect(source).not.toContain('from "@serai/core"');
    expect(source).not.toContain('from "./sync-daemon.js"');
    expect(source).not.toContain('from "./cli-validators.js"');
  });

  it("keeps hook hydration diets on the narrow core hook subpath", () => {
    const source = readFileSync(harnessSectionsSrc, "utf8");

    expect(source).toContain('from "@serai/core/hook"');
    expect(source).not.toContain('from "@serai/core"');
  });

  it("keeps hook validators narrow instead of importing the full CLI validator graph", () => {
    const source = readFileSync(hookValidatorsSrc, "utf8");

    expect(source).toContain('from "@serai/core/hook"');
    expect(source).not.toContain('from "@serai/core"');
    expect(source).not.toContain('from "./cli-validators.js"');
    expect(source).not.toContain('from "./cli-enums.js"');
  });

  it("exposes a narrow core hook subpath that does not re-export runtime stores", () => {
    const source = readFileSync(coreHookSrc, "utf8");
    const pkg = readFileSync(corePackageJson, "utf8");

    expect(pkg).toContain('"./hook"');
    expect(source).not.toContain("demoDataset");
    expect(source).not.toContain("./supabase-store.js");
    expect(source).not.toContain("./supabase/context.js");
    expect(source).not.toContain("./supabase/repositories/");
    expect(source).not.toContain("./store/runtime.js");
    expect(source).not.toContain("./index.js");
  });

  it("measures cold-start against the generated package-bin launcher", () => {
    const source = readFileSync(benchColdStartScript, "utf8");

    expect(source).toContain('"hub-launcher.mjs"');
    expect(source).not.toContain('const entry = join(repoRoot, "apps", "cli", "dist", "index.js")');
  });

  it("records a measured node plus core import floor in the cold-start benchmark", () => {
    const source = readFileSync(benchColdStartScript, "utf8");

    expect(source).toContain("spawnCoreImport");
    expect(source).toContain("nodeCoreImportP50Ms");
    expect(source).toContain('"packages", "core", "dist", "index.js"');
  });

  it("keeps the cold-start benchmark hermetic and zero-network", () => {
    const source = readFileSync(benchColdStartScript, "utf8");

    expect(source).toContain('SERAI_CONTEXT_CACHE_PATH: "off"');
    expect(source).toContain('SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1"');
    expect(source).toContain('SERAI_AGENT_TOKEN: ""');
    expect(source).toContain('SERAI_HUB_TOKEN: ""');
    expect(source).toContain('SERAI_MEM0_API_KEY: ""');
    expect(source).toContain('MEM0_API_KEY: ""');
    expect(source).toContain('GEMINI_API_KEY: ""');
    expect(source).toContain('GOOGLE_AI_API_KEY: ""');
    expect(source).toContain('SERAI_RETRIEVAL_LOCAL_VECTOR: "0"');
  });

  it("keeps the full CLI JSON path from statically importing the human renderer", () => {
    const source = readFileSync(cliIndexSrc, "utf8");

    expect(source).not.toContain('from "./dispatch/print-human.js"');
    expect(source).toContain('await import("./dispatch/print-human.js")');
  });
});

const distBuilt = existsSync(distHubHook) && existsSync(distIndex);
const runWallClockBenchmarks = process.env.SERAI_RUN_WALL_CLOCK_BENCHMARKS === "1";
let startupLaneRecorded = false;
let startupMeasurement: { samples: number; metrics: Record<string, number> } | undefined;

// W-36-23. This lane has TWO ways to stay silent — the wall-clock opt-in and an unbuilt dist — and
// a silent lane used to be indistinguishable from a passing one. When a required timing job points
// SERAI_PERF_TIMING_RESULT at an artifact, the lane now always reports which of those happened, and
// the bench reader (packages/bench/src/system-eval/perf/timing-status.ts) rejects every non-ok
// outcome. With the env var unset this writes nothing, so the default suite is unchanged.
afterAll(() => {
  if (startupLaneRecorded) return;
  const ran = runWallClockBenchmarks && distBuilt;
  recordPerfTimingLane({
    lane: PERF_TIMING_LANE_HOOK_STARTUP,
    status: ran ? "failed" : "skipped",
    reason: !runWallClockBenchmarks
      ? "SERAI_RUN_WALL_CLOCK_BENCHMARKS is not 1"
      : !distBuilt
        ? "apps/cli dist artifacts are absent — the required timing job must build before measuring"
        : "benchmark lane did not complete"
  });
});

// Explicit benchmark lane: the production `node dist` timing shape is useful signal,
// but raw scheduler time must never fail the default functional suite.
describe.runIf(runWallClockBenchmarks && distBuilt)(
  "slim hub-hook entrypoint — startup latency vs the full CLI",
  () => {
    // `ok` must mean MEASURED AND SLIM-BIN-FASTER, so it is derived from the task result rather
    // than from a line at the end of the test body: on the timeout path vitest fails the test
    // while the synchronous body runs to completion, and a trailing record would have written
    // `ok` for a lane the suite had already failed. (Observed: this lane times out under fleet
    // load while still reaching its last statement.)
    afterEach((ctx) => {
      startupLaneRecorded = true;
      const state = ctx.task.result?.state;
      recordPerfTimingLane(
        state === "pass" && startupMeasurement
          ? { lane: PERF_TIMING_LANE_HOOK_STARTUP, status: "ok", ...startupMeasurement }
          : {
              lane: PERF_TIMING_LANE_HOOK_STARTUP,
              status: "failed",
              reason: `benchmark lane did not pass (${state ?? "unknown"})`
            }
      );
    });

    function p50(entry: string, runs: number): number {
      const home = mkdtempSync(join(tmpdir(), "serai-startup-"));
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        // Production-representative: no demo seed (the gap is the oclif-graph import cost,
        // not demo-dataset construction, which is shared and masks the delta). Both bins
        // fail-closed identically here; we are timing startup, not the decision.
        SERAI_RUNTIME_MODE: "",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: ""
      };
      const args = [entry, "hook-pretool", "--surface", "codex", "--harness"];
      const payload = JSON.stringify({ tool_name: "hub.get_context" });
      const sample = () => {
        const start = process.hrtime.bigint();
        spawnSync(process.execPath, args, { input: payload, env, stdio: ["pipe", "ignore", "ignore"] });
        return Number(process.hrtime.bigint() - start) / 1e6;
      };
      try {
        sample(); // warm the filesystem cache
        const times = Array.from({ length: runs }, sample).sort((a, b) => a - b);
        return times[Math.floor(times.length / 2)]!;
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }

    it("the slim bin starts faster than the full oclif CLI for the same hook", () => {
      const runs = 12;
      const hubHookP50 = p50(distHubHook, runs);
      const hubP50 = p50(distIndex, runs);
      // Informational: the absolute numbers + delta land in the run log / reviews.md ledger.
      // eslint-disable-next-line no-console
      console.log(
        `[startup p50] hub-hook=${hubHookP50.toFixed(0)}ms hub=${hubP50.toFixed(0)}ms delta=${(hubP50 - hubHookP50).toFixed(0)}ms (${((1 - hubHookP50 / hubP50) * 100).toFixed(0)}% faster)`
      );
      // The provable invariant: the slim bin, importing strictly less, starts faster. The
      // delta is systematic (less code to load), so the median over N is a stable signal.
      startupMeasurement = {
        samples: runs,
        metrics: { hub_hook_p50_ms: hubHookP50, hub_p50_ms: hubP50, delta_ms: hubP50 - hubHookP50 }
      };
      expect(hubHookP50).toBeLessThan(hubP50);
    });
  }
);
