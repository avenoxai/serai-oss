import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadCorpusDir } from "../src/corpus.js";
import { BENCH_PUBLIC_CORPUS_AGGREGATE_FLOOR } from "../src/known-gap.js";
import { runCorpus, runScenario } from "../src/runner.js";
import { createDemoDataset } from "@serai/core";
import { exportBenchDrafts, exportJ6 } from "../src/jev/native.js";
import { run as runJev } from "../src/jev/runner.js";

const corpusDir = fileURLToPath(new URL("../corpus/public", import.meta.url));

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeScenario(dir: string, file: string, scenario: Record<string, unknown>): void {
  writeFileSync(join(dir, file), `${JSON.stringify(scenario, null, 2)}\n`);
}

function minimalScenario(id: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    scenarioId: id,
    title: "Minimal scenario",
    decision: "frame.compile",
    provenance: {
      kind: "synthetic",
      sourceRefs: ["test"],
      adjudicatedBy: "echo",
      createdAt: "2026-06-12T00:00:00.000Z"
    },
    dataset: {
      base: "demo",
      nowIso: "2026-06-12T00:00:00.000Z"
    },
    request: {},
    labels: {}
  };
}

describe("loadCorpusDir", () => {
  it("rejects schema violations with the file and field in the error", () => {
    const dir = tempDir("bench-corpus-");
    writeScenario(dir, "bad.json", { ...minimalScenario("bad"), labels: { mustInclude: [{ kind: "frame-text", ref: "x" }] } });
    expect(() => loadCorpusDir(dir)).toThrow(/bad\.json: labels\.mustInclude\[0\]\.why must be a non-empty string/);
  });

  it("rejects duplicate scenario ids", () => {
    const dir = tempDir("bench-corpus-");
    writeScenario(dir, "a.json", minimalScenario("duplicate-id"));
    writeScenario(dir, "b.json", minimalScenario("duplicate-id"));
    expect(() => loadCorpusDir(dir)).toThrow(/b\.json: scenarioId duplicate 'duplicate-id' already defined in a\.json/);
  });

  it("loads scenarios in scenarioId order", () => {
    const dir = tempDir("bench-corpus-");
    writeScenario(dir, "z.json", minimalScenario("z-scenario"));
    writeScenario(dir, "a.json", minimalScenario("a-scenario"));
    expect(loadCorpusDir(dir).map((scenario) => scenario.scenarioId)).toEqual(["a-scenario", "z-scenario"]);
  });

  it("validates optional diagnostic labels when present", () => {
    const dir = tempDir("bench-corpus-");
    writeScenario(dir, "good.json", {
      ...minimalScenario("good-labels"),
      surface: ["codex", "claude-code"],
      donorShape: "dogfood",
      seraiDomain: ["context", "receipts"],
      answerability: "answerable",
      authorityOrder: ["receipt", "doc"],
      derivability: "multi-hop",
      contextUseMode: "both",
      evidenceMode: ["citation-required"],
      failureClass: "stale-truth",
      scoringRole: "diagnostic"
    });
    expect(loadCorpusDir(dir)[0]?.surface).toEqual(["codex", "claude-code"]);

    const badDir = tempDir("bench-corpus-");
    writeScenario(badDir, "bad.json", { ...minimalScenario("bad-labels"), failureClass: "wrong-planet" });
    expect(() => loadCorpusDir(badDir)).toThrow(/bad\.json: failureClass must be one of/);
  });

  it("loads a known gap that pins its reason and shortfall", () => {
    const dir = tempDir("bench-corpus-");
    writeScenario(dir, "gap.json", {
      ...minimalScenario("pinned-gap"),
      knownGap: "test:pinned",
      knownGapReason: "fixture reason",
      expectedComposite: 0.5,
      expectedViolationCount: 1
    });
    expect(loadCorpusDir(dir)[0]).toMatchObject({ knownGapReason: "fixture reason", expectedComposite: 0.5, expectedViolationCount: 1 });
  });

  // HUBREV-P2-N1 D2: one edited JSON field used to turn an exact corpus pin into a floor that never
  // breaches on improvement. Floors are for in-code donors only, which never pass through here.
  it("reserves at-least pins for in-code donors", () => {
    const dir = tempDir("bench-corpus-");
    writeScenario(dir, "gap.json", {
      ...minimalScenario("floor-gap"), knownGap: "test:floor", knownGapReason: "fixture",
      expectedComposite: 0.5, expectedViolationCount: 1, knownGapPinMode: "at-least"
    });
    expect(() => loadCorpusDir(dir)).toThrow(/^gap\.json: knownGapPinMode at-least is reserved for in-code donor scenarios$/);
  });

  it.each([
    ["an explicit exact pin", "exact", null],
    ["an unknown pin mode", "floor", /^gap\.json: knownGapPinMode must be exact or at-least$/]
  ] as const)("judges %s on its own merits", (_label, knownGapPinMode, message) => {
    const dir = tempDir("bench-corpus-");
    writeScenario(dir, "gap.json", {
      ...minimalScenario("mode-gap"), knownGap: "test:mode", knownGapReason: "fixture",
      expectedComposite: 0.5, expectedViolationCount: 1, knownGapPinMode
    });
    if (message) expect(() => loadCorpusDir(dir)).toThrow(message);
    else expect(loadCorpusDir(dir)[0]).toMatchObject({ scenarioId: "mode-gap", knownGapPinMode: "exact" });
  });

  // HUBREV-P2: a bare `knownGap` tag used to be a permanent free pass. It is now a load error that
  // names the file and the missing field, so an unpinned gap cannot enter a checked-in corpus.
  it.each([
    ["a bare knownGap tag", { knownGap: "tag-only" }, /gap\.json: knownGapReason is required with knownGap/],
    ["a gap with no expectedComposite", { knownGap: "g", knownGapReason: "r" }, /gap\.json: expectedComposite is required with knownGap/],
    ["a gap pinned at a pass", { knownGap: "g", knownGapReason: "r", expectedComposite: 1 }, /gap\.json: expectedComposite 1 with no expected violations meets minScore 0\.7: a known gap must pin a shortfall/],
    ["a negative violation pin", { knownGap: "g", knownGapReason: "r", expectedComposite: 0.2, expectedViolationCount: -1 }, /gap\.json: expectedViolationCount must be a non-negative integer/],
    ["a pin on a scenario without a gap", { expectedComposite: 0.2 }, /gap\.json: expectedComposite is only valid on a knownGap scenario/]
  ])("rejects %s", (_label, fields, message) => {
    const dir = tempDir("bench-corpus-");
    writeScenario(dir, "gap.json", { ...minimalScenario("bad-gap"), ...fields });
    expect(() => loadCorpusDir(dir)).toThrow(message);
  });
});

