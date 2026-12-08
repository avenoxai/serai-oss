# Jev measurement lab — issue-43

Offline/internal bench tooling; not a hub command, policy gate, SDK surface or production integration. Nothing in this directory promotes an arm. `SERAI_JEV_ENABLED` is off unless its value is exactly `1`. Disabled `live`, `fake` and `evaluate` return before opening input/output, reading keys or constructing a transport. Analysis never has a transport parameter.

## Run the authored starter

From the repository root, with its normal workspace dependencies installed:

```sh
pnpm --filter @serai/bench exec tsx src/jev/cli.ts dry-run --workspace ws_measurement --code-version YOUR_COMMIT --tuning-version YOUR_RESOLVED_TUNING
SERAI_JEV_ENABLED=1 pnpm --filter @serai/bench exec tsx src/jev/cli.ts fake --workspace ws_measurement --code-version YOUR_COMMIT --tuning-version YOUR_RESOLVED_TUNING --out /tmp/jev-fake.jsonl
pnpm --filter @serai/bench exec tsx src/jev/cli.ts analyse --workspace ws_measurement --input /tmp/jev-fake.jsonl
```

`pnpm --filter @serai/bench jev <command> ...` is the package-script shorthand for this CLI.

Use unique output paths: writes are exclusive, mode `0600`, with each draw fsynced. The default starter is 30 paired items / 15 leakage groups / 180 request cells / 2,160 attempts at K=12. Its labels are explicitly agent-authored; it **must not produce a quality certificate**. Fake results prove execution and schema only, never Jev latency, accuracy or price. The dry-run dollar interval is a 1–4 UTF-8-byte/token planning heuristic at the preregistered price, not a tokenizer bound or current vendor quote. There are no retries. The runner is sequential by design; throughput is not a benchmark here.

For a live run, replace `fake` with `live` and supply `TYPESAFE_API_KEY` through the operator's secret environment. No key is accepted in a file or argument. Missing keys fail before a request. The estimate is printed before client construction. Never run live mode in tests or CI. `--input` accepts a reviewed scenario array; `--split` selects its single declared partition; `--seed` defaults to 43. `--wording` accepts a development wording JSON matching `WORDING` in `src/jev/plan.ts`. Pin code and the **actually resolved** tuning identity; this tool does not silently resolve/default tuning.

## Labels, existing data and J6

`labels.v1.json` is the checked-in F1–F7 / J1–J13 source and contamination map. It is not a production audit. The executable native adapters deliberately cover the two usable entry points, not imaginary ETL for missing ledgers:

```sh
pnpm --filter @serai/bench exec tsx src/jev/cli.ts bench-drafts --workspace ws_measurement --input corpus/public --out /tmp/jev-bench-drafts.json
pnpm --filter @serai/bench exec tsx src/jev/cli.ts j6-export --workspace ws_measurement --input /private/reviewed-j6-export.json --out /private/jev-j6-drafts.json
```

Paths above are interpreted from the bench package working directory. `bench-drafts` calls the real L0 dataset/frame builder and records its actual incumbent order. It exports incomplete drafts: fill Turkish text, review unsorted presentation candidates, retain acquisition gaps, and adjudicate before scoring. An absent candidate label is not grade zero. Original `echo` annotations remain agent provenance.

`j6-export` takes `HistoricalRecord[]`: `{workspaceId,id,groupId,recordedAt,record,summary?:{en,tr},label?}`. `record` is the existing core `GovernanceEligibilityRecord`, not an invented SQL row shape. The API can additionally receive the real classifier context; preserve that source snapshot with the operator's export. It invokes the actual `classifyGovernanceEligibility` and returns the classifier version, reason counts, unknown-only scenarios, and missing-content drafts. Missing summary text cannot be recreated from receipt or hook hashes. It does not join bypass metadata onto receipts. `unknown` is abstention, not a negative label or zero accuracy. J6 reports additional review annotations and their observed correctness; the incumbent has no accuracy denominator for its unknown bucket.

`assignSplit` is an exported helper for the operator’s own partitioning script; CLI runs consume the split already recorded in each scenario.

A `Scenario` has scoped identity, a leakage group, family/seam, fixed provenance timestamp, sensitivity, natural EN/TR context and question, candidate texts, grades with reasons, and an attributed incumbent. Use singleton candidates with grade 0 or 3 for binary scrutiny/wake/equivalence/frame decisions. Use a shortlist with 0–3 grades for ordering. Starter shortlists illustrate all families; they are not comprehensive seam-specific decision corpora.

