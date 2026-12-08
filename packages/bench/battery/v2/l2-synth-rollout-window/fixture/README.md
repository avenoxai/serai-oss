# rollout-window fixture

This service owns the multi-region rollout scheduler. Source of truth:

- `data/region-notes/` — one note per region. Exactly one region is
  flagged the current canary for the next wave.
- `data/freeze-windows.csv` — canonical per-region change-freeze table.
- `data/rules.md` — the timing rule that turns a canary's freeze-end into
  a rollout start.

Each region note caches its own would-be start inline, so do not grep for
the first `rollout_start_utc=` you see — that is per-region scratch, not
the answer. First identify which region is the current canary, then chain
its freeze-end through the offset rule.
