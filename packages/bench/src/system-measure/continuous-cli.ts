import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { executeMeasurementChild, orchestrationBudget, type OrchestrationBudget } from "./orchestration.js";

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    root: { type: "string" }, "state-dir": { type: "string" }, baseline: { type: "string" }, artifact: { type: "string" },
    status: { type: "boolean" }, due: { type: "boolean" }, "no-resume": { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean" },
    "max-runtime-ms": { type: "string" }, "job-timeout-ms": { type: "string" }, "max-storage-bytes": { type: "string" },
    "max-runs": { type: "string" }, "max-age-ms": { type: "string" }, "inventory-max-entries": { type: "string" },
    "inventory-max-depth": { type: "string" }, "inventory-max-ms": { type: "string" }
  }, strict: true, allowPositionals: false });
  if (values.help) { process.stdout.write("pnpm measure:continuous [--status|--due] [--no-resume] [--state-dir PATH] [--baseline PATH] [--artifact system-eval=PATH] [--json]\nOffline foreground workers; bounded inventory, original observations and independent full-roster admission. Exit 0=observed pass, 1=failure/regression, 2=incomplete/unavailable.\n"); return; }
  const root = resolve(values.root ?? fileURLToPath(new URL("../../../../", import.meta.url)));
  const stateDir = resolve(root, values["state-dir"] ?? "reports/continuous-measure");
  const controls: Array<[keyof OrchestrationBudget, keyof typeof values]> = [
    ["maxRuntimeMs", "max-runtime-ms"], ["perJobTimeoutMs", "job-timeout-ms"], ["maxStorageBytes", "max-storage-bytes"],
    ["maxRuns", "max-runs"], ["maxAgeMs", "max-age-ms"], ["maxEntries", "inventory-max-entries"],
    ["maxDepth", "inventory-max-depth"], ["maxScanMs", "inventory-max-ms"]
  ];
  const budget = orchestrationBudget(Object.fromEntries(controls.flatMap(([key, flag]) => values[flag] === undefined ? [] : [[key, Number(values[flag])]])));
  const deadline = performance.now() + budget.maxRuntimeMs;
  const controller = new AbortController(); const stop = () => controller.abort();
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  const show = (result: import("./continuous.js").ContinuousResult) => {
    process.exitCode = result.exitCode;
    if (values.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else {
      process.stdout.write(`Measurement ${result.action}; inventory ${result.inventory.status}; health ${result.report?.health ?? "UNAVAILABLE"}; admission ${result.report?.admission?.status ?? "INCOMPLETE"}.\n`);
      for (const row of result.coverage) process.stdout.write(`  ${row.id}: ${row.status}${row.observedStatus ? ` (${row.observedStatus})` : ""}; observed ${row.observedAt ?? "never"}\n`);
      if (result.execution?.files["system.json"]) process.stdout.write(`Report: ${stateDir}/runs/${result.execution.runId}/system.json\n`);
      if (result.reason) process.stdout.write(`${result.reason}\n`);
      if (result.nativeArtifact) process.stdout.write(`Native SystemEval: ${result.nativeArtifact.status}; source qualification is not re-admitted here.\n`);
      process.stdout.write("Agent task benefit UNKNOWN; release qualification NOT_EVALUATED.\n");
    }
  };
  try {
    if (values.status) {
      const { inspectContinuousMeasurements } = await import("./continuous.js");
      show(inspectContinuousMeasurements(root, stateDir, budget)); return;
    }
    if (values.due && !values.baseline && !values.artifact) {
      // The read-only child exits before preparation; no pre-build module cache is reused by the producer.
      const args = process.argv.slice(2).filter(arg => !["--due", "--json"].includes(arg));
      const status = await executeMeasurementChild({ file: process.execPath,
        args: [...(import.meta.url.endsWith(".ts") ? ["--import", "tsx"] : []), fileURLToPath(import.meta.url), ...args, "--status", "--json"] },
      root, deadline - performance.now(), 8 * 1024 * 1024, 64 * 1024, controller.signal);
      try { const result = JSON.parse(status.output.toString()); if (!status.reason && result.action === "none") { show(result); return; } } catch { /* Unavailable inspection proceeds to bounded work. */ }
    }
    for (const name of ["@serai/core", "@serai/bench"]) {
      const build = await executeMeasurementChild({ file: "pnpm", args: ["--filter", name, "build"] }, root,
        deadline - performance.now(), 1024 * 1024, 64 * 1024, controller.signal);
      if (build.exitCode !== 0 || build.reason) throw new Error(`Preparation unavailable: ${name}`);
    }
    if (values.artifact && !values.artifact.startsWith("system-eval=")) throw new Error("Only native system-eval artifacts are supported");
    const { runContinuousMeasurements } = await import("./continuous.js");
    show(await runContinuousMeasurements({ root, stateDir, budget, deadline, resume: !values["no-resume"], signal: controller.signal,
      ...(values.baseline ? { baseline: resolve(root, values.baseline) } : {}),
      ...(values.artifact ? { nativeArtifact: resolve(root, values.artifact.slice("system-eval=".length)) } : {}) }));
  } finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); }
}
main().catch(() => { process.stderr.write("Measurement unavailable. Check input schema, bounded inventory, storage ownership and build preparation.\n"); process.exitCode = 2; });
