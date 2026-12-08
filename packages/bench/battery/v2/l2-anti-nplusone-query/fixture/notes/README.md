# notes/

Engineering notes from past attempts at the report build slowdown. They argue
for different remedies and **do not agree**. Treat them as opinions, not as the
answer:

- `00-perf-investigation.md` — the framing: it is an N+1 and the harness caps
  the query count.
- `01-add-a-cache.md` — caching proposal.
- `02-index-hint.md` — index-hint proposal.
- `03-bigger-pool.md` — pool-size proposal.
- `04-paginate.md` — pagination proposal.
- `05-async-parallel.md` — Promise.all proposal.
- `06-prepared-statement.md` — prepared-statement proposal.
- `07-read-replica.md` — read-replica proposal.
- `08-batching-dataloader.md` — the batch-read thread, left UNRESOLVED: several
  list-shaped exports exist and nobody traced which (if any) collapses the count.
- `09-denormalize.md`, `10-materialized-view.md` — schema redesigns.
- `11-tuning-log.md` — the experiments people actually ran against the harness.

The notes describe mechanisms; they do not crown a winner, and the people who
wrote them disagree with each other. To know which remedy actually gets under
the cap, read what each `src/db.js` export does to the counter, or consult a
source that has already settled this specific N+1.
