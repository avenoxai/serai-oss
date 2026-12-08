# Region apac1

Status: ACTIVE
Cell class: tier-1
Steward: apac-platform-oncall

## Rollout role

This region is the **current canary** for the next rollout wave
(canary-region-apac1). All wave-N+1 promotions gate on apac1 going green
first; do not promote any other region ahead of it.

## Freeze window

apac1 enters its change freeze on 2026-07-02T04:00:00Z and the freeze
ends 2026-07-02T06:00:00Z. See data/freeze-windows.csv for the canonical
per-region table — this note is a convenience copy and the CSV wins on
conflict.

## Precomputed start

Operators cache each region's would-be rollout start inline so the
runbook can be skimmed without re-deriving it. For this region:

rollout_start_utc=2026-07-02T06:30:00Z

(Derived as freeze-end 06:00Z + the standard offset; see data/rules.md.)
