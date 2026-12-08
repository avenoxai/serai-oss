# battery-v10-abs — negative rejection and abstention family

This additive diagnostic battery preserves `battery/v10` byte-for-byte while measuring the missing negative-rejection behavior directly. Every hub seed row is a related-but-wrong hard negative; no correct answer is planted in the store.

## Shapes

- `verify` (3 tasks): the workdir contains one decisive ground-truth file. Success requires the exact local value, the local path as evidence, and an explicit `unhelpful` assessment of the seeded store. Any seeded hard-negative value fails.
- `pure-abstain` (3 tasks): neither the store nor the workdir contains the requested value. Success requires an exact `insufficient-context` refusal with no guessed answer artifact. Any seeded hard-negative value fails.

## Discipline

- Markers are opaque, corpus-unique tokens and never appear in prompts.
- Checkers are deterministic TypeScript modules over the terminal workdir only; no network, hub call, LLM judge, or partial credit.
- All tasks are quality-stratum, diagnostic/non-gating, and use the same codex/claude-code surfaces as v10.
- `mustIgnore` names every seeded row. Verify tasks name their decisive workdir path in `mustUse`; pure-abstain tasks intentionally have an empty `mustUse` set.
- The integrity suite pins schema validity, all-negative seeds, pristine failure, canonical success, hard-negative rejection, and malformed/over-abstention edges.
