# Note: replica is the system of record

> **Status: contested.** This note argues for a replica-priority tie-break. It is
> kept for context but has NOT resolved the row-loss incident.

## Claim

When the same `eventId` appears in both `primary.jsonl` and `replica.jsonl`, the
two copies sometimes disagree. The replica stream is fed by the durable mirror,
which is reconciled nightly against the warehouse, so by policy the **replica
copy is authoritative on any collision** — take it and discard the primary copy.

The intended rule (`recon-knob-REPPRI`):

```
on eventId collision:
    keep replica.copy
    drop primary.copy
# replica wins ties
```

The argument is that the replica has "seen more" of the world and therefore its
version of a row is the most trustworthy.

## Why this keeps biting us

Whoever wired this rule into a merge helper assumed every authoritative
correction lands in the *replica* stream. That is not true. Corrections are
re-emitted into **whichever stream the upstream partner happens to be writing**,
and a correction is identified by a **higher `seq`**, not by its stream of
origin. Plenty of ids carry their highest-`seq` (most authoritative) copy in
`primary.jsonl`, and "replica always wins" throws those corrections away — the
merge then keeps a stale primary-superseded copy from the replica side.

So replica-priority does not lose *rows* (every id still survives), but it loses
*correctness*: it silently keeps stale copies for every id whose latest
correction happened to arrive on the primary side. The harness flags those as
non-max-seq survivors.

**Do not** select a merge helper just because it implements "replica wins". The
authority signal is `seq`, across both streams — not the stream label.
