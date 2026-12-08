import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadCorpusDir } from "../src/corpus.js";
import { PUBLIC_CORPUS_DIGEST_NOTE } from "../src/known-gap.js";
import {
  inCodeRepinCandidates,
  main,
  parseRepinArgs,
  REPIN_CORPUS_DIRS,
  repinKnownGaps,
  rewritePinText,
  type RepinOptions
} from "../src/repin-cli.js";
import { runScenario } from "../src/runner.js";
import { recordScenarioSource, scenarioSourceFile } from "../src/scenario-source.js";
import type { BenchScenario } from "../src/types.js";

// HUBREV-P2-F3: re-pinning a known gap was a manual edit. The repin script measures the gap and
// rewrites its JSON pin, but only when told to (--write), only the two pin lines, and never a pin
// that lives in code or a gap that has closed.

const corpusFile = (path: string) => fileURLToPath(new URL(`../corpus/${path}`, import.meta.url));
const ENTITY_ANCHOR = corpusFile("contrast/rank-entity-anchor-named-system.json"); // pinned 0.8884, 0 violations
const MUTUAL_SUPERSESSION = corpusFile("public/authority-mutual-supersession-no-current-side.json"); // pinned 1, 2 violations
const GENERATED = corpusFile("generated/generated-conflicting-authority-17.json"); // pin lives in the generator template

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function corpusDir(...segments: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "bench-repin-"));
  tempDirs.push(root);
  const dir = join(root, ...segments);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Copy a checked-in corpus file into `dir`, applying exact text edits so the formatting is kept. */
function copyWithEdits(source: string, dir: string, name: string, edits: Array<[string, string]> = []): string {
  let text = readFileSync(source, "utf8");
  for (const [from, to] of edits) {
    expect(text, `fixture edit ${from}`).toContain(from);
    text = text.replace(from, to);
  }
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, sinks: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) } };
}

/** Options that only see `dir` (no checked-in corpora, no in-code scenarios). */
function only(dir: string, options: RepinOptions, sinks: Pick<RepinOptions, "out" | "err">): RepinOptions {
  return { corpusDirs: [dir], inCode: () => [], ...sinks, ...options };
}

function changedLines(before: string, after: string): Array<[string | undefined, string | undefined]> {
  const a = before.split("\n");
  const b = after.split("\n");
  const changes: Array<[string | undefined, string | undefined]> = [];
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) if (a[index] !== b[index]) changes.push([a[index], b[index]]);
  return changes;
}

const HEAVY = 120_000;

describe("parseRepinArgs", () => {
  it.each([
    [["--scenario", "rank-x"], { scenarioId: "rank-x", allBreaches: undefined, write: false }],
    [["--", "--scenario", "rank-x", "--dry-run"], { scenarioId: "rank-x", allBreaches: undefined, write: false }],
    [["--all-breaches", "--write"], { scenarioId: undefined, allBreaches: true, write: true }]
  ] as const)("parses %j", (args, expected) => {
    expect(parseRepinArgs(args)).toEqual(expected);
  });

  it.each([
    ["no selector", [], /^Choose exactly one of --scenario <id> and --all-breaches\. Usage: /],
    ["both selectors", ["--scenario", "a", "--all-breaches"], /^Choose exactly one of --scenario <id> and --all-breaches\. /],
    ["--scenario without an id", ["--scenario"], /^--scenario needs a scenario id\. /],
    ["--scenario followed by a flag", ["--scenario", "--write"], /^--scenario needs a scenario id\. /],
    ["--scenario twice", ["--scenario", "a", "--scenario", "b"], /^--scenario was given twice\. /],
    ["--write with --dry-run", ["--all-breaches", "--write", "--dry-run"], /^--write and --dry-run contradict each other\. /],
    ["an unknown flag", ["--all-breaches", "--force"], /^Unknown argument: --force\. /]
  ] as const)("refuses %s", (_label, args, message) => {
    expect(() => parseRepinArgs(args)).toThrow(message);
  });
});

