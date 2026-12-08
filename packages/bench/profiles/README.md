# Context quality candidate

`context-quality-v1.json` is an explicit offline candidate over existing knobs. It
does not activate workspace overrides or change registry defaults. It removes
zero-evidence filler, withholds explicitly retired rows, orders superseded and
low-confidence rows below stronger evidence, and marks recorded authority state.
It does not infer retirement from contradictory prose or a claimed human origin.

Run from the repository root after building core:

```sh
pnpm --filter @serai/core build
pnpm --filter @serai/bench exec tsx src/context-readiness-offline-cli.ts \
  --code-version <commit> --incumbent default --corpus quality \
  --candidate-overrides profiles/context-quality-v1.json
```

`quality` evaluates the frozen public and generated corpora plus the new golden
cases. Specify a saved incumbent tuning file instead of `default` to compare the
same deployed overrides across revisions. Reports identify both tuning snapshots,
the corpus, and the measured serialized frame bytes. They also count forbidden
memory and fact reentry outside retrieval, labeled relevance and unexplained items.
Unlabeled items have unknown relevance; these observations do not measure actual
agent use, provider-billed tokens, transport wrappers or model success.

The frame remains `context-frame.v1`. Under this candidate, selected items carry
`metadata.match`; annotated memory items also carry their recorded `metadata.source`.
Admission receipt drops add `sourceKind`, and hydration hints explain supersession
withholding. Full hashes, citation links and resource resolver shapes are unchanged.
In-memory compiled collections omit explicitly retired facts/memories; the bounded
SQL case below still needs collection-level parity. Durable history remains
available through history reads or a fresh compile with the supersession knob set
to zero.

## Production activation recommendation

**Keep the complete profile offline.** The native authority fixes are suitable for
review, but the four-knob combination is not yet justified as a production default
or workspace activation. No default or workspace override is changed here.

Native demotion and supersession admission now use the complete scoped, live,
audience-readable record assembly. A hidden or inferred superseder cannot demote a
visible record, a self-edge does not retire its own record, and a bounded SQL result
window cannot erase a readable replacement's authority. Forward and reverse edges,
two- and three-record cycles, chains, half-open validity boundaries and unretired
contradictions are exercised in `packages/core/test/retrieval-authority-adversarial.test.ts`.
The existing demotion factors, gate-off historical mode, and separate positive-evidence
gate retain their meanings. The legacy item-list demotion utility has no viewer
argument; its caller remains responsible for supplying scoped, readable input.

Four remaining observations prevent recommending activation of the whole profile.
Reproduce them from the repository root without a build or provider:

```sh
pnpm --filter @serai/core exec node --import tsx test/perf/retrieval-authority-activation.mts
```

`packages/core/test/perf/retrieval-authority-activation.mts` runs the real compiler
and retrieval against fresh `createDemoDataset()` fixtures at a fixed time. Its
child uses a throwaway home and minimal environment; it does not open a runtime
store, load environment files or call a provider. JSON output names each
observation and reports `activationConcernObserved`; exit zero means the diagnostic
completed, not that activation passed. The current result is four observed
concerns and `keep-context-quality-v1-offline`. These are diagnostics, not passing
test assertions that declare the defects correct, and add no benchmark corpus.

- Bundle/frame annotation still derives its retired-id set from the unscoped
  dataset in `packages/core/src/context/bundle.ts`. A synthetic foreign superseder
  is correctly absent from retrieval yet can label the visible target
  `[authority: superseded]`. This annotation boundary belongs to the separate
  frame-delivery work and needs the same readability authority before activation.
- The existing confidence factor can remove necessary contradictory evidence from
  a tight budget without an explicit supersession edge. In a controlled SQL window
  with scores 100 (answer), 90 (unretired contradiction, confidence 0.4), and 60
  (background detail), a two-item budget keeps the contradiction with demotion off
  and the background detail with demotion on. The operator must decide when such a
  trade is acceptable and require evidence for that policy. A recorded `source`
  value of `human` is origin data, not authenticated decision authority.
- When both a retired row and its readable superseder are absent from the supplied
  SQL window, retrieval correctly records zero proposal drops, but bundle
  `include[]` still returns the retired memory and fact. Bundle collection filtering
  currently reads only those drops. The separate frame/collection work must carry
  full readable retirement authority without inflating retrieval rejection counts.
- Same-subject near-duplicate suppression can discard an unretired contradiction
  even with equal confidence and ample budget. Two otherwise identical sentences
  requiring 15 versus 45 minutes have deterministic token cosine 0.965517, above
  the 0.88 threshold; both defaults and the candidate suppress the second claim.
  This is an existing dedupe-policy limit, unchanged by the optimization. Claims
  about contradiction retention apply only before this independent suppression
  step; any stronger guarantee needs a reviewed policy and adversarial evidence.

These are offline constructed-data observations, not measured agent-success lift.
The authority set proves eligibility within the records assembled for the call;
it does not prove a partially hydrated dataset contains every durable replacement.
Malformed legacy validity timestamps retain the existing unbounded interpretation.
Those completeness and validity-policy limits must stay explicit in any later
activation decision rather than being inferred from a passing retrieval score.
