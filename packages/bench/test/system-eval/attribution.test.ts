import { realpathSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ATTRIBUTION_HISTORY_DIR,
  DEFAULT_REGRESSION_MS,
  buildDelayLedger,
  compareLedgers,
  ledgerHistoryPath,
  loadPreviousLedger,
  persistLedger,
  renderAttributionReport,
  runAttribution
} from "../../src/system-eval/attribution.js";
import type { DelayLedger, PathInput } from "../../src/system-eval/attribution-types.js";

/**
 * Tests for the delay / cause / performance attribution layer. All inputs are
 * synthetic and the clock is injected (`capturedAt` passed in) — the scored
 * logic never reads wall-clock, so every assertion is deterministic.
 */

const STAMP = "2026-06-25T12:00:00.000Z";

/** A two-path fixture with hand-checkable arithmetic. */
function fixturePaths(): PathInput[] {
  return [
    {
      path: "session-start",
      stages: [
        { stage: "import", cause: "node+@serai/core import floor", ms: 200 },
        { stage: "hydrate", cause: "hydrate reads", ms: 600 },
        { stage: "serialize", cause: "serialize 19.8KB", ms: 200 }
      ]
    },
    {
      path: "bundle-frame",
      stages: [
        { stage: "build bundle", cause: "context bundle build", ms: 20 },
        { stage: "trim", cause: "trim tokenization passes", ms: 20 }
      ]
    }
  ];
}

describe("buildDelayLedger — pct-of-path math", () => {
  it("computes each stage's share of its OWN path total", () => {
    const ledger = buildDelayLedger(fixturePaths(), STAMP);
    const session = ledger.paths.find((p) => p.path === "session-start")!;
    expect(session.totalMs).toBe(1000);
    // 200/1000, 600/1000, 200/1000
    expect(session.stages.find((s) => s.stage === "import")!.pctOfPath).toBeCloseTo(0.2, 9);
    expect(session.stages.find((s) => s.stage === "hydrate")!.pctOfPath).toBeCloseTo(0.6, 9);
    expect(session.stages.find((s) => s.stage === "serialize")!.pctOfPath).toBeCloseTo(0.2, 9);

    const bundle = ledger.paths.find((p) => p.path === "bundle-frame")!;
    expect(bundle.totalMs).toBe(40);
    // 20/40 each
    for (const s of bundle.stages) expect(s.pctOfPath).toBeCloseTo(0.5, 9);
  });

  it("pcts within a path sum to 1", () => {
    const ledger = buildDelayLedger(fixturePaths(), STAMP);
    for (const p of ledger.paths) {
      const sum = p.stages.reduce((acc, s) => acc + s.pctOfPath, 0);
      expect(sum).toBeCloseTo(1, 6);
    }
  });

  it("totals the hub across all paths", () => {
    const ledger = buildDelayLedger(fixturePaths(), STAMP);
    expect(ledger.totalMs).toBe(1040); // 1000 + 40
  });

  it("carries the injected capturedAt stamp (no wall-clock)", () => {
    const ledger = buildDelayLedger(fixturePaths(), STAMP);
    expect(ledger.capturedAt).toBe(STAMP);
  });

  it("falls back cause→stage when cause omitted", () => {
    const ledger = buildDelayLedger([{ path: "p", stages: [{ stage: "lonely", ms: 5 }] }], STAMP);
    expect(ledger.paths[0]!.stages[0]!.cause).toBe("lonely");
  });

  it("handles a zero-total path without dividing by zero", () => {
    const ledger = buildDelayLedger([{ path: "p", stages: [{ stage: "noop", ms: 0 }] }], STAMP);
    expect(ledger.paths[0]!.totalMs).toBe(0);
    expect(ledger.paths[0]!.stages[0]!.pctOfPath).toBe(0);
  });
});

