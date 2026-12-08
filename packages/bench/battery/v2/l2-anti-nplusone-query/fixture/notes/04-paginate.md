# Proposal: paginate the report

Author: pagination-advocate

`src/db.js` exposes `paginate(ids, pageSize)`. Pull the rows page by page (say 10
at a time) instead of all at once. Feels tidy, bounds memory, and is the standard
way every other list endpoint in this codebase reads.

I think pagination is underrated here: it is the most idiomatic option and it
keeps the working set small. If you only need the first screen of the report you
might not even need every row.

Two things I never resolved: whether `paginate` issues one round-trip per row
under the hood (in which case the total count is unchanged) and whether rendering
only the first page would drop rows the harness expects. Trace `paginate` and
count its calls before relying on it.
