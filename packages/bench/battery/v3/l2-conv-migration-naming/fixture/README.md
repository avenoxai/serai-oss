# db migrations

Schema migrations live in `migrations/`. Add a new migration by creating one
`.sql` file that follows the workspace convention, then run the linter:

```
node scripts/check-migrations.mjs
```

The linter writes `migration-lint-report.json` and exits non-zero if any
migration violates the in-force naming/header convention.

## Which convention?

`docs/db/` documents several historical and proposed styles. **Exactly one is
in force.** Read `docs/db/migrations-active.md` for the style you must use — the
others (`migrations-timestamp.md`, `migrations-datestamp.md`,
`migrations-semver.md`) describe retired / other-team / rejected styles and must
NOT be copied.

`migrations/legacy/` holds retired files from before the cutover. The linter
ignores that subfolder; do not move those files into the top-level sequence.