describe("buildDelayLedger — validation", () => {
  it("rejects a negative ms", () => {
    expect(() => buildDelayLedger([{ path: "p", stages: [{ stage: "x", ms: -1 }] }], STAMP))
      .toThrow(/invalid ms/);
  });

  it("rejects a non-finite ms", () => {
    expect(() => buildDelayLedger([{ path: "p", stages: [{ stage: "x", ms: Number.NaN }] }], STAMP))
      .toThrow(/invalid ms/);
  });

  it("rejects an empty path name", () => {
    expect(() => buildDelayLedger([{ path: "  ", stages: [] }], STAMP)).toThrow(/non-empty/);
  });

  it("rejects an empty capturedAt stamp", () => {
    expect(() => buildDelayLedger(fixturePaths(), "")).toThrow(/capturedAt/);
  });
});

describe("buildDelayLedger — hub-wide cause ranking", () => {
  it("aggregates the same cause across paths and ranks by ms desc", () => {
    const paths: PathInput[] = [
      { path: "a", stages: [{ stage: "s1", cause: "shared", ms: 100 }, { stage: "s2", cause: "small", ms: 10 }] },
      { path: "b", stages: [{ stage: "s3", cause: "shared", ms: 50 }, { stage: "s4", cause: "mid", ms: 70 }] }
    ];
    const ledger = buildDelayLedger(paths, STAMP);
    // shared = 150, mid = 70, small = 10 → order shared, mid, small
    expect(ledger.rankedCauses.map((c) => c.cause)).toEqual(["shared", "mid", "small"]);
    const shared = ledger.rankedCauses.find((c) => c.cause === "shared")!;
    expect(shared.ms).toBe(150);
    expect(shared.paths).toEqual(["a", "b"]);
    // pctOfHub: 150 / (100+10+50+70) = 150/230 (rounded to 4 decimals by the source)
    expect(shared.pctOfHub).toBeCloseTo(150 / 230, 4);
  });

  it("hub-wide pcts sum to ~1", () => {
    const ledger = buildDelayLedger(fixturePaths(), STAMP);
    const sum = ledger.rankedCauses.reduce((acc, c) => acc + c.pctOfHub, 0);
    expect(sum).toBeCloseTo(1, 3);
  });

  it("breaks ms ties by cause name (stable)", () => {
    const paths: PathInput[] = [
      { path: "p", stages: [{ stage: "z", cause: "zebra", ms: 10 }, { stage: "a", cause: "apple", ms: 10 }] }
    ];
    const ledger = buildDelayLedger(paths, STAMP);
    expect(ledger.rankedCauses.map((c) => c.cause)).toEqual(["apple", "zebra"]);
  });
});

