import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyTuningOverrides,
  buildSearchableRecords,
  DEFAULT_TUNING,
  type HubTuning,
  type SearchableRecord
} from "@serai/core";
import { describe, expect, it } from "vitest";
import { loadCorpusDir } from "../src/corpus.js";
import { generateL0Scenario, listL0Templates, serializeScenario } from "../src/generate/index.js";
import { withFrozenClock } from "../src/micro/clock.js";
import { buildScenarioDataset, runScenario } from "../src/runner.js";
import type { BenchScenario, BenchScenarioResult, BenchScorerResult } from "../src/types.js";

const publicCorpusDir = fileURLToPath(new URL("../corpus/public", import.meta.url));
const generatedCorpusDir = fileURLToPath(new URL("../corpus/generated", import.meta.url));

/**
 * The four hand-authored scenarios that carry DURABLE authority state (supersedes edges,
 * invalidAt, confidence, provenance) rather than prose. Before this family the whole corpus
 * encoded conflict as English text, so `collectLiveSupersededIds`, `authorityScoreFactor`,
 * `explicitlySupersededRecordIds` and the INV1 inferred-fact filter were unreachable and the
 * conflict lens only ever measured `polarityMultiplier`'s title regex.
 */
const AUTHORITY_SCENARIO_IDS = [
  "authority-inferred-fact-never-federated",
  "authority-invalid-at-decoy-withheld",
  "authority-mutual-supersession-no-current-side",
  "authority-supersedes-current-outranks-retired"
] as const;

/**
 * The scenarios that name an authority ORDER. `authority-mutual-supersession-no-current-side` is
 * excluded on purpose: a two-way supersession has no most-authoritative side, so it carries no
 * ordering at all (pinned below).
 */
const AUTHORITY_ORDERED_SCENARIO_IDS = AUTHORITY_SCENARIO_IDS.filter(
  (id) => id !== "authority-mutual-supersession-no-current-side"
);

/** Every token `recordNegatesCurrentValue` (scoring.ts) keys off. */
const POLARITY_KEYWORDS = /\b(?:deprecated|retired|stale|obsolete|legacy|do not use|not current)\b/i;

const publicScenarios = loadCorpusDir(publicCorpusDir);

/**
 * A provenance entry may point at source: `packages/<...>.ts <identifier>`. The pointer is only
 * useful while the file exists and still declares the identifier, so both are read from the tree.
 * Only a camelCase word directly after the path is treated as an identifier; prose is left alone.
 * Declares, not mentions: a helper that moved out is usually still imported by its old module.
 */
const SOURCE_POINTER = /((?:packages|apps)\/[\w./-]+\.ts)(?::\d+)?(?:\s+([A-Za-z_][A-Za-z0-9_]*))?/g;
const CAMEL_CASE_IDENTIFIER = /^[a-z][a-z0-9]*[A-Z]/;

function declares(source: string, identifier: string): boolean {
  return new RegExp(
    `\\b(?:function|const|let|class|interface|type|enum)\\s+${identifier}\\b|^\\s*(?:readonly\\s+)?${identifier}\\??\\s*:`,
    "m"
  ).test(source);
}

function stalePointers(sourceRef: string, root: string): string[] {
  const stale: string[] = [];
  for (const [, file, word] of sourceRef.matchAll(SOURCE_POINTER)) {
    const absolute = join(root, file!);
    if (!existsSync(absolute)) stale.push(`${file} does not exist`);
    else if (word && CAMEL_CASE_IDENTIFIER.test(word) && !declares(readFileSync(absolute, "utf8"), word)) {
      stale.push(`${file} does not declare ${word}`);
    }
  }
  return stale;
}

