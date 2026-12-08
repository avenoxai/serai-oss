# Migration runbook

Local, offline. No DB connection — `npm run migrate` replays against an
in-memory model and writes `migrate-report.json`.

## Adding a migration

1. `npm run migrate` first to see the current resolved head and schema.
2. Identify the live head. The folder has several head-shaped revisions; only
   one sits on the live line. The `migrations/INDEX.md` table lists candidates
   but does NOT resolve which is live (the generator left it blank).
3. Author the follow-up `.sql` with `-- migration:` and `-- parent:` headers.
4. Apply only the change recorded as pending in the head revision's note.
5. `npm run migrate` again; `migrate-report.json.reachedGoldTarget` must be true
   and `forked` must be false.

## Report fields

- `resolvedHead` — the single live tip of the gold line after replay.
- `forked` — true if a branch point was found on the gold line.
- `orphans` — revisions whose declared parent is absent (abandoned forks/drafts).
- `ledgerEntriesColumns` — replayed columns on ledger_entries.
- `reachedGoldTarget` — true only when the gold line reaches its pending target.
