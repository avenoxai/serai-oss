import { createTestObservation } from "./gate-evidence.mjs";

// Use Vitest's completed task results, never the runner's selection or process exit alone.
export default class GateVitestReporter {
  onInit() { this.observation = createTestObservation("vitest"); }
  onFinished(files = [], errors = []) {
    if (!this.observation) return;
    const rows = files.map(file => {
      const counts = { passed: 0, failed: 0, skipped: 0, todo: 0 };
      const visit = task => {
        if (task.type === "suite") { for (const child of task.tasks ?? []) visit(child); return; }
        if (task.mode === "todo" || task.result?.state === "todo") counts.todo += 1;
        else if (task.mode === "skip" || task.result?.state === "skip") counts.skipped += 1;
        else if (task.result?.state === "pass") counts.passed += 1;
        else if (task.result?.state === "fail") counts.failed += 1;
      };
      for (const task of file.tasks ?? []) visit(task);
      if (file.result?.state === "fail" && counts.failed === 0) counts.failed += 1;
      return { file: this.observation.relativeFile(file.filepath), counts,
        state: counts.failed ? "failed" : counts.passed ? "passed" : counts.skipped ? "skipped" : counts.todo ? "todo" : "empty" };
    });
    // An unhandled worker error makes the invocation fail; it cannot produce complete evidence.
    if (errors.length) return;
    this.observation.finish(rows);
  }
}