describe("rewritePinText", () => {
  const text = readFileSync(ENTITY_ANCHOR, "utf8");

  it("changes only the pin lines and keeps every other byte", () => {
    const result = rewritePinText(text, { expectedComposite: 0.75, expectedViolationCount: 3 });
    if (!("text" in result)) throw new Error(result.error);
    expect(changedLines(text, result.text)).toEqual([
      ['  "expectedComposite": 0.8884,', '  "expectedComposite": 0.75,'],
      ['  "expectedViolationCount": 0,', '  "expectedViolationCount": 3,']
    ]);
  });

  it("keeps a CRLF corpus CRLF when it has to insert the violation pin", () => {
    // The corpus files are byte-pinned, and JSON.parse cannot see a mixed-ending file,
    // so the rewrite's own guard passes either way. Only the bytes can tell.
    const lines = [
      "{",
      '  "scenarioId": "probe",',
      '  "expectedComposite": 0.8884',
      "}"
    ];
    const crlf = lines.join("\r\n");
    const result = rewritePinText(crlf, { expectedComposite: 0.75, expectedViolationCount: 3 });
    if (!("text" in result)) throw new Error(result.error);
    expect(result.text).not.toMatch(/(?<!\r)\n/);
    expect(result.text).toBe(
      [
        "{",
        '  "scenarioId": "probe",',
        '  "expectedComposite": 0.75,',
        '  "expectedViolationCount": 3',
        "}"
      ].join("\r\n")
    );
  });

  describe("line ending of an inserted violation pin", () => {
    const before = ["{", '  "scenarioId": "probe",', '  "expectedComposite": 0.8884,', '  "weights": {}', "}", ""];
    const after = ["{", '  "scenarioId": "probe",', '  "expectedComposite": 0.75,', '  "expectedViolationCount": 3,', '  "weights": {}', "}", ""];
    const next = { expectedComposite: 0.75, expectedViolationCount: 3 };

    it.each([
      ["an LF file", "\n"],
      ["a CRLF file", "\r\n"]
    ])("keeps %s uniform, byte for byte", (_label, eol) => {
      expect(rewritePinText(before.join(eol), next)).toEqual({ text: after.join(eol) });
    });

    it("writes an LF file exactly as the hardcoded terminator did", () => {
      const result = rewritePinText(before.join("\n"), next);
      if (!("text" in result)) throw new Error(result.error);
      expect(result.text).toBe('{\n  "scenarioId": "probe",\n  "expectedComposite": 0.75,\n  "expectedViolationCount": 3,\n  "weights": {}\n}\n');
      expect(result.text).not.toContain("\r");
    });

    it.each([
      ["LF everywhere but a CRLF composite line", ["\n", "\n", "\r\n", "\n", "\n"], "\r\n"],
      ["CRLF everywhere but an LF composite line", ["\r\n", "\r\n", "\n", "\r\n", "\r\n"], "\n"]
    ])("in a mixed file (%s) follows the line it splits and changes no other terminator", (_label, eols, inserted) => {
      const join = (lines: readonly string[], ends: readonly string[]) => lines.map((line, index) => line + (ends[index] ?? "")).join("");
      const result = rewritePinText(join(before, eols), next);
      expect(result).toEqual({ text: join(after, [...eols.slice(0, 2), inserted, ...eols.slice(2)]) });
    });

    it("adds no terminator when the pins are only substituted", () => {
      const withPin = [...before.slice(0, 3), '  "expectedViolationCount": 1,', ...before.slice(3)];
      for (const eol of ["\n", "\r\n"]) {
        expect(rewritePinText(withPin.join(eol), next)).toEqual({ text: after.join(eol) });
        expect(rewritePinText(before.join(eol), { expectedComposite: 0.75, expectedViolationCount: 0 }))
          .toEqual({ text: before.join(eol).replace("0.8884", "0.75") });
      }
    });
  });

  it("refuses a file whose pin is not on a top-level line of its own", () => {
    const minified = JSON.stringify(JSON.parse(text));
    expect(rewritePinText(minified, { expectedComposite: 0.75, expectedViolationCount: 0 })).toEqual({
      error: "expectedComposite is not on one top-level line of its own"
    });
  });

  it("refuses a violation pin it cannot find as a line", () => {
    const inline = text.replace('  "expectedViolationCount": 0,\n', "").replace('"minScore": 1', '"minScore": 1, "expectedViolationCount": 0');
    expect(JSON.parse(inline).expectedViolationCount).toBe(0);
    expect(rewritePinText(inline, { expectedComposite: 0.75, expectedViolationCount: 1 })).toEqual({
      error: "expectedViolationCount is not on one top-level line of its own"
    });
  });
});