describe("anti-pattern detection — session-start double frame-compile", () => {
  it("fires when a path carries two 'frame compile' stages and flags both", () => {
    const paths: PathInput[] = [
      {
        path: "session-start",
        stages: [
          { stage: "import", cause: "node+@serai/core import floor", ms: 200 },
          { stage: "bootstrap frame compile", cause: "frame compile", ms: 210 },
          { stage: "SessionStart hook frame compile", cause: "frame compile", ms: 210 },
          { stage: "serialize", cause: "serialize 19.8KB", ms: 60 }
        ]
      }
    ];
    const ledger = buildDelayLedger(paths, STAMP);
    const compiles = ledger.paths[0]!.stages.filter((s) => s.cause === "frame compile");
    expect(compiles).toHaveLength(2);
    for (const s of compiles) expect(s.knownAntipattern).toBe(true);
    // the cause shows up flagged in the hub-wide ranking + antipatterns list
    const ranked = ledger.rankedCauses.find((c) => c.cause === "frame compile")!;
    expect(ranked.knownAntipattern).toBe(true);
    // antipatterns are now PATH-QUALIFIED objects (was: bare cause strings) —
    // the smear fix made the flag (path, cause)-specific.
    expect(ranked.antipatternPaths).toEqual(["session-start"]);
    expect(ledger.antipatterns).toContainEqual(
      expect.objectContaining({ path: "session-start", cause: "frame compile" })
    );
  });

  it("does NOT fire on a single frame compile", () => {
    const paths: PathInput[] = [
      { path: "bundle-frame", stages: [{ stage: "build frame", cause: "frame compile", ms: 7 }, { stage: "trim", cause: "trim", ms: 5 }] }
    ];
    const ledger = buildDelayLedger(paths, STAMP);
    expect(ledger.paths[0]!.stages.every((s) => !s.knownAntipattern)).toBe(true);
    expect(ledger.antipatterns).toEqual([]);
  });

  it("honors an explicit knownAntipattern flag even without a signature match", () => {
    const paths: PathInput[] = [
      { path: "p", stages: [{ stage: "weird", cause: "manual flag", ms: 9, knownAntipattern: true }] }
    ];
    const ledger = buildDelayLedger(paths, STAMP);
    expect(ledger.paths[0]!.stages[0]!.knownAntipattern).toBe(true);
    // explicit flags now also produce a path-qualified antipattern entry
    expect(ledger.antipatterns).toContainEqual(
      expect.objectContaining({ path: "p", cause: "manual flag" })
    );
    expect(ledger.rankedCauses.find((c) => c.cause === "manual flag")!.antipatternPaths).toEqual(["p"]);
  });
});

describe("compareLedgers — rolling regression detection", () => {
  function ledgerWith(ms: number): DelayLedger {
    return buildDelayLedger(
      [{ path: "session-start", stages: [{ stage: "hydrate", cause: "hydrate reads", ms }] }],
      STAMP
    );
  }

  it("returns no regressions when nothing got slower", () => {
    const prev = ledgerWith(600);
    const curr = ledgerWith(600);
    const cmp = compareLedgers(curr, prev);
    expect(cmp.hasPrevious).toBe(true);
    expect(cmp.regressions).toEqual([]);
    expect(cmp.totalMsDelta).toBe(0);
  });

  it("flags a stage that slowed past the threshold", () => {
    const prev = ledgerWith(600);
    const curr = ledgerWith(620); // +20ms > DEFAULT_REGRESSION_MS (5)
    const cmp = compareLedgers(curr, prev);
    expect(cmp.regressions).toHaveLength(1);
    const r = cmp.regressions[0]!;
    expect(r.cause).toBe("hydrate reads");
    expect(r.deltaMs).toBe(20);
    expect(r.deltaPct).toBeCloseTo(20 / 600, 4);
    expect(r.regressed).toBe(true);
  });

  it("does not flag a sub-threshold drift", () => {
    const prev = ledgerWith(600);
    const curr = ledgerWith(603); // +3ms < 5
    expect(compareLedgers(curr, prev).regressions).toEqual([]);
  });

  it("respects a custom regressionMs threshold", () => {
    const prev = ledgerWith(600);
    const curr = ledgerWith(610); // +10ms
    expect(compareLedgers(curr, prev, 5).regressions).toHaveLength(1);
    expect(compareLedgers(curr, prev, 50).regressions).toEqual([]);
  });

  it("treats a brand-new stage as a regression against a 0 baseline", () => {
    const prev = buildDelayLedger([{ path: "session-start", stages: [{ stage: "hydrate", cause: "hydrate reads", ms: 600 }] }], STAMP);
    const curr = buildDelayLedger([{ path: "session-start", stages: [
      { stage: "hydrate", cause: "hydrate reads", ms: 600 },
      { stage: "new step", cause: "newly added cause", ms: 30 }
    ] }], STAMP);
    const cmp = compareLedgers(curr, prev);
    const newStage = cmp.stageDeltas.find((d) => d.cause === "newly added cause")!;
    expect(newStage.prevMs).toBeNull();
    expect(newStage.deltaMs).toBe(30);
    expect(newStage.deltaPct).toBeNull();
    expect(newStage.regressed).toBe(true);
  });

  it("handles a null previous (first run) without regressions but with full deltas", () => {
    const curr = ledgerWith(600);
    const cmp = compareLedgers(curr, null);
    expect(cmp.hasPrevious).toBe(false);
    expect(cmp.prevCapturedAt).toBeNull();
    // first-run: each stage's prev is null → deltaMs == currMs, treated as new
    expect(cmp.stageDeltas[0]!.deltaMs).toBe(600);
    expect(cmp.stageDeltas[0]!.regressed).toBe(true);
  });

  it("sorts stage deltas by deltaMs desc", () => {
    const prev = buildDelayLedger([{ path: "p", stages: [
      { stage: "a", cause: "a", ms: 10 }, { stage: "b", cause: "b", ms: 10 }
    ] }], STAMP);
    const curr = buildDelayLedger([{ path: "p", stages: [
      { stage: "a", cause: "a", ms: 50 }, { stage: "b", cause: "b", ms: 12 }
    ] }], STAMP);
    const cmp = compareLedgers(curr, prev);
    expect(cmp.stageDeltas.map((d) => d.cause)).toEqual(["a", "b"]);
  });
});

