import { readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { loadCorpusDir } from "./corpus.js";
import { createDonorAdaptedScenarios } from "./donors.js";
import { isKnownGapBreach, knownGapExpectationIssue, PUBLIC_CORPUS_DIGEST_NOTE } from "./known-gap.js";
import { runScenario } from "./runner.js";
import { scenarioSourceFile } from "./scenario-source.js";
import type { BenchScenario, BenchScenarioResult, BenchScenarioVerdict } from "./types.js";
import { createVectorArmScenarios, runVectorArmScenario } from "./vector-arm.js";

/**
 * Re-pin a known gap to what it measures now (HUBREV-P2-F3). A breach message names the file to
 * edit; this does that edit for the corpus JSON files, and nothing else:
 *
 * - It only PRINTS the old -> new pin unless `--write` is passed. Rewriting a pin is how a real
 *   regression gets blessed, so writing is never the default.
 * - It rewrites only the `expectedComposite` / `expectedViolationCount` lines, so the rest of the
 *   file (and every hash over it) moves only by the pin.
 * - It refuses pins that live in code (donors, the generator template, the vector arm), printing
 *   the measured value and the place to edit by hand; a gap that now meets its bar (the gap
 *   closed: drop `knownGap`, do not re-pin); and an edit that would not reload as a valid pin.
 */

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The corpora whose pins live in their own JSON file. */
export const REPIN_CORPUS_DIRS: readonly string[] = ["public", "contrast", "generated"].map((name) =>
  resolve(PACKAGE_ROOT, "corpus", name)
);

/** A scenario the re-pin can measure: one loaded from a corpus dir, or one built in code. */
export interface RepinCandidate {
  scenario: BenchScenario;
  run: () => Promise<BenchScenarioResult>;
  /** The corpus file it was loaded from: `display` as breach messages name it, `path` on disk. */
  file?: { display: string; path: string };
}

/** The scenarios built in code. Each declares `knownGapPinSource`, so it is only ever refused. */
export function inCodeRepinCandidates(): RepinCandidate[] {
  return [
    ...createDonorAdaptedScenarios().map((scenario) => ({ scenario, run: async () => runScenario(scenario) })),
    ...createVectorArmScenarios().map((input) => ({ scenario: input.scenario, run: () => runVectorArmScenario(input) }))
  ];
}

export interface RepinOptions {
  /** Exactly one of `scenarioId` and `allBreaches`. */
  scenarioId?: string;
  allBreaches?: boolean;
  /** Rewrite the JSON pins. Without it nothing on disk changes. */
  write?: boolean;
  corpusDirs?: readonly string[];
  inCode?: () => RepinCandidate[];
  out?: (line: string) => void;
  err?: (line: string) => void;
}

export type RepinAction = "unchanged" | "would-repin" | "repinned" | "refused";

export interface RepinEntry {
  scenarioId: string;
  action: RepinAction;
  verdict: BenchScenarioVerdict;
  /** The JSON file the pin lives in, or the in-code location for a refused in-code pin. */
  source: string;
  measured: { composite: number; violationCount: number };
}

export interface RepinReport {
  entries: RepinEntry[];
  /** 0 when every selected pin is current or was (or would be) re-pinned; 1 when any was refused. */
  exitCode: 0 | 1;
}

/** Pins are compared within BENCH_KNOWN_GAP_TOLERANCE (0.001), so four decimals are exact enough. */
function pinComposite(value: number): number {
  return Number(value.toFixed(4));
}

function violationCount(result: BenchScenarioResult): number {
  return result.scorerResults.reduce((count, scorer) => count + scorer.violations.length, 0);
}

/** A top-level (two-space indented) `"field": <number>` line of a corpus file. */
function pinLine(field: string, flags: "m" | "gm" = "m"): RegExp {
  return new RegExp(`^(  "${field}": )(-?[0-9][0-9.eE+-]*)(,?)$`, flags);
}

/**
 * The file text with only the two pin lines changed, or a reason it cannot be done safely. The
 * result is re-parsed and must equal the original document with exactly those two fields changed.
 */
export function rewritePinText(
  text: string,
  next: { expectedComposite: number; expectedViolationCount: number }
): { text: string } | { error: string } {
  const document = JSON.parse(text) as Record<string, unknown>;
  if ((text.match(pinLine("expectedComposite", "gm")) ?? []).length !== 1) {
    return { error: "expectedComposite is not on one top-level line of its own" };
  }
  const violationLines = (text.match(pinLine("expectedViolationCount", "gm")) ?? []).length;
  if (violationLines > 1 || (violationLines === 0 && document.expectedViolationCount !== undefined)) {
    return { error: "expectedViolationCount is not on one top-level line of its own" };
  }
  let rewritten = text.replace(pinLine("expectedComposite"), (line: string, key: string, _value: string, comma: string, offset: number) => {
    // Absent means 0, so only a non-zero count needs a new field, written right after the composite.
    if (violationLines !== 0 || next.expectedViolationCount === 0) return `${key}${next.expectedComposite}${comma}`;
    // The corpus files are byte-pinned and JSON.parse cannot see a line ending, so the new line
    // takes the terminator of the line it is split from: the match stops before that line's own
    // "\r\n" or "\n", which is left in place behind the inserted field.
    const eol = text.startsWith("\r\n", offset + line.length) ? "\r\n" : "\n";
    return `${key}${next.expectedComposite},${eol}  "expectedViolationCount": ${next.expectedViolationCount}${comma}`;
  });
  if (violationLines === 1) {
    rewritten = rewritten.replace(pinLine("expectedViolationCount"), (_line, key: string, _value: string, comma: string) =>
      `${key}${next.expectedViolationCount}${comma}`
    );
  }
  const expected: Record<string, unknown> = { ...document, expectedComposite: next.expectedComposite };
  if (violationLines === 1 || next.expectedViolationCount !== 0) expected.expectedViolationCount = next.expectedViolationCount;
  if (!isDeepStrictEqual(JSON.parse(rewritten), expected)) {
    return { error: "the rewritten file does not parse back to the same scenario with only its pins changed" };
  }
  return { text: rewritten };
}

function jsonCandidates(dirs: readonly string[]): RepinCandidate[] {
  return dirs.flatMap((dir) =>
    loadCorpusDir(dir).map((scenario): RepinCandidate => {
      const display = scenarioSourceFile(scenario);
      return {
        scenario,
        run: async () => runScenario(scenario),
        // loadCorpusDir reads the dir's own *.json files, so the recorded name sits directly in it.
        ...(display ? { file: { display, path: join(dir, basename(display)) } } : {})
      };
    })
  );
}

function describePin(composite: number | undefined, violations: number | undefined): string {
  return `expectedComposite ${composite ?? "unset"}, expectedViolationCount ${violations ?? 0}`;
}

/** Measure the selected known gaps under DEFAULT_TUNING and re-pin (or report) their JSON pins. */
export async function repinKnownGaps(options: RepinOptions): Promise<RepinReport> {
  const out = options.out ?? ((line: string) => console.log(line));
  const err = options.err ?? ((line: string) => console.error(line));
  if (Boolean(options.scenarioId) === Boolean(options.allBreaches)) {
    throw new Error("repin needs exactly one of --scenario <id> and --all-breaches");
  }
  const candidates = [...jsonCandidates(options.corpusDirs ?? REPIN_CORPUS_DIRS), ...(options.inCode ?? inCodeRepinCandidates)()];

  const measured: Array<{ candidate: RepinCandidate; result: BenchScenarioResult }> = [];
  if (options.scenarioId) {
    const matches = candidates.filter((candidate) => candidate.scenario.scenarioId === options.scenarioId);
    if (matches.length === 0) throw new Error(`repin: no scenario '${options.scenarioId}' in the corpus dirs or the in-code scenarios`);
    for (const candidate of matches) {
      if (candidate.scenario.knownGap === undefined) throw new Error(`repin: ${options.scenarioId} is not a known gap; it has no pin to move`);
      measured.push({ candidate, result: await candidate.run() });
    }
  } else {
    for (const candidate of candidates) {
      if (candidate.scenario.knownGap === undefined) continue;
      const result = await candidate.run();
      if (isKnownGapBreach(result.verdict)) measured.push({ candidate, result });
    }
    if (measured.length === 0) out("repin: no known-gap breaches; every pin holds");
  }

  const entries: RepinEntry[] = [];
  for (const { candidate: { scenario, file: source }, result } of measured) {
    const now = { composite: result.composite, violationCount: violationCount(result) };
    const entry = (action: RepinAction, location: string): RepinEntry =>
      ({ scenarioId: scenario.scenarioId, action, verdict: result.verdict, source: location, measured: now });
    const measuredText = `measured composite ${now.composite.toFixed(4)}, ${now.violationCount} violation(s)`;
    const file = source?.display;
    if (scenario.knownGapPinSource !== undefined || !source || !file) {
      const where = scenario.knownGapPinSource ?? "the scenario's definition (no source recorded)";
      err(`${scenario.scenarioId}: refused (${result.verdict}, ${measuredText}): the pin lives in code; edit ${where} by hand`);
      entries.push(entry("refused", where));
      continue;
    }
    if (result.verdict === "EXPECTED_SHORTFALL") {
      out(`${scenario.scenarioId}: unchanged (${measuredText}): the pin in ${file} holds`);
      entries.push(entry("unchanged", file));
      continue;
    }
    if (result.verdict === "KNOWN_GAP_UNEXPECTED_PASS") {
      err(`${scenario.scenarioId}: refused (${result.verdict}, ${measuredText}): the gap closed; drop knownGap and its pins in ${file} by hand so it gates`);
      entries.push(entry("refused", file));
      continue;
    }
    const next = { expectedComposite: pinComposite(now.composite), expectedViolationCount: now.violationCount };
    const issue = knownGapExpectationIssue({ ...scenario, ...next });
    const rewrite = issue ? { error: `${issue.field} ${issue.message}` } : rewritePinText(readFileSync(source.path, "utf8"), next);
    if ("error" in rewrite) {
      err(`${scenario.scenarioId}: refused (${result.verdict}, ${measuredText}): ${rewrite.error}; edit ${file} by hand`);
      entries.push(entry("refused", file));
      continue;
    }
    const change = `${describePin(scenario.expectedComposite, scenario.expectedViolationCount)} -> ${describePin(next.expectedComposite, next.expectedViolationCount)}`;
    if (options.write) {
      writeFileSync(source.path, rewrite.text);
      out(`${scenario.scenarioId}: repinned (${result.verdict}): ${change} in ${file}`);
      entries.push(entry("repinned", file));
    } else {
      out(`${scenario.scenarioId}: would repin (${result.verdict}): ${change} in ${file} (dry run; pass --write to rewrite it)`);
      entries.push(entry("would-repin", file));
    }
    if (file.includes("packages/bench/corpus/public/")) out(`${scenario.scenarioId}: ${PUBLIC_CORPUS_DIGEST_NOTE}`);
  }
  return { entries, exitCode: entries.some((entry) => entry.action === "refused") ? 1 : 0 };
}

const USAGE = "Usage: pnpm --filter @serai/bench repin (--scenario <id> | --all-breaches) [--dry-run | --write]";

/** Parse the CLI flags; throws a usage error naming what is wrong. */
export function parseRepinArgs(rawArgs: readonly string[]): Pick<RepinOptions, "scenarioId" | "allBreaches" | "write"> {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const parsed: { scenarioId?: string; allBreaches?: boolean; write?: boolean; dryRun?: boolean } = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--scenario") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) throw new Error(`--scenario needs a scenario id. ${USAGE}`);
      if (parsed.scenarioId !== undefined) throw new Error(`--scenario was given twice. ${USAGE}`);
      parsed.scenarioId = value;
      index += 1;
    } else if (arg === "--all-breaches") parsed.allBreaches = true;
    else if (arg === "--write") parsed.write = true;
    else if (arg === "--dry-run") parsed.dryRun = true;
    else throw new Error(`Unknown argument: ${arg}. ${USAGE}`);
  }
  if (Boolean(parsed.scenarioId) === Boolean(parsed.allBreaches)) throw new Error(`Choose exactly one of --scenario <id> and --all-breaches. ${USAGE}`);
  if (parsed.write && parsed.dryRun) throw new Error(`--write and --dry-run contradict each other. ${USAGE}`);
  return { scenarioId: parsed.scenarioId, allBreaches: parsed.allBreaches, write: parsed.write === true };
}

/** Exit code: 0 done (or nothing to do), 1 a pin was refused, 2 a usage error. */
export async function main(rawArgs: readonly string[] = process.argv.slice(2), options: Pick<RepinOptions, "corpusDirs" | "inCode" | "out" | "err"> = {}): Promise<number> {
  try {
    return (await repinKnownGaps({ ...options, ...parseRepinArgs(rawArgs) })).exitCode;
  } catch (error) {
    (options.err ?? ((line: string) => console.error(line)))((error as Error).message);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