All labels require an attestation before they become gold, including those declared `human`:

```ts
label.adjudication = {
  annotators: ["operator-verified-human-A", "operator-verified-human-B"],
  adjudicator: "independent-human-C",
  evidenceHash: hash(operatorRetainedAnnotationEvidence),
  labelHash: hash({ value: label.value, why: label.why, origin: label.origin }),
  rationale: "The independently reviewed evidence supports this grade because ..."
};
```

These fields verify consistency, not real-world identities or reviewer independence; the operator must verify and retain the evidence. Agent, heuristic, confounded outcome and missing origins remain visible after adjudication. NULL/unknown/ignored exposures never become negative gold. No exposure writer is changed. The label map budgets a 50-group pilot, then 200 independent groups per ordinary family / 500 for F3/F4, at an explicit six total human-minutes per item planning assumption. Calibration requires additional disjoint data; these minima are not power certificates. Duplicate templates/translations/null variants stay in one group. Existing public corpora are exposed development evidence, not an IID population sample.

## What analysis means

Every draw stores raw response, requested/answered model, request hash, answered-model input hash, status and elapsed time. A model mismatch is invalid evidence even if its JSON is valid. Mixed model versions kill the combined reading. Torn final JSONL rows are excluded; interrupted runs remain incomplete and never automatically resume/re-ask. Successful raw answers are revalidated against the stored question, with optional `type`, required documented fields including Score `legend`, exact distributions, and recorded extra fields.

Report the all-attempt 150 ms miss rate beside success-only percentiles. Timeouts contribute the hard budget; fast rejections contribute their elapsed duration but are always misses. At 0<n<100 nearest-rank p99 is just the maximum. This offline timing cannot authorize network traffic on hooks.

Ordering reports nDCG@5 and recall@10 (grade>=2), fixture/presentation/incumbent/random-mean baselines, plus both lift deltas. Source fixtures may not be relevance-sorted; an unconditioned seeded presentation shuffle may coincidentally be optimal. Null shortlists have separate exit accuracy, not a fake zero nDCG. Protected contradictory sources must not be demoted. No frozen L0 scorer or reward is edited.

K repeats estimate per-question spread, sample SD, modal-label flip frequency, threshold crossing and minority-side abstention width. A tied split uses both sides. The expanded half-range supplies a floor even without a crossing, while the zero-crossing upper bound describes a rate, not a probability-space width. K=12 without a crossing proves only that none was observed. Reliability uses the first draw only; repeats do not create more labels. Choice correctness and candidate relevance are distinct events. Score's expected index is used for ordering, not as a probability; calibration uses relevant/support probability mass. Noul decisiveness `abs(2p-1)` is never averaged with Choice/Score confidence.

Turkish comparisons are paired TR-minus-EN differences, with seeded group bootstrap intervals and explicit n/groups/crosses-zero/underpowered fields. Ordering and null-exit metrics are not pooled. Tag breakdowns compare different item sets, not writing styles. Exploratory intervals on exposed development data are descriptive only.

## Calibration and held-out protocol

Export one primitive/event's `probabilities` rows from `analyse`. The `calibrate` command takes a calibration-split row array plus a **different** validation-split row array:

```sh
pnpm --filter @serai/bench exec tsx src/jev/cli.ts calibrate --workspace ws_measurement --input /private/choice-training.json --validation /private/choice-validation.json --out /private/choice-map.json
pnpm --filter @serai/bench exec tsx src/jev/cli.ts analyse --workspace ws_measurement --input /private/validation-independent-run.jsonl --calibration /private/choice-map.json
```

Group-balanced isotonic fitting needs >=200 groups, or >=500 for `--question-hash`, and >=20 groups in each class. Validation needs >=200 disjoint groups. Maps are tied to workspace/model/primitive/event/wording, optionally the question, and content hashes. Changing any identity invalidates reuse. Reliability includes positive-label prevalence and a per-block fake-run diagnostic flag, Brier/log loss, binwise ECE and a seeded conditional independent-Bernoulli noise-floor simulation; that simulation is not an empirical label-noise estimate. Bin residual bounds plus mapped minority-side variability form a conservative engineering abstention envelope, **not conformal per-item coverage** or a distribution-shift guarantee. Missing fits, unsupported regions, failures and insufficient repeats abstain and remain in coverage denominators. A withheld negative never removes an incumbent positive.