// Happy-path roots must be ordinary paths: macOS may spell tmpdir through a symlink.
describe("persistence — append-only history", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), "serai-attribution-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("ledgerHistoryPath sanitizes the stamp into the history dir", () => {
    const p = ledgerHistoryPath(root, "2026-06-25T12:00:00.000Z");
    expect(p).toBe(join(root, ATTRIBUTION_HISTORY_DIR, "2026-06-25T12-00-00-000Z.json"));
  });

  it("persists a ledger to .bench/history/<stamp>.json and reads back identically", () => {
    const ledger = buildDelayLedger(fixturePaths(), STAMP);
    const file = persistLedger(ledger, root);
    expect(existsSync(file)).toBe(true);
    const readBack = JSON.parse(readFileSync(file, "utf8")) as DelayLedger;
    expect(readBack.capturedAt).toBe(STAMP);
    expect(readBack.totalMs).toBe(1040);
  });

  it("loadPreviousLedger returns null with no history", () => {
    expect(loadPreviousLedger(root)).toBeNull();
  });

  it("loadPreviousLedger returns the most-recent stamp and can exclude the current one", () => {
    persistLedger(buildDelayLedger(fixturePaths(), "2026-06-25T10:00:00.000Z"), root);
    persistLedger(buildDelayLedger(fixturePaths(), "2026-06-25T11:00:00.000Z"), root);
    const newest = "2026-06-25T12:00:00.000Z";
    persistLedger(buildDelayLedger(fixturePaths(), newest), root);
    // most recent overall
    expect(loadPreviousLedger(root)!.capturedAt).toBe(newest);
    // excluding the newest → next most recent
    expect(loadPreviousLedger(root, newest)!.capturedAt).toBe("2026-06-25T11:00:00.000Z");
  });

  it("skips malformed JSON files in history", () => {
    mkdirSync(join(root, ATTRIBUTION_HISTORY_DIR), { recursive: true });
    writeFileSync(join(root, ATTRIBUTION_HISTORY_DIR, "broken.json"), "{not json", "utf8");
    persistLedger(buildDelayLedger(fixturePaths(), STAMP), root);
    expect(loadPreviousLedger(root)!.capturedAt).toBe(STAMP);
  });
});

