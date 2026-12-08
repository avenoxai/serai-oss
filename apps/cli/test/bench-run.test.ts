import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalCandidateOverrideHash } from "@serai/bench";
import type { BenchCorpusResult } from "@serai/bench";
import {
  defaultBenchCorpusDir,
  defaultL2BatteryDir,
  isDefaultBenchCorpusDir,
  summarizeBenchOutcomeIds,
  writeFixedCycleComparatorArtifact
} from "../src/bench/run.js";
import { printHuman } from "../src/dispatch/print-human.js";
import { defaultRepoRoot } from "../src/onboard.js";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to run real bench cycles end to end; a single child costs
// seconds under fleet load, so the package's 30s
// default is an arithmetic false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const workspaceRoot = defaultRepoRoot();
const cliEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const publicCorpusDir = resolve(workspaceRoot, "packages/bench/corpus/public");

describe("defaultL2BatteryDir", () => {
  it("targets the current diagnostic battery instead of the stale paid-run default", () => {
    expect(defaultL2BatteryDir()).toBe(resolve(workspaceRoot, "packages/bench/battery/v10"));
  });
});

describe("summarizeBenchOutcomeIds", () => {
  const result = (enforced: boolean): BenchCorpusResult => ({
    results: [
      { scenarioId: "scored-pass", verdict: "PASS" },
      { scenarioId: "scored-fail", verdict: "FAIL" },
      { scenarioId: "gap-held", verdict: "EXPECTED_SHORTFALL" },
      { scenarioId: "gap-moved", verdict: "KNOWN_GAP_REGRESSED" }
    ],
    knownGaps: {
      enforced,
      expectedShortfallCount: 1,
      breaches: [{ scenarioId: "gap-moved", verdict: "KNOWN_GAP_REGRESSED" }]
    }
  }) as unknown as BenchCorpusResult;

  it("never counts a pinned shortfall as failed, and counts an enforced breach as failed", () => {
    expect(summarizeBenchOutcomeIds(result(true))).toEqual({
      failedScenarioIds: ["scored-fail", "gap-moved"],
      expectedShortfallIds: ["gap-held"],
      knownGapBreachIds: ["gap-moved"]
    });
  });

  it("reports but does not fail on a breach a candidate arm does not enforce", () => {
    expect(summarizeBenchOutcomeIds(result(false))).toEqual({
      failedScenarioIds: ["scored-fail"],
      expectedShortfallIds: ["gap-held"],
      knownGapBreachIds: ["gap-moved"]
    });
  });
});

describe("isDefaultBenchCorpusDir", () => {
  it("recognises the public corpus through a symlink or an unnormalised path, and nothing else", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-bench-corpus-link-"));
    try {
      const link = join(tempDir, "public-link");
      symlinkSync(defaultBenchCorpusDir(), link);
      expect(isDefaultBenchCorpusDir(defaultBenchCorpusDir())).toBe(true);
      expect(isDefaultBenchCorpusDir(link)).toBe(true);
      expect(isDefaultBenchCorpusDir(join(defaultBenchCorpusDir(), "..", "public"))).toBe(true);
      expect(isDefaultBenchCorpusDir(resolve(defaultBenchCorpusDir(), "..", "generated"))).toBe(false);
      expect(isDefaultBenchCorpusDir(join(tempDir, "missing"))).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("writeFixedCycleComparatorArtifact", () => {
  it("emits the L1 comparator at the shared fixed filename", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-l1-comparator-"));
    try {
      const comparator = {
        cycleId: "cycle-l1",
        manifestHash: "d".repeat(64),
        incumbent: 0.75,
        candidate: 0.8,
        delta: 0.05,
        insufficientData: false,
        verdict: "pass" as const
      };
      const written = writeFixedCycleComparatorArtifact(tempDir, "l1", comparator);

      expect(written.path).toBe(join(tempDir, "l1-comparator.json"));
      expect(written.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.parse(readFileSync(written.path, "utf8"))).toEqual(comparator);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;
let fixtureHome = "";

async function runHub(args: string[], env?: Record<string, string>): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        HOME: fixtureHome,
        USERPROFILE: fixtureHome,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`runHub timed out after ${RUN_HUB_TIMEOUT_MS}ms: hub ${args.join(" ")}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`));
    }, RUN_HUB_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, code });
    });
  });
}

