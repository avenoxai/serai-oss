import {
  buildContextBundle, buildContextFrameFromBundle, createDemoDataset, evaluateHookEvent, findHarnessProfile
} from "@serai/core";
import { MICRO_FROZEN_NOW, withFrozenClock } from "../micro/clock.js";
import { TAIL_CONTEXT_INPUT, TAIL_HOOK_INPUT, TAIL_SCENARIOS, type TailScenario, type TailWorkerResult } from "./tail-fixture.js";

// Only this fixed fixture entrypoint runs in a child. No runtime-store selection,
// credential resolution, real HOME, loader flags from the parent, or warmup.
const scenario = process.argv[2];
if (!TAIL_SCENARIOS.includes(scenario as TailScenario) || process.argv.length !== 3) {
  process.exitCode = 2;
} else {
  let operationMs: number | null = null;
  let outputBytes: number | null = null;
  let functionalOk = false;
  let outcome: TailWorkerResult["outcome"] = "completed";
  try {
    const dataset = createDemoDataset();
    withFrozenClock(MICRO_FROZEN_NOW, () => {
      if (scenario === "context.boot") {
        const tick = performance.now();
        const bundle = buildContextBundle(dataset, TAIL_CONTEXT_INPUT);
        const frame = buildContextFrameFromBundle(bundle, TAIL_CONTEXT_INPUT);
        operationMs = performance.now() - tick;
        outputBytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
        functionalOk = typeof frame.contract?.hash === "string" && frame.contract.hash.length > 0 && frame.contract.hash === frame.contractHash;
      } else {
        if (!findHarnessProfile(dataset, TAIL_HOOK_INPUT)) throw new Error("Missing fixture harness");
        const tick = performance.now();
        const result = evaluateHookEvent(dataset, TAIL_HOOK_INPUT);
        operationMs = performance.now() - tick;
        outputBytes = Buffer.byteLength(JSON.stringify(result), "utf8");
        functionalOk = result.decision === "allow";
      }
    });
  } catch {
    outcome = "operation-error";
  }
  const usage = process.resourceUsage();
  const result: TailWorkerResult = {
    version: "serai.cold-tail-worker.v1", scenario: scenario as TailScenario, pid: process.pid, outcome,
    operationMs, outputBytes, functionalOk,
    cpuUserMs: usage.userCPUTime / 1000, cpuSystemMs: usage.systemCPUTime / 1000,
    maxRssBytes: usage.maxRSS * 1024
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (outcome !== "completed" || !functionalOk) process.exitCode = 1;
}