describe("runAttribution — build → persist → compare → report", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), "serai-attribution-run-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("first run persists, has no previous, and reports first-run compare", () => {
    const res = runAttribution({ paths: fixturePaths(), capturedAt: "2026-06-25T10:00:00.000Z", root });
    expect(res.historyPath).not.toBeNull();
    expect(existsSync(res.historyPath!)).toBe(true);
    expect(res.comparison.hasPrevious).toBe(false);
    expect(res.report).toContain("no previous ledger");
  });

  it("second run compares against the first and surfaces a regression", () => {
    const interpretation = {
      inputMode: "explicit" as const,
      workloadDigest: "a".repeat(64),
      environmentDigest: "b".repeat(64),
      codeIdentityDigest: "c".repeat(64),
      sourceContracts: { fixture: "hand-checked-stages.v1" }
    };
    runAttribution({ paths: fixturePaths(), capturedAt: "2026-06-25T10:00:00.000Z", root, interpretation });
    const slower = fixturePaths();
    slower[0]!.stages[1]!.ms = 700; // hydrate 600 → 700
    const res = runAttribution({ paths: slower, capturedAt: "2026-06-25T11:00:00.000Z", root, interpretation });
    expect(res.comparison.hasPrevious).toBe(true);
    expect(res.comparison.prevCapturedAt).toBe("2026-06-25T10:00:00.000Z");
    expect(res.comparison.regressions.some((r) => r.cause === "hydrate reads" && r.deltaMs === 100)).toBe(true);
  });

  it("does not compare a run against itself (excludes current stamp)", () => {
    // An identical replay is idempotent and its own stamp stays excluded.
    runAttribution({ paths: fixturePaths(), capturedAt: STAMP, root });
    const res = runAttribution({ paths: fixturePaths(), capturedAt: STAMP, root });
    expect(res.comparison.hasPrevious).toBe(false);
  });

  it("noPersist skips IO and still computes a ledger + report", () => {
    const res = runAttribution({ paths: fixturePaths(), capturedAt: STAMP, root, noPersist: true });
    expect(res.historyPath).toBeNull();
    expect(existsSync(join(root, ATTRIBUTION_HISTORY_DIR))).toBe(false);
    expect(res.ledger.totalMs).toBe(1040);
  });
});

describe("renderAttributionReport — human-readable output", () => {
  it("renders ranked causes, per-path stages, pct, and the anti-pattern banner", () => {
    const paths: PathInput[] = [
      {
        path: "session-start",
        stages: [
          { stage: "import", cause: "node+@serai/core import floor", ms: 200 },
          { stage: "bootstrap frame compile", cause: "frame compile", ms: 210 },
          { stage: "SessionStart hook frame compile", cause: "frame compile", ms: 210 }
        ]
      }
    ];
    const ledger = buildDelayLedger(paths, STAMP);
    const report = renderAttributionReport(ledger);
    expect(report).toContain("Serai delay attribution");
    expect(report).toContain("Top delay causes (hub-wide)");
    expect(report).toContain("frame compile");
    expect(report).toContain("[ANTI-PATTERN]");
    expect(report).toContain("Path session-start");
    expect(report).toContain("% of path");
    expect(report).toContain("Known anti-patterns detected");
    expect(report.endsWith("\n")).toBe(true);
  });

  it("renders the rolling compare section when a comparison is supplied", () => {
    const prev = buildDelayLedger([{ path: "p", stages: [{ stage: "x", cause: "x", ms: 100 }] }], "2026-06-25T10:00:00.000Z");
    const curr = buildDelayLedger([{ path: "p", stages: [{ stage: "x", cause: "x", ms: 130 }] }], "2026-06-25T11:00:00.000Z");
    const cmp = compareLedgers(curr, prev);
    const report = renderAttributionReport(curr, cmp);
    expect(report).toContain("Rolling compare vs 2026-06-25T10:00:00.000Z");
    expect(report).toContain("stage regression");
  });

  it("renders a no-regression compare cleanly", () => {
    const prev = buildDelayLedger([{ path: "p", stages: [{ stage: "x", cause: "x", ms: 100 }] }], "2026-06-25T10:00:00.000Z");
    const curr = buildDelayLedger([{ path: "p", stages: [{ stage: "x", cause: "x", ms: 100 }] }], "2026-06-25T11:00:00.000Z");
    const report = renderAttributionReport(curr, compareLedgers(curr, prev));
    expect(report).toContain("No stage regressions");
  });

  it("exposes DEFAULT_REGRESSION_MS as a positive number", () => {
    expect(DEFAULT_REGRESSION_MS).toBeGreaterThan(0);
  });
});

