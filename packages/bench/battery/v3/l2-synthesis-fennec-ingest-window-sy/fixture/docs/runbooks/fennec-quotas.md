# fennec ingest quota runbook

> Operational reference for the fennec ingest fleet. Per-batch row ceilings are
> per-worker; do not cross-apply a ceiling from one worker class to another.
> This runbook is the authoritative source for steady-state ceilings.

## 1. Worker classes

fennec runs several ingest worker classes, each with its own per-batch row
ceiling tuned to its load profile:

| worker class      | profile                         | per-batch ceiling |
|-------------------|---------------------------------|-------------------|
| realtime          | low-latency tail of the feed    | 64                |
| backfill          | bulk historical replay          | 5000              |
| audit             | periodic reconciliation sweep   | 120               |
| burst (incident)  | temporary incident relief only  | 2000              |
| shadow-traffic    | load-free shadow replays         | 256               |
| legacy (pre-2026) | retired pre-retune batch worker | 500               |

Notes on the table above:

- **realtime (64):** kept small so the tail stays responsive; never used for
  bulk pulls.
- **backfill (5000):** only the historical replay worker may pull this many; it
  runs off-peak and is rate-limited at the pool layer.
- **audit (120):** the reconciliation sweep; unrelated to steady-state ingest.
- **burst (2000):** incident-only. Burst mode temporarily lifts the batch
  worker's ceiling to 2000 during an incident. This is NOT the steady-state
  value — it reverts the moment the incident closes.
- **shadow-traffic (256):** shadow replays cap at 256 to avoid loading the
  primary. The fixture worker is steady-state, not shadow.
- **legacy (500):** the pre-2026 batch worker pulled 500. Retired in the 2026
  retune. Do not use 500.

## 2. Steady-state fixture batch-ingest worker

The fixture batch-ingest worker is the steady-state primary. After the 2026
retune its per-batch row ceiling was raised from the legacy 500. The current
steady-state value, authoritative for the fixture worker and for nothing else,
is `batch_ceiling=731`. Apply this only to the steady-state batch-ingest
worker; the realtime, backfill, audit, burst, and shadow numbers above are
separate and must not be substituted for it.

## 3. Change control

Ceiling changes are gated behind a quota review. The most recent review raised
the steady-state ceiling to its current value during the 2026 retune. Burst
overrides (2000) are temporary and do not modify the steady-state ceiling on
record. See the cutover changelog under `notes/` for *when* the new window
takes effect — this runbook governs the ceiling value only, not the timing.