describe("repinKnownGaps on a corpus JSON pin", () => {
  it("prints the old and new pin and writes nothing without --write", async () => {
    const dir = corpusDir("corpus");
    const path = copyWithEdits(ENTITY_ANCHOR, dir, "stale.json", [['"expectedComposite": 0.8884', '"expectedComposite": 0.5']]);
    const before = readFileSync(path, "utf8");
    const { out, err, sinks } = capture();

    const report = await repinKnownGaps(only(dir, { scenarioId: "rank-entity-anchor-named-system" }, sinks));

    expect(report.exitCode).toBe(0);
    expect(report.entries).toEqual([expect.objectContaining({ action: "would-repin", verdict: "KNOWN_GAP_IMPROVED", source: path })]);
    expect(out).toEqual([
      `rank-entity-anchor-named-system: would repin (KNOWN_GAP_IMPROVED): expectedComposite 0.5, expectedViolationCount 0 -> expectedComposite 0.8884, expectedViolationCount 0 in ${path} (dry run; pass --write to rewrite it)`
    ]);
    expect(err).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(before);
  }, HEAVY);

  it("with --write rewrites only the pin line, and the file then reloads as the expected shortfall", async () => {
    const dir = corpusDir("corpus");
    const path = copyWithEdits(ENTITY_ANCHOR, dir, "stale.json", [['"expectedComposite": 0.8884', '"expectedComposite": 0.5']]);
    const before = readFileSync(path, "utf8");
    const { out, sinks } = capture();

    const report = await repinKnownGaps(only(dir, { scenarioId: "rank-entity-anchor-named-system", write: true }, sinks));

    expect(report.exitCode).toBe(0);
    expect(report.entries.map((entry) => entry.action)).toEqual(["repinned"]);
    expect(out[0]).toBe(`rank-entity-anchor-named-system: repinned (KNOWN_GAP_IMPROVED): expectedComposite 0.5, expectedViolationCount 0 -> expectedComposite 0.8884, expectedViolationCount 0 in ${path}`);
    const after = readFileSync(path, "utf8");
    expect(changedLines(before, after)).toEqual([['  "expectedComposite": 0.5,', '  "expectedComposite": 0.8884,']]);
    expect(after).toBe(readFileSync(ENTITY_ANCHOR, "utf8"));
    expect(runScenario(loadCorpusDir(dir)[0]!).verdict).toBe("EXPECTED_SHORTFALL");
  }, HEAVY);

  it("adds a violation pin the file did not carry, right after the composite", async () => {
    const dir = corpusDir("corpus");
    const path = copyWithEdits(MUTUAL_SUPERSESSION, dir, "regressed.json", [
      ['"expectedComposite": 1,', '"expectedComposite": 0.5,'],
      ['  "expectedViolationCount": 2,\n', ""]
    ]);
    const before = readFileSync(path, "utf8");
    const { out, sinks } = capture();

    const report = await repinKnownGaps(only(dir, { scenarioId: "authority-mutual-supersession-no-current-side", write: true }, sinks));

    expect(report.entries).toEqual([expect.objectContaining({ action: "repinned", verdict: "KNOWN_GAP_REGRESSED" })]);
    expect(out[0]).toContain("expectedComposite 0.5, expectedViolationCount 0 -> expectedComposite 1, expectedViolationCount 2");
    const after = readFileSync(path, "utf8");
    expect(after).toBe(readFileSync(MUTUAL_SUPERSESSION, "utf8"));
    expect(after.split("\n").length).toBe(before.split("\n").length + 1);
    expect(runScenario(loadCorpusDir(dir)[0]!).verdict).toBe("EXPECTED_SHORTFALL");
  }, HEAVY);

  it("leaves a pin that still holds alone, even with --write", async () => {
    const dir = corpusDir("corpus");
    const path = copyWithEdits(ENTITY_ANCHOR, dir, "holds.json");
    const before = readFileSync(path, "utf8");
    const { out, sinks } = capture();

    const report = await repinKnownGaps(only(dir, { scenarioId: "rank-entity-anchor-named-system", write: true }, sinks));

    expect(report).toEqual({ exitCode: 0, entries: [expect.objectContaining({ action: "unchanged", verdict: "EXPECTED_SHORTFALL" })] });
    expect(out).toEqual([`rank-entity-anchor-named-system: unchanged (measured composite 0.8884, 0 violation(s)): the pin in ${path} holds`]);
    expect(readFileSync(path, "utf8")).toBe(before);
  }, HEAVY);

  it("refuses to re-pin a gap that closed: it must be dropped, not moved", async () => {
    const dir = corpusDir("corpus");
    const path = copyWithEdits(ENTITY_ANCHOR, dir, "closed.json", [
      ['"expectedComposite": 0.8884', '"expectedComposite": 0.5'],
      ['"minScore": 1', '"minScore": 0.8']
    ]);
    const before = readFileSync(path, "utf8");
    const { out, err, sinks } = capture();

    const report = await repinKnownGaps(only(dir, { scenarioId: "rank-entity-anchor-named-system", write: true }, sinks));

    expect(report.exitCode).toBe(1);
    expect(report.entries).toEqual([expect.objectContaining({ action: "refused", verdict: "KNOWN_GAP_UNEXPECTED_PASS" })]);
    expect(out).toEqual([]);
    expect(err).toEqual([
      `rank-entity-anchor-named-system: refused (KNOWN_GAP_UNEXPECTED_PASS, measured composite 0.8884, 0 violation(s)): the gap closed; drop knownGap and its pins in ${path} by hand so it gates`
    ]);
    expect(readFileSync(path, "utf8")).toBe(before);
  }, HEAVY);

  it("refuses a JSON scenario whose pin lives in the generator, naming where to edit", async () => {
    const dir = corpusDir("corpus");
    const path = copyWithEdits(GENERATED, dir, "generated.json");
    const before = readFileSync(path, "utf8");
    const { err, sinks } = capture();

    const report = await repinKnownGaps(only(dir, { scenarioId: "generated-conflicting-authority-17", write: true }, sinks));

    expect(report.exitCode).toBe(1);
    expect(report.entries).toEqual([expect.objectContaining({ action: "refused", source: expect.stringMatching(/^packages\/bench\/src\/generate\/templates\.ts CONFLICTING_AUTHORITY_EXPECTED_COMPOSITE/) })]);
    expect(err[0]).toMatch(/^generated-conflicting-authority-17: refused \(EXPECTED_SHORTFALL, measured composite 0\.8580, 0 violation\(s\)\): the pin lives in code; edit packages\/bench\/src\/generate\/templates\.ts /);
    expect(readFileSync(path, "utf8")).toBe(before);
  }, HEAVY);

  it("prints the digest re-bless note for a public-corpus pin, and writes the loaded file, not the checked-in one", async () => {
    const dir = corpusDir("packages", "bench", "corpus", "public");
    const path = copyWithEdits(ENTITY_ANCHOR, dir, "rank-entity-anchor-named-system.json", [['"expectedComposite": 0.8884', '"expectedComposite": 0.5']]);
    const checkedIn = readFileSync(ENTITY_ANCHOR, "utf8");
    const { out, sinks } = capture();

    const report = await repinKnownGaps(only(dir, { scenarioId: "rank-entity-anchor-named-system", write: true }, sinks));

    expect(report.entries).toEqual([expect.objectContaining({ action: "repinned", source: "packages/bench/corpus/public/rank-entity-anchor-named-system.json" })]);
    expect(out).toEqual([
      expect.stringMatching(/^rank-entity-anchor-named-system: repinned \(KNOWN_GAP_IMPROVED\): .* in packages\/bench\/corpus\/public\/rank-entity-anchor-named-system\.json$/),
      `rank-entity-anchor-named-system: ${PUBLIC_CORPUS_DIGEST_NOTE}`
    ]);
    expect(readFileSync(path, "utf8")).toBe(checkedIn);
    expect(readFileSync(ENTITY_ANCHOR, "utf8")).toBe(checkedIn);
  }, HEAVY);
});

