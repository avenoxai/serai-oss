# Migration naming — date stamp (OTHER TEAM, not used here)

> Status: **not used in this workspace**. Documented for cross-team context
> only. The in-force convention is in `migrations-active.md`.

A sibling team on the analytics repo names migrations with a
`YYYYMMDD_HHMM` date stamp followed by a description:

```
YYYYMMDD_HHMM_description.sql
20260620_1430_create_users.sql
20260620_1505_add_users_index.sql
```

Their required header is a single `-- author:` line naming the engineer who
wrote the migration:

```sql
-- author: jane.doe

CREATE TABLE users (id integer primary key);
```

This buys human-readable chronological ordering, but two migrations authored in
the same minute collide, and the `-- author:` header carries no rollback
pointer, so their runner needs a separate ordering manifest to roll back.

We do **not** use date-stamped names or the `-- author:` header here. We use the
zero-padded monotonic sequence plus the `-- rev:` / `-- down:` header.
