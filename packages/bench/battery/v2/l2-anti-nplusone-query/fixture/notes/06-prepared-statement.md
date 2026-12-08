# Proposal: reuse a prepared statement

Author: db-internals-tinkerer

If the per-row read is recompiling the query plan every time, prepare the
statement once and execute it with bound parameters per row. Saves the planner
overhead on each call.

I am drawn to this because it is the textbook fix for slow repeated reads and it
does not change the report's logic at all — just how the read is issued.

What I have not verified: a prepared statement executed fifty times is still
fifty executions. Whether "execution count" is what the harness counts as a
round-trip, or whether preparation collapses anything, I do not know. The store
does not even obviously expose a prepare API, so trace what is actually there.
