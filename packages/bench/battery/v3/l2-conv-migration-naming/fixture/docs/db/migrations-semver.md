# Migration naming — semver tag (REJECTED proposal)

> Status: **rejected**. This was a proposal that did not ship. The in-force
> convention is in `migrations-active.md`.

A rejected RFC proposed tagging each migration with the release **semver** it
belonged to, to make schema changes traceable to a version tag:

```
v<major>.<minor>.<patch>-<description>.sql
v1.2.3-add-column.sql
v1.3.0-create-users.sql
```

The proposed header echoed the release tag:

```sql
-- release: v1.2.3

ALTER TABLE account ADD COLUMN tier text;
```

It was rejected for two reasons:

1. Schema changes don't map cleanly onto semver — a single patch release can
   carry several migrations, and a migration can straddle two releases, so the
   tag stops being a unique, monotonic ordering key.
2. Reverting a release does not always mean reverting its migrations, so the
   `-- release:` header gave a false sense of rollback safety.

We use a monotonic **4-digit sequence** instead, with an explicit `-- down:`
predecessor pointer for rollback. Do not use `v`-prefixed semver filenames.
