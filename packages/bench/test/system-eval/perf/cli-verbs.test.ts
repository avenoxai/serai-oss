import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runPerfCli } from "../../../src/system-eval/perf/cli.js";

// Run the CLI against the live repo root the same way the perf:gate / perf:compare
// package scripts do (--root ../.. from packages/bench). Resolve it from this test.
const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
// Smoke the verbs against the ACTIVE goal. The superseded v1 goal is refused by the
// loader and is exercised as such in its own case below.
const goalPath = fileURLToPath(new URL("../../../goals/serai-perf.v2.json", import.meta.url));
const supersededGoalPath = fileURLToPath(new URL("../../../goals/serai-perf.v1.json", import.meta.url));
const PERF_CLI_TIMEOUT_MS = 30_000;

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "serai-perf-cli-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function outPath(name: string): string {
  return join(workDir, name);
}

function readVerdict(name: string): { verdict: string } {
  return JSON.parse(readFileSync(outPath(name), "utf8")) as { verdict: string };
}

describe("perf CLI verb smoke", () => {
  it("runs `gate` with no baseline/candidate without throwing and returns a sane exit code", () => {
    // The Core phase fixed the gate ENOENT crash by threading --root through the
    // placeholder captures. This smoke test pins that: no throw, numeric exit code.
    let exit: number;
    expect(() => {
      exit = runPerfCli(["gate", "--goal", goalPath, "--root", repoRoot, "--out", outPath("gate.json")]);
    }).not.toThrow();

    expect(typeof exit!).toBe("number");
    expect(Number.isInteger(exit!)).toBe(true);
    // Placeholder gate (no real baseline to beat) resolves to a non-ACCEPT exit code.
    expect([0, 1, 2]).toContain(exit!);
    // The no-baseline placeholder path returns 2 today; assert that contract too.
    expect(exit!).toBe(2);

    const verdict = readVerdict("gate.json");
    expect(["ACCEPT", "REJECT", "INVALID"]).toContain(verdict.verdict);
  }, PERF_CLI_TIMEOUT_MS);

  it("runs `compare` end-to-end over two real captures without throwing and returns a sane exit code", () => {
    // `compare` requires --baseline and --candidate (unlike `gate`, which has the
    // placeholder path). Capture two live snapshots first, then compare them — this
    // exercises the full capture -> compare CLI seam end-to-end with no throw.
    let captureExit: number;
    expect(() => {
      captureExit = runPerfCli(["capture", "--goal", goalPath, "--root", repoRoot, "--ref", "baseline", "--out", outPath("baseline.json")]);
    }).not.toThrow();
    expect(captureExit!).toBe(0);

    expect(() =>
      runPerfCli(["capture", "--goal", goalPath, "--root", repoRoot, "--ref", "candidate", "--out", outPath("candidate.json")])
    ).not.toThrow();

    let exit: number;
    expect(() => {
      exit = runPerfCli([
        "compare",
        "--goal",
        goalPath,
        "--root",
        repoRoot,
        "--baseline",
        outPath("baseline.json"),
        "--candidate",
        outPath("candidate.json"),
        "--out",
        outPath("compare.json")
      ]);
    }).not.toThrow();

    expect(typeof exit!).toBe("number");
    expect(Number.isInteger(exit!)).toBe(true);
    expect([0, 1, 2]).toContain(exit!);

    const verdict = readVerdict("compare.json");
    expect(["ACCEPT", "REJECT", "INVALID"]).toContain(verdict.verdict);
  }, PERF_CLI_TIMEOUT_MS);

  it("rejects a `compare` invocation that is missing the required --baseline flag", () => {
    // Documents the contract that separates `compare` from `gate`: compare has no
    // placeholder path and demands explicit captures.
    expect(() => runPerfCli(["compare", "--goal", goalPath, "--root", repoRoot])).toThrow(/missing --baseline/);
  });

  it("runs `protect` against the live tree without throwing and returns 0 when artifacts are intact", () => {
    let exit: number;
    expect(() => {
      exit = runPerfCli(["protect", "--goal", goalPath, "--root", repoRoot, "--out", outPath("protect.json")]);
    }).not.toThrow();

    expect(typeof exit!).toBe("number");
    expect([0, 2]).toContain(exit!);

    const report = JSON.parse(readFileSync(outPath("protect.json"), "utf8")) as { ok: boolean; missing: unknown[] };
    expect(typeof report.ok).toBe("boolean");
    expect(Array.isArray(report.missing)).toBe(true);
    // ok === true iff exit 0; the two must agree.
    expect(report.ok).toBe(exit! === 0);
  });

  it.each(["protect", "capture", "gate"] as const)("refuses to run `%s` against the superseded v1 goal", (verb) => {
    expect(() => runPerfCli([verb, "--goal", supersededGoalPath, "--root", repoRoot])).toThrow(
      'perf goal "serai-perf-v1" is superseded by "serai-perf-v2"; run protect/compare/gate against goals/serai-perf.v2.json'
    );
  });

  it("rejects an unknown verb with a clear error instead of a silent exit", () => {
    expect(() => runPerfCli(["frobnicate", "--goal", goalPath])).toThrow(
      /expected command: capture \| compare \| gate \| protect/
    );
  });

  it("rejects a `capture` invocation that is missing the required --goal flag", () => {
    expect(() => runPerfCli(["capture", "--root", repoRoot])).toThrow(/missing --goal/);
  });
});