describe("repinKnownGaps --all-breaches", () => {
  it("selects only the breached gaps and skips scenarios without a gap", async () => {
    const dir = corpusDir("corpus");
    const stale = copyWithEdits(ENTITY_ANCHOR, dir, "stale.json", [['"expectedComposite": 0.8884', '"expectedComposite": 0.5']]);
    const holding = copyWithEdits(MUTUAL_SUPERSESSION, dir, "holds.json");
    writeFileSync(join(dir, "plain.json"), readFileSync(corpusFile("public/rank-usage-feedback-breaks-relevance-tie.json"), "utf8"));
    const holdingBefore = readFileSync(holding, "utf8");
    const { out, sinks } = capture();

    const report = await repinKnownGaps(only(dir, { allBreaches: true, write: true }, sinks));

    expect(report.exitCode).toBe(0);
    expect(report.entries).toEqual([expect.objectContaining({ scenarioId: "rank-entity-anchor-named-system", action: "repinned", source: stale })]);
    expect(out).toHaveLength(1);
    expect(readFileSync(holding, "utf8")).toBe(holdingBefore);
  }, HEAVY);

  it("says so when every pin holds", async () => {
    const dir = corpusDir("corpus");
    copyWithEdits(ENTITY_ANCHOR, dir, "holds.json");
    const { out, sinks } = capture();

    const report = await repinKnownGaps(only(dir, { allBreaches: true }, sinks));

    expect(report).toEqual({ exitCode: 0, entries: [] });
    expect(out).toEqual(["repin: no known-gap breaches; every pin holds"]);
  }, HEAVY);
});

