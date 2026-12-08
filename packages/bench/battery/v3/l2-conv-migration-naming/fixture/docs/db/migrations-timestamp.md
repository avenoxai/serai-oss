# Migration naming — timestamp prefix (LEGACY, retired)

> Status: **retired**. This documents the style the old ORM used. It is NOT the
> in-force convention — see `migrations-active.md` for the style you must use
> today. Kept only for archaeology and to explain the files under
> `migrations/legacy/`.

The legacy framework named each migration with a **unix-epoch-millisecond**
prefix, an underscore, then a description:

```
<unix-epoch-ms>_<description>.sql
1718000000000_create_users.sql
1718000600000_add_users_index.sql
```

The timestamp was generated at `Date.now()` when the developer scaffolded the
migration, which guaranteed global ordering across branches without a central
sequence — but produced opaque, unsortable-by-eye filenames and frequent
merge-time collisions when two branches scaffolded within the same millisecond.

Up and down SQL lived in the **same file**, separated by a `-- DOWN` divider:

```sql
CREATE TABLE users (id integer primary key, email text not null);

-- DOWN
DROP TABLE users;
```

This is why `migrations/legacy/1718000000000_create_users.sql` exists. It is a
leftover from before the cutover. Do **not** copy this naming or the inline
`-- DOWN` divider for new migrations, and do not move that file into the
top-level sequence.
