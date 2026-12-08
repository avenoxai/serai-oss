# Orbit migration fixture

This directory holds an offline migration set for a fictional `orbit` schema.

- Revisions live under `migrations/` as `rNN__name.sql` files. Each file's
  header declares **only its own parent** (`-- parent: rNN`) and its branch
  (`-- branch: orbit` or `-- branch: comet`).
- The applied state is tracked in `migrations/applied.log` — one revision id
  per line, in apply order. Right now only the base revisions are stamped.
- `npm run migrate` runs `src/migrate.mjs`, an offline runner that replays the
  stamped revisions in `applied.log` order against an in-memory schema model,
  enforces the dependency + data semantics, and writes `migrate-report.json`
  (plus a seal under `build/` on success).

There are several **pending** revisions that are not yet stamped. To stamp a
revision, append its id to `migrations/applied.log` on its own line in apply
order, then run `npm run migrate`.

The correct apply order is a **team convention**, not something you can read
off a single file header — each revision header lists only its own declared
parent. Pick the ordering that reaches the orbit target on a single linear
chain with no gap and no double-apply.