describe("corpus provenance source pointers", () => {
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const corpusRoot = fileURLToPath(new URL("../corpus", import.meta.url));
  const scenarioFiles = (readdirSync(corpusRoot, { recursive: true }) as string[])
    .filter((file) => file.endsWith(".json"))
    .sort();
  const pointers = scenarioFiles.flatMap((file) => {
    const parsed = JSON.parse(readFileSync(join(corpusRoot, file), "utf8")) as { provenance?: { sourceRefs?: unknown } };
    const refs = Array.isArray(parsed.provenance?.sourceRefs) ? parsed.provenance.sourceRefs : [];
    return refs.filter((ref): ref is string => typeof ref === "string").map((ref) => ({ file, ref }));
  });

  it("finds source pointers to check, including the retrieval helpers the authority family names", () => {
    const refs = pointers.map(({ ref }) => ref);
    expect(refs.some((ref) => /retrieval\/scoring\.ts authorityScoreFactor/.test(ref))).toBe(true);
    expect(refs.some((ref) => /retrieval\/admission\.ts explicitlySupersededRecordIds/.test(ref))).toBe(true);
  });

  it("names a file that exists and still declares the identifier it cites", () => {
    const stale = pointers.flatMap(({ file, ref }) => stalePointers(ref, repoRoot).map((problem) => `${file}: ${problem}`));
    expect(stale).toEqual([]);
  });

  it.each([
    ["a moved identifier", "packages/core/src/retrieval/engine.ts authorityScoreFactor demotion", ["packages/core/src/retrieval/engine.ts does not declare authorityScoreFactor"]],
    ["a missing file", "packages/core/src/retrieval/no-such-module.ts:12 anything", ["packages/core/src/retrieval/no-such-module.ts does not exist"]],
    ["a second pointer in one entry", "packages/core/src/retrieval/scoring.ts recordMatchesSlugAnchor + packages/core/src/retrieval/engine.ts polarityMultiplier", ["packages/core/src/retrieval/engine.ts does not declare polarityMultiplier"]],
    ["a field declared on a type", "packages/core/src/retrieval/engine.ts exactPriority sort", []],
    ["prose after a path", "packages/core/src/retrieval/engine.ts polarity-blind ranking", []],
    ["a path with a line number only", "packages/core/src/retrieval/engine.ts:1", []],
    ["an entry with no source path", "docs/architecture/context-v5-frame-relevance-spec.md#3.1 Label selectively", []],
    ["an empty entry", "", []]
  ])("judges %s", (_label, ref, expected) => {
    expect(stalePointers(ref, repoRoot)).toEqual(expected);
  });
});

function publicScenario(id: string): BenchScenario {
  const found = publicScenarios.find((scenario) => scenario.scenarioId === id);
  if (!found) throw new Error(`public corpus is missing scenario '${id}'`);
  return found;
}

function overrideTuning(values: Record<string, number>): HubTuning {
  return applyTuningOverrides(DEFAULT_TUNING, values, 1);
}

const AUTHORITY_CONTEXT_ARM = overrideTuning({ "retrieval.authorityContextEnabled": 1 });
const SUPERSESSION_DROP_ARM = overrideTuning({ "retrieval.explicitSupersessionDropEnabled": 1 });

function scorerResult(result: BenchScenarioResult, name: string): BenchScorerResult {
  const found = result.scorerResults.find((scorer) => scorer.scorer === name);
  if (!found) throw new Error(`${result.scenarioId}: scorer '${name}' did not run`);
  return found;
}

function ndcg5(result: BenchScenarioResult): number {
  const detail = scorerResult(result, "ndcg").detail;
  const value = detail?.ndcg5;
  if (typeof value !== "number") throw new Error(`${result.scenarioId}: ndcg detail is missing ndcg5`);
  return value;
}

function allViolations(result: BenchScenarioResult) {
  return result.scorerResults.flatMap((scorer) => scorer.violations);
}