describe("public corpus", () => {
  const scenarios = loadCorpusDir(corpusDir);

  it("contains the B1 public seed corpus plus the HUBREV-P2 subsystem scenarios", () => {
    // 36 seed + authority scenarios, then 2 added 2026-09-24 so switching slug exact match or
    // usage feedback off turns this corpus red (P0-14; see src/arm-contrast.ts).
    expect(scenarios).toHaveLength(38);
    expect(scenarios.map((scenario) => scenario.scenarioId)).toEqual(expect.arrayContaining([
      "rank-slug-exact-match-bare-slug",
      "rank-usage-feedback-breaks-relevance-tie"
    ]));
  });

  it.each(scenarios)("$scenarioId", (scenario) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(scenario.dataset.nowIso));
    try {
      const result = runScenario(scenario);
      expect(result.scenarioId).toBe(scenario.scenarioId);
      expect(result.composite).toEqual(expect.any(Number));
      if (scenario.knownGap) {
        // A known gap is an expected shortfall: not a pass, and exactly the pinned shortfall.
        expect(result.verdict).toBe("EXPECTED_SHORTFALL");
        expect(result.passed).toBe(false);
        expect(result.composite).toBeCloseTo(scenario.expectedComposite!, 3);
        return;
      }
      expect(result.verdict).toBe("PASS");
      const violations = result.scorerResults.flatMap((scorer) => scorer.violations);
      expect(violations).toEqual([]);
      expect(result.composite).toBeGreaterThanOrEqual(scenario.minScore ?? 0.7);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("public corpus run under its declared floor", () => {
  // One full public-corpus compile; a loaded machine must not read slowness as a red gate.
  it("is green at HEAD: every scored scenario passes, every known gap holds its pin, and the floor is met", { timeout: 120_000 }, () => {
    const scenarios = loadCorpusDir(corpusDir);
    const result = runCorpus(scenarios, { scoredAt: "2026-09-24T00:00:00.000Z", aggregateFloor: BENCH_PUBLIC_CORPUS_AGGREGATE_FLOOR });

    expect(result.failures).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.status).toBe("SCORED");
    expect(result.aggregateFloor).toEqual({ floor: BENCH_PUBLIC_CORPUS_AGGREGATE_FLOOR, measuredComposite: result.composite, met: true });
    expect(result.knownGaps.enforced).toBe(true);
    expect(result.knownGaps.breaches).toEqual([]);
    // Every known gap is reported as an expected shortfall — none silently excluded, none a pass.
    const gapIds = scenarios.filter((scenario) => scenario.knownGap !== undefined).map((scenario) => scenario.scenarioId);
    expect(gapIds.length).toBeGreaterThan(0);
    expect(result.knownGaps.expectedShortfallCount).toBe(gapIds.length);
    expect(result.results.filter((entry) => entry.verdict === "EXPECTED_SHORTFALL").map((entry) => entry.scenarioId)).toEqual(gapIds);
  });
});

describe("contrast corpus", () => {
  // Scenarios that back an arm-contrast claim about a DARK subsystem. Each is a pinned known gap
  // at the default tuning, kept out of corpus/public so it does not raise the strict readiness
  // bar for every candidate; the bench still judges its pin here and in test/arm-contrast.test.ts.
  const contrastDir = fileURLToPath(new URL("../corpus/contrast", import.meta.url));

  it("holds only pinned known gaps, every one scoring exactly its pin", () => {
    const scenarios = loadCorpusDir(contrastDir);
    expect(scenarios.map((scenario) => scenario.scenarioId)).toEqual(["rank-entity-anchor-named-system"]);
    expect(scenarios.every((scenario) => scenario.knownGap !== undefined)).toBe(true);

    const result = runCorpus(scenarios, { scoredAt: "2026-09-24T00:00:00.000Z" });
    expect(result.results.map((entry) => entry.verdict)).toEqual(["EXPECTED_SHORTFALL"]);
    expect(result.knownGaps.breaches).toEqual([]);
    // Nothing here is scored by design, so the run says so instead of passing vacuously.
    expect(result.status).toBe("INSUFFICIENT_COVERAGE");
  });
});

describe("Jev native offline adapters", () => {
  it("runs the real eligibility predicate without inventing payloads or labels", () => {
    const dataset = createDemoDataset(), workspaceId = dataset.workspaces[0]!.id;
    const records = [{ workspaceId, id: "TEST_RECEIPT", groupId: "TEST_SESSION", recordedAt: "2026-09-21T00:00:00+00:00", record: { toolName: "Bash" } }];
    const context = { dataset, workspaceId };
    const draft = exportJ6(records, workspaceId, context);
    expect(draft.counts["uninspected-shell"]).toBe(1); expect(draft.scenarios).toHaveLength(0); expect(draft.drafts).toHaveLength(1);
    const result = exportJ6([{ ...records[0]!, summary: { en: "Run a local build.", tr: "Yerelde derleme yap." } }], workspaceId, context);
    expect(result.scenarios[0]!.incumbent.positive).toBe("unknown"); expect(result.scenarios[0]!.candidates[0]!.label.value).toBeNull();
    expect(result.scenarios[0]!.provenance.createdAt).toBe("2026-09-21T00:00:00.000Z");
    expect(() => exportJ6(records, "OTHER_WORKSPACE", context)).toThrow(/scope mismatch/);
    expect(() => exportJ6([...records, ...records], workspaceId, context)).toThrow(/duplicate record/);
  });
  it("exports actual L0 shortlists as unadjudicated drafts, not fabricated paired evidence", () => {
    const dataset = createDemoDataset(); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-21T00:00:00.000Z"));
    try {
      const drafts = exportBenchDrafts(corpusDir, dataset.workspaces[0]!.id);
      expect(drafts.length).toBeGreaterThan(0);
      for (const draft of drafts) {
        expect(draft.incumbent.source).toBe("replayed"); expect(draft.tr).toBe("");
        expect(new Set(draft.incumbent.order)).toEqual(new Set(draft.candidates.map(c => c.id)));
        expect(draft.candidates.every(c => c.label.origin === "agent" || c.label.value === null)).toBe(true);
      }
    } finally { vi.useRealTimers(); }
  });
  it("master-off is differentially inert to the real frozen bench runner", async () => {
    const scenario = loadCorpusDir(corpusDir)[0]!; vi.useFakeTimers(); vi.setSystemTime(new Date(scenario.dataset.nowIso));
    try {
      const before = runScenario(scenario);
      const disabled = await runJev({ enabled: false } as Parameters<typeof runJev>[0]);
      expect(disabled).toEqual({ disabled: true }); expect(runScenario(scenario)).toEqual(before);
    } finally { vi.useRealTimers(); }
  });
});
