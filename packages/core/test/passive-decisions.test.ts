import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { WorkflowSchedule } from "../src/types.js";
import { walkRuntimeImports } from "./helpers/dependency-graph.js";

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
const childHarness = fileURLToPath(new URL("./helpers/passive-effects-child.mjs", import.meta.url));
let directory: string;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "serai-passive-decisions-"));
  writeFileSync(join(directory, "package.json"), '{"type":"module"}\n');
});
afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

function probe(entry: string, mode = "probe") {
  const result = spawnSync(process.execPath, [childHarness, entry, mode], {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
    env: { HOME: directory, NODE_ENV: "test", TZ: "UTC" }
  });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.signal, result.stderr).toBeNull();
  return { code: result.status, value: JSON.parse(result.stdout) as Record<string, unknown>, stderr: result.stderr };
}

/** Emit the actual source closure before guards, avoiding test-runner/transpiler loader effects. */
function emitDecisions(): string {
  const entry = join(sourceRoot, "decisions/index.ts");
  for (const file of walkRuntimeImports(entry).modules) {
    const output = join(directory, "source", relative(sourceRoot, file).replace(/\.ts$/, ".js"));
    mkdirSync(dirname(output), { recursive: true });
    const result = ts.transpileModule(readFileSync(file, "utf8"), {
      fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true }
    });
    writeFileSync(output, result.outputText);
  }
  return join(directory, "source/decisions/index.js");
}

describe("passive decision boundary", () => {
  it("preserves the legacy scheduler's supplied and default clock/token behavior", async () => {
    const { createDemoDataset } = await import("../src/fixtures.js");
    const { planWorkflowScheduleRun } = await import("../src/scheduler.js");
    const { decideWorkflowScheduleRun } = await import("../src/decisions/schedule-run.js");
    const now = "2026-10-09T10:00:00.000Z";
    const dueAt = "2026-10-09T09:00:00.000Z";
    const schedule: WorkflowSchedule = {
      id: "schedule-passive-fixture", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
      actorId: "agent_codex", surface: "codex", name: "Fixture schedule", status: "active", targetKind: "tool",
      targetToolName: "hub.get_context", nextRunAt: dueAt, createdBy: "agent_codex", createdAt: dueAt, updatedAt: dueAt
    };
    const dataset = createDemoDataset();
    dataset.workflowSchedules.push(schedule);
    const input = { workspaceId: schedule.workspaceId, projectId: schedule.projectId, actorId: schedule.actorId, surface: schedule.surface, scheduleId: schedule.id };
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    try {
      const token = "00000000-0000-4000-8000-000000000001";
      const planned = planWorkflowScheduleRun(dataset, input, token);
      expect(planned).toEqual(decideWorkflowScheduleRun(dataset, input, { now, claimToken: token }));
      expect(planned).toMatchObject({ kind: "claim", key: `schedule:${schedule.id}:${dueAt}`, now, claimToken: token });
      const explicitClock = { ...input, now };
      expect(planWorkflowScheduleRun(dataset, explicitClock, token))
        .toEqual(decideWorkflowScheduleRun(dataset, explicitClock, { now: dueAt, claimToken: token }));
      const generated = planWorkflowScheduleRun(dataset, input);
      expect(generated).toMatchObject({ kind: "claim", now, claimLeaseExpiresAt: "2026-10-09T10:15:00.000Z", claimToken: expect.any(String) });
      if (generated.kind !== "claim") throw new Error("Fixture must produce a schedule claim");
      expect(generated.claimToken).not.toBe(token);
    } finally {
      vi.useRealTimers();
    }
  });

  it("imports and evaluates the real narrow decisions without host effects or input mutation", () => {
    const result = probe(emitDecisions(), "decisions");
    expect(result.code, JSON.stringify(result.value)).toBe(0);
    expect(result.value).toMatchObject({ ok: true, phases: ["import", "decision"], attempts: [], scheduleCases: 8, outboxCases: 9, runtimeCases: 5 });
  }, 30_000);

  const effects = [
    { name: "file-read", prelude: 'import { readFileSync } from "node:fs";', effect: 'readFileSync(import.meta.filename, "utf8")', attempted: "fs.readFileSync" },
    { name: "file-open", prelude: 'import { openSync } from "node:fs";', effect: 'openSync(import.meta.filename, "r")', attempted: "fs.openSync" },
    { name: "filesystem", prelude: 'import { writeFileSync } from "node:fs";', effect: 'writeFileSync("/fixture/never-written", "fixture")', attempted: "fs.writeFileSync" },
    { name: "process", prelude: 'import { spawnSync } from "node:child_process";', effect: 'spawnSync("fixture-command")', attempted: "child_process.spawnSync" },
    { name: "socket", prelude: 'import { connect } from "node:net";', effect: 'connect({ port: 1 })', attempted: "net.connect" },
    { name: "timer", prelude: 'import { setTimeout } from "node:timers";', effect: 'setTimeout(() => {}, 1)', attempted: "timers.setTimeout" },
    { name: "fetch", prelude: "", effect: 'fetch("https://fixture.invalid")', attempted: "global.fetch" },
    { name: "clock", prelude: "", effect: "Date.now()", attempted: "Date.now" }
  ];

  it.each(effects)("rejects a $name effect added during import", ({ name, prelude, effect, attempted }) => {
    const entry = join(directory, `import-${name}.mjs`);
    writeFileSync(entry, `${prelude}\n${effect};\n`);
    const result = probe(entry);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, phase: "import", attempts: [{ phase: "import", name: attempted }] });
  });

  it.each(effects)("rejects a $name effect added inside a decision", ({ name, prelude, effect, attempted }) => {
    const entry = join(directory, `decision-${name}.mjs`);
    writeFileSync(entry, `${prelude}\nexport function run() { ${effect}; }\n`);
    const result = probe(entry);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, phase: "decision", attempts: [{ phase: "decision", name: attempted }] });
  });

  it("detects effects even when a decision catches their failure", () => {
    const entry = join(directory, "caught-effect.mjs");
    writeFileSync(entry, 'export function run() { try { fetch("https://fixture.invalid"); } catch {} }\n');
    const result = probe(entry);
    expect(result.code).toBe(1);
    expect(result.value).toMatchObject({ ok: false, attempts: [{ phase: "decision", name: "global.fetch" }] });
  });
});
