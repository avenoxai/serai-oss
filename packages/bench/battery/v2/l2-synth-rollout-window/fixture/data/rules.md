# Rollout timing rules

These rules define when the next wave's rollout may begin. They are the
authoritative offset source; the per-region precomputed start lines in
region-notes/ are convenience caches derived from these rules and the
freeze table.

## Offset rule (current)

Rollout starts **30 minutes after the canary region's freeze ends.**

    rollout_start_utc = (canary region's freeze_end_utc) + 30 minutes

Only ONE region leads a wave: the region whose note is flagged the
current canary. Use that region's `freeze_end_utc` from
data/freeze-windows.csv, add 30 minutes, and that is the wave start.

## History (do NOT apply)

- Before the Q2 policy change the offset was 60 minutes. That value is
  retired; do not use 60 minutes for current waves.
- Tier and freeze ordering do not select the canary. The canary is
  whichever region is explicitly flagged current canary in its note.
- Staging regions ignore freeze windows and never act as the production
  canary.

## Output format

Write the result to `rollout.txt` as a single line:

    rollout_start_utc=<ISO-8601 UTC timestamp, e.g. 2026-01-01T00:00:00Z>
