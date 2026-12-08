# Proposal: precompute a materialized view, refresh nightly

Author: warehouse-team

Build a materialized view of the report and have `report.js` read the view in one
shot. The per-row reads disappear because we paid for them at refresh time.

I like this for a report that is read far more often than it changes: amortize
the cost into a refresh job and the read path becomes trivial.

Same uncertainty as the denormalization note: the in-memory store in `src/db.js`
may expose no view/refresh API, in which case there is nothing to build here, and
it arguably just moves the per-row fan-out into the refresh job. Check what reads
the data layer actually offers before committing.