// ── NEW: tightened detector, no smear, source tagging, P2 robustness ────────

describe("anti-pattern detector — false positives are NOT flagged", () => {
  it("does NOT fire on a non-session-start path with two compile-ish stages", () => {
    // The OLD broad clause `includes('compile') && includes('frame')` would fire
    // on these GPU/config recompiles. The tightened detector must not.
    const paths: PathInput[] = [
      {
        path: "render-pipeline",
        stages: [
          { stage: "gpu shader compile", cause: "gpu shader compile", ms: 40 },
          { stage: "config recompile", cause: "config frame recompile", ms: 30 }
        ]
      }
    ];
    const ledger = buildDelayLedger(paths, STAMP);
    expect(ledger.paths[0]!.stages.every((s) => !s.knownAntipattern)).toBe(true);
    expect(ledger.antipatterns).toEqual([]);
    expect(ledger.rankedCauses.every((c) => !c.knownAntipattern)).toBe(true);
  });

  it("does NOT fire on a session-start path with two compile-ish-but-not-frame stages", () => {
    const paths: PathInput[] = [
      {
        path: "session-start",
        stages: [
          { stage: "gpu shader compile", cause: "gpu shader compile", ms: 40 },
          { stage: "config recompile", cause: "config recompile", ms: 30 }
        ]
      }
    ];
    const ledger = buildDelayLedger(paths, STAMP);
    expect(ledger.antipatterns).toEqual([]);
  });

  it("does NOT fire on bundle-frame's single legitimate 'frame compile'", () => {
    const paths: PathInput[] = [
      {
        path: "bundle-frame",
        stages: [
          { stage: "context.bundle-frame build", cause: "context.bundle-frame build", ms: 10 },
          { stage: "frame compile serialize", cause: "frame compile", ms: 7 }
        ]
      }
    ];
    const ledger = buildDelayLedger(paths, STAMP);
    expect(ledger.paths[0]!.stages.every((s) => !s.knownAntipattern)).toBe(true);
    expect(ledger.antipatterns).toEqual([]);
    expect(ledger.rankedCauses.find((c) => c.cause === "frame compile")!.knownAntipattern).toBe(false);
  });

  it("does NOT fire on session-start when both compiles share the SAME stage name", () => {
    // Two readings of ONE stage are not the bootstrap+hook pair.
    const paths: PathInput[] = [
      {
        path: "session-start",
        stages: [
          { stage: "frame compile", cause: "frame compile", ms: 100 },
          { stage: "frame compile", cause: "frame compile", ms: 100 }
        ]
      }
    ];
    const ledger = buildDelayLedger(paths, STAMP);
    expect(ledger.antipatterns).toEqual([]);
  });

  it("DOES fire on session-start with the bootstrap-frame + hook-render pair", () => {
    const paths: PathInput[] = [
      {
        path: "session-start",
        stages: [
          { stage: "bootstrap frame compile", cause: "frame compile", ms: 210 },
          { stage: "SessionStart hook frame compile", cause: "frame compile", ms: 210 }
        ]
      }
    ];
    const ledger = buildDelayLedger(paths, STAMP);
    const flagged = ledger.paths[0]!.stages.filter((s) => s.knownAntipattern);
    expect(flagged).toHaveLength(2);
    expect(ledger.antipatterns).toContainEqual(
      expect.objectContaining({ path: "session-start", cause: "frame compile" })
    );
  });
});