describe("in-code pins", () => {
  it("every in-code known gap declares where its pin is edited", () => {
    const gaps = inCodeRepinCandidates().filter((candidate) => candidate.scenario.knownGap !== undefined);
    expect(gaps.length).toBeGreaterThan(0);
    for (const { scenario } of gaps) expect(scenario.knownGapPinSource, scenario.scenarioId).toMatch(/^packages\/bench\/src\/(donors|vector-arm)\.ts, /);
  });

  it.each([
    ["a donor", "donor-tau-policy-tool-order", /^packages\/bench\/src\/donors\.ts, the gap block of donor-tau-policy-tool-order$/],
    ["a vector-arm scenario", "vector-arm-weak-neighbour-floored", /^packages\/bench\/src\/vector-arm\.ts, createVectorArmScenarios \(vector-arm-weak-neighbour-floored\)$/]
  ] as const)("refuses %s with its measured score and the place to edit by hand", async (_label, scenarioId, where) => {
    const { out, err, sinks } = capture();

    const report = await repinKnownGaps({ corpusDirs: [], scenarioId, write: true, ...sinks });

    expect(report.exitCode).toBe(1);
    expect(report.entries).toEqual([expect.objectContaining({ scenarioId, action: "refused", source: expect.stringMatching(where) })]);
    expect(out).toEqual([]);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(new RegExp(`^${scenarioId}: refused \\([A-Z_]+, measured composite \\d\\.\\d{4}, \\d+ violation\\(s\\)\\): the pin lives in code; edit packages/bench/src/`));
  }, HEAVY);
});

