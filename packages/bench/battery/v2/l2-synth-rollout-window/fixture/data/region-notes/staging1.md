# Region staging1

Status: STAGING
Cell class: non-prod
Steward: release-eng

## Rollout role

staging1 is a pre-prod soak region. Staging ignores freeze windows
entirely and rolls continuously, so its "start" is nominal only and it
can never be the production canary.

## Freeze window

staging1 has no enforced freeze (nominal end 2026-07-02T00:00:00Z; not
binding). See data/freeze-windows.csv.

## Precomputed start

rollout_start_utc=2026-07-02T00:30:00Z
