import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeMeasurementChild, readOrchestrationHistory, runMeasurementOrchestration, type OrchestrationJob } from "../../src/system-measure/orchestration.js";
import { inventoryStorage, readEvidenceBytes, StorageLedger } from "../../src/system-measure/storage.js";
import * as storage from "../../src/system-measure/storage.js";

const beforeRmdir = vi.hoisted(() => vi.fn<(path: string) => void>());
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, rmdirSync: (...args: Parameters<typeof fs.rmdirSync>) => { beforeRmdir(String(args[0])); return fs.rmdirSync(...args); } };
});
const directories: string[] = [];
function fixture() { const directory = mkdtempSync(join(realpathSync(tmpdir()), "serai-bounded-measure-")); directories.push(directory); return directory; }
afterEach(() => { beforeRmdir.mockReset(); vi.restoreAllMocks(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function job(id: string, version = 1, exit = 0): OrchestrationJob {
  const payload = { id, version };
  return { id, command: { file: process.execPath, args: ["-e", `process.stdout.write(${JSON.stringify(JSON.stringify(payload))});process.exitCode=${exit}`] },
    validate: (value, code) => { expect(value).toEqual(payload); expect(code).toBe(exit); return { reusable: true }; } };
}

describe("bounded inventory, including orphan and foreign content", () => {
  it("stops on entry budget before arbitrarily many orphan directories become invisible work", () => {
    const directory = fixture(); const runs = join(directory, "runs"); mkdirSync(runs);
    for (let i = 0; i < 80; i++) mkdirSync(join(runs, `orphan-${i}`));
    const inventory = inventoryStorage(directory, { maxEntries: 12 });
    expect(inventory).toMatchObject({ status: "INCOMPLETE", reason: "Inventory entry limit exceeded" });
    expect(inventory.entries.length).toBeLessThanOrEqual(12);
    expect(readOrchestrationHistory(directory, inventory)).toEqual([]);
    expect(existsSync(join(runs, "orphan-79"))).toBe(true);
  });

  it("bounds recursion depth, and checks a monotonic deadline during streaming enumeration", () => {
    const directory = fixture(); mkdirSync(join(directory, "a", "b", "c", "d"), { recursive: true });
    expect(inventoryStorage(directory, { maxDepth: 2 })).toMatchObject({ status: "INCOMPLETE", reason: "Inventory depth exceeded" });
    let tick = 0;
    const timed = inventoryStorage(directory, { maxScanMs: 3 }, () => tick++);
    expect(timed).toMatchObject({ status: "INCOMPLETE", reason: "Inventory deadline exceeded" });
    expect(timed.entries.length).toBeLessThan(4);
  });

  it("counts orphan file bytes and foreign links without following them", () => {
    const directory = fixture(); const foreign = fixture(); writeFileSync(join(foreign, "foreign.txt"), "foreign data");
    writeFileSync(join(directory, "orphan.bin"), Buffer.alloc(4096)); symlinkSync(foreign, join(directory, "foreign-link"));
    const inventory = inventoryStorage(directory);
    expect(inventory.status).toBe("COMPLETE"); expect(inventory.bytes).toBeGreaterThanOrEqual(4096);
    expect(inventory.entries).toHaveLength(2);
    expect(inventory.entries.find(entry => entry.path === "foreign-link")?.kind).toBe("other");
    expect(() => readEvidenceBytes(join(directory, "foreign-link", "foreign.txt"), 4096)).toThrow("Symlinked");
  });

  it("reports unsafe or non-directory inventory as unavailable and rejects invalid bounds", () => {
    const directory = fixture(); const file = join(directory, "file"); writeFileSync(file, "data");
    expect(inventoryStorage(file).status).toBe("UNAVAILABLE");
    for (const bounds of [{ maxEntries: 0 }, { maxDepth: 33 }, { maxScanMs: Number.NaN }]) expect(() => inventoryStorage(directory, bounds)).toThrow();
  });

  it("does not start workers or mutate content when inventory is incomplete", async () => {
    const directory = fixture(); const stateDir = join(directory, "state"); mkdirSync(stateDir);
    for (let i = 0; i < 40; i++) mkdirSync(join(stateDir, `orphan-${i}`));
    const output = join(directory, "executed");
    const command = job("probe"); command.command.args = ["-e", `require('node:fs').writeFileSync(${JSON.stringify(output)},'bad')`];
    await expect(runMeasurementOrchestration({ root: directory, stateDir, jobs: [command], budget: { maxEntries: 10 } })).rejects.toThrow("INCOMPLETE");
    expect(existsSync(output)).toBe(false); expect(existsSync(join(stateDir, "storage.json"))).toBe(false);
    expect(existsSync(join(stateDir, "orphan-39"))).toBe(true);
  });

  it("accounts controlled updates without re-inventorying the whole state for every write", () => {
    const directory = fixture(); writeFileSync(join(directory, "orphan"), Buffer.alloc(80));
    const inventory = inventoryStorage(directory);
    const ledger = new StorageLedger(inventory.bytes, inventory.entries.length, 1024, 100);
    const output = join(directory, "owned.json");
    let previous = 0;
    for (let i = 0; i < 30; i++) { const next = Buffer.from(JSON.stringify({ revision: i })); ledger.write(output, next, previous); previous = next.length; }
    expect(ledger.bytes).toBe(inventory.bytes + previous);
    expect(ledger.entries).toBe(2);
    expect(inventoryStorage(directory).bytes).toBe(ledger.bytes);
    expect(() => ledger.write(output, Buffer.alloc(1000), previous)).toThrow("Storage budget");
    expect(readFileSync(join(directory, "orphan"))).toHaveLength(80);
  });
});

describe("foreground workers and conservative retention", () => {
  it("refuses a symlinked run container before allocating anything in its foreign target", async () => {
    const directory = fixture(); const stateDir = join(directory, "state"); mkdirSync(stateDir);
    const foreign = fixture(); const sentinel = join(foreign, "preserve.txt"); writeFileSync(sentinel, "foreign content");
    const runs = join(stateDir, "runs"); symlinkSync(foreign, runs);
    const beforeEntries = readdirSync(foreign); const beforeDirectory = statSync(foreign);
    const beforeSentinel = statSync(sentinel); const executed = join(directory, "executed");
    const command = job("probe"); command.command.args = ["-e", `require('node:fs').writeFileSync(${JSON.stringify(executed)},'bad')`];

    await expect(runMeasurementOrchestration({ root: directory, stateDir, jobs: [command] })).rejects.toThrow("Symlinked");

    expect(readdirSync(foreign)).toEqual(beforeEntries);
    expect(statSync(foreign).mtimeMs).toBe(beforeDirectory.mtimeMs);
    expect(readFileSync(sentinel, "utf8")).toBe("foreign content");
    expect(statSync(sentinel).mtimeMs).toBe(beforeSentinel.mtimeMs);
    expect(lstatSync(runs).isSymbolicLink()).toBe(true); expect(readlinkSync(runs)).toBe(foreign);
    expect(existsSync(executed)).toBe(false); expect(existsSync(join(stateDir, "lock.json"))).toBe(false);
  });

  it("explicitly refuses a dangling symlinked run container", async () => {
    const directory = fixture(); const stateDir = join(directory, "state"); mkdirSync(stateDir);
    const target = join(directory, "missing-target"); const runs = join(stateDir, "runs"); symlinkSync(target, runs);

    await expect(runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")] })).rejects.toThrow("Symlinked evidence path refused");

    expect(lstatSync(runs).isSymbolicLink()).toBe(true); expect(existsSync(target)).toBe(false);
    expect(existsSync(join(stateDir, "lock.json"))).toBe(false);
  });

  it("refuses a non-directory run container without replacing its contents", async () => {
    const directory = fixture(); const stateDir = join(directory, "state"); mkdirSync(stateDir);
    const runs = join(stateDir, "runs"); writeFileSync(runs, "foreign file"); const before = statSync(runs);

    await expect(runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")] })).rejects.toThrow("Run container is not a directory");

    expect(readFileSync(runs, "utf8")).toBe("foreign file"); expect(statSync(runs).mtimeMs).toBe(before.mtimeMs);
    expect(existsSync(join(stateDir, "lock.json"))).toBe(false);
  });

  it("keeps the number of bounded inventory passes independent of worker updates", async () => {
    const directory = fixture(); const stateDir = join(directory, "state");
    const scans = vi.spyOn(storage, "inventoryStorage");
    const result = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("one"), job("two"), job("three"), job("four")] });
    expect(result.status).toBe("COMPLETE"); expect(scans).toHaveBeenCalledTimes(3);
  });

  it("copies reusable bytes and preserves original execution timing and failure exit codes", async () => {
    const directory = fixture(); const stateDir = join(directory, "state"); const jobs = [job("pass"), job("failure", 1, 1)];
    const before = await runMeasurementOrchestration({ root: directory, stateDir, jobs });
    const original = before.jobs.map(row => readFileSync(join(stateDir, "runs", before.runId, row.artifact!)));
    const after = await runMeasurementOrchestration({ root: directory, stateDir, jobs });
    expect(after.status).toBe("COMPLETE"); expect(after.jobs.map(row => row.status)).toEqual(["REUSED", "REUSED"]);
    for (const [index, current] of after.jobs.entries()) {
      expect(current).toMatchObject({ startedAt: before.jobs[index]!.startedAt, finishedAt: before.jobs[index]!.finishedAt,
        durationMs: before.jobs[index]!.durationMs, exitCode: before.jobs[index]!.exitCode, reusedFrom: before.runId });
      expect(readFileSync(join(stateDir, "runs", after.runId, current.artifact!))).toEqual(original[index]);
    }
    const third = await runMeasurementOrchestration({ root: directory, stateDir, jobs });
    expect(third.jobs.every(row => row.reusedFrom === before.runId)).toBe(true);
    expect(existsSync(join(stateDir, "lock.json"))).toBe(false);
  });

  it("recomputes changed or corrupt worker evidence without changing the retained original", async () => {
    const directory = fixture(); const stateDir = join(directory, "state");
    const before = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")] });
    const path = join(stateDir, "runs", before.runId, before.jobs[0]!.artifact!); writeFileSync(path, "tampered");
    const after = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe", 2)] });
    expect(after.jobs[0]!.status).toBe("COMPLETED"); expect(readFileSync(path, "utf8")).toBe("tampered");
  });

  it("retains completed independent work on cancellation and resumes only that work", async () => {
    const directory = fixture(); const stateDir = join(directory, "state"); const ready = join(directory, "ready");
    const controller = new AbortController(); const blocked = job("blocked");
    blocked.command.args = ["-e", `require('node:fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000)`];
    const running = runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("done"), blocked], signal: controller.signal });
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 10_000, interval: 20 }); controller.abort();
    const interrupted = await running;
    expect(interrupted.status).toBe("CANCELLED"); expect(interrupted.jobs.map(row => row.status)).toEqual(["COMPLETED", "CANCELLED"]);
    const resumed = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("done"), job("blocked")] });
    expect(resumed.jobs.map(row => row.status)).toEqual(["REUSED", "COMPLETED"]);
    expect(resumed.jobs[0]!.finishedAt).toBe(interrupted.jobs[0]!.finishedAt);
  }, 20_000);

  it("bounds output and terminates a real process group on timeout", async () => {
    const directory = fixture();
    const flooded = await executeMeasurementChild({ file: process.execPath, args: ["-e", "process.stdout.write('x'.repeat(100000));setInterval(()=>{},1000)"] }, directory, 5000, 512, 128);
    expect(flooded).toMatchObject({ reason: "BUDGET" }); expect(flooded.output.length).toBeLessThanOrEqual(512);
    const timed = await executeMeasurementChild({ file: process.execPath, args: ["-e", "setInterval(()=>{},1000)"] }, directory, 100, 512, 128);
    expect(timed.reason).toBe("TIMEOUT");
  });

  it("holds the writer lock through final publication and leaves failed finalization incomplete", async () => {
    const directory = fixture(); const stateDir = join(directory, "state");
    const run = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], finalPublicationCount: 1, onFinalize: async (_report, publish) => {
      expect(existsSync(join(stateDir, "lock.json"))).toBe(true);
      await expect(runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("other")] })).rejects.toThrow("ownership unavailable");
      publish("final.json", { diagnostic: true }); throw new Error("Interrupted finalization");
    } });
    expect(run.status).toBe("INCOMPLETE"); expect(existsSync(join(stateDir, "runs", run.runId, "final.json"))).toBe(true);
    expect(existsSync(join(stateDir, "lock.json"))).toBe(false);
  });

  it("prunes only fully inventoried owned files and refuses to delete foreign additions to meet retention", async () => {
    const directory = fixture(); const stateDir = join(directory, "state");
    const before = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")] });
    const after = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], budget: { maxRuns: 1 } });
    expect(after.prunedRunIds).toEqual([before.runId]); expect(existsSync(join(stateDir, "runs", before.runId))).toBe(false);
    const foreign = join(stateDir, "runs", after.runId, "foreign.txt"); writeFileSync(foreign, "preserve");
    await expect(runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], budget: { maxRuns: 1 } })).rejects.toThrow("foreign and orphan content preserved");
    expect(readFileSync(foreign, "utf8")).toBe("preserve");
    expect(existsSync(join(stateDir, "runs", after.runId, "manifest.json"))).toBe(true);
  });

  it("reserves the measured complete-run footprint before final publication", async () => {
    const directory = fixture(); const stateDir = join(directory, "state");
    const budget = { maxRuns: 4, maxStorageBytes: 1_200_000, maxArtifactBytes: 64 * 1024, maxLogBytes: 1024 };
    for (let index = 0; index < budget.maxRuns + 2; index++) {
      const report = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], budget, finalPublicationCount: 1,
        onFinalize: async (_report, publish) => publish("system.json", { payload: "x".repeat(300_000) }) });
      expect(report.status).toBe("COMPLETE");
      expect(report.files["system.json"]).toBeDefined();
      expect(existsSync(join(stateDir, "runs", report.runId, "system.json"))).toBe(true);
    }
  });

  it("preserves every owned run when foreign bytes make the storage budget unattainable", async () => {
    const directory = fixture(); const stateDir = join(directory, "state");
    const budget = { maxStorageBytes: 3 * 1024 * 1024, maxArtifactBytes: 1024 * 1024 };
    const first = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], budget });
    const second = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], budget });
    const owned = [first, second].map(run => join(stateDir, "runs", run.runId));
    const mtimes = owned.map(path => statSync(join(path, "manifest.json")).mtimeMs);
    writeFileSync(join(stateDir, "foreign.bin"), Buffer.alloc(2_700_000));

    await expect(runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], budget })).rejects.toThrow("foreign and orphan content preserved");

    owned.forEach((path, index) => {
      expect(existsSync(path)).toBe(true); expect(existsSync(join(path, "manifest.json"))).toBe(true);
      expect(statSync(join(path, "manifest.json")).mtimeMs).toBe(mtimes[index]);
    });
  });

  it("preserves owned evidence when foreign entries make the entry budget unattainable", async () => {
    const directory = fixture(); const stateDir = join(directory, "state");
    const budget = { maxEntries: 100, maxRuns: 1 };
    const owned = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], budget });
    const runDir = join(stateDir, "runs", owned.runId);
    const evidence = ["manifest.json", ...Object.keys(owned.files)].map(name => join(runDir, name));
    const before = evidence.map(path => ({ path, bytes: readFileSync(path), mtimeMs: statSync(path).mtimeMs }));
    for (let index = 0; index < 93; index++) writeFileSync(join(stateDir, `foreign-${index}.txt`), "x");
    expect(inventoryStorage(stateDir, budget)).toMatchObject({ status: "COMPLETE" });

    await expect(runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], budget })).rejects.toThrow("foreign and orphan content preserved");

    expect(existsSync(runDir)).toBe(true);
    for (const snapshot of before) {
      expect(readFileSync(snapshot.path)).toEqual(snapshot.bytes);
      expect(statSync(snapshot.path).mtimeMs).toBe(snapshot.mtimeMs);
    }
    for (let index = 0; index < 93; index++) expect(readFileSync(join(stateDir, `foreign-${index}.txt`), "utf8")).toBe("x");
  });

  it("sustains complete fourteen-worker runs within the reserved entry footprint", async () => {
    const directory = fixture(); const stateDir = join(directory, "state");
    const jobs = Array.from({ length: 14 }, (_, index) => job(`probe-${index}`));
    const budget = { maxEntries: 45 };
    for (let index = 0; index < 3; index++) {
      const report = await runMeasurementOrchestration({ root: directory, stateDir, jobs, budget });
      expect(report.status).toBe("COMPLETE");
      expect(Object.keys(report.files)).toHaveLength(14);
    }
  });

  it("preserves a complete run when a stderr-capable roster cannot fit the entry budget", async () => {
    const directory = fixture(); const stateDir = join(directory, "state");
    const jobs = Array.from({ length: 14 }, (_, index) => job(`probe-${index}`));
    const budget = { maxEntries: 40, maxRuns: 1 };
    const owned = await runMeasurementOrchestration({ root: directory, stateDir, jobs, budget });
    const runDir = join(stateDir, "runs", owned.runId);
    const evidence = ["manifest.json", ...Object.keys(owned.files)].map(name => join(runDir, name));
    const before = evidence.map(path => ({ path, bytes: readFileSync(path), mtimeMs: statSync(path).mtimeMs }));
    for (let index = 0; index < 10; index++) writeFileSync(join(stateDir, `foreign-capacity-${index}.txt`), "x");
    const stderrJobs = jobs.map(command => ({ ...command, command: { ...command.command,
      args: ["-e", `${command.command.args[1]};process.stderr.write('diagnostic')`] } }));

    await expect(runMeasurementOrchestration({ root: directory, stateDir, jobs: stderrJobs, budget })).rejects.toThrow("foreign and orphan content preserved");

    expect(existsSync(runDir)).toBe(true);
    for (const snapshot of before) {
      expect(readFileSync(snapshot.path)).toEqual(snapshot.bytes);
      expect(statSync(snapshot.path).mtimeMs).toBe(snapshot.mtimeMs);
    }
  });

  it("preserves an owned run when orphan directories make the run budget unattainable", async () => {
    const directory = fixture(); const stateDir = join(directory, "state");
    const owned = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")] });
    const manifest = join(stateDir, "runs", owned.runId, "manifest.json"); const mtime = statSync(manifest).mtimeMs;
    for (let index = 0; index < 2; index++) mkdirSync(join(stateDir, "runs", `orphan-${index}`));

    await expect(runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], budget: { maxRuns: 2 } })).rejects.toThrow("foreign and orphan content preserved");

    expect(existsSync(join(stateDir, "runs", owned.runId))).toBe(true);
    expect(existsSync(manifest)).toBe(true); expect(statSync(manifest).mtimeMs).toBe(mtime);
  });

  it("counts orphan run directories against retention without treating them as owned", async () => {
    const directory = fixture(); const stateDir = join(directory, "state"); mkdirSync(join(stateDir, "runs", "orphan"), { recursive: true });
    const orphan = join(stateDir, "runs", "orphan", "partial.json"); writeFileSync(orphan, "partial"); const original = statSync(orphan).mtimeMs;
    await expect(runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], budget: { maxRuns: 1 } })).rejects.toThrow("foreign and orphan content preserved");
    expect(readFileSync(orphan, "utf8")).toBe("partial"); expect(statSync(orphan).mtimeMs).toBe(original);
  });

  it("refuses allocation when a concurrent foreign addition prevents an owned directory removal", async () => {
    const directory = fixture(); const stateDir = join(directory, "state");
    const before = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")] });
    const retained = join(stateDir, "runs", before.runId); const foreign = join(retained, "foreign.txt");
    // Only schedule the race: the file creation and failing rmdir are actual filesystem operations.
    beforeRmdir.mockImplementationOnce(path => { expect(path).toBe(retained); writeFileSync(foreign, "concurrent foreign content"); });
    await expect(runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], budget: { maxRuns: 1 } })).rejects.toThrow("INCOMPLETE");
    expect(readFileSync(foreign, "utf8")).toBe("concurrent foreign content");
    expect(inventoryStorage(stateDir).entries.filter(entry => entry.kind === "directory" && /^runs\/[^/]+$/.test(entry.path)).map(entry => entry.path)).toEqual([`runs/${before.runId}`]);
  });

  it("refuses COMPLETE when a foreign run directory appears before final inventory", async () => {
    const directory = fixture(); const stateDir = join(directory, "state");
    const report = await runMeasurementOrchestration({ root: directory, stateDir, jobs: [job("probe")], budget: { maxRuns: 1 }, finalPublicationCount: 0,
      onFinalize: async () => { mkdirSync(join(stateDir, "runs", "foreign")); } });
    expect(report.status).toBe("INCOMPLETE"); expect(existsSync(join(stateDir, "runs", "foreign"))).toBe(true);
  });
});