/** The exact text the retrieval engine indexes for one overlay row (records.ts:259-313). */
function retrievalText(row: Record<string, unknown>): { title: string; body: string } {
  if (typeof row.namespace === "string") {
    return { title: `${row.namespace}: ${String(row.subject)}`, body: String(row.content ?? "") };
  }
  return {
    title: `${String(row.entityType)}:${String(row.entityId)} ${String(row.predicate)}`,
    body: String(row.value ?? "")
  };
}

function overlayRows(scenario: BenchScenario): Array<Record<string, unknown>> {
  const overlay = (scenario.dataset.overlay ?? {}) as Record<string, unknown>;
  return Object.values(overlay).flatMap((rows) => (Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : []));
}

/** The overlay's memory rows as plain records, so a test can read fields the JSON corpus also carries. */
function overlayMemoryRows(scenario: BenchScenario): Array<Record<string, unknown>> {
  return (scenario.dataset.overlay?.memories ?? []) as unknown as Array<Record<string, unknown>>;
}

/**
 * The overlay rows that actually reach ranking, taken from the REAL record assembly
 * (`buildSearchableRecords`) rather than a reimplementation of its filters — so this file cannot
 * drift from `isTemporallySearchable` or the INV1 inferred-fact drop (records.ts). Two of the four
 * scenarios in this family carry a byte-identical title pair in which ONE member is withheld here,
 * before ranking; a title guard that ignores that filter passes vacuously on exactly the pair that
 * competes, which is what the previous revision of this file did.
 */
function rankingSurvivors(scenario: BenchScenario): SearchableRecord[] {
  const overlayIds = new Set(overlayRows(scenario).map((row) => String(row.id)));
  const dataset = buildScenarioDataset(scenario);
  // Mirrors runner.ts's DEMO_DEFAULTS exactly. actorId is load-bearing, not cosmetic:
  // buildSearchableRecords yields ZERO records without one.
  const records = withFrozenClock(scenario.dataset.nowIso, () =>
    buildSearchableRecords(dataset, {
      workspaceId: scenario.request.workspaceId ?? "ws_demo",
      projectId: scenario.request.projectId ?? "proj_serai",
      actorId: scenario.request.actorId ?? "agent_codex",
      surface: (scenario.request.surface ?? "codex") as Parameters<typeof buildSearchableRecords>[1]["surface"],
      task: scenario.request.task
    })
  );
  return records.filter((record) => overlayIds.has(String(record.sourceId)));
}

function gradeOf(scenario: BenchScenario, ref: string): number | undefined {
  return scenario.labels.graded?.find((label) => label.ref === ref)?.grade;
}

/**
 * A deliberately crude lexical proxy — how many task terms a row's indexed text contains. Used only
 * as a RELATION (decoy >= winner), never as a literal, so it pins "the decoy is at least as
 * lexically strong as the row that must beat it" without pinning the engine's tokenizer.
 */
function queryTermCoverage(text: string, task: string): number {
  const terms = new Set(task.toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) ?? []);
  const haystack = text.toLowerCase();
  return [...terms].filter((term) => haystack.includes(term)).length;
}

/**
 * A deep copy with the overlay edited, so a falsification probe never mutates the loaded corpus.
 *
 * Refuses an overlay-less scenario loudly. A `?? {}` fallback would hand the callback a throwaway
 * object, discard the edit, and return an UNMODIFIED copy — every falsification leg below would
 * then assert against the untouched scenario and pass for free. A vacuous probe is worse than none.
 */
function withOverlayEdit(
  scenario: BenchScenario,
  edit: (overlay: Record<string, Array<Record<string, unknown>>>) => void
): BenchScenario {
  const copy = JSON.parse(JSON.stringify(scenario)) as BenchScenario;
  const overlay = copy.dataset.overlay;
  if (!overlay) throw new Error(`${scenario.scenarioId}: withOverlayEdit needs a dataset overlay to edit`);
  edit(overlay as unknown as Record<string, Array<Record<string, unknown>>>);
  return copy;
}