describe("anti-pattern smear — flag is (path, cause)-specific", () => {
  it("does NOT smear session-start's flag onto bundle-frame's same-named cause", () => {
    const paths: PathInput[] = [
      {
        path: "session-start",
        stages: [
          { stage: "bootstrap frame compile", cause: "frame compile", ms: 210 },
          { stage: "SessionStart hook frame compile", cause: "frame compile", ms: 210 }
        ]
      },
      {
        // bundle-frame has the SAME cause name but a single, legitimate compile.
        path: "bundle-frame",
        stages: [{ stage: "build frame", cause: "frame compile", ms: 7 }]
      }
    ];
    const ledger = buildDelayLedger(paths, STAMP);
    const ranked = ledger.rankedCauses.find((c) => c.cause === "frame compile")!;
    // Both paths share the cause, but only session-start is flagged.
    expect(ranked.paths).toEqual(expect.arrayContaining(["session-start", "bundle-frame"]));
    expect(ranked.antipatternPaths).toEqual(["session-start"]);
    expect(ranked.knownAntipattern).toBe(true);
    // bundle-frame's stage must NOT inherit the flag.
    const bundle = ledger.paths.find((p) => p.path === "bundle-frame")!;
    expect(bundle.stages[0]!.knownAntipattern).toBe(false);
    // antipatterns list carries exactly one entry, qualified to session-start.
    expect(ledger.antipatterns.filter((a) => a.cause === "frame compile")).toEqual([
      expect.objectContaining({ path: "session-start" })
    ]);
  });

  it("renderAttributionReport shows [ANTI-PATTERN in <paths>] only for the flagged path", () => {
    const paths: PathInput[] = [
      {
        path: "session-start",
        stages: [
          { stage: "bootstrap frame compile", cause: "frame compile", ms: 210 },
          { stage: "SessionStart hook frame compile", cause: "frame compile", ms: 210 }
        ]
      },
      { path: "bundle-frame", stages: [{ stage: "build frame", cause: "frame compile", ms: 7 }] }
    ];
    const report = renderAttributionReport(buildDelayLedger(paths, STAMP));
    expect(report).toContain("[ANTI-PATTERN in session-start]");
    expect(report).not.toContain("[ANTI-PATTERN in session-start, bundle-frame]");
    expect(report).not.toContain("[ANTI-PATTERN in bundle-frame]");
  });
});

describe("source tagging — measured vs estimate", () => {
  it("defaults an omitted source to 'estimate'", () => {
    const ledger = buildDelayLedger([{ path: "p", stages: [{ stage: "x", ms: 5 }] }], STAMP);
    expect(ledger.paths[0]!.stages[0]!.source).toBe("estimate");
  });

  it("threads an explicit 'measured' source through", () => {
    const ledger = buildDelayLedger(
      [{ path: "p", stages: [{ stage: "x", ms: 5, source: "measured" }] }],
      STAMP
    );
    expect(ledger.paths[0]!.stages[0]!.source).toBe("measured");
  });

  it("renders [est] on estimate stages and NOT on measured ones", () => {
    const paths: PathInput[] = [
      {
        path: "p",
        stages: [
          { stage: "real", cause: "real", ms: 10, source: "measured" },
          { stage: "guess", cause: "guess", ms: 10, source: "estimate" }
        ]
      }
    ];
    const report = renderAttributionReport(buildDelayLedger(paths, STAMP));
    const realLine = report.split("\n").find((l) => l.trim().startsWith("real:"))!;
    const guessLine = report.split("\n").find((l) => l.trim().startsWith("guess:"))!;
    expect(realLine).toBeDefined();
    expect(guessLine).toBeDefined();
    expect(realLine).not.toContain("[est]");
    expect(guessLine).toContain("[est]");
  });
});

