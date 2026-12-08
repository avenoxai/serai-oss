# Issue-37: offline admission and bounded proposal increment

Status: **development tooling, not an autonomous promotion loop**. This increment
adds a falsifiable offline observation and a reproducible source of tuning
candidates. It does not enable a scheduler, run an agent, claim measured utility,
issue a release certificate, or activate a tuning/skill.

## Frozen contracts

`runner.ts`, scorers, corpus labels, `BENCH_PROXY_WEIGHTS`, `SYSTEM_EVAL_SPEC`, U,
L2 hub-off isolation, perf goal hashes and SEC-05A are unchanged. The legacy L0
result remains available. New `offline-admission.ts` observes its executed
assertions and adds a separate, stricter status; it never makes a legacy gate
less strict. `scripts/test-registry.json` remains integrator-owned.

## Offline observation

`context-readiness.offline.v3` adds `quality` and `qualitySha256`. The quality
projection includes code/corpus identities, both effective tuning identities,
per-arm L0 observations, executed obligations and admission decisions. Timings,
raw frame hashes and tokenizer diagnostics stay outside this deterministic
projection. A matching digest proves content identity, **not trusted authorship,
model benefit, transport delivery or permission to promote**. The whole report
still contains nondeterministic timing diagnostics; hash `quality`, not the whole
report, when comparing deterministic assertions.

`incumbentTuning` and `incumbentLabel` are required. The developer CLI requires
`--incumbent <path|default>`: a full registry-complete snapshot retains its real
revision, while an override map is applied to the explicitly named registry base.
`--candidate-overrides` accepts a knob map applied onto that incumbent at revision
one; the default candidate remains the existing L2 hub-v2 profile. Neither path
resolves or authenticates a live workspace's incumbent automatically.

### What can be red or unknown

- Any observed hard violation, forbidden-memory reentry, broken citation link,
  invalid score/identity, or score below the existing scenario minimum is
  `OBSERVED_FAILURE`, even when `knownGap` or legacy `passed=true` says otherwise.
- Each decision lens has an executed obligation: positive retrieval relevance
  or an executed membership assertion for ranking; an explicit hint expectation
  (including `[]`) or membership assertion for hints; a rebuilt-frame stability
  comparison plus finite token count and ceiling when budget-eligible for frame compilation; stability for render tests; a declared, executed membership
  assertion for digest tests. Every declared include/exclude assertion must run.
  Missing evidence is `INSUFFICIENT_EVIDENCE`, not a perfect score.
- A non-failing known gap remains `KNOWN_GAP`. It is not silently admitted.

`quality.byArm` summarizes each compiled arm independently; strict gating uses
`hub-candidate`. The combined counts are display-only. Any observed failure yields
FAIL; missing obligations or no passing observations yield UNKNOWN. Known gaps do
not block PASS when at least one task passes; a run that scored nothing does.
OFF has no L0 assertion or measured agent outcome and is not counted as a third
passing observation. All outcomes retain `modelBenefit=UNKNOWN` and
`promotionEligible=false`.

The default CLI stays observational (exit 0 after successfully producing a
report). `--strict` exits 0 for offline PASS, 1 for FAIL and 4 for UNKNOWN. Invalid
input or a compiler error fails the invocation; it is not converted into PASS.
`--corpus all` includes public and generated tasks without removing known gaps.
This is an opt-in development gate, not a new default CI/release gate.
The current default L2 profile overruns the declared ceilings on
`budget-spine-survives-secret-pressure` and `delegate-purpose-brief`, so its public
strict run correctly fails. A stated candidate retaining that profile's retrieval
knobs but disabling `frame.sufficiencyGateEnabled` and
`frame.evidencePresentationEnabled` passes the public offline assertions (33 PASS,
3 KNOWN_GAP), even though the registry-default incumbent fails three authority
tasks. This is an offline reachability fixture, not a tuning recommendation.

```sh
# Use a fixture HOME; capture exit status immediately, never pipe a gate.
fixture_home="$(mktemp -d)"
gate_log="$(mktemp)"
HOME="$fixture_home" pnpm --filter @serai/bench readiness:offline -- \
  --code-version <verified-commit-or-source-digest> --corpus all --strict \
  --incumbent <pinned-incumbent.json> \
  --candidate-overrides <candidate-knob-values.json> > "$gate_log" 2>&1
gate_rc=$?
printf 'offline admission exit: %s; report: %s\n' "$gate_rc" "$gate_log"
```

## Bounded candidate generation

