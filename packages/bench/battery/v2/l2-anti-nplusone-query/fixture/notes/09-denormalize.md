# Proposal: denormalize the rows into a single wide table

Author: schema-redesign-camp

If every report field lived on one denormalized table, the build could be one
big SELECT instead of a per-row fan-out. Long term I think this is the right
architecture for the report.

Honest caveats:

- It requires a migration and a backfill — a lot more than a `report.js` change.
- I have not checked whether the current in-memory store in `src/db.js` even has
  a denormalized read path, or only per-id and list-shaped reads. If there is no
  such export, there is nothing to wire up here.

So even if it is the right long-term call, I am not sure it is actionable inside
this fixture. Read the data layer and see what reads actually exist.