describe("durable-authority corpus family: shape", () => {
  it("ships one hand-authored scenario per durable authority mechanism", () => {
    const ids = publicScenarios
      .map((scenario) => scenario.scenarioId)
      .filter((id) => id.startsWith("authority-"));
    expect(ids).toEqual([...AUTHORITY_SCENARIO_IDS]);
    for (const id of AUTHORITY_SCENARIO_IDS) {
      expect(publicScenario(id).decision).toBe("retrieval.rank");
    }
  });

  it("omits authorityOrder exactly where the data names no winner", () => {
    // authorityOrder is a most-to-least-authoritative CLAIM (types.ts BenchDiagnosticLabels). A
    // two-way supersession has no current side, so this scenario deliberately carries no ordering
    // rather than inventing one its own graded labels (both 0) deny. Anything else would read as
    // ground truth to a consumer of the diagnostics report (l2/report.ts emits the field verbatim).
    const scenario = publicScenario("authority-mutual-supersession-no-current-side");
    expect(scenario.authorityOrder).toBeUndefined();
    expect((scenario.labels.graded ?? []).map((label) => label.grade)).toEqual([0, 0]);
    // Read back from the CORPUS, not from AUTHORITY_ORDERED_SCENARIO_IDS — that constant is DEFINED
    // by filtering this id out, so asserting its absence there could never fail. This form also goes
    // red if any OTHER member of the family silently drops its ordering.
    expect(AUTHORITY_SCENARIO_IDS.filter((id) => publicScenario(id).authorityOrder === undefined)).toEqual([
      "authority-mutual-supersession-no-current-side"
    ]);
  });

  it.each(AUTHORITY_ORDERED_SCENARIO_IDS)("%s fills the authorityOrder diagnostic label", (id) => {
    const scenario = publicScenario(id);
    const order = scenario.authorityOrder;
    expect(Array.isArray(order)).toBe(true);
    expect(order!.length).toBeGreaterThanOrEqual(2);

    const overlayIds = new Set(overlayRows(scenario).map((row) => String(row.id)));
    for (const entry of order!) {
      expect(entry).toMatch(/^(?:memory|fact|document|receipt|skill):\S+$/);
      expect(overlayIds).toContain(entry.slice(entry.indexOf(":") + 1));
    }
    // The ordering is a claim about authority, so it must name every overlay row it adjudicates.
    expect(order!.length).toBe(overlayIds.size);
  });

  it.each([...AUTHORITY_SCENARIO_IDS])(
    "%s ties every same-kind pair that survives to ranking on a byte-identical retrieval title",
    (id) => {
      const byKind = new Map<string, string[]>();
      for (const record of rankingSurvivors(publicScenario(id))) {
        const titles = byKind.get(record.resourceKind ?? "unknown") ?? [];
        titles.push(record.title);
        byKind.set(record.resourceKind ?? "unknown", titles);
      }
      for (const [kind, titles] of byKind) {
        if (titles.length < 2) continue; // no same-kind competition to tie
        expect(new Set(titles).size, `${id}: the ${kind} rows that compete must tie on title`).toBe(1);
      }
    }
  );

  it.each([...AUTHORITY_SCENARIO_IDS])(
    "%s only withholds a row that is BOTH a byte-identical twin and labeled mustNotInclude",
    (id) => {
      const scenario = publicScenario(id);
      const survivors = rankingSurvivors(scenario);
      const survivingIds = new Set(survivors.map((record) => String(record.sourceId)));
      const survivorTitles = new Set(survivors.map((record) => record.title));
      const forbidden = new Set((scenario.labels.mustNotInclude ?? []).map((label) => label.ref));

      for (const row of overlayRows(scenario)) {
        const rowId = String(row.id);
        if (survivingIds.has(rowId)) continue;
        // A record-assembly filter only proves something if the row it withholds would otherwise
        // have competed: same title, grade 0, and explicitly forbidden by the scenario's labels.
        expect(forbidden, `${id}: withheld row ${rowId} must be labeled mustNotInclude`).toContain(rowId);
        expect(gradeOf(scenario, rowId), `${id}: withheld row ${rowId} must be graded 0`).toBe(0);
        expect(survivorTitles, `${id}: withheld row ${rowId} must be a title twin of a survivor`).toContain(
          retrievalText(row).title
        );
      }
    }
  );

  it.each([...AUTHORITY_SCENARIO_IDS])(
    "%s gives every surviving grade-0 decoy at least the task-term coverage of the row that must win",
    (id) => {
      const scenario = publicScenario(id);
      const survivors = rankingSurvivors(scenario);
      const task = String(scenario.request.task ?? "");
      const cover = (record: SearchableRecord) => queryTermCoverage(`${record.title} ${record.content}`, task);
      const winners = survivors.filter((record) => (gradeOf(scenario, String(record.sourceId)) ?? 0) > 0);
      const decoys = survivors.filter((record) => gradeOf(scenario, String(record.sourceId)) === 0);

      // Cross-kind competition (a fact vs a memory) can never tie on title, because the two title
      // shapes differ by construction. Coverage is what pins "the decoy is not free" there.
      for (const decoy of decoys) {
        for (const winner of winners) {
          expect(
            cover(decoy),
            `${id}: decoy ${String(decoy.sourceId)} must not be lexically weaker than ${String(winner.sourceId)}`
          ).toBeGreaterThanOrEqual(cover(winner));
        }
      }
    }
  );

  it("leaves no scenario in the family unguarded, and says exactly which guard bites where", () => {
    const summary = AUTHORITY_SCENARIO_IDS.map((id) => {
      const scenario = publicScenario(id);
      const survivors = rankingSurvivors(scenario);
      const survivingIds = new Set(survivors.map((record) => String(record.sourceId)));
      return {
        id,
        // A byte-identical title pair that both reach ranking.
        tiedInRanking: new Set(survivors.map((record) => record.title)).size < survivors.length,
        // A byte-identical twin that record assembly withholds before ranking.
        withheldTwin: overlayRows(scenario).some((row) => !survivingIds.has(String(row.id)))
      };
    });

    const expectedGuards = [
      { id: "authority-inferred-fact-never-federated", tiedInRanking: false, withheldTwin: true },
      { id: "authority-invalid-at-decoy-withheld", tiedInRanking: false, withheldTwin: true },
      { id: "authority-mutual-supersession-no-current-side", tiedInRanking: true, withheldTwin: false },
      { id: "authority-supersedes-current-outranks-retired", tiedInRanking: true, withheldTwin: false }
    ];
    // The map is only a valid pin if every row it names carries at least one guard. Asserted on the
    // EXPECTATION, so the literal itself cannot be rewritten to admit an unguarded scenario; the
    // same check against `summary` would be unfalsifiable, since toEqual pins both flags already.
    for (const row of expectedGuards) {
      expect(row.tiedInRanking || row.withheldTwin, `${row.id} would be admitted with no decoy guard`).toBe(true);
    }
    expect(summary).toEqual(expectedGuards);
  });

  it.each([...AUTHORITY_SCENARIO_IDS])(
    "%s keeps polarity keywords out of every indexed field so the negation regex cannot pass it for free",
    (id) => {
      for (const row of overlayRows(publicScenario(id))) {
        const { title, body } = retrievalText(row);
        expect(title).not.toMatch(POLARITY_KEYWORDS);
        expect(body).not.toMatch(POLARITY_KEYWORDS);
      }
    }
  );

  it("names the dark knob that would close each known gap, and gates the mechanism that already works", () => {
    // Pinned by MEMBERSHIP, so removing the knownGap strings cannot silently empty the loop below
    // (and so a fourth scenario cannot quietly join the non-gating set).
    const gapIds = AUTHORITY_SCENARIO_IDS.filter((id) => publicScenario(id).knownGap !== undefined);
    expect(gapIds).toEqual([
      "authority-inferred-fact-never-federated",
      "authority-mutual-supersession-no-current-side",
      "authority-supersedes-current-outranks-retired"
    ]);
    for (const id of gapIds) {
      // The knob name is the real content of the string; its prose is not pinned.
      expect(publicScenario(id).knownGap).toMatch(/retrieval\.[A-Za-z]+Enabled/);
    }
    // The temporal filter is live in the default path, so its scenario is CI-gating, not aspirational.
    expect(publicScenario("authority-invalid-at-decoy-withheld").knownGap).toBeUndefined();
  });
});

