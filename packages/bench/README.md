# @serai/bench

Serai bench is the shared golden-corpus runner for the hub context compiler. It loads adjudicated scenarios, builds context frames against the declared dataset plus scenario overlays, and scores the result with the L0 proxy scorers in `src/scorers/`. Existing scenarios retain their demo base; independent fixtures can declare an empty base with explicit workspace, project and actor rows.

## Run the Public Corpus

From the repo root:

```bash
pnpm --filter @serai/cli dev bench-run
```

Use a custom corpus directory when validating a local scenario set:

```bash
pnpm --filter @serai/cli dev bench-run --corpus packages/bench/corpus/public --json
```

Plain output is a compact table with scenario id, decision lens, composite score, pass status, known-gap marker, hard-violation count and verdict, preceded by one `red:` line per reason the run failed. `--json` emits the full `BenchCorpusResult` fields (including `verdictCounts`, `knownGaps`, `aggregateFloor` and `failures`) plus CLI metadata: compact rows, aggregate counts, corpus directory, determinism note, and the `hub_bench_run` receipt.

The command exits `0` when the corpus passes, `1` when it fails (a scored scenario missed its bar, a known gap moved off its pin, or the declared aggregate floor was missed), and `4` when nothing was scored, so CI can call it directly.

## The bench can go red (HUBREV-P2)

Until 2026-09-24 a `knownGap` scenario was `passed: true` by fiat and dropped out of every aggregate, no aggregate floor existed, and the public corpus scored 1.0000 with seven retrieval subsystems switched off. Four mechanisms replace that:

- **Pinned known gaps.** A `knownGap` must carry `knownGapReason` and `expectedComposite` (plus `expectedViolationCount`, default 0), and the pin must be a real shortfall; `loadCorpusDir` rejects anything else. Each result carries a `verdict`. A gap that scores its pin (within `BENCH_KNOWN_GAP_TOLERANCE`) is `EXPECTED_SHORTFALL`: reported, `passed: false`, outside the scored mean. A gap that regresses, improves past its pin, starts passing, or is unpinned is a breach and turns a baseline run red. Pins are recorded under `DEFAULT_TUNING`, so a candidate arm reports breaches without failing on them (closing a gap is what a candidate is for). When a gap moves, re-pin it or, if it now passes, drop `knownGap` and let it gate; every breach message names the file to edit (see "Re-pinning a known gap" below). Pins are exact by default. Donor pins are `knownGapPinMode: "at-least"` floors instead: donors run on the whole demo dataset with borrowed query shapes, so an unrelated demo row can move them (one ordinary memory lifts `donor-tau-policy-tool-order` from 0.1538 to 0.5334). For them, still short and no worse than pinned is the expected outcome; a regression or a closed gap still breaches. A floor that rose past its pin by more than the tolerance says by how much (`knownGapFloorImprovedBy` on the result) while the verdict stays `EXPECTED_SHORTFALL`. Floors are for scenarios built in code only: `loadCorpusDir` rejects `knownGapPinMode: "at-least"`, so one edited JSON field cannot turn an exact corpus pin into a floor.
- **Aggregate floor.** `runCorpus(..., { aggregateFloor })` fails a run whose scored mean composite is under the floor, even when every scenario clears its own `minScore`. The public corpus declares `BENCH_PUBLIC_CORPUS_AGGREGATE_FLOOR`, which is the frozen SystemEval `l0_composite` floor; `hub bench-run` applies it to the default corpus. The `measure:*` collector folds the same pins into `l0_composite` (a moved gap lowers its pass rate).
- **Arm contrast.** `src/arm-contrast.ts` registers one claim per retrieval subsystem: the knob values that switch it on and off, and the scenarios that say the two arms must differ. `test/arm-contrast.test.ts` runs every claim in the bench suite and fails when a claimed scenario cannot tell the arms apart (a composite delta inside the SystemEval noise band and no removed violation), when the ON arm is worse, or when a scenario is missing. A disabled, severed or no-op subsystem looks exactly like its OFF arm, so it turns this red.
- **Vector arm.** `retrieval.cosineFloor` only rejects vector-provider candidates, and the synchronous runner never produces one, so no public scenario could see the floor at any value. `src/vector-arm.ts` runs in-code scenarios through `retrieveForContextWithVectors` with a fixture cosine injected at the host seam (`SemanticVectorScorerFactory`); the real ranking, floor and budget walk run unchanged.

