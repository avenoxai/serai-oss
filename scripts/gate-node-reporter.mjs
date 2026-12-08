import { createTestObservation } from "./gate-evidence.mjs";

export default async function* gateNodeReporter(source) {
  const observation = createTestObservation("node:test");
  const rows = new Map();
  for await (const event of source) {
    if (!observation || !["test:pass", "test:fail"].includes(event.type) || !event.data.file) continue;
    const file = observation.relativeFile(event.data.file);
    const counts = rows.get(file) ?? { passed: 0, failed: 0, skipped: 0, todo: 0 };
    // An empty module gets a synthetic successful file task; that is not a test assertion.
    const syntheticPass = event.type === "test:pass" && observation.relativeFile(event.data.name) === file && event.data.line === 1 && event.data.column === 1;
    if (syntheticPass || (event.data.details?.type === "suite" && event.type === "test:pass")) { rows.set(file, counts); continue; }
    if (event.data.todo) counts.todo += 1;
    else if (event.data.skip) counts.skipped += 1;
    else if (event.type === "test:fail") counts.failed += 1;
    else counts.passed += 1;
    rows.set(file, counts);
  }
  observation?.finish([...rows].map(([file, counts]) => ({ file, counts,
    state: counts.failed ? "failed" : counts.passed ? "passed" : counts.skipped ? "skipped" : counts.todo ? "todo" : "empty" })));
}
