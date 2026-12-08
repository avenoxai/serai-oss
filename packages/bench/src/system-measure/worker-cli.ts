import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { runSystemMeasurementWorker } from "./worker.js";

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { root: { type: "string" }, probe: { type: "string" } }, strict: true, allowPositionals: false });
  if (!values.root || !values.probe) throw new Error("Worker root and obligation are required");
  const worker = await runSystemMeasurementWorker(resolve(values.root), values.probe);
  process.stdout.write(`${JSON.stringify(worker)}\n`);
  process.exitCode = worker.probe.status === "FAIL" ? 1 : worker.probe.status === "UNAVAILABLE" ? 2 : 0;
}
main().catch(() => { process.stderr.write("Worker observation unavailable.\n"); process.exitCode = 2; });
