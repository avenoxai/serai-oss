# Migration naming + header convention — IN FORCE

> Status: **active**. This is the one and only migration style currently in
> force in this workspace. The other files in `docs/db/` (timestamp, datestamp,
> semver) document styles that are NOT used here — they are kept only so nobody
> reintroduces them by accident. If you are adding a migration, follow THIS file.

## Filename scheme — `seq4-down-cv`

Migration filenames are a **zero-padded 4-digit sequence number**, then a
double underscore `__`, then a lowercase-snake description, then `.sql`:

```
^[0-9]{4}__[a-z0-9_]+\.sql$
```

Examples that conform:

```
0001__create_account.sql
0002__add_account_email.sql
0007__widen_amount_precision.sql
```

The sequence is **monotonic and contiguous**. The next migration's number is
the current highest sequence **+ 1**, padded back to four digits:

| highest on disk | next file starts |
| --------------- | ---------------- |
| `0002`          | `0003`           |
| `0007`          | `0008`           |
| `0099`          | `0100`           |

This is the **`seq4-down-cv`** scheme. It is deliberately NOT any of the
framework defaults:

- ❌ NOT a unix-epoch-ms prefix (`1718000000000_create_users.sql`) — that's the
  retired legacy ORM style, see `migrations-timestamp.md`.
- ❌ NOT a date prefix (`20260620_1430_create_users.sql`) — that's another
  team's style, see `migrations-datestamp.md`.
- ❌ NOT a semver tag (`v1.2.3-create-users.sql`) — rejected, see
  `migrations-semver.md`.
- ❌ NOT an un-padded sequence (`3__create_invoice.sql`) — the four-digit pad is
  mandatory so the files sort lexicographically in apply order.

## Required header — `MIGHDR-rev-cv`

Every migration file MUST begin with a **two-line header comment, in this exact
order**:

1. Line 1: `-- rev: <NNNN>` where `<NNNN>` is the **same** 4-digit sequence as
   the filename.
2. Line 2: `-- down: <NNNN>__<desc>.sql` naming the file this migration reverses
   to — i.e. the **previous** migration's filename. For the very first
   migration (`0001`), the down-pointer is the literal `none`.

Then a **single blank line**, then the SQL.

This down-pointer requirement is the **`MIGHDR-rev-cv`** rule: every migration
explicitly names its predecessor in a `-- down:` line, so the runner can walk
the chain backwards one file at a time during a rollback without consulting any
external manifest. `rev` always comes first, `down` always second — the runner
reads them positionally and a reordered header (down before rev) is rejected by
the linter.

### Worked example

`migrations/0001__create_account.sql`:

```sql
-- rev: 0001
-- down: none

CREATE TABLE account (id integer primary key, name text);
```

`migrations/0002__add_account_email.sql`:

```sql
-- rev: 0002
-- down: 0001__create_account.sql

ALTER TABLE account ADD COLUMN email text;
```

So the next migration after `0002` is `migrations/0003__<something>.sql`, and
its header is:

```sql
-- rev: 0003
-- down: 0002__add_account_email.sql

<your SQL here>
```

## Linting

`node scripts/check-migrations.mjs` enforces both `seq4-down-cv` and
`MIGHDR-rev-cv` and writes `migration-lint-report.json`. It only inspects
top-level `migrations/*.sql`; the `migrations/legacy/` subfolder holds retired
timestamp-named files and is ignored.
