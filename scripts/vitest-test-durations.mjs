import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";

// Vitest's JSON reporter carries duration, but omits the resolved per-case timeout.
// Use runner tasks here: timeout already includes it(..., timeout) and vi.setConfig.
export function testDurations(files, root) {
  const rows = [];
  function visit(task, file, ancestors) {
    if (task.type === "test") {
      const durationMs = task.result?.duration ?? null;
      const timeoutMs = task.timeout ?? null;
      rows.push({
        file: relative(root, file.filepath),
        name: [...ancestors, task.name].join(" > "),
        state: task.result?.state ?? task.mode,
        durationMs, timeoutMs,
        timeoutFraction: durationMs !== null && timeoutMs > 0 ? durationMs / timeoutMs : null
      });
      return;
    }
    for (const child of task.tasks ?? []) visit(child, file, task === file ? ancestors : [...ancestors, task.name]);
  }
  for (const file of files) visit(file, file, []);
  return rows.sort((a, b) => (b.timeoutFraction ?? -1) - (a.timeoutFraction ?? -1));
}

export function durationSummary(rows) {
  const slow = rows.filter(row => row.timeoutFraction > 0.4);
  const cell = value => String(value).replace(/[|\r\n]/g, " ");
  return [
    "### Test timeout headroom", "",
    `${slow.length} of ${rows.length} cases exceeded 40% of their timeout. See tests-durations.json for every case.`, "",
    "| Test | Duration (ms) | Timeout (ms) | Used |", "| --- | ---: | ---: | ---: |",
    ...slow.slice(0, 30).map(row => `| ${cell(row.file)}: ${cell(row.name)} | ${row.durationMs.toFixed(1)} | ${row.timeoutMs} | ${(row.timeoutFraction * 100).toFixed(1)}% |`), ""
  ].join("\n");
}

export default class TestDurationsReporter {
  onInit(ctx) { this.root = ctx.config.root; }
  onFinished(files = [], errors = []) {
    const output = process.env.SERAI_TEST_DURATIONS_PATH;
    if (!output) throw new Error("SERAI_TEST_DURATIONS_PATH is required for the durations reporter");
    const tests = testDurations(files, this.root);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, `${JSON.stringify({ schemaVersion: 1, threshold: 0.4, unhandledErrors: errors.length, tests }, null, 2)}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, durationSummary(tests));
  }
}