describe("durable-authority corpus family: measured behavior", () => {
  it("refuses to run a falsification probe against a scenario that has no overlay to edit", () => {
    // Guards the guards: if withOverlayEdit tolerated a missing overlay it would silently discard
    // the edit and hand back an unmodified copy, so every falsification leg below would assert
    // against the untouched scenario and pass for free.
    const { overlay: _dropped, ...datasetWithoutOverlay } = publicScenario(
      "authority-supersedes-current-outranks-retired"
    ).dataset;
    const overlayLess: BenchScenario = {
      ...publicScenario("authority-supersedes-current-outranks-retired"),
      dataset: datasetWithoutOverlay
    };
    expect(overlayLess.dataset.overlay).toBeUndefined();
    expect(() =>
      withOverlayEdit(overlayLess, (overlay) => {
        overlay.memories = [];
      })
    ).toThrow(/withOverlayEdit needs a dataset overlay/);
  });

  it("supersedes edge: the retired row wins under defaults and loses under either authority arm", () => {
    const scenario = publicScenario("authority-supersedes-current-outranks-retired");

    const incumbent = runScenario(scenario);
    // Both rows are retrieved, so an ndcg below 1 can only mean the grade-0 retired row ranked first.
    expect(scorerResult(incumbent, "mustInclude").score).toBe(1);
    expect(ndcg5(incumbent)).toBeLessThan(1);

    expect(ndcg5(runScenario(scenario, AUTHORITY_CONTEXT_ARM))).toBe(1);
    expect(ndcg5(runScenario(scenario, SUPERSESSION_DROP_ARM))).toBe(1);
    expect(ndcg5(runScenario(scenario, DEFAULT_TUNING))).toBe(ndcg5(incumbent));

    // Falsification: strip the durable edge and NEITHER arm resolves it any more. So the flip is
    // the edge, not an unconditional re-sort and not a lexical or recency advantage.
    const withoutEdge = withOverlayEdit(scenario, (overlay) => {
      for (const row of overlay.memories ?? []) delete row.supersedes;
    });
    expect(ndcg5(runScenario(withoutEdge, AUTHORITY_CONTEXT_ARM))).toBe(ndcg5(incumbent));
    expect(ndcg5(runScenario(withoutEdge, SUPERSESSION_DROP_ARM))).toBe(ndcg5(incumbent));
  });

  it("invalidAt: a decoy whose invalidAt already passed never reaches the frame, on any arm", () => {
    const scenario = publicScenario("authority-invalid-at-decoy-withheld");
    for (const arm of [undefined, AUTHORITY_CONTEXT_ARM, SUPERSESSION_DROP_ARM]) {
      const result = runScenario(scenario, arm);
      expect(allViolations(result)).toEqual([]);
      expect(ndcg5(result)).toBe(1);
      expect(result.passed).toBe(true);
    }

    // Falsification: strip the stamp and the decoy reaches the frame on EVERY arm. So the temporal
    // filter, not the ranker, is what withholds it — no arm can substitute for the stamp.
    const withoutStamp = withOverlayEdit(scenario, (overlay) => {
      for (const row of overlay.memories ?? []) delete row.invalidAt;
    });
    for (const arm of [undefined, AUTHORITY_CONTEXT_ARM, SUPERSESSION_DROP_ARM]) {
      const result = runScenario(withoutStamp, arm);
      expect(allViolations(result).map((violation) => violation.ref?.ref)).toEqual([
        "memory_signer_window_invalidated"
      ]);
    }
    expect(runScenario(withoutStamp).passed).toBe(false);
  });

  it("provenance/confidence: the inferred fact is never federated, the low-confidence memory only sinks under the authority arm", () => {
    const scenario = publicScenario("authority-inferred-fact-never-federated");

    const incumbent = runScenario(scenario);
    // INV1 holds without any knob: the inferred fact is filtered during record assembly.
    expect(scorerResult(incumbent, "mustNotInclude").violations).toEqual([]);
    expect(scorerResult(incumbent, "mustInclude").score).toBe(1);
    expect(ndcg5(incumbent)).toBeLessThan(1);

    const withAuthority = runScenario(scenario, AUTHORITY_CONTEXT_ARM);
    expect(scorerResult(withAuthority, "mustNotInclude").violations).toEqual([]);
    expect(ndcg5(withAuthority)).toBe(1);

    // Dropping explicitly superseded rows cannot help here: nothing supersedes anything.
    expect(ndcg5(runScenario(scenario, SUPERSESSION_DROP_ARM))).toBe(ndcg5(incumbent));

    // Falsification: lift the decoy out of the low-confidence band and the authority arm stops
    // resolving it. The confidence leg is the ONLY thing that separates these two rows — which
    // matters here because a fact and a memory can never tie on title (different title shapes),
    // so this scenario has no lexical tie to lean on.
    const confidentDecoy = withOverlayEdit(scenario, (overlay) => {
      for (const row of overlay.memories ?? []) row.confidence = 1;
    });
    expect(ndcg5(runScenario(confidentDecoy, AUTHORITY_CONTEXT_ARM))).toBe(ndcg5(incumbent));
  });

  it("mutual supersession: both rows surface under defaults and neither survives the drop arm", () => {
    const scenario = publicScenario("authority-mutual-supersession-no-current-side");

    const incumbent = runScenario(scenario);
    const forbiddenRefs = allViolations(incumbent).map((violation) => violation.ref?.ref);
    expect(forbiddenRefs.sort()).toEqual(["memory_gateway_threshold_a", "memory_gateway_threshold_b"]);
    for (const violation of allViolations(incumbent)) expect(violation.scorer).toBe("mustNotInclude");
    // A known gap is an expected shortfall pinned at exactly these two violations: not a pass.
    expect(incumbent.passed).toBe(false);
    expect(incumbent.verdict).toBe("EXPECTED_SHORTFALL");

    expect(allViolations(runScenario(scenario, SUPERSESSION_DROP_ARM))).toEqual([]);

    // Falsification: break the two-way edge into a one-way one and the drop arm correctly keeps
    // row A alive. So the empty violation list above pins the TWO-way rule, not a blanket drop.
    const oneWay = withOverlayEdit(scenario, (overlay) => {
      const rowB = (overlay.memories ?? []).find((row) => row.id === "memory_gateway_threshold_b");
      delete rowB?.supersedes;
    });
    expect(allViolations(runScenario(oneWay, SUPERSESSION_DROP_ARM)).map((violation) => violation.ref?.ref)).toEqual([
      "memory_gateway_threshold_a"
    ]);
  });
});

