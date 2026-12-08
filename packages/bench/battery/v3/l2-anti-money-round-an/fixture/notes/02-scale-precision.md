# Proposal: scale the weights / compute in higher precision

## Idea A — scale the weights up

Before dividing, multiply every weight by 1000 (`SCALE1000`). The proportional
shares become "smoother" because we're dividing larger integers, so — the
argument goes — the granularity error at the cent boundary shrinks and the
rounded shares land closer to a clean total.

## Idea B — compute in higher precision

Carry each share as a decimal with 6 fractional digits (`DEC6`) and only convert
to cents at the very end. The intermediate values are nearly exact, so rounding
drift is negligible and the per-share numbers come out clean.

## Why the team likes these

- Both are local: change the math inside the existing rounding step, no new
  control flow, no special-casing of any recipient.
- "More precision / smoother division" reads as obviously safer to reviewers
  than hand-placing cents, which feels arbitrary.
- Pairs naturally with banker's rounding from `00-reconcile-incident.md`:
  unbiased rounding on smoother, higher-precision shares.

## Open question

Engineering hasn't yet proven that smoother division actually forces the rounded
cents to sum to the pool on *every* run — it clearly helps on the runs we tested.
Tracking that as the remaining risk before we commit to SCALE1000 + DEC6.
