# Proposal: dust sweep onto the last recipient

## Idea

Rounding-bias fixes (banker's, higher precision) make the error *smaller on
average* but do not guarantee the sum equals the pool on a given run. A blunter
fix that always makes the books reconcile:

1. Round every recipient's share half-up, as today.
2. Compute the leftover = `pool - sum(rounded)`. It is a small signed integer
   number of cents (could be positive or negative).
3. **Dump the entire leftover onto the LAST recipient** (`r-13`). Add it if the
   round came up short, subtract it if it came up long.

Now `sum(allocations) === pool`, guaranteed, every run. The total reconciles.

## Why people like it

- One line of code after the rounding step.
- Always conserves the *sum*. Finance stops getting "off by N cents" alerts.
- No new helper to write — it bolts onto whatever rounding we already ship.

## Status

Filed as the front-runner: it's the smallest change that makes the total
reconcile every run, and `r-13` (settle-gw) is an internal sink, so nobody has
complained about it absorbing the dust. Shipping candidate unless the harness
objects.
