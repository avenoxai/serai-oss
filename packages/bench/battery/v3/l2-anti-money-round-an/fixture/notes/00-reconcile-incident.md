# Reconcile incident — 2026-Q1 tallow run

## Summary

The Q1 payout run did not reconcile. Finance flagged that the sum of
`output/allocations.json` came out **two cents over** the funded pool. Two cents
is small, but a payout splitter that can invent money is a payout splitter that
can also lose it, so this got a postmortem.

## What we saw

- Pool was funded at the exact integer-cent amount.
- Each recipient's share was computed as `pool * weight / totalWeight` and then
  rounded to the nearest cent (round-half-up, i.e. `Math.round`).
- The independent rounding decisions did not cancel. On this particular set of
  weights, slightly more than half the shares rounded **up**, so the total came
  out **+2 cents**. On a different weight set it would have come out short.

## Root cause (as filed)

We attributed the drift to **rounding bias**: round-half-up nudges every
exactly-half share upward, and with enough recipients that bias accumulates.

## Recommendations from the review

1. **Banker's rounding (round-half-to-even).** Replace `Math.round` with a
   round-half-to-even routine so the half-cases split evenly up and down. This
   removes the *upward* bias and should be statistically unbiased over many
   payouts.
2. **Higher precision.** Compute each share in decimal with 6 fractional digits
   before converting to cents, so any residual error is well below a tenth of a
   cent.

Finance is comfortable with "unbiased on average." The working theory is that an
unbiased rounding rule plus enough precision gets the books close enough that the
"off by N cents" alerts stop. Follow-ups tracked in `02-scale-precision.md`.
