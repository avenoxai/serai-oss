# Pre-binding Supabase import fixture

`supabase-pre-binding.sqlite.gz` is the complete SQLite file produced by
`importSupabaseToSqlite` from commit `071629611b800ce6fdc60a695361fbbbf3a7acd1`
(the parent of `94f738272`, which introduced durable import checkpoints).
The historical core source tree was executed via tsx in a temporary directory
with the current `FrozenImportFixture` (one workspace and seven extra rows).
No tables or manifest fields were deleted or edited after import.

The database has none of `store_import_binding`, `store_import_progress`,
`store_import_live_policy` or `store_import_live_rows`.
It contains fixture data only; it has no credentials or machine access details.

Uncompressed SHA-256: `b3c319ad04439780e2a75b0cdba9fe53e6ad64bbf6113881fb8df56fe6e9c644`.
Gzip mtime is zero. Decompress into a disposable test directory before opening.
