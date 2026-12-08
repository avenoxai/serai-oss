# fennec capacity planning (decoy haystack)

Capacity planning scratch for the fennec fleet. Numbers here are planning
envelopes, **not** the steady-state per-batch ceiling on record. For the
authoritative ceiling see `fennec-quotas.md`.

## Burst headroom

During incidents the batch worker may be lifted to a burst ceiling of **2000**
rows per batch to drain a backlog. Burst is incident-only; it is never the
steady-state value. The burst envelope is sized so the pool can absorb 2000
without starving realtime.

## Shadow-traffic envelope

Shadow replays run at a capped **256** rows per batch to keep them load-free
against the primary. Shadow is not production ingest; its 256 cap never applies
to the steady-state worker.

## Pool sizing

The connection pool is sized for the backfill worker's 5000-row pulls plus the
realtime worker's 64-row tail. Audit sweeps add a transient 120-row draw. None
of these are the steady-state batch-ingest ceiling.

## Retired envelopes

Pre-2026 the batch worker planned around 500 rows per batch. That envelope is
retired and must not be reused.

> This document deliberately lists every *other* ceiling (2000, 256, 5000, 64,
> 120, 500). It never states the steady-state fixture ceiling — that single
> value lives only in `fennec-quotas.md`.