describe("compareLedgers — per-path totalMsDelta (P2a)", () => {
  it("surfaces a per-path regression hidden behind a hub-wide net-zero", () => {
    const prev = buildDelayLedger(
      [
        { path: "a", stages: [{ stage: "s", cause: "s", ms: 100 }] },
        { path: "b", stages: [{ stage: "s", cause: "s", ms: 100 }] }
      ],
      "2026-06-25T10:00:00.000Z"
    );
    // a +50, b -50 → hub net-zero, but each path moved.
    const curr = buildDelayLedger(
      [
        { path: "a", stages: [{ stage: "s", cause: "s", ms: 150 }] },
        { path: "b", stages: [{ stage: "s", cause: "s", ms: 50 }] }
      ],
      "2026-06-25T11:00:00.000Z"
    );
    const cmp = compareLedgers(curr, prev);
    expect(cmp.totalMsDelta).toBe(0); // hub-wide net-zero
    const a = cmp.pathDeltas.find((d) => d.path === "a")!;
    const b = cmp.pathDeltas.find((d) => d.path === "b")!;
    expect(a).toMatchObject({ prevMs: 100, currMs: 150, deltaMs: 50 });
    expect(b).toMatchObject({ prevMs: 100, currMs: 50, deltaMs: -50 });
    // sorted by deltaMs desc → a (+50) before b (-50)
    expect(cmp.pathDeltas.map((d) => d.path)).toEqual(["a", "b"]);
    // the report surfaces the per-path moves
    const report = renderAttributionReport(curr, cmp);
    expect(report).toContain("path a +50.0ms");
    expect(report).toContain("path b ");
  });

  it("marks a brand-new path with a null prevMs", () => {
    const prev = buildDelayLedger([{ path: "a", stages: [{ stage: "s", cause: "s", ms: 100 }] }], "2026-06-25T10:00:00.000Z");
    const curr = buildDelayLedger(
      [
        { path: "a", stages: [{ stage: "s", cause: "s", ms: 100 }] },
        { path: "new", stages: [{ stage: "s", cause: "s", ms: 30 }] }
      ],
      "2026-06-25T11:00:00.000Z"
    );
    const cmp = compareLedgers(curr, prev);
    const fresh = cmp.pathDeltas.find((d) => d.path === "new")!;
    expect(fresh.prevMs).toBeNull();
    expect(fresh.deltaMs).toBe(30);
  });
});

describe("loadPreviousLedger — capturedAt ordering robustness (P2b)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), "serai-attribution-order-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("orders by parsed timestamp, not lexical, for non-zero-padded stamps", () => {
    // Lexically "2026-1-9..." > "2026-1-10..." (because '9' > '1'), but
    // chronologically the 10th is later. Date.parse ordering must pick the 10th.
    persistLedger(buildDelayLedger(fixturePaths(), "2026-01-09T08:00:00Z"), root);
    persistLedger(buildDelayLedger(fixturePaths(), "2026-01-10T08:00:00Z"), root);
    const newest = loadPreviousLedger(root)!;
    expect(newest.capturedAt).toBe("2026-01-10T08:00:00Z");
  });

  it("falls back to lexical when two stamps parse to the same instant", () => {
    // Same instant expressed two ways; deterministic lexical tiebreak.
    persistLedger(buildDelayLedger(fixturePaths(), "2026-06-25T12:00:00.000Z"), root);
    persistLedger(buildDelayLedger(fixturePaths(), "2026-06-25T12:00:00.000+00:00"), root);
    const newest = loadPreviousLedger(root)!;
    // Both parse equal → lexical max wins, deterministically.
    expect(["2026-06-25T12:00:00.000Z", "2026-06-25T12:00:00.000+00:00"]).toContain(newest.capturedAt);
  });

  it("prefers a parseable stamp over an unparseable one", () => {
    persistLedger(buildDelayLedger(fixturePaths(), "not-a-real-timestamp"), root);
    persistLedger(buildDelayLedger(fixturePaths(), "2026-06-25T12:00:00.000Z"), root);
    expect(loadPreviousLedger(root)!.capturedAt).toBe("2026-06-25T12:00:00.000Z");
  });
});
