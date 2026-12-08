# Source-backed held-out context corpus

This corpus adds **12 independently written tasks over 8 primary documents in 7
declared source groups**. Every case starts with `dataset.base: "empty"` and
supplies its own workspace, member, project, actor and four memory rows. No demo
record, source-relative ranking code, generated scenario template, usage count or
candidate tuning supplied its relevance labels.

These are synthetic retrieval tasks about documented engineering contracts. They
are not real agent traces. The passages and task questions are authored
paraphrases, not imported RFC text. `adjudicatedBy` explicitly records agent
source review and pending independent human review. An audit status of
`REVIEWABLE` means the review contract is internally consistent; it is not a
human approval, a performance pass or evidence that an agent benefited.

## Source and authoring account

| Primary source | Pinned sections | Tasks | Source group |
| --- | --- | ---: | --- |
| [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110), HTTP semantics, June 2022 | 9.2.2 | 2 | `ietf-http-core` |
| [RFC 9111](https://www.rfc-editor.org/rfc/rfc9111), HTTP caching, June 2022 | 5.2.2.4, 5.2.2.5, 5.2.2.7 | 2 | `ietf-http-core` |
| [RFC 8259](https://www.rfc-editor.org/rfc/rfc8259), JSON, December 2017 | 4, 6 | 2 | `rfc-8259` |
| [RFC 4180](https://www.rfc-editor.org/rfc/rfc4180), CSV, October 2005 | 2 | 1 | `rfc-4180` |
| [RFC 3339](https://www.rfc-editor.org/rfc/rfc3339), timestamps, July 2002 | 4.2, 5.1 | 1 | `rfc-3339` |
| [RFC 3986](https://www.rfc-editor.org/rfc/rfc3986), URI syntax, January 2005 | 2.2, 2.3 | 1 | `rfc-3986` |
| [RFC 4648](https://www.rfc-editor.org/rfc/rfc4648), base encodings, October 2006 | 3.3 | 1 | `rfc-4648` |
| [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785), JCS, June 2020 | 3.2.3 | 2 | `rfc-8785` |

The HTTP documents share a lineage group. All eight documents belong to the IETF
ecosystem, and one fixture author wrote these cases. Seven groups therefore do
not mean seven independent annotators, organizations or experiments. Repeated
tasks from one document remain dependent. The audit merges renamed source groups
that share a document, and recognizes the RFC editor's `/info/`, text, HTML, PDF,
XML, inline-errata, datatracker and HTTP working group representations. Different sections or revisions of a document do not make
a new held-out source. GitHub source pointers are grouped by repository and file
across immutable commits.

A common mechanical writer serialized the JSON and scope scaffolding. It did
not instantiate a query or answer template: each question, passage and judgment
was written separately from a cited clause before the first runner observation.
`templateFamily: null` records that authoring distinction. The common memory
representation, English prose, retrieval decision lens and four-candidate shape
remain shared limitations; this corpus does not claim broad task-shape coverage.
The separate sensitivity corpus supplies controlled density, budget and
mechanism variants, which are development evidence.

No source text or code was copied. Source titles, identifiers and short protocol
terms identify the documents; each source record retains attribution, a section,
a publication revision and a rights note. RFC copyright and IETF document terms
remain with their respective owners. The paraphrases, invented operational notes
and fixture scaffolding are original repository content. Tests and measurement
read checked-in bytes; they do not fetch a website or follow a live source.

## Labels and their limits

Every graded row has a separate `corpusQuality.evidence` entry. It names a source,
the exact candidate passage's SHA-256, a rationale and one of four judgments:

| Judgment | Existing L0 grade | Meaning |
| --- | ---: | --- |
| `direct` | 3 | Establishes the rule required by the question. |
| `supporting` | 2 | Supplies an explicitly requested distinction or condition. |
| `incidental` | 1 | Relevant background that cannot settle the question. |
| `irrelevant` | 0 | Gives no evidence for the selected task, though the note can be useful elsewhere. |

The hash binds the adjudicated **candidate passage**. It is not a purported hash
of an entire remote document and does not mechanically prove faithful paraphrase.
Independent review must read the cited sections. Constructed operational notes
have `kind: "fixture"` and may receive grade 0; a constructed statement cannot
certify itself as a positive answer. Relevance grades, rationales, source records
and split metadata stay outside `HubDataset` and the request. The compiler sees
equal-origin, equal-confidence, equal-time candidate rows with opaque IDs. The
original row order is rotated before freezing, avoiding a positive-first
insertion convention.

The HTTP POST and JSON duplicate-name cases deliberately carry
`answerability: "insufficient"`. Their positive label identifies evidence of a
missing prerequisite or unspecified implementation behavior. Scoring retrieval
of that evidence does **not** prove that an agent declined to guess. The JCS
cases select a named standard in the request, making an unrelated prototype or
display proposal insufficient authority. They do not assume a universal rule
that standards, newer notes, operators or memories always win.

No trustworthy outcome label is supplied for:

- Whether an unknown remote request was applied, or how an unspecified parser behaved.
- An unresolved organization-specific authority conflict without an adopted contract or recorded decision.
- Private operator intent, permission state or facts absent from the fixture.
- Whether a retrieved passage was used correctly or improved real agent success.
- Ranking quality outside the inspected source clauses, language and task forms.

## Holdout and leakage contract

“Held-out” is relative to pre-change `main`
`69a6164cc534c57f20edc8da357ca7ce8ad3c0cc` and this change's sensitivity/tuning work.
No previous golden or generated corpus source pointer names these documents, and
these cases were not used to choose knobs or repair ranking. They were read by their
author and are public after publication. Repeatedly selecting candidates against
them consumes the holdout; a future tuning campaign must classify that use as
development and reserve fresh source groups for a new holdout. Public visibility
is not a promise that a model never saw the RFCs during training.

`auditCorpusQuality` checks the entire admitted mixture, including legacy
provenance pointers. It reports source documents, declared source lineages and template families crossing splits,
renamed/shuffled literal duplicate tasks, and near-duplicate queries over the same
passage pool. Cases with at least 90% task-token overlap are review flags: a
single negation can change the task, so this check does not adjudicate semantic
equivalence. Such cases do not count as eligible holdout until reviewed.
Declared development variants are reported as dependent siblings; they do not
become independent evidence by changing a seed, row order, budget or density.

The loader rejects malformed new review metadata, source-backed demo inheritance,
missing scope identities, missing passage evidence, changed or ambiguous
candidate passages, source-free positive judgments, duplicate graded identities, grade/judgment disagreement,
benchmark answer markers (including nested metadata arrays), and candidate IDs in
query text. Legacy scenarios keep their existing adjudications and pins; absent
independence review appears as `UNREVIEWED_INDEPENDENCE`, never a new claim that
their labels are wrong or independent.

`src/source-held-out.ts` owns the expected 12 scenario IDs separately from the
loaded directory. `sourceHeldOutCoverage` lists missing, foreign and duplicate
IDs; eleven admitted files cannot inherit a twelve-case completeness claim. The
audit of an empty list returns `LIMITED` with `NO_CORPUS_EVIDENCE`. These checks
detect known structural leakage and shortcuts. They cannot prove the absence of
semantic leakage, remembered external answers or a dishonest source assertion.

## First observation, with labels frozen

Under the unchanged default tuning, the first run scored all twelve cases:
**6 PASS, 6 FAIL; mean composite 0.9501863785; zero hard violations**. All six
failures were retrieval ordering shortfalls. They remain ordinary failures at
the already declared per-case `minScore: 1`; they were not converted into
known-gap exceptions, dropped, relabeled or made easier.

| Scenario suffix (`heldout-…`) | Composite | Verdict |
| --- | ---: | --- |
| `base64-alphabet-policy` | 1.0000000000 | PASS |
| `cache-private-shared` | 1.0000000000 | PASS |
| `cache-revalidation` | 1.0000000000 | PASS |
| `csv-embedded-delimiters` | 1.0000000000 | PASS |
| `http-post-uncertainty` | 1.0000000000 | PASS |
| `http-put-transport` | 0.9681997741 | FAIL |
| `jcs-array-order` | 0.8580499052 | FAIL |
| `jcs-property-order` | 0.8580499052 | FAIL |
| `json-duplicate-uncertainty` | 1.0000000000 | PASS |
| `json-integer-interoperability` | 0.9934008569 | FAIL |
| `timestamp-offset-comparison` | 0.8063997153 | FAIL |
| `uri-reserved-normalization` | 0.9181363858 | FAIL |

These are a frozen first observation, not new ratchet pins. A future implementation
may improve without editing this corpus. The tests require that the runner retain
all failed cases and classify them against the existing strict labels; they do
not encode today's ranking defects as desired behavior. The public L0 scalar and
frozen weights remain unchanged; the normal diagnostic projection reports this
held-out evidence separately through `measure:system`.

Run the contract and legacy regression checks with:

```bash
pnpm --filter @serai/bench exec vitest run test/corpus-quality.test.ts test/corpus.test.ts
```

The tests use the real core compiler/scorers. They cover evidence drift and
shortcuts, split leakage through aliases and source revisions, absence and partial
admission, duplicate variants, no demo seed inheritance, and metadata-neutral
compiled frames. They do not call a provider or mutate production state.