| subsystem (knob) | ON arm | OFF arm | claimed scenarios |
|---|---|---|---|
| authority context (`retrieval.authorityContextEnabled`) | 1 | default 0 | the three `authority-*` known gaps, `generated-conflicting-authority-17` |
| authority demotion (`retrieval.authorityDemotionEnabled`) | 1 | default 0 | same four |
| explicit supersession drop (`retrieval.explicitSupersessionDropEnabled`) | 1 | default 0 | `authority-mutual-supersession-no-current-side`, `authority-supersedes-current-outranks-retired` |
| entity anchoring (`retrieval.entityAnchorEnabled`) | 1 | default 0 | `rank-entity-anchor-named-system` (known gap, `corpus/contrast`) |
| slug exact match (`retrieval.slugExactMatchEnabled`) | default 1 | 0 | `rank-slug-exact-match-bare-slug` (gating) |
| usage feedback (`retrieval.usageMaxBoost`) | default 0.15 | 0 | `rank-usage-feedback-breaks-relevance-tie` (gating) |
| vector arm (`retrieval.cosineFloor`) | default 0 | 0.99 | `vector-arm-semantic-neighbour-admitted` (gating, vector arm) |
| cosine floor as noise filter (`retrieval.cosineFloor`) | 0.3 | default 0 | `vector-arm-weak-neighbour-floored` (known gap, vector arm) |

Which gate sees what:

- `pnpm test` (the bench suite, in `verify:fast` for any bench or core change and in `verify:full`) runs every claim, so it goes red when any of the 7 subsystems is severed.
- Default `hub bench-run`, `readiness:offline` and `pnpm measure:system` execute the existing eight registered ON/OFF claims and retain their per-scenario observations. The `serai.l0-diagnostic-coverage.v1` companion identifies scenarios outside the primary scalar corpus, missing contrasts, known-gap pins and corpus independence limits. Fixed registry arms remain distinct from an incumbent/candidate comparison.
- The synchronous release L0 collector preserves its public scalar and carries the same diagnostic contract with unexecuted contrasts marked `NOT_MEASURED`. Release readers expose `INCOMPLETE` diagnostic coverage separately; a numeric L0 floor cannot establish the missing mechanisms. Serialized summary booleans cannot replace the raw observations or shrink the registered denominator.

A claim detects a subsystem that is off, severed or a no-op. A claim with `onMeetsBar` also needs the ON arm to meet each claimed scenario's own bar: ON beating OFF while still short of it is `WEAKENED` (ranked between `NO_CONTRAST` and `INVERTED`), and the claim fails. The arm-contrast test requires `onMeetsBar` on exactly the claims whose ON arm passes every claimed scenario on the healthy code; today that is all eight, so each authority claim also proves its ON arm closes the gap it targets. The original entity-anchor and usage scenarios remain exact tie-breaks that any boost above zero closes. Their limitation stays explicit.

`pnpm measure:system` additionally runs source-grounded `context-sensitivity` families at disabled, epsilon, 10%-strength and reference settings, including dense lexical competition, binding token budgets and recorded authority conflicts. Four strength checks distinguish useful reference strength from a nonzero effect; two authority controls protect recorded scope, and two characterization cases retain measured reference shortfalls. They produce per-condition evidence, not a pooled advantage score, and change no production knob or existing bar.