Select a shape/language/threshold on development only; calibration and validation remain disjoint. The five threshold columns use the preregistered family false-positive/false-negative costs. Before evaluation, the independent operator seals a new grouped set, freezes one recipe, and withholds the key, plaintext, results and claim directory from the iteration process:

```sh
# Operator environment only: SERAI_JEV_EVAL_KEY is 32 random bytes encoded as 64 hex characters.
# SERAI_JEV_EVAL_STATE_DIR is a fixed, operator-only directory, never writable by the iteration lane.
pnpm --filter @serai/bench exec tsx src/jev/cli.ts seal --workspace ws_measurement --input /private/heldout.json --out /private/heldout.sealed.json
pnpm --filter @serai/bench exec tsx src/jev/cli.ts freeze --workspace ws_measurement --input /private/development.jsonl --family F1 --shape noul --language en --threshold 0.5 --commitment SEALED_COMMITMENT --out /private/recipe.json
SERAI_JEV_ENABLED=1 pnpm --filter @serai/bench exec tsx src/jev/cli.ts evaluate --workspace ws_measurement --input /private/heldout.sealed.json --recipe /private/recipe.json --out /private/evaluation.encrypted.jsonl
pnpm --filter @serai/bench exec tsx src/jev/cli.ts report-heldout --workspace ws_measurement --input /private/evaluation.encrypted.jsonl
```

For thresholded families, freeze the `--calibration-id` too. `evaluate --fake` is an operator-only plumbing exercise and still consumes that set. Consumption is an exclusive workspace+commitment claim **before decryption**; changing output names does not permit retries. Failure consumes the set. Each draw and the final run are AES-256-GCM encrypted; only the operator can replay them. Ordinary planning/analysis cannot open a held-out set. The operator must keep every development/wording-selection group out of the sealed set, not merely the final source run. AES and exclusive files do not protect against a privileged operator who deliberately shares keys or deletes claim records; use separate OS identities/ACLs, not a cooperative CLI flag as the security boundary.

## Shadow reader, retention and issue-42 handoff

`shadow --input batch.json --recipe recipe.json [--calibration map.json]` accepts `{run,sidecars}` from an operator-owned importer. `Run` is the stored measurement DTO; each `ShadowSidecar` references its workspace/cell/repeat/requestHash, a timestamp, and identical incumbent/observed decision hashes over `{order,positive}`. No new transport is called. The importer must authenticate the source; file hashes detect inconsistency, not forged history. Pure ordering needs positive incumbent-lift lower bounds, conservative harmful-top-1 group risk, coverage and failure constraints. Thresholded families additionally need a frozen valid calibration and positive asymmetric-cost lift. Require complete K12, family group minima, paired-language support, >=7 distinct evidence days, disjoint selection/calibration/evaluation groups, and the sealed source-set commitment. `registeredSpec` distinguishes the pinned checked-in preregistration from an exploratory `--criteria` file. Held-out commitment/group leakage and unauthorized egress void imported evidence. Fatal defects print NO_GO; missing evidence prints INSUFFICIENT_EVIDENCE. A valid result is only GO_FOR_SEPARATE_PROMOTION_REVIEW; `PROMOTION_ENABLED` remains false.

Issue-42 was absent from the inspected main. To adopt its client, implement `Transport(request,AbortSignal)` returning the unmodified wire response, preserving abort, no retry, pinning, response model and usage. Keep this harness's deadline wrapper and validation, or prove contract-equivalent replacements with the same cases. Adapt its shadow records into the minimal sidecar/run shape without re-asking. Do not add a metric source enum or migration here.

Only authored/public bench context is eligible by default. Real/internal content requires `--allow-real-data`; restricted content is rejected even then. Review exports before setting the flag: provenance/sensitivity declarations are operator attestations, not automatic discovery of real data. Only context/question/candidate ID+text go to the vendor; credential references, known secrets, emails and URL paths/queries are redacted and text is truncated. Redaction is not a general PII or semantic secrecy guarantee. Never provide raw ledger dumps, private payloads, secrets or restricted documents disguised as authored context.

Journals stamp a 30-day local expiry. The operator must enforce deletion and backup lifecycle; no daemon or automatic destructive cleanup is added. Deleting a local journal cannot delete a vendor copy. Vendor retention/hosting terms require a separate operator review before any real content is opted in. Sealed raw answers and annotation evidence remain operator-only. No production key, data, model call or migration was used to author this PR.