`src/candidates/propose.ts` generates only development proposals. Version
`retrieval-proposer.offline.v1` fixes a small numeric grid for five nongovernance
retrieval knobs: `rrfK`, `fusionMode`, `pureSemanticBoundary`,
`exactMatchScoreMultiplier`, and `defaultPerSourceSoftCap`. Every grid entry is
checked against the existing canonical tuning registry and `tuningSearchDomain`;
deprecated aliases are rejected in favor of their successors. Callers cannot replace
the grid or add control/activation fields.

The default budget is 32: prefer 24 one-knob neighbors and eight two-knob
neighbors. If a category is exhausted, fill remaining slots from other unseen
configurations. Caller budgets are integers in [1,32]. Order is deterministic
from workspace/project scope, code and corpus identities, effective parent,
parent revision, seed and search counter. Full effective tuning hashes exclude
the incumbent and already-seen candidates. Exhaustion emits
`NO_NOVEL_CANDIDATE`, never a fabricated improvement.

All incumbent overrides are preserved, not accidentally replaced by a sparse
patch against defaults. Because the existing candidate manifest accepts only
DEFAULT-relative retrieval settings, this increment rejects incumbents containing
non-retrieval or governance overrides instead of silently dropping those values.
This limitation must be removed through a reviewed manifest/actuator protocol,
not by pretending the current manifest can represent arbitrary state.

Create a request JSON (the SHA below is deliberately illustrative; replace it
with the `corpusSha256` from the matching readiness corpus):

```json
{
  "workspaceId": "ws_test",
  "projectId": null,
  "codeVersion": "replace-with-verified-source-identity",
  "corpusSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "incumbentRevision": 0,
  "incumbentOverrides": {},
  "seed": "development-run-1",
  "searchCounter": 0,
  "maxCandidates": 32,
  "seenTuningHashes": []
}
```

`projectId: null` explicitly selects workspace scope; omission fails. IDs and
code/corpus identities are supplied metadata, not authenticated claims. The
request is bounded to 64 KiB, overrides to 128 keys, and seen hashes to 4096.

```sh
pnpm --filter @serai/bench propose:candidates -- \
  --request <request.json> --out <new-run-directory>
```

The output parent directory must already exist; the run directory must not.
Existing output is never overwritten. It contains `proposal.json`, a pinned
`incumbent-overrides.json`, and candidate manifests under `candidates/` that the
existing manifest parser can read. An `INCOMPLETE` marker remains if writing
fails; a successful writer removes it after writing the summary. These are local
evidence files, not a database WORM guarantee or a trusted signing service.

The proposer does not evaluate candidates, assert their behavioral distinctness,
or feed `bench-cycle` automatically. `mechanismCoverage=UNVERIFIED` explicitly
separates different settings from exercised mechanisms. Reviewing/using a manifest
in an existing cycle does not make that cycle enforce this proposal's parent,
scope or strict-admission sidecar. Those bindings must be added before unattended
consumption. No proposal status authorizes mutation of the incumbent.

## Tests and remaining work

New tests (integrator: classify these in the test registry):

- `test/offline-admission.test.ts`
- `test/candidate-proposer.test.ts`
- `test/offline-proposal-cli.test.ts`
- `test/context-readiness-admission.test.ts`

Run them in the owning package after installing the pinned workspace dependencies
and building core. The existing readiness suite is also required, followed by the
repository's complete test, typecheck and build gates. The new integration tests
use real core/compiler functions rather than mocks.

```sh
pnpm --filter @serai/core build
pnpm --filter @serai/bench exec vitest run \
  test/offline-admission.test.ts test/candidate-proposer.test.ts \
  test/offline-proposal-cli.test.ts test/context-readiness-admission.test.ts \
  test/context-readiness-offline.test.ts
```

Remaining Issue-37 increments, deliberately not claimed by this change:

1. Mechanism witnesses, per-task obligation manifests and automatic offline
   evaluation/shortlisting with scoped parent compare-and-swap checks.
2. Shipping-renderer/transport evidence, measured cache attribution, three-arm
   topology-specific L2 analysis and independently authored held-out certificates.
3. Append-only exposure assessments and trusted, non-self-reported skill evidence.
4. Fenced scheduled jobs, worker/cell/currency budgets and resumable experiments.
5. Evidence-backed tuning authorization plus immutable skill-package persistence
   and explicit activation; SEC-05A must remain closed until its contract is met.

SDK impact: runtime-only internal bench development tooling and diagnostic file
metadata, not a new durable hub capability, template field, lifecycle action or
CLI/MCP hub verb. No public core SDK or store contract changes.