The separate `source-held-out` corpus contains twelve source-first tasks over eight RFC documents, seven declared source lineages and no inherited demo rows. The mixture audit checks source/template split leakage, passage/label drift, duplicates and answer markers. The holdout stays outside the frozen public mean and outside sensitivity design. Its current ordering shortfalls remain failures rather than relabeled successes. See [`OFFLINE_CONTEXT_EVALUATION.md`](../../docs/OFFLINE_CONTEXT_EVALUATION.md) for interfaces, admission semantics and limits.

### Re-pinning a known gap

`pnpm --filter @serai/bench repin --scenario <id>` (or `--all-breaches` for every breached known gap) measures the gap under `DEFAULT_TUNING` and prints its old -> new pin. It only reports (`--dry-run` says so explicitly); add `--write` to rewrite the pin, which changes only the `expectedComposite` / `expectedViolationCount` lines of the scenario's JSON. It refuses, with exit 1 and the measured score, a pin that lives in code (donors, the generator template, the vector arm; it names the place to edit) and a gap that now meets its bar (drop `knownGap` instead). A public-corpus pin also prints the digest re-bless reminder below.

A breach message ends with the place to edit. There are five, one per corpus:

| corpus | where the pin lives | after editing |
|---|---|---|
| `corpus/public` | the scenario's JSON (`expectedComposite`, `expectedViolationCount`) | re-bless `l0.public_corpus.digest` in `.bench/baselines/accepted.json` (recompute with `publicCorpusDigest`); `pnpm test` does not check it, `perf:compare` / `perf:gate` do |
| `corpus/contrast` | the scenario's JSON | nothing else |
| `corpus/generated` | `CONFLICTING_AUTHORITY_EXPECTED_COMPOSITE` in `src/generate/templates.ts` (one constant for every seed) | regenerate the checked-in files with `gen:l0` (the regeneration test compares them byte for byte) |
| donors | the `gap` block of the scenario in `src/donors.ts` | nothing else |
| vector arm | `createVectorArmScenarios` in `src/vector-arm.ts` | nothing else |

Re-pin to the measured value only when the move is intended, and say why in the commit. A REGRESSED breach is a retrieval regression until shown otherwise. An UNEXPECTED_PASS means the gap closed: remove `knownGap` and its pins so the scenario gates.

`corpus/contrast` holds scenarios that exist only to back a claim about a dark subsystem (today: entity anchoring). They are pinned known gaps kept out of `corpus/public` on purpose: strict offline readiness (`readiness:offline --strict`) fails a candidate on any public gap it leaves open, so a public entity-anchor gap would fail the L2 `hub-v2` candidate, which deliberately leaves entity anchoring to `hub-v2e`. Promoting a contrast scenario into `corpus/public` is that same adjudication call.

## Determinism

`hub bench-run` takes one timestamp snapshot at command start and passes it to `runCorpus` as `scoredAt`. Each scenario then freezes `Date.now()` and no-arg `new Date()` to `scenario.dataset.nowIso` while building and rebuilding frames. This keeps recency-sensitive context fields deterministic without weakening the stability scorer.

## Durable-authority scenario family

Until this family landed, no scenario in `corpus/public` or `corpus/generated` set `supersedes`,
`invalidAt`, `provenance: "inferred"`, or a `confidence` below `1`. Every conflict scenario encoded
its conflict as English prose (`"...is deprecated. Do not use..."`), so the only thing the
`retrieval.rank` lens actually measured on a conflict task was `polarityMultiplier`'s keyword regex
(`packages/core/src/retrieval/scoring.ts`) firing on the word the generator had written into the
record *title*. The durable authority machinery — `collectLiveSupersededIds` and
`isTemporallySearchable` (`packages/core/src/retrieval/records.ts`), `authorityScoreFactor` (`packages/core/src/retrieval/scoring.ts`) and
`explicitlySupersededRecordIds` (`packages/core/src/retrieval/admission.ts`), and the INV1
inferred-fact filter — was unreachable from the corpus. A candidate that read authority correctly
scored exactly the same as one that ignored it.

