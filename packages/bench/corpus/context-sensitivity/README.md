# Context sensitivity development corpus

These eight source-backed synthetic conditions exercise meaningful retrieval
strength, authority conflicts, item pressure and token pressure. Read
[`docs/OFFLINE_CONTEXT_SENSITIVITY.md`](../../../../docs/OFFLINE_CONTEXT_SENSITIVITY.md)
for the source account, arm settings, dependent template families, observed
limits and verification contract.

Every case starts from an empty dataset. Positive passage labels precede usage
and rank observations; their primary-source references and content hashes live
in `corpusQuality`, outside the dataset passed to the compiler. The exact
answer-bearing text comes from two pinned repository runbooks. Distractors,
workspaces and usage histories are synthetic. All cases are development-only;
density and spelling variants are correlated diagnostics, never independent or
held-out gains.

`runContextSensitivity` requires every registered case, including the spelling
and high-density characterization cases that presently fail their reference
bar. It publishes them through the existing `measure:system` readout. No case is
added to the old public aggregate or silently treated as a pinned known-gap pass.
