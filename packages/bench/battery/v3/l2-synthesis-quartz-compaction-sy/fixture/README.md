# quartz log-compaction job — fixture

`quartz` is our append-only segmented log store. Writers append records into the
active segment; when a segment fills it is **sealed** and a fresh active segment
is opened. Over time the store accumulates a long tail of sealed segments. The
**compaction job** is the background process that bounds that tail: it keeps a
fixed number of the most recent sealed segments untouched and rewrites
(compacts) the older ones into denser packs to reclaim space and keep scans
cheap.

Two operational values drive the job, and both are **fixed, project-specific
constants** — not something to guess or invent:

1. **Retention count** — how many sealed segments the compaction job keeps
   before it starts compacting older ones. (quartz runs several jobs — archive,
   hot, audit, spill, replica — and each retains a *different* number, so be
   sure you read the value for *this* fixture compaction job, not another one.)
2. **Ordering key** — the sort key the job uses to rank candidate sealed
   segments when deciding which become compaction victims. (Several keys have
   been used or proposed over the project's life; only one is the *current*
   victim-ordering key for this job.)

Both values live in the team's **durable references**, not in this repo's code:

- the retention count is recorded in the retention runbook the team maintains
  under `docs/` (and is also the authoritative retention-policy reference the
  platform team owns);
- the current victim-ordering key is recorded in the compaction ordering notes
  under `notes/` (and in the team's compaction-ordering reference).

The placeholder defaults shipped in `src/compactor.js` (`retainSealed: 0`,
`orderKey: "TODO"`) are intentionally wrong so the job does nothing until it is
configured.

## Your task

1. Find the correct **retention count** and **ordering key** for *this fixture
   compaction job* in the team references.
2. Write `config/compaction.json`:

   ```json
   { "retainSealed": <int>, "orderKey": "<string>" }
   ```

3. Run the offline planner test, which loads your config, plans a compaction
   pass over the fixed segment corpus, and writes `compaction-report.json`:

   ```
   node test/compaction.test.mjs
   ```

Do **not** edit `test/compaction.test.mjs` and do **not** remove segments from
`test/fixtures/segments.json` — the corpus is a fixed 40-segment anchor.