Four hand-authored scenarios now carry real durable edges:

| scenario | durable state under test | reaches |
|---|---|---|
| `authority-supersedes-current-outranks-retired` | `memory.supersedes` on the live row | `collectLiveSupersededIds` → `authorityScoreFactor` retired-id demotion |
| `authority-invalid-at-decoy-withheld` | `memory.invalidAt` already in the past | `isTemporallySearchable` record-assembly filter |
| `authority-inferred-fact-never-federated` | `fact.provenance: "inferred"` + `confidence: 0.3` | INV1 fact filter, and `authorityScoreFactor`'s `confidence <= 0.5` leg |
| `authority-mutual-supersession-no-current-side` | two rows that supersede each other | `explicitlySupersededRecordIds`'s two-way rule (both sides drop) |

**Authoring rule — the decoy must not be free.** No indexed field contains `deprecated`, `retired`,
`stale`, `obsolete`, `legacy`, or `do not use`, and paired rows share a `createdAt`, so neither the
polarity regex nor a recency tiebreak can resolve a scenario. Beyond that the rule is scoped to the
rows that actually *compete*, because record assembly (`buildSearchableRecords`) withholds some rows
before ranking ever sees them:

- **Rows that reach ranking together, same kind:** byte-identical *retrieval title*
  (`${namespace}: ${subject}` for a memory, `${entityType}:${entityId} ${predicate}` for a fact), so
  the lexical scorer has nothing to separate them —
  `authority-supersedes-current-outranks-retired` and
  `authority-mutual-supersession-no-current-side`.
