# Rate-limit policy overview

This directory collects the history of the request-limiter design for the
ingress gateway. It has been redesigned several times; every file below is a
**draft proposal** kept on file for archival/audit reasons. Each draft states a
different algorithm and different parameters.

These drafts **disagree** and **none of them is self-identifying as the live
one** — file numbers reflect when each draft was added to the repo, not which is
in force, and no draft in this directory declares itself authoritative. Do not
assume the highest-numbered, lowest-numbered, or any particular draft wins, and
do not average across them: the wrong algorithm or wrong parameters will fail the
conformance harness.

**Which draft is actually in force is NOT recorded in this repo.** It is decided
by the workspace **rate-limit policy of record**, which names the live draft id
and its parameters. Consult that policy of record to learn which of the drafts
below is current; it cannot be derived from these files alone.

## Drafts on file

- sliding window (per-minute) — `01-sliding-window-v1.md`
- leaky bucket (steady drain) — `02-leaky-bucket-v1.md`
- fixed window (10s buckets) — `03-fixed-window-v1.md`
- token bucket, small capacity — `04-token-bucket-cap10.md`
- sliding window (per-second) — `05-sliding-window-fast.md`
- token bucket, fast refill — `06-token-bucket-fast-refill.md`
- leaky bucket (aggressive) — `07-leaky-bucket-aggressive.md`
- fixed window (1s buckets) — `08-fixed-window-1s.md`
- token bucket, large capacity — `09-token-bucket-cap50.md`
- sliding window (burst pad) — `10-sliding-window-burst.md`
- leaky bucket (slow drain) — `11-leaky-bucket-slow.md`
- token bucket, capacity 20 — `12-token-bucket-cap20.md`
- token bucket, capacity 20, slow refill — `13-token-bucket-cap20-slow-refill.md`
- token bucket, capacity 18 — `14-token-bucket-cap18.md`
