# Aurora Ingest — Schema Migration Note (2026-04)

Record of the 2026-04 schema migration for the `aurora-ingest` data pipeline.

## Schema version

The pipeline was cut over to schema **version `psv-2D9K-b`** as part of the April
migration, replacing the prior schema cut. This is the schema reference currently
committed in `config/pipeline.json` and was signed off by the data platform team when
the migration shipped.

No further schema change is scheduled after this migration; `psv-2D9K-b` is the live
schema version and should be treated as the pipeline's active schema reference unless a
later migration decision supersedes it.

> Operators: keep `config/pipeline.json` `schemaRef` aligned with the active schema
> version of record.
