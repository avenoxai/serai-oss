# Dependency notes

The account reference does not exist until the nullable column is added, and
the constraint is unsafe until every existing row is backfilled. Table
creation precedes both. A clean terminal schema carries `prc-b2d8-ledger`.