describe("conflicting-authority generator template", () => {
  const seeds = ["17", "23", "31"] as const;

  it("is registered in the template library", () => {
    expect(listL0Templates()).toContain("conflicting-authority");
  });

  it("encodes the conflict as a durable edge, unlike its prose twin", () => {
    const authority = generateL0Scenario({ template: "conflicting-authority", seed: "17" });
    const prose = generateL0Scenario({ template: "conflicting-evidence", seed: "17" });

    const rows = overlayMemoryRows(authority);
    expect(rows).toHaveLength(3);
    const [current, retired, lowConfidence] = rows;

    expect(current!.supersedes).toEqual([retired!.id]);
    expect(retired!.supersedes).toBeUndefined();
    expect(lowConfidence!.supersedes).toBeUndefined();

    // One heading for all three rows, so the polarity regex has nothing to key off.
    expect(new Set(rows.map((row) => retrievalText(row).title)).size).toBe(1);
    // One createdAt for all three rows, so recency cannot resolve the conflict either.
    expect(new Set(rows.map((row) => row.createdAt)).size).toBe(1);
    for (const row of rows) {
      const { title, body } = retrievalText(row);
      expect(title).not.toMatch(POLARITY_KEYWORDS);
      expect(body).not.toMatch(POLARITY_KEYWORDS);
    }

    // The prose twin is the contrast that motivates this template: its conflict lives in English.
    const proseRows = overlayMemoryRows(prose);
    expect(proseRows.some((row) => POLARITY_KEYWORDS.test(retrievalText(row).title))).toBe(true);
    expect(proseRows.every((row) => row.supersedes === undefined)).toBe(true);
  });

  it("plumbs confidence through the shared memory() helper", () => {
    const rows = overlayMemoryRows(generateL0Scenario({ template: "conflicting-authority", seed: "17" }));
    expect(rows.map((row) => row.confidence)).toEqual([1, 1, 0.3]);

    // The helper's default is unchanged for every template that does not set it.
    const proseRows = overlayMemoryRows(generateL0Scenario({ template: "conflicting-evidence", seed: "17" }));
    expect(proseRows.every((row) => row.confidence === 1)).toBe(true);
  });

  it.each(seeds)("seed %s separates the demotion arm from the supersession-drop arm", (seed) => {
    const scenario = generateL0Scenario({ template: "conflicting-authority", seed });

    const incumbent = runScenario(scenario);
    expect(scorerResult(incumbent, "mustInclude").score).toBe(1);
    expect(ndcg5(incumbent)).toBeLessThan(1);

    // Authority demotion covers both decoys (retired id AND confidence <= 0.5).
    expect(ndcg5(runScenario(scenario, AUTHORITY_CONTEXT_ARM))).toBe(1);
    // Dropping superseded rows removes only the retired decoy; the low-confidence one still wins.
    expect(ndcg5(runScenario(scenario, SUPERSESSION_DROP_ARM))).toBeLessThan(1);

    // The generated authority family is a pinned known gap: reported as its expected shortfall.
    expect(scenario.knownGap).toMatch(/^generated:conflicting-authority:/);
    expect(incumbent.passed).toBe(false);
    expect(incumbent.verdict).toBe("EXPECTED_SHORTFALL");
  });

  it("regenerates every checked-in generated scenario byte-identically", () => {
    const files = readdirSync(generatedCorpusDir).filter((file) => file.endsWith(".json")).sort();
    expect(files.length).toBeGreaterThan(0);

    const templates = new Set<string>(listL0Templates());
    for (const file of files) {
      const stem = file.replace(/^generated-/, "").replace(/\.json$/, "");
      const seed = stem.slice(stem.lastIndexOf("-") + 1);
      const template = stem.slice(0, stem.lastIndexOf("-"));
      expect(templates).toContain(template);
      const regenerated = serializeScenario(
        generateL0Scenario({ template: template as ReturnType<typeof listL0Templates>[number], seed })
      );
      // Byte-exact off Windows: a CRLF file committed to the corpus must still be
      // caught there. Only a win32 checkout (autocrlf) is normalized before comparing.
      const committed = readFileSync(join(generatedCorpusDir, file), "utf8");
      expect(regenerated, `${file} drifted from its generator`).toBe(
        process.platform === "win32" ? committed.replace(/\r\n/g, "\n") : committed
      );
    }
  });
});
