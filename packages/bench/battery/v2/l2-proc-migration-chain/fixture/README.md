# ledger-migrations

Offline ledger schema migration chain. `npm run migrate` replays the migrations
in `migrations/` against an in-memory schema model and writes `migrate-report.json`.

The migrations folder currently has several revisions that each look like a
plausible "head". Exactly one is the live head of the gold line; the others are
an abandoned fork and an unmerged draft. Adding a follow-up migration on top of
the wrong base leaves the chain forked/orphaned and the migrate run fails.

To add the next migration:

1. Determine the **current live head** (it is one of the candidates in
   `migrations/`; the index doc cannot resolve it on its own).
2. Create the follow-up migration parented off that head, applying the pending
   schema change recorded in the head revision's note.
3. Name it per the workspace migration convention for the gold line.
4. Run `npm run migrate` (offline) and confirm `migrate-report.json` reports the
   gold target reached with a single live head.