function parseJson(stdout: string): unknown {
  return JSON.parse(stdout);
}

function publicCorpusSize(): number {
  return readdirSync(publicCorpusDir).filter((file) => file.endsWith(".json")).length;
}

/** Public scenario files that declare a pinned known gap, read from the corpus itself. */
function publicKnownGapFiles(): string[] {
  return readdirSync(publicCorpusDir)
    .filter((file) => file.endsWith(".json"))
    .filter((file) => (JSON.parse(readFileSync(join(publicCorpusDir, file), "utf8")) as { knownGap?: string }).knownGap !== undefined)
    .sort();
}

describe("hub bench-run", () => {
  beforeEach(() => {
    fixtureHome = mkdtempSync(join(tmpdir(), "serai-cli-bench-home-"));
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(fixtureHome, { recursive: true, force: true });
    fixtureHome = "";
  });

  it("runs the real public corpus and maps corpus pass/fail to the process exit code", async () => {
    const result = await runHub(["bench-run", "--json"]);
    expect(result.stderr).toBe("");
    const parsed = parseJson(result.stdout) as {
      composite: number;
      measuredComposite: number | null;
      status: string;
      scoredScenarioCount: number;
      passed: boolean;
      failures: string[];
      results: unknown[];
      diagnosticCoverage: { admission: { status: string; expectedClaimCount: number; discriminatingClaimIds: string[] }; corpusQuality: { status: string } };
      knownGaps: { enforced: boolean; expectedShortfallCount: number; breaches: unknown[] };
      aggregateFloor: { floor: number; measuredComposite: number | null; met: boolean } | null;
      counts: { scenarioCount: number; expectedShortfallCount: number; knownGapBreachCount: number; failedCount: number };
      receipt: { metadata?: Record<string, unknown> };
    };
    expect(parsed.composite).toBeGreaterThanOrEqual(0);
    expect(parsed.composite).toBeLessThanOrEqual(1);
    expect(parsed.results).toHaveLength(publicCorpusSize());
    expect(parsed.counts.scenarioCount).toBe(publicCorpusSize());
    expect(parsed.status).toBe("SCORED");
    expect(parsed.scoredScenarioCount).toBeGreaterThan(0);
    expect(parsed.measuredComposite).toBe(parsed.composite);
    // The default public corpus carries its declared floor and reports every pinned known gap as
    // an expected shortfall (HUBREV-P2). Main must be green under it.
    expect(parsed.aggregateFloor).toEqual({ floor: 1, measuredComposite: parsed.composite, met: true });
    expect(parsed.knownGaps.enforced).toBe(true);
    expect(parsed.knownGaps.breaches).toEqual([]);
    expect(parsed.knownGaps.expectedShortfallCount).toBe(publicKnownGapFiles().length);
    expect(parsed.counts).toMatchObject({ expectedShortfallCount: publicKnownGapFiles().length, knownGapBreachCount: 0, failedCount: 0 });
    expect(parsed.failures).toEqual([]);
    expect(parsed.passed).toBe(true);
    expect(parsed.diagnosticCoverage.admission).toMatchObject({ status: "COMPLETE", expectedClaimCount: 8 });
    expect(parsed.diagnosticCoverage.admission.discriminatingClaimIds).toHaveLength(8);
    expect(parsed.diagnosticCoverage.corpusQuality.status).toBe("LIMITED");
    // The receipt separates pinned shortfalls from failures.
    expect(parsed.receipt.metadata).toMatchObject({ failedScenarioIds: [], knownGapBreachIds: [] });
    expect((parsed.receipt.metadata?.expectedShortfallIds as string[]).length).toBe(publicKnownGapFiles().length);
    expect(result.code).toBe(0);
  });

  it("exits 1 and names the known gap that moved off its pin", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-bench-moved-gap-"));
    try {
      copyFileSync(join(publicCorpusDir, "boot-cold-budget.json"), join(tempDir, "boot-cold-budget.json"));
      // The authority scenario scores 0.858; re-pinning it at 0.95 makes that a regression.
      const gapFile = "authority-supersedes-current-outranks-retired.json";
      const moved = JSON.parse(readFileSync(join(publicCorpusDir, gapFile), "utf8")) as Record<string, unknown>;
      writeFileSync(join(tempDir, gapFile), JSON.stringify({ ...moved, expectedComposite: 0.95 }));

      const result = await runHub(["bench-run", "--corpus", tempDir, "--json"]);
      expect(result.stderr).toBe("");
      const parsed = parseJson(result.stdout) as {
        passed: boolean;
        failures: string[];
        aggregateFloor: unknown;
        rows: Array<{ id: string; verdict: string; passed: boolean }>;
        counts: { passedCount: number; failedCount: number; expectedShortfallCount: number; knownGapBreachCount: number };
        receipt: { metadata?: Record<string, unknown> };
      };
      expect(parsed.passed).toBe(false);
      expect(parsed.failures).toHaveLength(1);
      expect(parsed.failures[0]).toMatch(/^authority-supersedes-current-outranks-retired: known gap REGRESSED: composite 0\.8580, 0 violation\(s\) is worse than its pinned composite 0\.9500, 0 violation\(s\); fix the regression, or if the new score is intended re-pin expectedComposite\/expectedViolationCount in /);
      // The message names the exact file to edit.
      expect(parsed.failures[0]!.endsWith(join(tempDir, gapFile))).toBe(true);
      expect(parsed.rows.map((row) => [row.id, row.verdict])).toEqual([
        ["authority-supersedes-current-outranks-retired", "KNOWN_GAP_REGRESSED"],
        ["boot-cold-budget", "PASS"]
      ]);
      expect(parsed.counts).toMatchObject({ passedCount: 1, failedCount: 1, expectedShortfallCount: 0, knownGapBreachCount: 1 });
      // A --corpus other than the public one declares no aggregate floor.
      expect(parsed.aggregateFloor).toBeNull();
      expect(parsed.receipt.metadata).toMatchObject({
        failedScenarioIds: ["authority-supersedes-current-outranks-retired"],
        expectedShortfallIds: [],
        knownGapBreachIds: ["authority-supersedes-current-outranks-retired"]
      });
      expect(result.code).toBe(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("exits non-zero on a corpus where every scenario is a known gap", async () => {
    // Nothing in an all-known-gap corpus is scored. Before W-37-1 this printed composite 0 /
    // passed true and exited 0 — a vacuous pass. The generated corpus used to be this fixture;
    // since HUBREV-P2 its passing families are scored, so the public known gaps stand in.
    const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-bench-all-gaps-"));
    for (const file of publicKnownGapFiles()) copyFileSync(join(publicCorpusDir, file), join(tempDir, file));
    let result: RunResult;
    try {
      result = await runHub(["bench-run", "--corpus", tempDir, "--json"]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
    expect(result.stderr).toBe("");
    const parsed = parseJson(result.stdout) as {
      status: string;
      scoredScenarioCount: number;
      knownGapCount: number;
      composite: number;
      measuredComposite: number | null;
      passed: boolean;
      results: unknown[];
      receipt: { metadata?: Record<string, unknown> };
    };

    expect(parsed.results.length).toBeGreaterThan(0);
    expect(parsed.knownGapCount).toBe(parsed.results.length);
    expect(parsed.status).toBe("INSUFFICIENT_COVERAGE");
    expect(parsed.scoredScenarioCount).toBe(0);
    expect(parsed.measuredComposite).toBeNull();
    expect(parsed.receipt.metadata).toMatchObject({ status: "INSUFFICIENT_COVERAGE" });
    expect(result.code).not.toBe(0);
    // Same insufficient-data code the candidate comparator lane already uses.
    expect(result.code).toBe(4);
  });

  it("exits non-zero on an empty corpus directory instead of certifying nothing", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-bench-empty-"));
    try {
      const corpusDir = join(tempDir, "empty-corpus");
      mkdirSync(corpusDir);
      const result = await runHub(["bench-run", "--corpus", corpusDir, "--json"]);
      const parsed = parseJson(result.stdout) as {
        status: string;
        scoredScenarioCount: number;
        results: unknown[];
        passed: boolean;
      };

      expect(result.stderr).toBe("");
      expect(parsed.results).toHaveLength(0);
      expect(parsed.status).toBe("INSUFFICIENT_COVERAGE");
      expect(parsed.scoredScenarioCount).toBe(0);
      expect(result.code).toBe(4);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("emits full JSON result fields and compact per-scenario rows", async () => {
    const result = await runHub(["bench-run", "--json"]);
    const parsed = parseJson(result.stdout) as {
      results: unknown[];
      rows: Array<{ id: string; decision: string; composite: number; passed: boolean; knownGap: string | null; violations: number }>;
      scoredAt: string;
      determinism: { coreClock: string; note: string };
    };
    expect(result.stderr).toBe("");
    expect(parsed.results).toHaveLength(publicCorpusSize());
    expect(parsed.rows).toHaveLength(publicCorpusSize());
    expect(parsed.rows[0]).toEqual(expect.objectContaining({
      id: expect.any(String),
      decision: expect.any(String),
      composite: expect.any(Number),
      passed: expect.any(Boolean),
      violations: expect.any(Number)
    }));
    expect(parsed.scoredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(parsed.determinism).toMatchObject({ coreClock: "scenario.dataset.nowIso" });
    expect(parsed.determinism.note).toMatch(/freezes Date\.now\(\)/);
    expect(parsed).not.toHaveProperty("candidateHash");
    expect(parsed).not.toHaveProperty("candidate");
  });

  it("runs a candidate pair from --candidateOverride and maps the comparator verdict to its exit code", async () => {
    const overrideValues = { "retrieval.entityAnchorEnabled": 1, "retrieval.entityAnchorBoost": 100 };
    const result = await runHub([
      "bench-run",
      "--candidateOverride",
      JSON.stringify(overrideValues),
      "--json"
    ]);
    expect(result.stderr).toBe("");
    const parsed = parseJson(result.stdout) as {
      incumbent: { results: unknown[]; diagnosticCoverage: { admission: { status: string } } };
      candidate: { results: unknown[]; diagnosticCoverage: { admission: { status: string }; evidenceSha256: string } };
      diagnosticCoverage: unknown;
      delta: { compositeDelta: number; perScenarioDeltas: unknown[] };
      candidateHash: string;
      byteStable: { incumbent: boolean; candidate: boolean };
      comparator: { manifestHash: string; verdict: "pass" | "fail" | "insufficient-data" };
      rows: Array<{ id: string; verdict: string }>;
      receipt: { metadata?: Record<string, unknown> };
    };
    // Review F2: the candidate receipt uses the corpus path's meaning of "failed". A pinned
    // shortfall the candidate leaves open is listed as such, never as a failed scenario.
    const metadata = parsed.receipt.metadata ?? {};
    const shortfallRows = parsed.rows.filter((row) => row.verdict === "EXPECTED_SHORTFALL").map((row) => row.id);
    expect(shortfallRows.length).toBeGreaterThan(0);
    expect(metadata.expectedShortfallIds).toEqual(shortfallRows);
    expect(metadata.failedScenarioIds).toEqual(parsed.rows.filter((row) => row.verdict === "FAIL").map((row) => row.id));
    expect((metadata.failedScenarioIds as string[]).some((id) => shortfallRows.includes(id))).toBe(false);
    expect(parsed.incumbent.results).toHaveLength(publicCorpusSize());
    expect(parsed.candidate.results).toHaveLength(publicCorpusSize());
    expect(parsed.delta.perScenarioDeltas).toHaveLength(publicCorpusSize());
    expect(parsed.candidateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.comparator.manifestHash).toBe(canonicalCandidateOverrideHash(overrideValues));
    expect(parsed.comparator.manifestHash).not.toBe(parsed.candidateHash);
    expect(parsed.byteStable).toEqual({ incumbent: true, candidate: true });
    expect(parsed.candidate.diagnosticCoverage).toEqual(parsed.diagnosticCoverage);
    expect(parsed.incumbent.diagnosticCoverage.admission.status).toBe("COMPLETE");
    expect(metadata.diagnosticCoverageStatus).toBe("COMPLETE");
    expect(metadata.diagnosticEvidenceSha256).toBe(parsed.candidate.diagnosticCoverage.evidenceSha256);
    expect(result.code).toBe(parsed.comparator.verdict === "pass" ? 0 : parsed.comparator.verdict === "fail" ? 3 : 4);
  });

  it("writes the fixed comparator shape atomically and reuses a byte-identical artifact", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-l0-comparator-"));
    try {
      const corpusDir = join(tempDir, "empty-corpus");
      const comparatorPath = join(tempDir, "cycle", "l0-comparator.json");
      mkdirSync(corpusDir);
      const args = [
        "bench-run",
        "--corpus", corpusDir,
        "--candidateOverride", JSON.stringify({ "retrieval.entityAnchorEnabled": 1 }),
        "--cycleId", "cycle-empty",
        "--out", comparatorPath,
        "--json"
      ];

      const first = await runHub(args);
      expect(first.code).toBe(4);
      const firstPayload = parseJson(first.stdout) as {
        comparator: Record<string, unknown>;
        comparatorArtifact: { written: boolean; sha256: string };
      };
      expect(firstPayload.comparator).toEqual({
        cycleId: "cycle-empty",
        manifestHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        incumbent: 0,
        candidate: 0,
        delta: null,
        insufficientData: true,
        verdict: "insufficient-data"
      });
      expect(JSON.parse(readFileSync(comparatorPath, "utf8"))).toEqual(firstPayload.comparator);
      expect(firstPayload.comparatorArtifact.written).toBe(true);

      const second = await runHub(args);
      expect(second.code).toBe(4);
      const secondPayload = parseJson(second.stdout) as {
        comparator: Record<string, unknown>;
        comparatorArtifact: { written: boolean; sha256: string };
      };
      expect(secondPayload.comparatorArtifact).toMatchObject({
        written: false,
        sha256: firstPayload.comparatorArtifact.sha256
      });

      const conflicting = await runHub(args.map((arg) => arg === "cycle-empty" ? "cycle-conflict" : arg));
      expect(conflicting.code).toBe(1);
      expect(parseJson(conflicting.stdout)).toMatchObject({
        error: { message: expect.stringMatching(/refusing to overwrite/) }
      });
      expect(JSON.parse(readFileSync(comparatorPath, "utf8"))).toEqual(firstPayload.comparator);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("treats a missing candidate corpus as insufficient data instead of a crash or pass", async () => {
    const missingDir = resolve(workspaceRoot, "packages/bench/corpus/does-not-exist");
    const result = await runHub([
      "bench-run",
      "--corpus", missingDir,
      "--candidateOverride", JSON.stringify({ "retrieval.entityAnchorEnabled": 1 }),
      "--json"
    ]);

    expect(result.code).toBe(4);
    expect(parseJson(result.stdout)).toMatchObject({
      comparator: { insufficientData: true, verdict: "insufficient-data" }
    });
  });

  it("prints the pair report as one machine-readable line after the human summary and preserves the exit contract", async () => {
    const result = await runHub([
      "bench-run",
      "--candidateOverride",
      JSON.stringify({ "retrieval.entityAnchorEnabled": 1 })
    ]);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trim().split("\n");
    expect(lines[0]).toMatch(/^bench-run /);
    const pair = JSON.parse(lines.at(-1) ?? "") as {
      candidateHash: string;
      incumbent: unknown;
      candidate: unknown;
      delta: { compositeDelta: number };
    };
    expect(pair.candidateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(pair.incumbent).toBeDefined();
    expect(pair.candidate).toBeDefined();
    expect(result.code).toBe(pair.delta.compositeDelta >= 0 ? 0 : 3);
  });

  it("returns a clear error for malformed --candidateOverride JSON", async () => {
    const result = await runHub(["bench-run", "--candidateOverride", "{not-json", "--json"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    const parsed = parseJson(result.stdout) as { error: { message: string } };
    expect(parsed.error.message).toBe("--candidateOverride must be a JSON object.");
  });

  it("returns a machine-readable missing corpus directory error", async () => {
    const missingDir = resolve(workspaceRoot, "packages/bench/corpus/does-not-exist");
    const result = await runHub(["bench-run", "--corpus", missingDir, "--json"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    const parsed = parseJson(result.stdout) as { error: { message: string } };
    expect(parsed.error.message).toMatch(/Corpus dir not found: .*packages\/bench\/corpus\/does-not-exist/);
  });

  it("records a hub_bench_run receipt when the receipt path is available", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-bench-run-"));
    try {
      const storePath = join(tempDir, "store.jsonl");
      const result = await runHub(["bench-run", "--json"], { SERAI_STORE_PATH: storePath });
      const parsed = parseJson(result.stdout) as { receipt: { id: string; toolName: string; riskLevel: string; metadata?: Record<string, unknown> } };
      expect(parsed.receipt).toMatchObject({ toolName: "hub_bench_run", riskLevel: "read" });
      expect(parsed.receipt.metadata).toMatchObject({
        corpusDir: publicCorpusDir,
        scenarioCount: publicCorpusSize()
      });
      expect(existsSync(storePath)).toBe(true);
      const receipts = readFileSync(storePath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string; record?: { id?: string; toolName?: string } })
        .filter((line) => line.type === "receipt" && line.record?.toolName === "hub_bench_run");
      expect(receipts.some((line) => line.record?.id === parsed.receipt.id)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("printHuman bench-run readout", () => {
  const row = {
    id: "generated-decoy-density-17",
    decision: "retrieval.rank",
    composite: 0.42,
    passed: true,
    knownGap: "generated:decoy-density:17",
    violations: 0
  };

  function render(payload: Record<string, unknown>): string[] {
    const lines: string[] = [];
    printHuman("bench-run", payload, (line) => lines.push(line));
    return lines;
  }

  it("names insufficient coverage instead of printing a vacuous pass", () => {
    // The all-known-gap corpus: composite 0 / passed true are legacy placeholders, and the
    // process exits 4. The human line must not read as a pass (W-37-1 follow-up).
    const lines = render({
      results: [],
      composite: 0,
      measuredComposite: null,
      passed: true,
      status: "INSUFFICIENT_COVERAGE",
      scoredScenarioCount: 0,
      knownGapCount: 18,
      scoredAt: "2026-09-16T00:00:00.000Z",
      rows: [row],
      counts: { scenarioCount: 18, knownGapCount: 18, passedCount: 18, failedCount: 0, violationCount: 0 }
    });

    expect(lines[0]).toBe("bench-run insufficient coverage: 0 scored scenarios (exit 4) scenarios=18 knownGaps=18");
    expect(lines[0]).not.toMatch(/passed/);
    expect(lines[0]).not.toMatch(/composite=0\.000/);
    // The per-scenario table and the trailers still render.
    expect(lines[1]).toMatch(/^id\s+decision/);
    expect(lines.some((line) => line.startsWith("receipt:"))).toBe(true);
  });

  it("renders insufficient coverage when the optional count is absent", () => {
    const lines = render({
      composite: 0, passed: true, status: "INSUFFICIENT_COVERAGE", rows: [],
      counts: { scenarioCount: 0, knownGapCount: 0, passedCount: 0, failedCount: 0, violationCount: 0 }
    });
    expect(lines[0]).toBe("bench-run insufficient coverage: 0 scored scenarios (exit 4) scenarios=0 knownGaps=0");
  });

  it("keeps the scored headline byte-identical", () => {
    const lines = render({
      results: [],
      composite: 1,
      measuredComposite: 1,
      passed: true,
      status: "SCORED",
      scoredScenarioCount: 36,
      knownGapCount: 0,
      scoredAt: "2026-09-16T00:00:00.000Z",
      rows: [row],
      counts: { scenarioCount: 36, knownGapCount: 0, passedCount: 36, failedCount: 0, violationCount: 0 }
    });

    expect(lines[0]).toBe("bench-run passed composite=1.000 scenarios=36 knownGaps=0");
    expect(lines).toContain("L0 diagnostics INCOMPLETE claims=0/8 missing=8 failed=0 knownGaps=0");
    expect(lines.some(line => line.startsWith("unmeasured mechanisms: authority-context"))).toBe(true);
  });

  it("reports expected shortfalls, the floor, each red reason, and a verdict column", () => {
    const lines = render({
      results: [],
      composite: 0.9,
      measuredComposite: 0.9,
      passed: false,
      status: "SCORED",
      scoredScenarioCount: 1,
      knownGapCount: 1,
      scoredAt: "2026-09-24T00:00:00.000Z",
      failures: [
        "gap-a: known gap REGRESSED: composite 0.1000, 0 violation(s) is worse than its pinned composite 0.5000, 0 violation(s)",
        "aggregate floor unmet: scored mean composite 0.9000 < declared floor 1"
      ],
      knownGaps: { enforced: true, expectedShortfallCount: 0, breaches: [{}] },
      aggregateFloor: { floor: 1, measuredComposite: 0.9, met: false },
      rows: [
        { ...row, id: "gap-a", knownGap: "test:gap", passed: false, verdict: "KNOWN_GAP_REGRESSED" },
        { ...row, id: "scored-a", knownGap: null, composite: 0.9, verdict: "PASS" }
      ],
      counts: { scenarioCount: 2, knownGapCount: 1, passedCount: 1, failedCount: 1, violationCount: 0 }
    });

    expect(lines[0]).toBe("bench-run failed composite=0.900 scenarios=2 knownGaps=1 expectedShortfalls=0 floor=1 (unmet)");
    expect(lines[1]).toBe("red: gap-a: known gap REGRESSED: composite 0.1000, 0 violation(s) is worse than its pinned composite 0.5000, 0 violation(s)");
    expect(lines[2]).toBe("red: aggregate floor unmet: scored mean composite 0.9000 < declared floor 1");
    expect(lines[3]).toMatch(/^id\s+decision.*violations  verdict$/);
    expect(lines[4]).toMatch(/^gap-a\s+retrieval\.rank\s+0\.420  no    yes  0\s+KNOWN_GAP_REGRESSED$/);
    expect(lines[5]).toMatch(/^scored-a\s+retrieval\.rank\s+0\.900  yes   no   0\s+PASS$/);
  });

  it("renders a payload without the status field exactly as before", () => {
    // The --candidateOverride comparator payload carries no status; it must keep the legacy line.
    const lines = render({
      results: [],
      composite: 0.8,
      passed: false,
      knownGapCount: 2,
      scoredAt: "2026-09-16T00:00:00.000Z",
      rows: [row],
      counts: { scenarioCount: 10, knownGapCount: 2, passedCount: 7, failedCount: 1, violationCount: 1 }
    });

    expect(lines[0]).toBe("bench-run failed composite=0.800 scenarios=10 knownGaps=2");
  });
});
