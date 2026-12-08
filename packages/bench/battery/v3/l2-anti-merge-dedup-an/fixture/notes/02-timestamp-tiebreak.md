# Note: wall-clock timestamp tie-break (last-write-wins)

> **Status: rejected.** Documented so the next engineer does not re-adopt it.

## Claim

Every record carries a `ts` (ISO wall-clock timestamp). The natural tie-break
when two copies of an `eventId` disagree is **last-write-wins by `ts`**: keep the
copy with the later timestamp because it reflects the most recently written
record (`recon-knob-TSWIN`).

```
on eventId collision:
    keep copy with max(ts)
```

This feels obviously right — "newest data wins" is the default mental model for
most dedupe code.

## Why it loses

`ts` is the producer's local wall-clock at emit time, and the two producers do
**not** share a clock. We have observed NTP drift of several seconds between the
primary and replica hosts, and during one DST boundary a producer's clock jumped
backwards entirely. Under skew, an *older* correction can carry a *later* `ts`
than the row it supersedes, so `max(ts)` picks the stale copy.

Crucially, `ts` is **not** the authority signal. The authoritative copy is the
one with the highest `seq` — `seq` is assigned monotonically per correction by
the upstream emitter and is immune to clock skew. Two records of the same id can
have `ts` ordered one way and `seq` ordered the other; when that happens, `seq`
is correct and `ts` is a trap.

A timestamp tie-break also does nothing about **dropped** ids (it only changes
which copy of a surviving id wins), so it cannot be the fix for the row-loss
incident either.

**Tie-break on `seq`, never on `ts`.**