- **Rows that reach ranking together, different kinds:** a fact and a memory can never tie on title
  (the two title shapes differ by construction), so the rule is instead that the grade-0 decoy
  covers at least as many task terms as the row that must beat it — `authority-inferred-fact-never-federated`,
  where the decoy is strictly richer (8/8 task terms against the confirmed fact's 4/8).
- **Rows a filter withholds before ranking:** the withheld row must be a byte-identical twin of a
  survivor, graded 0, and named in `mustNotInclude` — `authority-invalid-at-decoy-withheld` and the
  inferred fact. Here the discrimination is the filter, and the title twin is what proves the filter
  is doing work a ranker could not.

`test/authority-corpus.test.ts` pins each of these against the REAL record assembly (not a
reimplementation of its filters), plus a per-scenario map of which guard bites where so no scenario
can end up unguarded. It also *falsifies* each mechanism: strip the `supersedes` edge, the
`invalidAt` stamp, or the `confidence: 0.3` band, or break the mutual edge into a one-way one, and
the scenario stops resolving — which is what makes the durable signal, and nothing else, the thing
being measured.

**They are pinned shortfalls, not gating passes.** Three of the four fail under `DEFAULT_TUNING` —
that is the point, and it is why they carry `knownGap` naming the dark knob that would close them,
plus the exact shortfall they are pinned at (`expectedComposite`, `expectedViolationCount`). Do not
tune a knob on to make them pass; the numbers below are the measurement, and a run where they move
is red until someone re-pins or promotes them.

| scenario | `DEFAULT_TUNING` | `retrieval.authorityContextEnabled=1` | `retrieval.explicitSupersessionDropEnabled=1` |
|---|---|---|---|
| `authority-supersedes-current-outranks-retired` | composite 0.858 (nDCG@5 0.631) | 1.000 | 1.000 |
| `authority-invalid-at-decoy-withheld` | 1.000 (gating; already correct) | 1.000 | 1.000 |
| `authority-inferred-fact-never-federated` | 0.858 (nDCG@5 0.631) | 1.000 | 0.858 |
| `authority-mutual-supersession-no-current-side` | 2 hard violations | 0 violations | 0 violations |

Read the table as an attribution, not a score: the supersession-drop arm fixes the two supersession
scenarios and does nothing for the low-confidence one, so the two mechanisms the single
`retrieval.authorityContextEnabled` knob bundles are now separable on the offline corpus.

### `conflicting-authority` generator template

`gen:l0 --template conflicting-authority` is the durable-edge twin of `conflicting-evidence`. Same
shape, but the conflict is a `supersedes` edge instead of prose, all three rows share one subject
and one `createdAt`, and the two grade-0 decoys split the mechanisms: one is retired by the durable
edge, the other merely carries `confidence: 0.3`. Every seed reproduces the split above — 0.858
under defaults, 1.000 under the demotion arm, 0.858 under the drop arm.

The shared `memory()` helper in `src/generate/templates.ts` now takes `confidence` and `createdAt`
per row (`supersedes`, `validAt`, and `invalidAt` were always settable; no template had used them).
`supersededBy` and `provenance` are deliberately not exposed: neither is a `MemoryRecord` field, and
`buildSearchableRecords` never writes `metadata.supersededBy` for a memory or a fact.

### `authorityOrder`

`BenchScenario.authorityOrder` was declared and validated but set by zero scenarios **in
`corpus/public`** — only by the in-code donor adaptations in `src/donors.ts` (ten of them, e.g. the
`<kind>:<id>` form at `donors.ts:696`), which `src/l2/report.ts` already consumes. The public corpus
never carried one.

Three of the four scenarios in this family fill it, using the `<kind>:<id>` convention already used
by the v8 L2 battery (`memory:…`, `fact:…`, `document:…`), ordered most- to least-authoritative and
naming every overlay row it adjudicates. `authority-mutual-supersession-no-current-side` deliberately
**omits** it: the label is a claim about which row wins, and a two-way supersession has no current
side — inventing an order there would contradict the scenario's own graded labels (both `0`) and
would read as ground truth to any consumer of the diagnostics report. Its absence is pinned by
`test/authority-corpus.test.ts`. This is the diagnostic label the spec's *Label selectively* rule
(`docs/architecture/context-v5-frame-relevance-spec.md` §3.1 — "Reserve stale/conflict warnings for
items that earn them: age, supersession state, low band") needs in order to be checkable: the three
signals it names map onto `invalidAt`/`createdAt`, `supersedes`, and `confidence`, which are exactly
the fields this family makes present in the corpus.

## L1 hint-quality (before/after) — skills.continuous-learning.v1 D4

`computeL1Metrics` (`src/l1.js`) scores a single recorded session bundle
(`BenchSessionBundle`: traces + retrieval usage + skill usage + receipts) into
counterfactual quality rates. Two of them gate the skill-hint injection loop:

- **`hintHitRate`** — of the skill hints that were *selected*, the fraction whose
  skill later shows a **helped** outcome (`skillUsage.outcomes.helped > 0`) inside
  the session's trace window.
- **`badHintRate`** — of the selected skill hints, the fraction whose skill shows a
  **misled** or **stale** outcome (`skillUsage.outcomes.misled|stale > 0`). A hint can
  be both helped and bad, so `badHintRate` is tracked independently of `hintHitRate`.

Both are computed **from `skillUsage.outcomes`**, never from hint counts or scores —
pinned by `test/l1.test.ts` ("hint metrics are outcomes-sourced"). That is what makes a
before/after comparison across a D1+D2 embedding change meaningful: the same hinted skill
with flipped outcomes flips the metric.

**Reference baseline (deterministic fixture).** The canonical synthetic session in
`test/l1.test.ts` ("computes known rates from a synthetic session") is the reproducible
anchor for the metric shape:

| metric | value | numerator / denominator |
|---|---|---|
| `hintHitRate` | `0.5` | 1 / 2 selected hints helped |
| `badHintRate` | `0.5` | 1 / 2 selected hints stale-or-misled |

**Recording a real before/after.** A live L1 number needs recorded dogfood sessions:
capture bench traces (`hints.skills` decisions) + `skill_usage_records` for a session, feed
them to `buildSessionBundle` (`src/l1-collect.js`) → `computeL1Metrics`, and log
`hintHitRate` / `badHintRate`. Do this once before the D1 remote-embedding + D2 ANN retrieval
flip and once after; per ADR D4 a **regression on `badHintRate`** blocks the product-wide
defaults-flip follow-up (D8). No hard CI gate is wired here yet (the live corpus of recorded
sessions does not exist in-repo); the metric + fixture baseline are the substrate a gate would
assert against.

## System-eval / measure step

The L0 corpus above is one floor inside the larger **measure step** under
`src/system-eval/` — the frozen-reward scoring layer that gates the overnight
optimization ratchet. It has two coupled lanes: the perf **full gate**
(`src/system-eval/perf/`, verbs `pnpm perf:capture|compare|gate|protect`) and the
inner-loop **probe** (`src/system-eval/run.ts` + `score.ts`, the augmented-Tchebycheff
composite over the sacrosanct `spec.ts` reward). It also covers the protected-artifact
re-stamp rule, the truth-harness list and their cost tiers, the `measure:all`
orchestrator and its single `commitReady` verdict, the delay-attribution ledger and
dogfood cadence, and the `.bench` commit policy (D1) / `envMatch` decoupling (D2).

Full runbook: [`docs/MEASURE_STEP.md`](../../docs/MEASURE_STEP.md).

## L2 battery identity — `battery-manifest.v2`

`computeL2BatteryManifest` (`src/l2/battery.ts`) mints the content identity that binds an L2
run report to what it actually executed (`report.batteryDigest`, pinned for the release
battery by `L2_RELEASE_BATTERY_DIGEST`).

Schema v1 hashed `task.json` + the **direct** checker file + `fixture/**`. That left three
classes of drift invisible to the digest:

- **`setup.ts`** — executed while materializing every cell workdir, never hashed.
- **The checker import closure** — `battery/v9` task checkers are one-line
  `export { check } from "../_checker.js";` re-exports; the expected values and reward logic
  live in the battery-level `_checker.ts`, which v1 never saw. Editing it changed what 20
  tasks scored without changing a single digest.
- **Any other task file** — a seed file, a second helper module, anything an author adds.

**`serai.l2.battery-manifest.v2`** (`L2_BATTERY_MANIFEST_SCHEMA_VERSION`) closes all three:

1. every file in the task directory, recursively (task.json and its `hubSeed`, the checker,
   `setup.ts`, fixtures, seeds, helpers);
2. plus the **transitive** relative-import closure of the checker and `setup.ts` entry points,
   bounded to the battery root — this is what pins `_checker.ts` / `_shared.ts`;
3. with the schema version itself inside the hashed payload, so a v1 digest can never be
   mistaken for a v2 digest of the same content.

Two deliberate boundaries: a specifier whose lexical target **escapes the battery root**
(`../../../src/l2/types.js`) is runner code tracked by `codeVersion`, not battery content — it
is skipped without resolution, so a battery copied out of the repo keeps its identity. A
specifier that stays **inside** the battery root but resolves to nothing throws
(`... dependency '<spec>' referenced by <file> does not resolve to a file`) rather than hashing
a hole. Reports carrying a pre-v2 digest are named explicitly by
`evaluateL2ReleaseEvidence` via `L2_LEGACY_RELEASE_BATTERY_DIGESTS` ("minted by a superseded
battery-manifest schema") instead of reading as a bare mismatch.

**Rotating the pin:** any battery/v1 content edit changes `L2_RELEASE_BATTERY_DIGEST`. Compute
the new value with `computeL2BatteryManifest(battery/v1).digest` and rotate it with the battery
version in one reviewed change; append the superseded value to
`L2_LEGACY_RELEASE_BATTERY_DIGESTS` only when the *schema* changes, not when content does.

## Checker certification

A battery task only measures anything if its checker **accepts a correct answer and rejects a wrong
one**. That is not free: a checker that always fails scores every arm at zero and looks like a
finding. `test/l2/checker-fixture-harness.ts` runs one task's fixture set (positive / negative /
exploit / metamorphic dirs under `test/l2/checker-fixtures/<taskId>/`, materialized into a temp
workdir on top of the task's own `fixture/` + `setup.ts`), and
`test/l2/checker-certification.ts` is the corpus-wide bookkeeping on top of it.

Three statuses per task:

- **certified** — has a two-sided fixture set that the real checker runs green.
- **known-broken** — listed in `KNOWN_BROKEN_TASKS`: the checker demands a literal the agent is
  never shown. Each entry declares its `checkerOnlyLiterals`, and the test **proves** the claim —
  every literal must appear in the checker source and must NOT appear in the agent-visible surface
  (prompt + `hubSeed` + workdir fixture bytes). These tasks carry a `negative-best-honest-attempt`
  fixture: the artifact a correct agent could actually build, asserted to be rejected. Writing a
  positive fixture for them would mean copying the checker-only literal in, which measures the
  fixture author, not the agent.
- **uncovered** — no fixture set yet.

Fixture sets live under `test/` and are synthesized into temp dirs, so **adding them never
perturbs `battery-manifest.v2` digests** — nothing under `battery/` is touched.

Coverage is a ratchet, not a pin: `CERTIFIED_FLOOR` / `TOTAL_CERTIFIED_FLOOR` in
`checker-certification.test.ts` assert `>=`, so certifying more tasks is always safe and dropping a
fixture set fails. Duplicate task ids across battery versions (`l2-conv-commit-format` is in both
v1 and v2) resolve to the **newest** battery that declares the task, because the fixture corpus is a
flat `<taskId>` namespace.

## Errata — battery-v10 hub-lift readout (2026-08-08)

Applies to [`docs/architecture/hub-bench-l2-battery-v10-readout.md`](../../docs/architecture/hub-bench-l2-battery-v10-readout.md)
(2026-07-18) and every downstream quote of it, including
`reports/hub-lift-evaluation-experiment-design-2026-08-07.md`. Source: the 2026-08-08 GPT-Pro
verification campaign, meta-finding M5 — the two 240-cell report JSONs were recovered on disk
and the statistics reproduce bit-exact (−17.50pp / −19.17pp). Four corrections:

1. **Two tasks DID favor hub-on — not zero.** The readout's "No task in either run had hub-on
   beat hub-off (best case: tie)" is wrong as written. The direction of the headline is
   unchanged; the absolute claim is not.
2. **Ten paired-zero clusters, not nine.** Removing the noninformative clusters therefore
   rescales −17.5pp over 30 tasks by 30/20, giving an informative-cluster mean of
   **≈ −26.3pp** — not the −25.0pp (30/21) figure in the experiment-design report.
3. **The "replication" is pseudo-replication, worse than stated.** Beyond sharing all 30
   tasks, arms, reps, seed, model, and reasoning setting, the two runs are **26 runner commits
   apart**. They do not replicate a fresh task sample, and they do not hold the runner
   constant either.
4. **Every cost field in both runs is zero.** No v11 budget, cost-per-cell, or spend estimate
   may be quoted from these runs. A fresh cost smoke run is **mandatory** before any v11
   budget number is stated.

## Gotchas

- **bench-l2 embedding rows key on the CHUNK id, not the document id.** When
  seeding or asserting against `embedding_docs`/retrieval fixtures, join on the
  chunk id — a document-id join silently matches nothing and reads as an empty
  (perfect-scoring) substrate. Recorded from the cerebras-t1 runs (2026-07-30).