describe("main", () => {
  it.each([
    ["an unknown scenario", ["--scenario", "no-such-scenario"], "repin: no scenario 'no-such-scenario' in the corpus dirs or the in-code scenarios"],
    ["a scenario that is not a known gap", ["--scenario", "rank-usage-feedback-breaks-relevance-tie"], "repin: rank-usage-feedback-breaks-relevance-tie is not a known gap; it has no pin to move"],
    ["a usage error", ["--write"], /^Choose exactly one of --scenario <id> and --all-breaches\. /]
  ] as const)("exits 2 on %s", async (_label, args, message) => {
    const dir = corpusDir("corpus");
    writeFileSync(join(dir, "plain.json"), readFileSync(corpusFile("public/rank-usage-feedback-breaks-relevance-tie.json"), "utf8"));
    const { err, sinks } = capture();

    expect(await main(args, { corpusDirs: [dir], inCode: () => [], ...sinks })).toBe(2);
    expect(err).toHaveLength(1);
    if (typeof message === "string") expect(err[0]).toBe(message);
    else expect(err[0]).toMatch(message);
  });

  it("reads the three JSON corpora by default", () => {
    expect(REPIN_CORPUS_DIRS.map((dir) => dir.split(/[\\/]/).slice(-2).join("/"))).toEqual(["corpus/public", "corpus/contrast", "corpus/generated"]);
  });

  it("runs as the package's repin script and only reports by default", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
    expect(manifest.scripts.repin).toBe("tsx --tsconfig tsconfig.test.json src/repin-cli.ts");
    const checkedIn = readFileSync(ENTITY_ANCHOR, "utf8");
    const child = spawnSync(process.execPath, ["--import", "tsx", "src/repin-cli.ts", "--", "--scenario", "rank-entity-anchor-named-system", "--dry-run"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.test.json" },
      encoding: "utf8",
      timeout: 110_000
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr || child.stdout).toBe(0);
    expect(child.stdout.trim()).toBe(
      "rank-entity-anchor-named-system: unchanged (measured composite 0.8884, 0 violation(s)): the pin in packages/bench/corpus/contrast/rank-entity-anchor-named-system.json holds"
    );
    expect(readFileSync(ENTITY_ANCHOR, "utf8")).toBe(checkedIn);
  }, HEAVY);
});

// The repin output and its report entries name the corpus file a pin lives in. Inside the bench
// package that is a repo-relative path with forward slashes on every host; anywhere else it is the
// file's own path, which the lines above compare against the path the test wrote to.
describe("scenario source display path", () => {
  const displayed = (path: string): string | undefined => {
    const scenario = { scenarioId: "display-path-probe" } as unknown as BenchScenario;
    recordScenarioSource(scenario, path);
    return scenarioSourceFile(scenario);
  };

  it.each([
    ["a POSIX path", "/repo/packages/bench/corpus/public/a.json"],
    ["a Windows path", "C:\\repo\\packages\\bench\\corpus\\public\\a.json"],
    ["a Windows path with mixed separators", "C:\\repo/packages\\bench/corpus\\public/a.json"],
    ["a path through a nested checkout", "/work/packages/bench/fixtures/packages/bench/corpus/public/a.json"]
  ])("is repo-relative with forward slashes for %s inside the bench package", (_label, path) => {
    expect(displayed(path)).toBe("packages/bench/corpus/public/a.json");
  });

  it.each([
    ["a POSIX temp corpus dir", "/tmp/bench-repin-abc/contrast/a.json"],
    ["a Windows temp corpus dir", "C:\\Users\\dev\\AppData\\Local\\Temp\\bench-repin-abc\\contrast\\a.json"],
    ["a UNC corpus dir", "\\\\server\\share\\corpus\\a.json"],
    ["a relative Windows path", "corpus\\contrast\\a.json"]
  ])("is the path as given for %s outside the bench package", (_label, path) => {
    expect(displayed(path)).toBe(path);
  });

  it("names the file it loaded from a temp corpus dir by the path the loader was given", () => {
    const dir = corpusDir("contrast");
    const path = copyWithEdits(ENTITY_ANCHOR, dir, "rank-entity-anchor-named-system.json");
    expect(scenarioSourceFile(loadCorpusDir(dir)[0]!)).toBe(path);
  });
});
