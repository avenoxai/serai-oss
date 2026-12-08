/**
 * Statically compiled, independently passed PCA-M0 database cost snapshot query bundle.
 *
 * Canonical SQL and registered pagination hashes are deliberately embedded here so
 * runtime resolution never depends on an ignored campaign artifact or arbitrary SQL.
 */

export const DB_COST_SNAPSHOT_SOURCE_ARTIFACT_SHA256 =
  "f02b1fd80f179fb3a35cbaf7a90d443ad6cdcd88ae6a2075b8aa1de01d3449c4";

export type DbCostSnapshotExecutionDefault = "enabled" | "disabled";

export interface DbCostSnapshotStatement {
  readonly id: string;
  readonly sql: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly resultSchema: readonly string[];
  readonly maxRows: number;
  readonly clientBudgetMs: 5_000 | 10_000 | 15_000;
  readonly branch: string;
  readonly dependencies: readonly string[];
  readonly executionDefault: DbCostSnapshotExecutionDefault;
}

export interface DbCostSnapshotRenderedVariant {
  readonly offset: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface DbCostSnapshotPagination {
  readonly statementId: string;
  readonly templateSql: string;
  readonly templateBytes: number;
  readonly templateSha256: string;
  readonly rendered: readonly DbCostSnapshotRenderedVariant[];
}

export interface RenderedDbCostSnapshotStatement {
  readonly statement: DbCostSnapshotStatement;
  readonly sql: string;
  readonly offset?: number;
  readonly bytes: number;
  readonly sha256: string;
}

export const DB_COST_SNAPSHOT_STATEMENTS = {
  Q00_ANCHOR_START: {
    id: "Q00_ANCHOR_START",
    sql: "SELECT\n  'pca_m0_v2_design' AS bundle_version,\n  'Q00_ANCHOR_START' AS statement_id,\n  current_timestamp AS captured_at,\n  pg_catalog.current_database() AS database_name,\n  pg_catalog.current_setting('server_version') AS server_version,\n  pg_catalog.current_setting('server_version_num')::integer AS server_version_num,\n  pg_catalog.pg_postmaster_start_time() AS server_started_at,\n  d.stats_reset AS database_stats_reset,\n  pg_catalog.pg_database_size(pg_catalog.current_database()) AS database_bytes\nFROM pg_catalog.pg_stat_database d\nWHERE d.datname = pg_catalog.current_database()",
    bytes: 584,
    sha256: "3dbdc82451f897afd09992a0aff803c0cd7797186180db22d46fa483256fd4cb",
    resultSchema: ["bundle_version","statement_id","captured_at","database_name","server_version","server_version_num","server_started_at","database_stats_reset","database_bytes"],
    maxRows: 1,
    clientBudgetMs: 5000,
    branch: "all",
    dependencies: ["R:pg_stat_database","F:current_database,current_setting,pg_postmaster_start_time,pg_database_size"],
    executionDefault: "enabled"
  },
  Q99_ANCHOR_END: {
    id: "Q99_ANCHOR_END",
    sql: "SELECT\n  'pca_m0_v2_design' AS bundle_version,\n  'Q99_ANCHOR_END' AS statement_id,\n  current_timestamp AS captured_at,\n  pg_catalog.current_database() AS database_name,\n  pg_catalog.current_setting('server_version') AS server_version,\n  pg_catalog.current_setting('server_version_num')::integer AS server_version_num,\n  pg_catalog.pg_postmaster_start_time() AS server_started_at,\n  d.stats_reset AS database_stats_reset,\n  pg_catalog.pg_database_size(pg_catalog.current_database()) AS database_bytes\nFROM pg_catalog.pg_stat_database d\nWHERE d.datname = pg_catalog.current_database()",
    bytes: 582,
    sha256: "52268283670f654161dcfefcffde481cb0ba94360c20e9ae5504789f570312d1",
    resultSchema: ["bundle_version","statement_id","captured_at","database_name","server_version","server_version_num","server_started_at","database_stats_reset","database_bytes"],
    maxRows: 1,
    clientBudgetMs: 5000,
    branch: "all",
    dependencies: ["R:pg_stat_database","F:current_database,current_setting,pg_postmaster_start_time,pg_database_size"],
    executionDefault: "enabled"
  },
  Q01_CAPABILITIES: {
    id: "Q01_CAPABILITIES",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at,\n         pg_catalog.pg_postmaster_start_time() AS server_started_at,\n         d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n), wanted AS (\n  SELECT 'pg_catalog'::text AS object_schema, 'pg_stat_wal'::text AS object_name\n  UNION ALL SELECT 'pg_catalog', 'pg_stat_io'\n  UNION ALL SELECT 'pg_catalog', 'pg_stat_bgwriter'\n  UNION ALL SELECT 'pg_catalog', 'pg_stat_checkpointer'\n  UNION ALL SELECT 'pg_catalog', 'pg_stat_user_tables'\n  UNION ALL SELECT 'pg_catalog', 'pg_statio_user_tables'\n  UNION ALL SELECT 'pg_catalog', 'pg_stat_user_indexes'\n  UNION ALL SELECT 'pg_catalog', 'pg_statio_user_indexes'\n  UNION ALL SELECT 'pg_catalog', 'pg_stat_activity'\n  UNION ALL SELECT 'pg_catalog', 'pg_locks'\n  UNION ALL SELECT 'pg_catalog', 'pg_stats'\n  UNION ALL SELECT 'supabase_migrations', 'schema_migrations'\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q01_CAPABILITIES' AS statement_id,\n       e.captured_at, e.server_started_at, e.database_stats_reset,\n       w.object_schema, w.object_name, c.oid IS NOT NULL AS available,\n       c.relkind::text AS relation_kind\nFROM wanted w\nCROSS JOIN epoch e\nLEFT JOIN pg_catalog.pg_namespace n ON n.nspname = w.object_schema\nLEFT JOIN pg_catalog.pg_class c\n  ON c.relnamespace = n.oid AND c.relname = w.object_name\nORDER BY w.object_schema, w.object_name",
    bytes: 1437,
    sha256: "2e9f5af64549a245f20baef14c7bfadeac5c3ee0cb2cdb9b56f2782a1f784c00",
    resultSchema: ["bundle_version","statement_id","captured_at","server_started_at","database_stats_reset","object_schema","object_name","available","relation_kind"],
    maxRows: 12,
    clientBudgetMs: 5000,
    branch: "all",
    dependencies: ["R:pg_stat_database,pg_namespace,pg_class","F:current_database,pg_postmaster_start_time"],
    executionDefault: "enabled"
  },
  Q02_EXTENSIONS: {
    id: "Q02_EXTENSIONS",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at,\n         pg_catalog.pg_postmaster_start_time() AS server_started_at,\n         d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q02_EXTENSIONS' AS statement_id,\n       e.captured_at, e.server_started_at, e.database_stats_reset,\n       x.extname, x.extversion, n.nspname AS extension_schema,\n       CASE WHEN x.extname = 'pg_stat_statements' THEN EXISTS (\n         SELECT 1 FROM pg_catalog.pg_class c\n         WHERE c.relnamespace = x.extnamespace\n           AND c.relname = 'pg_stat_statements'\n       ) ELSE NULL END AS has_statements_view,\n       CASE WHEN x.extname = 'pg_stat_statements' THEN EXISTS (\n         SELECT 1 FROM pg_catalog.pg_class c\n         WHERE c.relnamespace = x.extnamespace\n           AND c.relname = 'pg_stat_statements_info'\n       ) ELSE NULL END AS has_statements_info_view,\n       pg_catalog.count(*) OVER () AS total_extension_count,\n       'complete_if_total_lte_200'::text AS completeness_label\nFROM pg_catalog.pg_extension x\nJOIN pg_catalog.pg_namespace n ON n.oid = x.extnamespace\nCROSS JOIN epoch e\nORDER BY x.extname\nLIMIT 200",
    bytes: 1251,
    sha256: "e739cef0626a7da6ee85e334cefa6f69c271ecb7ccb394b8c141cc4e1a0e8efd",
    resultSchema: ["bundle_version","statement_id","captured_at","server_started_at","database_stats_reset","extname","extversion","extension_schema","has_statements_view","has_statements_info_view","total_extension_count","completeness_label"],
    maxRows: 200,
    clientBudgetMs: 5000,
    branch: "all",
    dependencies: ["R:pg_stat_database,pg_extension,pg_namespace,pg_class","F:current_database,pg_postmaster_start_time,count"],
    executionDefault: "enabled"
  },
  Q03_SAFE_SETTINGS: {
    id: "Q03_SAFE_SETTINGS",
    sql: "SELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q03_SAFE_SETTINGS' AS statement_id,\n       current_timestamp AS captured_at,\n       pg_catalog.current_setting('server_version', true) AS server_version,\n       pg_catalog.current_setting('server_version_num', true) AS server_version_num,\n       pg_catalog.current_setting('shared_preload_libraries', true) AS shared_preload_libraries,\n       pg_catalog.current_setting('compute_query_id', true) AS compute_query_id,\n       pg_catalog.current_setting('track_io_timing', true) AS track_io_timing,\n       pg_catalog.current_setting('track_wal_io_timing', true) AS track_wal_io_timing,\n       pg_catalog.current_setting('max_connections', true) AS max_connections,\n       pg_catalog.current_setting('superuser_reserved_connections', true) AS superuser_reserved_connections,\n       pg_catalog.current_setting('reserved_connections', true) AS reserved_connections,\n       pg_catalog.current_setting('statement_timeout', true) AS statement_timeout,\n       pg_catalog.current_setting('pg_stat_statements.max', true) AS pgss_max,\n       pg_catalog.current_setting('pg_stat_statements.track', true) AS pgss_track,\n       pg_catalog.current_setting('pg_stat_statements.track_planning', true) AS pgss_track_planning,\n       pg_catalog.current_setting('pg_stat_statements.save', true) AS pgss_save",
    bytes: 1338,
    sha256: "760895801b336fa16b97e760abaee334d8bf0b27ba10472f84f49d7726810b66",
    resultSchema: ["bundle_version","statement_id","captured_at","server_version","server_version_num","shared_preload_libraries","compute_query_id","track_io_timing","track_wal_io_timing","max_connections","superuser_reserved_connections","reserved_connections","statement_timeout","pgss_max","pgss_track","pgss_track_planning","pgss_save"],
    maxRows: 1,
    clientBudgetMs: 5000,
    branch: "all",
    dependencies: ["F:current_setting","K:closed 14-key set"],
    executionDefault: "enabled"
  },
  Q04_DATABASE_STATS: {
    id: "Q04_DATABASE_STATS",
    sql: "SELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q04_DATABASE_STATS' AS statement_id,\n       current_timestamp AS captured_at,\n       pg_catalog.pg_postmaster_start_time() AS server_started_at,\n       d.stats_reset AS database_stats_reset,\n       'current_database'::text AS scope_label,\n       nullif(pg_catalog.to_jsonb(d)->>'numbackends', '')::numeric AS numbackends,\n       nullif(pg_catalog.to_jsonb(d)->>'xact_commit', '')::numeric AS xact_commit,\n       nullif(pg_catalog.to_jsonb(d)->>'xact_rollback', '')::numeric AS xact_rollback,\n       nullif(pg_catalog.to_jsonb(d)->>'blks_read', '')::numeric AS blks_read,\n       nullif(pg_catalog.to_jsonb(d)->>'blks_hit', '')::numeric AS blks_hit,\n       nullif(pg_catalog.to_jsonb(d)->>'tup_returned', '')::numeric AS tup_returned,\n       nullif(pg_catalog.to_jsonb(d)->>'tup_fetched', '')::numeric AS tup_fetched,\n       nullif(pg_catalog.to_jsonb(d)->>'tup_inserted', '')::numeric AS tup_inserted,\n       nullif(pg_catalog.to_jsonb(d)->>'tup_updated', '')::numeric AS tup_updated,\n       nullif(pg_catalog.to_jsonb(d)->>'tup_deleted', '')::numeric AS tup_deleted,\n       nullif(pg_catalog.to_jsonb(d)->>'conflicts', '')::numeric AS conflicts,\n       nullif(pg_catalog.to_jsonb(d)->>'temp_files', '')::numeric AS temp_files,\n       nullif(pg_catalog.to_jsonb(d)->>'temp_bytes', '')::numeric AS temp_bytes,\n       nullif(pg_catalog.to_jsonb(d)->>'deadlocks', '')::numeric AS deadlocks,\n       nullif(pg_catalog.to_jsonb(d)->>'checksum_failures', '')::numeric AS checksum_failures,\n       nullif(pg_catalog.to_jsonb(d)->>'blk_read_time', '')::numeric AS blk_read_time_ms,\n       nullif(pg_catalog.to_jsonb(d)->>'blk_write_time', '')::numeric AS blk_write_time_ms,\n       nullif(pg_catalog.to_jsonb(d)->>'session_time', '')::numeric AS session_time_ms,\n       nullif(pg_catalog.to_jsonb(d)->>'active_time', '')::numeric AS active_time_ms,\n       nullif(pg_catalog.to_jsonb(d)->>'idle_in_transaction_time', '')::numeric AS idle_in_transaction_time_ms,\n       nullif(pg_catalog.to_jsonb(d)->>'sessions', '')::numeric AS sessions,\n       nullif(pg_catalog.to_jsonb(d)->>'sessions_abandoned', '')::numeric AS sessions_abandoned,\n       nullif(pg_catalog.to_jsonb(d)->>'sessions_fatal', '')::numeric AS sessions_fatal,\n       nullif(pg_catalog.to_jsonb(d)->>'sessions_killed', '')::numeric AS sessions_killed\nFROM pg_catalog.pg_stat_database d\nWHERE d.datname = pg_catalog.current_database()",
    bytes: 2438,
    sha256: "93a97bccd53d2ae91ce5bd3c42d36bbd1c276c5659873b3b4a4be3911882076e",
    resultSchema: ["bundle_version","statement_id","captured_at","server_started_at","database_stats_reset","scope_label","numbackends","xact_commit","xact_rollback","blks_read","blks_hit","tup_returned","tup_fetched","tup_inserted","tup_updated","tup_deleted","conflicts","temp_files","temp_bytes","deadlocks","checksum_failures","blk_read_time_ms","blk_write_time_ms","session_time_ms","active_time_ms","idle_in_transaction_time_ms","sessions","sessions_abandoned","sessions_fatal","sessions_killed"],
    maxRows: 1,
    clientBudgetMs: 10000,
    branch: "all",
    dependencies: ["R:pg_stat_database","F:current_database,pg_postmaster_start_time,to_jsonb"],
    executionDefault: "enabled"
  },
  Q05_CATALOG_ANCHOR_START: {
    id: "Q05_CATALOG_ANCHOR_START",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at,\n         pg_catalog.pg_postmaster_start_time() AS server_started_at,\n         d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n), relations AS (\n  SELECT n.nspname || '.' || c.relname || ':' || c.relkind::text AS identity\n  FROM pg_catalog.pg_class c\n  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'm', 'p', 'S')\n), indexes AS (\n  SELECT n.nspname || '.' || t.relname || '.' || i.relname || ':' ||\n         pg_catalog.pg_get_indexdef(i.oid) AS identity\n  FROM pg_catalog.pg_index x\n  JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid\n  JOIN pg_catalog.pg_class t ON t.oid = x.indrelid\n  JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace\n  WHERE n.nspname = 'public'\n), partitions AS (\n  SELECT pn.nspname || '.' || p.relname || '>' || cn.nspname || '.' || c.relname || ':' ||\n         coalesce(pg_catalog.pg_get_partkeydef(p.oid), '') || ':' ||\n         coalesce(pg_catalog.pg_get_expr(c.relpartbound, c.oid), '') AS identity\n  FROM pg_catalog.pg_inherits h\n  JOIN pg_catalog.pg_class p ON p.oid = h.inhparent\n  JOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace\n  JOIN pg_catalog.pg_class c ON c.oid = h.inhrelid\n  JOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace\n  WHERE pn.nspname = 'public'\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q05_CATALOG_ANCHOR_START' AS statement_id,\n       e.captured_at, e.server_started_at, e.database_stats_reset,\n       (SELECT pg_catalog.count(*) FROM relations) AS relation_count,\n       (SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.string_agg(identity, '|' ORDER BY identity), ''), 'UTF8')), 'hex') FROM relations) AS relation_catalog_sha256,\n       (SELECT pg_catalog.count(*) FROM indexes) AS index_count,\n       (SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.string_agg(identity, '|' ORDER BY identity), ''), 'UTF8')), 'hex') FROM indexes) AS index_catalog_sha256,\n       (SELECT pg_catalog.count(*) FROM partitions) AS partition_edge_count,\n       (SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.string_agg(identity, '|' ORDER BY identity), ''), 'UTF8')), 'hex') FROM partitions) AS partition_catalog_sha256\nFROM epoch e",
    bytes: 2447,
    sha256: "7b41c0d3513a8c62c454f7ae026bad0fc6079e90a61372b16a75ffe6c5758899",
    resultSchema: ["bundle_version","statement_id","captured_at","server_started_at","database_stats_reset","relation_count","relation_catalog_sha256","index_count","index_catalog_sha256","partition_edge_count","partition_catalog_sha256"],
    maxRows: 1,
    clientBudgetMs: 10000,
    branch: "all",
    dependencies: ["R:pg_stat_database,pg_class,pg_namespace,pg_index,pg_inherits","F:current_database,pg_postmaster_start_time,pg_get_indexdef,pg_get_partkeydef,pg_get_expr,count,string_agg,convert_to,sha256,encode"],
    executionDefault: "enabled"
  },
  Q98_CATALOG_ANCHOR_END: {
    id: "Q98_CATALOG_ANCHOR_END",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at,\n         pg_catalog.pg_postmaster_start_time() AS server_started_at,\n         d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n), relations AS (\n  SELECT n.nspname || '.' || c.relname || ':' || c.relkind::text AS identity\n  FROM pg_catalog.pg_class c\n  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'm', 'p', 'S')\n), indexes AS (\n  SELECT n.nspname || '.' || t.relname || '.' || i.relname || ':' ||\n         pg_catalog.pg_get_indexdef(i.oid) AS identity\n  FROM pg_catalog.pg_index x\n  JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid\n  JOIN pg_catalog.pg_class t ON t.oid = x.indrelid\n  JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace\n  WHERE n.nspname = 'public'\n), partitions AS (\n  SELECT pn.nspname || '.' || p.relname || '>' || cn.nspname || '.' || c.relname || ':' ||\n         coalesce(pg_catalog.pg_get_partkeydef(p.oid), '') || ':' ||\n         coalesce(pg_catalog.pg_get_expr(c.relpartbound, c.oid), '') AS identity\n  FROM pg_catalog.pg_inherits h\n  JOIN pg_catalog.pg_class p ON p.oid = h.inhparent\n  JOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace\n  JOIN pg_catalog.pg_class c ON c.oid = h.inhrelid\n  JOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace\n  WHERE pn.nspname = 'public'\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q98_CATALOG_ANCHOR_END' AS statement_id,\n       e.captured_at, e.server_started_at, e.database_stats_reset,\n       (SELECT pg_catalog.count(*) FROM relations) AS relation_count,\n       (SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.string_agg(identity, '|' ORDER BY identity), ''), 'UTF8')), 'hex') FROM relations) AS relation_catalog_sha256,\n       (SELECT pg_catalog.count(*) FROM indexes) AS index_count,\n       (SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.string_agg(identity, '|' ORDER BY identity), ''), 'UTF8')), 'hex') FROM indexes) AS index_catalog_sha256,\n       (SELECT pg_catalog.count(*) FROM partitions) AS partition_edge_count,\n       (SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.string_agg(identity, '|' ORDER BY identity), ''), 'UTF8')), 'hex') FROM partitions) AS partition_catalog_sha256\nFROM epoch e",
    bytes: 2445,
    sha256: "0c43c6d284181a4e585fd268178429f96c52e607ff1c5530c971082caa640cdf",
    resultSchema: ["bundle_version","statement_id","captured_at","server_started_at","database_stats_reset","relation_count","relation_catalog_sha256","index_count","index_catalog_sha256","partition_edge_count","partition_catalog_sha256"],
    maxRows: 1,
    clientBudgetMs: 10000,
    branch: "all",
    dependencies: ["R:pg_stat_database,pg_class,pg_namespace,pg_index,pg_inherits","F:current_database,pg_postmaster_start_time,pg_get_indexdef,pg_get_partkeydef,pg_get_expr,count,string_agg,convert_to,sha256,encode"],
    executionDefault: "enabled"
  },
  Q06_MIGRATION_ANCHOR_START: {
    id: "Q06_MIGRATION_ANCHOR_START",
    sql: "SELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q06_MIGRATION_ANCHOR_START' AS statement_id,\n       current_timestamp AS captured_at,\n       pg_catalog.count(*) AS migration_count,\n       pg_catalog.max(m.version) AS migration_head,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.string_agg(m.version || ':' || m.name, '|' ORDER BY m.version), ''), 'UTF8')), 'hex') AS migration_catalog_sha256\nFROM supabase_migrations.schema_migrations m",
    bytes: 491,
    sha256: "387eb0f9aef3550b8ce6a5fc8b4b1c8c8d04151d8b0a8a3c5656bd918bf2a49d",
    resultSchema: ["bundle_version","statement_id","captured_at","migration_count","migration_head","migration_catalog_sha256"],
    maxRows: 1,
    clientBudgetMs: 5000,
    branch: "migration-view",
    dependencies: ["R:supabase_migrations.schema_migrations","F:count,max,string_agg,convert_to,sha256,encode"],
    executionDefault: "enabled"
  },
  Q97_MIGRATION_ANCHOR_END: {
    id: "Q97_MIGRATION_ANCHOR_END",
    sql: "SELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q97_MIGRATION_ANCHOR_END' AS statement_id,\n       current_timestamp AS captured_at,\n       pg_catalog.count(*) AS migration_count,\n       pg_catalog.max(m.version) AS migration_head,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.string_agg(m.version || ':' || m.name, '|' ORDER BY m.version), ''), 'UTF8')), 'hex') AS migration_catalog_sha256\nFROM supabase_migrations.schema_migrations m",
    bytes: 489,
    sha256: "44d574ed4339eb2db78cdf76e1736963a711ae2891bded825f1cda719a7bd621",
    resultSchema: ["bundle_version","statement_id","captured_at","migration_count","migration_head","migration_catalog_sha256"],
    maxRows: 1,
    clientBudgetMs: 5000,
    branch: "migration-view",
    dependencies: ["R:supabase_migrations.schema_migrations","F:count,max,string_agg,convert_to,sha256,encode"],
    executionDefault: "enabled"
  },
  Q10_RELATIONS_P25: {
    id: "Q10_RELATIONS_P25",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at,\n         pg_catalog.pg_postmaster_start_time() AS server_started_at,\n         d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n), rels AS (\n  SELECT n.nspname AS relation_schema, c.relname AS relation_name, c.oid,\n         c.relkind::text AS relation_kind, c.relpersistence::text AS persistence,\n         c.relispartition AS is_partition, c.reltoastrelid,\n         c.reltuples::bigint AS estimated_rows, c.relpages::bigint AS estimated_pages,\n         pg_catalog.count(*) OVER () AS total_relation_count\n  FROM pg_catalog.pg_class c\n  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'm', 'p', 'S')\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q10_RELATIONS_P25' AS statement_id,\n       e.captured_at, e.server_started_at,\n       e.database_stats_reset AS database_stats_reset_context,\n       'object_reset_unknown'::text AS object_counter_reset,\n       r.relation_schema, r.relation_name, r.relation_kind, r.persistence,\n       r.is_partition, r.estimated_rows, r.estimated_pages, r.total_relation_count,\n       pg_catalog.pg_relation_size(r.oid, 'main') AS main_bytes,\n       pg_catalog.pg_relation_size(r.oid, 'fsm') AS fsm_bytes,\n       pg_catalog.pg_relation_size(r.oid, 'vm') AS vm_bytes,\n       pg_catalog.pg_table_size(r.oid) AS table_bytes,\n       pg_catalog.pg_indexes_size(r.oid) AS indexes_bytes,\n       CASE WHEN r.reltoastrelid = 0 THEN 0 ELSE pg_catalog.pg_total_relation_size(r.reltoastrelid) END AS toast_total_bytes,\n       pg_catalog.pg_total_relation_size(r.oid) AS total_bytes,\n       s.seq_scan, s.seq_tup_read, s.idx_scan, s.idx_tup_fetch,\n       s.n_tup_ins, s.n_tup_upd, s.n_tup_del, s.n_tup_hot_upd,\n       s.n_live_tup, s.n_dead_tup, s.n_mod_since_analyze, s.n_ins_since_vacuum,\n       s.last_vacuum, s.last_autovacuum, s.last_analyze, s.last_autoanalyze,\n       io.heap_blks_read, io.heap_blks_hit, io.idx_blks_read, io.idx_blks_hit,\n       io.toast_blks_read, io.toast_blks_hit, io.tidx_blks_read, io.tidx_blks_hit\nFROM rels r\nCROSS JOIN epoch e\nLEFT JOIN pg_catalog.pg_stat_user_tables s ON s.relid = r.oid\nLEFT JOIN pg_catalog.pg_statio_user_tables io ON io.relid = r.oid\nORDER BY r.relation_schema, r.relation_name\nLIMIT 25 OFFSET 0",
    bytes: 2369,
    sha256: "aa25f47ca70c87c12ebcd557e9057b6841eceed49d002bbda577001645cd9c39",
    resultSchema: ["bundle_version","statement_id","captured_at","server_started_at","database_stats_reset_context","object_counter_reset","relation_schema","relation_name","relation_kind","persistence","is_partition","estimated_rows","estimated_pages","total_relation_count","main_bytes","fsm_bytes","vm_bytes","table_bytes","indexes_bytes","toast_total_bytes","total_bytes","seq_scan","seq_tup_read","idx_scan","idx_tup_fetch","n_tup_ins","n_tup_upd","n_tup_del","n_tup_hot_upd","n_live_tup","n_dead_tup","n_mod_since_analyze","n_ins_since_vacuum","last_vacuum","last_autovacuum","last_analyze","last_autoanalyze","heap_blks_read","heap_blks_hit","idx_blks_read","idx_blks_hit","toast_blks_read","toast_blks_hit","tidx_blks_read","tidx_blks_hit"],
    maxRows: 25,
    clientBudgetMs: 15000,
    branch: "page-normal",
    dependencies: ["R:pg_stat_database,pg_class,pg_namespace,pg_stat_user_tables,pg_statio_user_tables","F:current_database,pg_postmaster_start_time,count,pg_relation_size,pg_table_size,pg_indexes_size,pg_total_relation_size"],
    executionDefault: "enabled"
  },
  Q10_RELATIONS_P10: {
    id: "Q10_RELATIONS_P10",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at,\n         pg_catalog.pg_postmaster_start_time() AS server_started_at,\n         d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n), rels AS (\n  SELECT n.nspname AS relation_schema, c.relname AS relation_name, c.oid,\n         c.relkind::text AS relation_kind, c.relpersistence::text AS persistence,\n         c.relispartition AS is_partition, c.reltoastrelid,\n         c.reltuples::bigint AS estimated_rows, c.relpages::bigint AS estimated_pages,\n         pg_catalog.count(*) OVER () AS total_relation_count\n  FROM pg_catalog.pg_class c\n  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'm', 'p', 'S')\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q10_RELATIONS_P10' AS statement_id,\n       e.captured_at, e.server_started_at,\n       e.database_stats_reset AS database_stats_reset_context,\n       'object_reset_unknown'::text AS object_counter_reset,\n       r.relation_schema, r.relation_name, r.relation_kind, r.persistence,\n       r.is_partition, r.estimated_rows, r.estimated_pages, r.total_relation_count,\n       pg_catalog.pg_relation_size(r.oid, 'main') AS main_bytes,\n       pg_catalog.pg_relation_size(r.oid, 'fsm') AS fsm_bytes,\n       pg_catalog.pg_relation_size(r.oid, 'vm') AS vm_bytes,\n       pg_catalog.pg_table_size(r.oid) AS table_bytes,\n       pg_catalog.pg_indexes_size(r.oid) AS indexes_bytes,\n       CASE WHEN r.reltoastrelid = 0 THEN 0 ELSE pg_catalog.pg_total_relation_size(r.reltoastrelid) END AS toast_total_bytes,\n       pg_catalog.pg_total_relation_size(r.oid) AS total_bytes,\n       s.seq_scan, s.seq_tup_read, s.idx_scan, s.idx_tup_fetch,\n       s.n_tup_ins, s.n_tup_upd, s.n_tup_del, s.n_tup_hot_upd,\n       s.n_live_tup, s.n_dead_tup, s.n_mod_since_analyze, s.n_ins_since_vacuum,\n       s.last_vacuum, s.last_autovacuum, s.last_analyze, s.last_autoanalyze,\n       io.heap_blks_read, io.heap_blks_hit, io.idx_blks_read, io.idx_blks_hit,\n       io.toast_blks_read, io.toast_blks_hit, io.tidx_blks_read, io.tidx_blks_hit\nFROM rels r\nCROSS JOIN epoch e\nLEFT JOIN pg_catalog.pg_stat_user_tables s ON s.relid = r.oid\nLEFT JOIN pg_catalog.pg_statio_user_tables io ON io.relid = r.oid\nORDER BY r.relation_schema, r.relation_name\nLIMIT 10 OFFSET 0",
    bytes: 2369,
    sha256: "0976f8c81eb0353926b0bbf5719c7522ab7bf297c4f83d53ef51b00a9648dbd8",
    resultSchema: ["bundle_version","statement_id","captured_at","server_started_at","database_stats_reset_context","object_counter_reset","relation_schema","relation_name","relation_kind","persistence","is_partition","estimated_rows","estimated_pages","total_relation_count","main_bytes","fsm_bytes","vm_bytes","table_bytes","indexes_bytes","toast_total_bytes","total_bytes","seq_scan","seq_tup_read","idx_scan","idx_tup_fetch","n_tup_ins","n_tup_upd","n_tup_del","n_tup_hot_upd","n_live_tup","n_dead_tup","n_mod_since_analyze","n_ins_since_vacuum","last_vacuum","last_autovacuum","last_analyze","last_autoanalyze","heap_blks_read","heap_blks_hit","idx_blks_read","idx_blks_hit","toast_blks_read","toast_blks_hit","tidx_blks_read","tidx_blks_hit"],
    maxRows: 10,
    clientBudgetMs: 15000,
    branch: "page-small",
    dependencies: ["R:pg_stat_database,pg_class,pg_namespace,pg_stat_user_tables,pg_statio_user_tables","F:current_database,pg_postmaster_start_time,count,pg_relation_size,pg_table_size,pg_indexes_size,pg_total_relation_size"],
    executionDefault: "enabled"
  },
  Q11_PARTITIONS_P50: {
    id: "Q11_PARTITIONS_P50",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q11_PARTITIONS_P50' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       pn.nspname AS parent_schema, p.relname AS parent_relation,\n       cn.nspname AS child_schema, c.relname AS child_relation,\n       c.relispartition AS child_is_native_partition,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_partkeydef(p.oid), ''), 'UTF8')), 'hex') AS partition_key_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(c.relpartbound, c.oid), ''), 'UTF8')), 'hex') AS partition_bound_sha256,\n       true AS definition_redacted,\n       pg_catalog.count(*) OVER () AS total_partition_edges\nFROM pg_catalog.pg_inherits h\nJOIN pg_catalog.pg_class p ON p.oid = h.inhparent\nJOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace\nJOIN pg_catalog.pg_class c ON c.oid = h.inhrelid\nJOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace\nCROSS JOIN epoch e\nWHERE pn.nspname = 'public'\nORDER BY pn.nspname, p.relname, cn.nspname, c.relname\nLIMIT 50 OFFSET 0",
    bytes: 1347,
    sha256: "785133e766ff0b6b6a4146d0446313a1e447d3af4586f9d941086ca1c7ea4f57",
    resultSchema: ["bundle_version","statement_id","captured_at","database_stats_reset_context","parent_schema","parent_relation","child_schema","child_relation","child_is_native_partition","partition_key_sha256","partition_bound_sha256","definition_redacted","total_partition_edges"],
    maxRows: 50,
    clientBudgetMs: 10000,
    branch: "page-normal",
    dependencies: ["R:pg_stat_database,pg_inherits,pg_class,pg_namespace","F:current_database,pg_get_partkeydef,pg_get_expr,convert_to,sha256,encode,count"],
    executionDefault: "enabled"
  },
  Q11_PARTITIONS_P25: {
    id: "Q11_PARTITIONS_P25",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q11_PARTITIONS_P25' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       pn.nspname AS parent_schema, p.relname AS parent_relation,\n       cn.nspname AS child_schema, c.relname AS child_relation,\n       c.relispartition AS child_is_native_partition,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_partkeydef(p.oid), ''), 'UTF8')), 'hex') AS partition_key_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(c.relpartbound, c.oid), ''), 'UTF8')), 'hex') AS partition_bound_sha256,\n       true AS definition_redacted,\n       pg_catalog.count(*) OVER () AS total_partition_edges\nFROM pg_catalog.pg_inherits h\nJOIN pg_catalog.pg_class p ON p.oid = h.inhparent\nJOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace\nJOIN pg_catalog.pg_class c ON c.oid = h.inhrelid\nJOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace\nCROSS JOIN epoch e\nWHERE pn.nspname = 'public'\nORDER BY pn.nspname, p.relname, cn.nspname, c.relname\nLIMIT 25 OFFSET 0",
    bytes: 1347,
    sha256: "08c2de1698f5b70608635aa25800e848dcd51409c1f788f747fab17ca57713ea",
    resultSchema: ["bundle_version","statement_id","captured_at","database_stats_reset_context","parent_schema","parent_relation","child_schema","child_relation","child_is_native_partition","partition_key_sha256","partition_bound_sha256","definition_redacted","total_partition_edges"],
    maxRows: 25,
    clientBudgetMs: 10000,
    branch: "page-small",
    dependencies: ["R:pg_stat_database,pg_inherits,pg_class,pg_namespace","F:current_database,pg_get_partkeydef,pg_get_expr,convert_to,sha256,encode,count"],
    executionDefault: "enabled"
  },
  Q12_COLUMN_WIDTHS_P100: {
    id: "Q12_COLUMN_WIDTHS_P100",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q12_COLUMN_WIDTHS_P100' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       s.schemaname, s.tablename, s.attname AS column_name, s.inherited,\n       s.null_frac, s.avg_width, s.n_distinct, s.correlation,\n       pg_catalog.count(*) OVER () AS total_column_stats\nFROM pg_catalog.pg_stats s\nCROSS JOIN epoch e\nWHERE s.schemaname = 'public'\nORDER BY s.schemaname, s.tablename, s.attname, s.inherited\nLIMIT 100 OFFSET 0",
    bytes: 703,
    sha256: "e3262331467a8f27482611cb082b307e88af2debdf149a7e559013023c1bd19a",
    resultSchema: ["bundle_version","statement_id","captured_at","database_stats_reset_context","schemaname","tablename","column_name","inherited","null_frac","avg_width","n_distinct","correlation","total_column_stats"],
    maxRows: 100,
    clientBudgetMs: 10000,
    branch: "page-normal",
    dependencies: ["R:pg_stat_database,pg_stats","F:current_database,count"],
    executionDefault: "enabled"
  },
  Q12_COLUMN_WIDTHS_P50: {
    id: "Q12_COLUMN_WIDTHS_P50",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q12_COLUMN_WIDTHS_P50' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       s.schemaname, s.tablename, s.attname AS column_name, s.inherited,\n       s.null_frac, s.avg_width, s.n_distinct, s.correlation,\n       pg_catalog.count(*) OVER () AS total_column_stats\nFROM pg_catalog.pg_stats s\nCROSS JOIN epoch e\nWHERE s.schemaname = 'public'\nORDER BY s.schemaname, s.tablename, s.attname, s.inherited\nLIMIT 50 OFFSET 0",
    bytes: 701,
    sha256: "27d5640f43c7408f8f421a538232581abf4f0bc6b2473b756e21ca3afb0e5f53",
    resultSchema: ["bundle_version","statement_id","captured_at","database_stats_reset_context","schemaname","tablename","column_name","inherited","null_frac","avg_width","n_distinct","correlation","total_column_stats"],
    maxRows: 50,
    clientBudgetMs: 10000,
    branch: "page-small",
    dependencies: ["R:pg_stat_database,pg_stats","F:current_database,count"],
    executionDefault: "enabled"
  },
  Q20_INDEX_EVIDENCE_P20: {
    id: "Q20_INDEX_EVIDENCE_P20",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at,\n         pg_catalog.pg_postmaster_start_time() AS server_started_at,\n         d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q20_INDEX_EVIDENCE_P20' AS statement_id,\n       e.captured_at, e.server_started_at,\n       e.database_stats_reset AS database_stats_reset_context,\n       'object_reset_unknown'::text AS object_counter_reset,\n       ns.nspname AS relation_schema, tbl.relname AS relation_name,\n       idx.relname AS index_name, am.amname AS access_method,\n       pg_catalog.pg_relation_size(idx.oid) AS index_bytes,\n       st.idx_scan, nullif(pg_catalog.to_jsonb(st)->>'last_idx_scan', '')::timestamptz AS last_idx_scan,\n       st.idx_tup_read, st.idx_tup_fetch, sio.idx_blks_read, sio.idx_blks_hit,\n       ix.indisunique AS is_unique, ix.indisprimary AS is_primary,\n       ix.indisexclusion AS is_exclusion, ix.indisvalid AS is_valid,\n       ix.indisready AS is_ready, ix.indislive AS is_live,\n       nullif(pg_catalog.to_jsonb(ix)->>'indnullsnotdistinct', '')::boolean AS nulls_not_distinct,\n       con.conname AS constraint_name, con.contype::text AS constraint_type,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         pg_catalog.pg_get_indexdef(idx.oid), 'UTF8')), 'hex') AS index_definition_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(ix.indpred, ix.indrelid), ''), 'UTF8')), 'hex') AS predicate_definition_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(ix.indexprs, ix.indrelid), ''), 'UTF8')), 'hex') AS expression_definition_sha256,\n       true AS definition_redacted,\n       coalesce(ts.n_tup_ins, 0) + coalesce(ts.n_tup_upd, 0) + coalesce(ts.n_tup_del, 0) AS table_write_proxy,\n       pg_catalog.count(*) OVER () AS total_index_count\nFROM pg_catalog.pg_index ix\nJOIN pg_catalog.pg_class idx ON idx.oid = ix.indexrelid\nJOIN pg_catalog.pg_class tbl ON tbl.oid = ix.indrelid\nJOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace\nJOIN pg_catalog.pg_am am ON am.oid = idx.relam\nLEFT JOIN LATERAL (\n  SELECT c.conname, c.contype\n  FROM pg_catalog.pg_constraint c\n  WHERE c.conindid = idx.oid\n    AND c.conrelid = tbl.oid\n    AND c.contype IN ('p', 'u', 'x')\n  ORDER BY c.contype, c.conname, c.oid\n  LIMIT 1\n) con ON true\nLEFT JOIN pg_catalog.pg_stat_user_indexes st ON st.indexrelid = idx.oid\nLEFT JOIN pg_catalog.pg_statio_user_indexes sio ON sio.indexrelid = idx.oid\nLEFT JOIN pg_catalog.pg_stat_user_tables ts ON ts.relid = tbl.oid\nCROSS JOIN epoch e\nWHERE ns.nspname = 'public'\nORDER BY ns.nspname, tbl.relname, idx.relname\nLIMIT 20 OFFSET 0",
    bytes: 2818,
    sha256: "16fb43c666c7d77eac792f236f3d3c42b3b47cfb6421ef367fb3678b8e3f798d",
    resultSchema: ["bundle_version","statement_id","captured_at","server_started_at","database_stats_reset_context","object_counter_reset","relation_schema","relation_name","index_name","access_method","index_bytes","idx_scan","last_idx_scan","idx_tup_read","idx_tup_fetch","idx_blks_read","idx_blks_hit","is_unique","is_primary","is_exclusion","is_valid","is_ready","is_live","nulls_not_distinct","constraint_name","constraint_type","index_definition_sha256","predicate_definition_sha256","expression_definition_sha256","definition_redacted","table_write_proxy","total_index_count"],
    maxRows: 20,
    clientBudgetMs: 15000,
    branch: "page-normal",
    dependencies: ["R:pg_stat_database,pg_index,pg_class,pg_namespace,pg_am,pg_constraint,pg_stat_user_indexes,pg_statio_user_indexes,pg_stat_user_tables","F:current_database,pg_postmaster_start_time,to_jsonb,pg_relation_size,pg_get_indexdef,pg_get_expr,convert_to,sha256,encode,count","N:owning p/u/x constraint via deterministic lateral LIMIT 1"],
    executionDefault: "enabled"
  },
  Q20_INDEX_EVIDENCE_P10: {
    id: "Q20_INDEX_EVIDENCE_P10",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at,\n         pg_catalog.pg_postmaster_start_time() AS server_started_at,\n         d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q20_INDEX_EVIDENCE_P10' AS statement_id,\n       e.captured_at, e.server_started_at,\n       e.database_stats_reset AS database_stats_reset_context,\n       'object_reset_unknown'::text AS object_counter_reset,\n       ns.nspname AS relation_schema, tbl.relname AS relation_name,\n       idx.relname AS index_name, am.amname AS access_method,\n       pg_catalog.pg_relation_size(idx.oid) AS index_bytes,\n       st.idx_scan, nullif(pg_catalog.to_jsonb(st)->>'last_idx_scan', '')::timestamptz AS last_idx_scan,\n       st.idx_tup_read, st.idx_tup_fetch, sio.idx_blks_read, sio.idx_blks_hit,\n       ix.indisunique AS is_unique, ix.indisprimary AS is_primary,\n       ix.indisexclusion AS is_exclusion, ix.indisvalid AS is_valid,\n       ix.indisready AS is_ready, ix.indislive AS is_live,\n       nullif(pg_catalog.to_jsonb(ix)->>'indnullsnotdistinct', '')::boolean AS nulls_not_distinct,\n       con.conname AS constraint_name, con.contype::text AS constraint_type,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         pg_catalog.pg_get_indexdef(idx.oid), 'UTF8')), 'hex') AS index_definition_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(ix.indpred, ix.indrelid), ''), 'UTF8')), 'hex') AS predicate_definition_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(ix.indexprs, ix.indrelid), ''), 'UTF8')), 'hex') AS expression_definition_sha256,\n       true AS definition_redacted,\n       coalesce(ts.n_tup_ins, 0) + coalesce(ts.n_tup_upd, 0) + coalesce(ts.n_tup_del, 0) AS table_write_proxy,\n       pg_catalog.count(*) OVER () AS total_index_count\nFROM pg_catalog.pg_index ix\nJOIN pg_catalog.pg_class idx ON idx.oid = ix.indexrelid\nJOIN pg_catalog.pg_class tbl ON tbl.oid = ix.indrelid\nJOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace\nJOIN pg_catalog.pg_am am ON am.oid = idx.relam\nLEFT JOIN LATERAL (\n  SELECT c.conname, c.contype\n  FROM pg_catalog.pg_constraint c\n  WHERE c.conindid = idx.oid\n    AND c.conrelid = tbl.oid\n    AND c.contype IN ('p', 'u', 'x')\n  ORDER BY c.contype, c.conname, c.oid\n  LIMIT 1\n) con ON true\nLEFT JOIN pg_catalog.pg_stat_user_indexes st ON st.indexrelid = idx.oid\nLEFT JOIN pg_catalog.pg_statio_user_indexes sio ON sio.indexrelid = idx.oid\nLEFT JOIN pg_catalog.pg_stat_user_tables ts ON ts.relid = tbl.oid\nCROSS JOIN epoch e\nWHERE ns.nspname = 'public'\nORDER BY ns.nspname, tbl.relname, idx.relname\nLIMIT 10 OFFSET 0",
    bytes: 2818,
    sha256: "54a606fb40a96cdede724d1af59db537535bb1d816e9626d8d98bd169a900bdb",
    resultSchema: ["bundle_version","statement_id","captured_at","server_started_at","database_stats_reset_context","object_counter_reset","relation_schema","relation_name","index_name","access_method","index_bytes","idx_scan","last_idx_scan","idx_tup_read","idx_tup_fetch","idx_blks_read","idx_blks_hit","is_unique","is_primary","is_exclusion","is_valid","is_ready","is_live","nulls_not_distinct","constraint_name","constraint_type","index_definition_sha256","predicate_definition_sha256","expression_definition_sha256","definition_redacted","table_write_proxy","total_index_count"],
    maxRows: 10,
    clientBudgetMs: 15000,
    branch: "page-small",
    dependencies: ["R:pg_stat_database,pg_index,pg_class,pg_namespace,pg_am,pg_constraint,pg_stat_user_indexes,pg_statio_user_indexes,pg_stat_user_tables","F:current_database,pg_postmaster_start_time,to_jsonb,pg_relation_size,pg_get_indexdef,pg_get_expr,convert_to,sha256,encode,count","N:owning p/u/x constraint via deterministic lateral LIMIT 1"],
    executionDefault: "enabled"
  },
  Q21_FOCUSED_INDEX_HASHES: {
    id: "Q21_FOCUSED_INDEX_HASHES",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q21_FOCUSED_INDEX_HASHES' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       'object_reset_unknown'::text AS object_counter_reset,\n       ns.nspname AS relation_schema, tbl.relname AS relation_name,\n       idx.relname AS index_name, am.amname AS access_method,\n       CASE\n         WHEN idx.relname = 'tool_call_receipts_hash_idx' THEN 'KEEP/CORRECTNESS'\n         WHEN idx.relname = 'tool_call_receipts_ledger_sequence_uidx' THEN 'KEEP/INTEGRITY'\n         WHEN idx.relname = 'skill_forge_observations_embedding_idx' THEN 'IVFFLAT_OWNER_UNVERIFIED'\n         WHEN am.amname = 'hnsw' THEN 'ANN_PROVISIONAL'\n         WHEN idx.relname = 'bench_latency_spans_trace_idx' THEN 'KNOWN_SOURCE_OWNER'\n         WHEN idx.relname IN ('bench_latency_spans_workspace_session_ref_idx', 'bench_latency_spans_workspace_unit_at_idx') THEN 'CONDITIONAL_WARM_REPLACEMENT'\n         ELSE 'SOURCE_SEEDED_LIVE_BLOCKED'\n       END AS evidence_classification,\n       15::integer AS expected_seed_count,\n       pg_catalog.count(*) OVER () AS total_eligible_count,\n       pg_catalog.pg_relation_size(idx.oid) AS index_bytes,\n       st.idx_scan, st.idx_tup_read, st.idx_tup_fetch,\n       ix.indisunique AS is_unique, ix.indisprimary AS is_primary,\n       con.conname AS constraint_name, con.contype::text AS constraint_type,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         pg_catalog.pg_get_indexdef(idx.oid), 'UTF8')), 'hex') AS index_definition_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(ix.indpred, ix.indrelid), ''), 'UTF8')), 'hex') AS predicate_definition_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(ix.indexprs, ix.indrelid), ''), 'UTF8')), 'hex') AS expression_definition_sha256,\n       true AS definition_redacted\nFROM pg_catalog.pg_index ix\nJOIN pg_catalog.pg_class idx ON idx.oid = ix.indexrelid\nJOIN pg_catalog.pg_class tbl ON tbl.oid = ix.indrelid\nJOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace\nJOIN pg_catalog.pg_am am ON am.oid = idx.relam\nLEFT JOIN LATERAL (\n  SELECT c.conname, c.contype\n  FROM pg_catalog.pg_constraint c\n  WHERE c.conindid = idx.oid\n    AND c.conrelid = tbl.oid\n    AND c.contype IN ('p', 'u', 'x')\n  ORDER BY c.contype, c.conname, c.oid\n  LIMIT 1\n) con ON true\nLEFT JOIN pg_catalog.pg_stat_user_indexes st ON st.indexrelid = idx.oid\nCROSS JOIN epoch e\nWHERE ns.nspname = 'public' AND (\n  am.amname = 'hnsw' OR idx.relname IN (\n    'embedding_docs_vector_hnsw_idx', 'embedding_chats_vector_hnsw_idx',\n    'embedding_receipts_vector_hnsw_idx', 'embedding_repo_chunks_vector_hnsw_idx',\n    'skills_embeddings_vector_hnsw_idx', 'tools_embeddings_vector_hnsw_idx',\n    'embedding_memories_vector_hnsw_idx', 'hook_events_workspace_surface_created_idx',\n    'bench_latency_spans_workspace_at_idx', 'bench_latency_spans_workspace_session_ref_idx',\n    'bench_latency_spans_trace_idx', 'bench_latency_spans_workspace_unit_at_idx',\n    'tool_call_receipts_ledger_sequence_uidx', 'tool_call_receipts_hash_idx',\n    'skill_forge_observations_embedding_idx'\n  )\n)\nORDER BY ns.nspname, tbl.relname, idx.relname\nLIMIT 100",
    bytes: 3485,
    sha256: "3eee232a388ff417b1f9eb6f7c355196e2c84b6cf9471dd029540cac72e5408b",
    resultSchema: ["bundle_version","statement_id","captured_at","database_stats_reset_context","object_counter_reset","relation_schema","relation_name","index_name","access_method","evidence_classification","expected_seed_count","total_eligible_count","index_bytes","idx_scan","idx_tup_read","idx_tup_fetch","is_unique","is_primary","constraint_name","constraint_type","index_definition_sha256","predicate_definition_sha256","expression_definition_sha256","definition_redacted"],
    maxRows: 100,
    clientBudgetMs: 15000,
    branch: "hashed-default",
    dependencies: ["R:pg_stat_database,pg_index,pg_class,pg_namespace,pg_am,pg_constraint,pg_stat_user_indexes","F:current_database,pg_relation_size,pg_get_indexdef,pg_get_expr,convert_to,sha256,encode,count","N:closed 15-name seed plus live HNSW","owning p/u/x constraint via deterministic lateral LIMIT 1"],
    executionDefault: "enabled"
  },
  Q22_NAMED_RAW_INDEX_DEFINITIONS: {
    id: "Q22_NAMED_RAW_INDEX_DEFINITIONS",
    sql: "SELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q22_NAMED_RAW_INDEX_DEFINITIONS' AS statement_id,\n       current_timestamp AS captured_at,\n       ns.nspname AS relation_schema, tbl.relname AS relation_name,\n       idx.relname AS index_name,\n       'secondary_approval_source_reviewed_simple_only'::text AS raw_definition_gate,\n       pg_catalog.pg_get_indexdef(idx.oid) AS index_definition\nFROM pg_catalog.pg_index ix\nJOIN pg_catalog.pg_class idx ON idx.oid = ix.indexrelid\nJOIN pg_catalog.pg_class tbl ON tbl.oid = ix.indrelid\nJOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace\nWHERE ns.nspname = 'public'\n  AND ix.indpred IS NULL\n  AND ix.indexprs IS NULL\n  AND idx.relname IN (\n    'embedding_docs_vector_hnsw_idx', 'embedding_chats_vector_hnsw_idx',\n    'embedding_receipts_vector_hnsw_idx', 'embedding_repo_chunks_vector_hnsw_idx',\n    'skills_embeddings_vector_hnsw_idx', 'tools_embeddings_vector_hnsw_idx',\n    'embedding_memories_vector_hnsw_idx', 'hook_events_workspace_surface_created_idx',\n    'bench_latency_spans_workspace_at_idx', 'bench_latency_spans_workspace_session_ref_idx',\n    'bench_latency_spans_trace_idx', 'bench_latency_spans_workspace_unit_at_idx',\n    'tool_call_receipts_hash_idx', 'skill_forge_observations_embedding_idx'\n  )\nORDER BY ns.nspname, tbl.relname, idx.relname",
    bytes: 1316,
    sha256: "541162e250f023f7ec1b737558c4494718c5b0d948e44b85764d986707292d55",
    resultSchema: ["bundle_version","statement_id","captured_at","relation_schema","relation_name","index_name","raw_definition_gate","index_definition"],
    maxRows: 14,
    clientBudgetMs: 15000,
    branch: "disabled-secondary-approval",
    dependencies: ["R:pg_index,pg_class,pg_namespace","F:pg_get_indexdef","N:closed 14-name simple set"],
    executionDefault: "disabled"
  },
  Q30_ACTIVITY: {
    id: "Q30_ACTIVITY",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n), grouped AS (\n  SELECT a.backend_type, a.state, a.wait_event_type, a.wait_event,\n         pg_catalog.count(*) AS connection_count\n  FROM pg_catalog.pg_stat_activity a\n  WHERE a.datname = pg_catalog.current_database()\n  GROUP BY a.backend_type, a.state, a.wait_event_type, a.wait_event\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q30_ACTIVITY' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       'current_database'::text AS scope_label,\n       coalesce(g.backend_type, 'unknown') AS backend_type,\n       coalesce(g.state, 'unknown') AS state,\n       coalesce(g.wait_event_type, 'none') AS wait_event_type,\n       coalesce(g.wait_event, 'none') AS wait_event,\n       g.connection_count,\n       pg_catalog.count(*) OVER () AS total_group_count,\n       'complete_if_total_lte_200'::text AS result_classification\nFROM grouped g\nCROSS JOIN epoch e\nORDER BY backend_type, state, wait_event_type, wait_event\nLIMIT 200",
    bytes: 1156,
    sha256: "17cce592212aff7a84bb71b5f83677a84c029774baa7bd4ba40743b52d56c995",
    resultSchema: ["bundle_version","statement_id","captured_at","database_stats_reset_context","scope_label","backend_type","state","wait_event_type","wait_event","connection_count","total_group_count","result_classification"],
    maxRows: 200,
    clientBudgetMs: 10000,
    branch: "all",
    dependencies: ["R:pg_stat_database,pg_stat_activity","F:current_database,count"],
    executionDefault: "enabled"
  },
  Q31_LOCKS: {
    id: "Q31_LOCKS",
    sql: "WITH db AS (\n  SELECT datid, stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database\n  WHERE datname = pg_catalog.current_database()\n), grouped AS (\n  SELECT CASE WHEN l.database = d.datid THEN 'current_database' ELSE 'cluster_global' END AS scope_label,\n         l.locktype, l.mode, l.granted, pg_catalog.count(*) AS lock_count\n  FROM pg_catalog.pg_locks l\n  CROSS JOIN db d\n  WHERE l.database = d.datid OR l.database IS NULL\n  GROUP BY CASE WHEN l.database = d.datid THEN 'current_database' ELSE 'cluster_global' END,\n           l.locktype, l.mode, l.granted\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q31_LOCKS' AS statement_id,\n       current_timestamp AS captured_at,\n       d.database_stats_reset AS database_stats_reset_context,\n       g.scope_label, g.locktype, g.mode, g.granted, g.lock_count,\n       pg_catalog.count(*) OVER () AS total_group_count,\n       'cluster_global_rows_are_unattributed_residual'::text AS result_classification\nFROM grouped g\nCROSS JOIN db d\nORDER BY g.scope_label, g.locktype, g.mode, g.granted\nLIMIT 200",
    bytes: 1067,
    sha256: "8d125e8f78da2ac7ecc10ecdbca40b261455cc8e6e5d4279252fd5e9ff2e816a",
    resultSchema: ["bundle_version","statement_id","captured_at","database_stats_reset_context","scope_label","locktype","mode","granted","lock_count","total_group_count","result_classification"],
    maxRows: 200,
    clientBudgetMs: 10000,
    branch: "all",
    dependencies: ["R:pg_stat_database,pg_locks","F:current_database,count"],
    executionDefault: "enabled"
  },
  Q40_WAL: {
    id: "Q40_WAL",
    sql: "SELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q40_WAL' AS statement_id,\n       current_timestamp AS captured_at,\n       'cluster_wide'::text AS scope_label,\n       'unattributed_not_database_or_tool_unit_cost'::text AS attribution_residual,\n       nullif(pg_catalog.to_jsonb(w)->>'stats_reset', '')::timestamptz AS wal_stats_reset,\n       nullif(pg_catalog.to_jsonb(w)->>'wal_records', '')::numeric AS wal_records,\n       nullif(pg_catalog.to_jsonb(w)->>'wal_fpi', '')::numeric AS wal_fpi,\n       nullif(pg_catalog.to_jsonb(w)->>'wal_bytes', '')::numeric AS wal_bytes,\n       nullif(pg_catalog.to_jsonb(w)->>'wal_buffers_full', '')::numeric AS wal_buffers_full,\n       nullif(pg_catalog.to_jsonb(w)->>'wal_write', '')::numeric AS wal_write,\n       nullif(pg_catalog.to_jsonb(w)->>'wal_sync', '')::numeric AS wal_sync,\n       nullif(pg_catalog.to_jsonb(w)->>'wal_write_time', '')::numeric AS wal_write_time_ms,\n       nullif(pg_catalog.to_jsonb(w)->>'wal_sync_time', '')::numeric AS wal_sync_time_ms\nFROM pg_catalog.pg_stat_wal w",
    bytes: 1035,
    sha256: "53eefd13bdc37334514466dc349ae5690bdcf4e3c0ce47e561aadf1392255f7c",
    resultSchema: ["bundle_version","statement_id","captured_at","scope_label","attribution_residual","wal_stats_reset","wal_records","wal_fpi","wal_bytes","wal_buffers_full","wal_write","wal_sync","wal_write_time_ms","wal_sync_time_ms"],
    maxRows: 1,
    clientBudgetMs: 10000,
    branch: "pg_stat_wal",
    dependencies: ["R:pg_stat_wal","F:to_jsonb"],
    executionDefault: "enabled"
  },
  Q41_BGWRITER: {
    id: "Q41_BGWRITER",
    sql: "SELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q41_BGWRITER' AS statement_id,\n       current_timestamp AS captured_at,\n       'cluster_wide'::text AS scope_label,\n       'unattributed_not_database_or_tool_unit_cost'::text AS attribution_residual,\n       nullif(pg_catalog.to_jsonb(b)->>'stats_reset', '')::timestamptz AS stats_reset,\n       nullif(pg_catalog.to_jsonb(b)->>'checkpoints_timed', '')::numeric AS checkpoints_timed,\n       nullif(pg_catalog.to_jsonb(b)->>'checkpoints_req', '')::numeric AS checkpoints_requested,\n       nullif(pg_catalog.to_jsonb(b)->>'checkpoint_write_time', '')::numeric AS checkpoint_write_time_ms,\n       nullif(pg_catalog.to_jsonb(b)->>'checkpoint_sync_time', '')::numeric AS checkpoint_sync_time_ms,\n       nullif(pg_catalog.to_jsonb(b)->>'buffers_checkpoint', '')::numeric AS buffers_checkpoint,\n       nullif(pg_catalog.to_jsonb(b)->>'buffers_clean', '')::numeric AS buffers_clean,\n       nullif(pg_catalog.to_jsonb(b)->>'maxwritten_clean', '')::numeric AS maxwritten_clean,\n       nullif(pg_catalog.to_jsonb(b)->>'buffers_backend', '')::numeric AS buffers_backend,\n       nullif(pg_catalog.to_jsonb(b)->>'buffers_backend_fsync', '')::numeric AS buffers_backend_fsync,\n       nullif(pg_catalog.to_jsonb(b)->>'buffers_alloc', '')::numeric AS buffers_alloc\nFROM pg_catalog.pg_stat_bgwriter b",
    bytes: 1333,
    sha256: "64827d42272ee92dc9eefd57c7e32bb0a2f7edc5ecaff115dc94b088356511cf",
    resultSchema: ["bundle_version","statement_id","captured_at","scope_label","attribution_residual","stats_reset","checkpoints_timed","checkpoints_requested","checkpoint_write_time_ms","checkpoint_sync_time_ms","buffers_checkpoint","buffers_clean","maxwritten_clean","buffers_backend","buffers_backend_fsync","buffers_alloc"],
    maxRows: 1,
    clientBudgetMs: 10000,
    branch: "pg_stat_bgwriter",
    dependencies: ["R:pg_stat_bgwriter","F:to_jsonb"],
    executionDefault: "enabled"
  },
  Q42_CHECKPOINTER: {
    id: "Q42_CHECKPOINTER",
    sql: "SELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q42_CHECKPOINTER' AS statement_id,\n       current_timestamp AS captured_at,\n       'cluster_wide'::text AS scope_label,\n       'unattributed_not_database_or_tool_unit_cost'::text AS attribution_residual,\n       nullif(pg_catalog.to_jsonb(c)->>'stats_reset', '')::timestamptz AS stats_reset,\n       nullif(pg_catalog.to_jsonb(c)->>'num_timed', '')::numeric AS checkpoints_timed,\n       nullif(pg_catalog.to_jsonb(c)->>'num_requested', '')::numeric AS checkpoints_requested,\n       nullif(pg_catalog.to_jsonb(c)->>'restartpoints_timed', '')::numeric AS restartpoints_timed,\n       coalesce(nullif(pg_catalog.to_jsonb(c)->>'restartpoints_req', '')::numeric,\n                nullif(pg_catalog.to_jsonb(c)->>'restartpoints_requested', '')::numeric) AS restartpoints_requested,\n       nullif(pg_catalog.to_jsonb(c)->>'restartpoints_done', '')::numeric AS restartpoints_done,\n       nullif(pg_catalog.to_jsonb(c)->>'write_time', '')::numeric AS checkpoint_write_time_ms,\n       nullif(pg_catalog.to_jsonb(c)->>'sync_time', '')::numeric AS checkpoint_sync_time_ms,\n       nullif(pg_catalog.to_jsonb(c)->>'buffers_written', '')::numeric AS buffers_written\nFROM pg_catalog.pg_stat_checkpointer c",
    bytes: 1238,
    sha256: "d62ea038b836e1adad85d548f176cd4a24fb09ad498d23514aec7f748575f82a",
    resultSchema: ["bundle_version","statement_id","captured_at","scope_label","attribution_residual","stats_reset","checkpoints_timed","checkpoints_requested","restartpoints_timed","restartpoints_requested","restartpoints_done","checkpoint_write_time_ms","checkpoint_sync_time_ms","buffers_written"],
    maxRows: 1,
    clientBudgetMs: 10000,
    branch: "pg_stat_checkpointer",
    dependencies: ["R:pg_stat_checkpointer","F:to_jsonb"],
    executionDefault: "enabled"
  },
  Q43_IO: {
    id: "Q43_IO",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q43_IO' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       'cluster_wide'::text AS scope_label,\n       'unattributed_not_database_or_tool_unit_cost'::text AS attribution_residual,\n       io.backend_type, io.object, io.context,\n       nullif(pg_catalog.to_jsonb(io)->>'stats_reset', '')::timestamptz AS io_stats_reset,\n       nullif(pg_catalog.to_jsonb(io)->>'reads', '')::numeric AS reads,\n       nullif(pg_catalog.to_jsonb(io)->>'read_time', '')::numeric AS read_time_ms,\n       nullif(pg_catalog.to_jsonb(io)->>'writes', '')::numeric AS writes,\n       nullif(pg_catalog.to_jsonb(io)->>'write_time', '')::numeric AS write_time_ms,\n       nullif(pg_catalog.to_jsonb(io)->>'writebacks', '')::numeric AS writebacks,\n       nullif(pg_catalog.to_jsonb(io)->>'writeback_time', '')::numeric AS writeback_time_ms,\n       nullif(pg_catalog.to_jsonb(io)->>'extends', '')::numeric AS extends,\n       nullif(pg_catalog.to_jsonb(io)->>'extend_time', '')::numeric AS extend_time_ms,\n       nullif(pg_catalog.to_jsonb(io)->>'op_bytes', '')::numeric AS operation_bytes,\n       nullif(pg_catalog.to_jsonb(io)->>'hits', '')::numeric AS hits,\n       nullif(pg_catalog.to_jsonb(io)->>'evictions', '')::numeric AS evictions,\n       nullif(pg_catalog.to_jsonb(io)->>'reuses', '')::numeric AS reuses,\n       nullif(pg_catalog.to_jsonb(io)->>'fsyncs', '')::numeric AS fsyncs,\n       nullif(pg_catalog.to_jsonb(io)->>'fsync_time', '')::numeric AS fsync_time_ms,\n       pg_catalog.count(*) OVER () AS total_group_count,\n       'complete_if_total_lte_200'::text AS result_classification\nFROM pg_catalog.pg_stat_io io\nCROSS JOIN epoch e\nORDER BY io.backend_type, io.object, io.context\nLIMIT 200",
    bytes: 1957,
    sha256: "99e0a504fab252dcb3c92dd86d28c232b670566c266f6c12131faf901bcea0d7",
    resultSchema: ["bundle_version","statement_id","captured_at","database_stats_reset_context","scope_label","attribution_residual","backend_type","object","context","io_stats_reset","reads","read_time_ms","writes","write_time_ms","writebacks","writeback_time_ms","extends","extend_time_ms","operation_bytes","hits","evictions","reuses","fsyncs","fsync_time_ms","total_group_count","result_classification"],
    maxRows: 200,
    clientBudgetMs: 10000,
    branch: "pg_stat_io",
    dependencies: ["R:pg_stat_database,pg_stat_io","F:current_database,to_jsonb,count"],
    executionDefault: "enabled"
  },
  Q50_PGSS_INFO_EXTENSIONS: {
    id: "Q50_PGSS_INFO_EXTENSIONS",
    sql: "SELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q50_PGSS_INFO_EXTENSIONS' AS statement_id,\n       current_timestamp AS captured_at,\n       'cluster_wide_pgss_epoch'::text AS scope_label,\n       nullif(pg_catalog.to_jsonb(i)->>'stats_reset', '')::timestamptz AS statement_stats_reset,\n       nullif(pg_catalog.to_jsonb(i)->>'dealloc', '')::numeric AS deallocations\nFROM extensions.pg_stat_statements_info i",
    bytes: 410,
    sha256: "c97bbf99ca18cbedee60191db805c403ce40ab79c85b13a67e17ce0c3cf45c30",
    resultSchema: ["bundle_version","statement_id","captured_at","scope_label","statement_stats_reset","deallocations"],
    maxRows: 1,
    clientBudgetMs: 5000,
    branch: "extensions",
    dependencies: ["R:extensions.pg_stat_statements_info","F:to_jsonb"],
    executionDefault: "enabled"
  },
  Q50_PGSS_INFO_PUBLIC: {
    id: "Q50_PGSS_INFO_PUBLIC",
    sql: "SELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q50_PGSS_INFO_PUBLIC' AS statement_id,\n       current_timestamp AS captured_at,\n       'cluster_wide_pgss_epoch'::text AS scope_label,\n       nullif(pg_catalog.to_jsonb(i)->>'stats_reset', '')::timestamptz AS statement_stats_reset,\n       nullif(pg_catalog.to_jsonb(i)->>'dealloc', '')::numeric AS deallocations\nFROM public.pg_stat_statements_info i",
    bytes: 402,
    sha256: "a714c1051fdeccaa1caa80f739cd17af820a17c4ac492e2f1b1cf6ac7d2d521a",
    resultSchema: ["bundle_version","statement_id","captured_at","scope_label","statement_stats_reset","deallocations"],
    maxRows: 1,
    clientBudgetMs: 5000,
    branch: "public",
    dependencies: ["R:public.pg_stat_statements_info","F:to_jsonb"],
    executionDefault: "enabled"
  },
  Q51_OWNED_QUERY_STATS_EXTENSIONS: {
    id: "Q51_OWNED_QUERY_STATS_EXTENSIONS",
    sql: "WITH db AS (\n  SELECT datid, datname, stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database\n  WHERE datname = pg_catalog.current_database()\n), info AS (\n  SELECT nullif(pg_catalog.to_jsonb(i)->>'stats_reset', '')::timestamptz AS statement_stats_reset\n  FROM extensions.pg_stat_statements_info i\n), owned AS (\n  SELECT s.*,\n         CASE\n           WHEN pg_catalog.lower(s.query) LIKE '%bench_latency_spans%' THEN 'bench_latency_spans'\n           WHEN pg_catalog.lower(s.query) LIKE '%hook_events%' THEN 'hook_events'\n           WHEN pg_catalog.lower(s.query) LIKE '%tool_call_receipts%' THEN 'tool_call_receipts'\n           WHEN pg_catalog.lower(s.query) LIKE '%retrieval_receipts%' THEN 'retrieval_receipts'\n           WHEN pg_catalog.lower(s.query) LIKE '%embedding_%'\n             OR pg_catalog.lower(s.query) LIKE '%skills_embeddings%'\n             OR pg_catalog.lower(s.query) LIKE '%tools_embeddings%' THEN 'retrieval_embeddings'\n           ELSE 'unclassified'\n         END AS operation_family\n  FROM extensions.pg_stat_statements s\n  JOIN db d ON d.datid = s.dbid\n  WHERE pg_catalog.lower(s.query) LIKE '%bench_latency_spans%'\n     OR pg_catalog.lower(s.query) LIKE '%hook_events%'\n     OR pg_catalog.lower(s.query) LIKE '%tool_call_receipts%'\n     OR pg_catalog.lower(s.query) LIKE '%retrieval_receipts%'\n     OR pg_catalog.lower(s.query) LIKE '%embedding_%'\n     OR pg_catalog.lower(s.query) LIKE '%skills_embeddings%'\n     OR pg_catalog.lower(s.query) LIKE '%tools_embeddings%'\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q51_OWNED_QUERY_STATS_EXTENSIONS' AS statement_id,\n       current_timestamp AS captured_at,\n       d.datname AS database_name, d.database_stats_reset AS database_stats_reset_context,\n       i.statement_stats_reset, 'top_50_owned_partial_if_total_gt_50'::text AS result_classification,\n       s.operation_family, s.queryid::text AS query_fingerprint, s.calls, s.rows,\n       coalesce(nullif(pg_catalog.to_jsonb(s)->>'total_exec_time', '')::numeric,\n                nullif(pg_catalog.to_jsonb(s)->>'total_time', '')::numeric) AS total_exec_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'total_plan_time', '')::numeric AS total_plan_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'mean_exec_time', '')::numeric AS mean_exec_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_hit', '')::numeric AS shared_blks_hit,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_read', '')::numeric AS shared_blks_read,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_dirtied', '')::numeric AS shared_blks_dirtied,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_written', '')::numeric AS shared_blks_written,\n       nullif(pg_catalog.to_jsonb(s)->>'temp_blks_read', '')::numeric AS temp_blks_read,\n       nullif(pg_catalog.to_jsonb(s)->>'temp_blks_written', '')::numeric AS temp_blks_written,\n       nullif(pg_catalog.to_jsonb(s)->>'blk_read_time', '')::numeric AS blk_read_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'blk_write_time', '')::numeric AS blk_write_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_records', '')::numeric AS wal_records,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_fpi', '')::numeric AS wal_fpi,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_bytes', '')::numeric AS wal_bytes,\n       pg_catalog.count(*) OVER () AS total_eligible_count\nFROM owned s\nCROSS JOIN db d\nCROSS JOIN info i\nORDER BY total_exec_time_ms DESC NULLS LAST\nLIMIT 50",
    bytes: 3436,
    sha256: "d04289ce4836d62b3ee1e3cb1fd2f2208c16824c2ee9195c7e96bbc3d26180b2",
    resultSchema: ["bundle_version","statement_id","captured_at","database_name","database_stats_reset_context","statement_stats_reset","result_classification","operation_family","query_fingerprint","calls","rows","total_exec_time_ms","total_plan_time_ms","mean_exec_time_ms","shared_blks_hit","shared_blks_read","shared_blks_dirtied","shared_blks_written","temp_blks_read","temp_blks_written","blk_read_time_ms","blk_write_time_ms","wal_records","wal_fpi","wal_bytes","total_eligible_count"],
    maxRows: 50,
    clientBudgetMs: 15000,
    branch: "extensions-owned-top50",
    dependencies: ["R:pg_stat_database,extensions.pg_stat_statements,extensions.pg_stat_statements_info","F:current_database,lower,to_jsonb,count"],
    executionDefault: "enabled"
  },
  Q51_OWNED_QUERY_STATS_PUBLIC: {
    id: "Q51_OWNED_QUERY_STATS_PUBLIC",
    sql: "WITH db AS (\n  SELECT datid, datname, stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database\n  WHERE datname = pg_catalog.current_database()\n), info AS (\n  SELECT nullif(pg_catalog.to_jsonb(i)->>'stats_reset', '')::timestamptz AS statement_stats_reset\n  FROM public.pg_stat_statements_info i\n), owned AS (\n  SELECT s.*,\n         CASE\n           WHEN pg_catalog.lower(s.query) LIKE '%bench_latency_spans%' THEN 'bench_latency_spans'\n           WHEN pg_catalog.lower(s.query) LIKE '%hook_events%' THEN 'hook_events'\n           WHEN pg_catalog.lower(s.query) LIKE '%tool_call_receipts%' THEN 'tool_call_receipts'\n           WHEN pg_catalog.lower(s.query) LIKE '%retrieval_receipts%' THEN 'retrieval_receipts'\n           WHEN pg_catalog.lower(s.query) LIKE '%embedding_%'\n             OR pg_catalog.lower(s.query) LIKE '%skills_embeddings%'\n             OR pg_catalog.lower(s.query) LIKE '%tools_embeddings%' THEN 'retrieval_embeddings'\n           ELSE 'unclassified'\n         END AS operation_family\n  FROM public.pg_stat_statements s\n  JOIN db d ON d.datid = s.dbid\n  WHERE pg_catalog.lower(s.query) LIKE '%bench_latency_spans%'\n     OR pg_catalog.lower(s.query) LIKE '%hook_events%'\n     OR pg_catalog.lower(s.query) LIKE '%tool_call_receipts%'\n     OR pg_catalog.lower(s.query) LIKE '%retrieval_receipts%'\n     OR pg_catalog.lower(s.query) LIKE '%embedding_%'\n     OR pg_catalog.lower(s.query) LIKE '%skills_embeddings%'\n     OR pg_catalog.lower(s.query) LIKE '%tools_embeddings%'\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q51_OWNED_QUERY_STATS_PUBLIC' AS statement_id,\n       current_timestamp AS captured_at,\n       d.datname AS database_name, d.database_stats_reset AS database_stats_reset_context,\n       i.statement_stats_reset, 'top_50_owned_partial_if_total_gt_50'::text AS result_classification,\n       s.operation_family, s.queryid::text AS query_fingerprint, s.calls, s.rows,\n       coalesce(nullif(pg_catalog.to_jsonb(s)->>'total_exec_time', '')::numeric,\n                nullif(pg_catalog.to_jsonb(s)->>'total_time', '')::numeric) AS total_exec_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'total_plan_time', '')::numeric AS total_plan_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'mean_exec_time', '')::numeric AS mean_exec_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_hit', '')::numeric AS shared_blks_hit,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_read', '')::numeric AS shared_blks_read,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_dirtied', '')::numeric AS shared_blks_dirtied,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_written', '')::numeric AS shared_blks_written,\n       nullif(pg_catalog.to_jsonb(s)->>'temp_blks_read', '')::numeric AS temp_blks_read,\n       nullif(pg_catalog.to_jsonb(s)->>'temp_blks_written', '')::numeric AS temp_blks_written,\n       nullif(pg_catalog.to_jsonb(s)->>'blk_read_time', '')::numeric AS blk_read_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'blk_write_time', '')::numeric AS blk_write_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_records', '')::numeric AS wal_records,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_fpi', '')::numeric AS wal_fpi,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_bytes', '')::numeric AS wal_bytes,\n       pg_catalog.count(*) OVER () AS total_eligible_count\nFROM owned s\nCROSS JOIN db d\nCROSS JOIN info i\nORDER BY total_exec_time_ms DESC NULLS LAST\nLIMIT 50",
    bytes: 3424,
    sha256: "38dd49054c274ccaa88ab9dfa9ccf5331b95f7456cfc45a7a78812c37fe23bb0",
    resultSchema: ["bundle_version","statement_id","captured_at","database_name","database_stats_reset_context","statement_stats_reset","result_classification","operation_family","query_fingerprint","calls","rows","total_exec_time_ms","total_plan_time_ms","mean_exec_time_ms","shared_blks_hit","shared_blks_read","shared_blks_dirtied","shared_blks_written","temp_blks_read","temp_blks_written","blk_read_time_ms","blk_write_time_ms","wal_records","wal_fpi","wal_bytes","total_eligible_count"],
    maxRows: 50,
    clientBudgetMs: 15000,
    branch: "public-owned-top50",
    dependencies: ["R:pg_stat_database,public.pg_stat_statements,public.pg_stat_statements_info","F:current_database,lower,to_jsonb,count"],
    executionDefault: "enabled"
  },
  Q52_TOP_EXEC_QUERY_STATS_EXTENSIONS: {
    id: "Q52_TOP_EXEC_QUERY_STATS_EXTENSIONS",
    sql: "WITH db AS (\n  SELECT datid, datname, stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database\n  WHERE datname = pg_catalog.current_database()\n), info AS (\n  SELECT nullif(pg_catalog.to_jsonb(i)->>'stats_reset', '')::timestamptz AS statement_stats_reset\n  FROM extensions.pg_stat_statements_info i\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q52_TOP_EXEC_QUERY_STATS_EXTENSIONS' AS statement_id,\n       current_timestamp AS captured_at,\n       d.datname AS database_name, d.database_stats_reset AS database_stats_reset_context,\n       i.statement_stats_reset, 'top_50_partial'::text AS result_classification,\n       'unclassified'::text AS operation_family,\n       s.queryid::text AS query_fingerprint, s.calls, s.rows,\n       coalesce(nullif(pg_catalog.to_jsonb(s)->>'total_exec_time', '')::numeric,\n                nullif(pg_catalog.to_jsonb(s)->>'total_time', '')::numeric) AS total_exec_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'total_plan_time', '')::numeric AS total_plan_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'mean_exec_time', '')::numeric AS mean_exec_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_hit', '')::numeric AS shared_blks_hit,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_read', '')::numeric AS shared_blks_read,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_dirtied', '')::numeric AS shared_blks_dirtied,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_written', '')::numeric AS shared_blks_written,\n       nullif(pg_catalog.to_jsonb(s)->>'temp_blks_read', '')::numeric AS temp_blks_read,\n       nullif(pg_catalog.to_jsonb(s)->>'temp_blks_written', '')::numeric AS temp_blks_written,\n       nullif(pg_catalog.to_jsonb(s)->>'blk_read_time', '')::numeric AS blk_read_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'blk_write_time', '')::numeric AS blk_write_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_records', '')::numeric AS wal_records,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_fpi', '')::numeric AS wal_fpi,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_bytes', '')::numeric AS wal_bytes,\n       pg_catalog.count(*) OVER () AS total_eligible_count\nFROM extensions.pg_stat_statements s\nJOIN db d ON d.datid = s.dbid\nCROSS JOIN info i\nORDER BY total_exec_time_ms DESC NULLS LAST\nLIMIT 50",
    bytes: 2292,
    sha256: "ea348a77dee9c2a1bdd536c292c7113433f367d27f5ea4197e1b9b15a08a1d33",
    resultSchema: ["bundle_version","statement_id","captured_at","database_name","database_stats_reset_context","statement_stats_reset","result_classification","operation_family","query_fingerprint","calls","rows","total_exec_time_ms","total_plan_time_ms","mean_exec_time_ms","shared_blks_hit","shared_blks_read","shared_blks_dirtied","shared_blks_written","temp_blks_read","temp_blks_written","blk_read_time_ms","blk_write_time_ms","wal_records","wal_fpi","wal_bytes","total_eligible_count"],
    maxRows: 50,
    clientBudgetMs: 15000,
    branch: "extensions-exec-top50",
    dependencies: ["R:pg_stat_database,extensions.pg_stat_statements,extensions.pg_stat_statements_info","F:current_database,to_jsonb,count"],
    executionDefault: "enabled"
  },
  Q52_TOP_EXEC_QUERY_STATS_PUBLIC: {
    id: "Q52_TOP_EXEC_QUERY_STATS_PUBLIC",
    sql: "WITH db AS (\n  SELECT datid, datname, stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database\n  WHERE datname = pg_catalog.current_database()\n), info AS (\n  SELECT nullif(pg_catalog.to_jsonb(i)->>'stats_reset', '')::timestamptz AS statement_stats_reset\n  FROM public.pg_stat_statements_info i\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q52_TOP_EXEC_QUERY_STATS_PUBLIC' AS statement_id,\n       current_timestamp AS captured_at,\n       d.datname AS database_name, d.database_stats_reset AS database_stats_reset_context,\n       i.statement_stats_reset, 'top_50_partial'::text AS result_classification,\n       'unclassified'::text AS operation_family,\n       s.queryid::text AS query_fingerprint, s.calls, s.rows,\n       coalesce(nullif(pg_catalog.to_jsonb(s)->>'total_exec_time', '')::numeric,\n                nullif(pg_catalog.to_jsonb(s)->>'total_time', '')::numeric) AS total_exec_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'total_plan_time', '')::numeric AS total_plan_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'mean_exec_time', '')::numeric AS mean_exec_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_hit', '')::numeric AS shared_blks_hit,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_read', '')::numeric AS shared_blks_read,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_dirtied', '')::numeric AS shared_blks_dirtied,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_written', '')::numeric AS shared_blks_written,\n       nullif(pg_catalog.to_jsonb(s)->>'temp_blks_read', '')::numeric AS temp_blks_read,\n       nullif(pg_catalog.to_jsonb(s)->>'temp_blks_written', '')::numeric AS temp_blks_written,\n       nullif(pg_catalog.to_jsonb(s)->>'blk_read_time', '')::numeric AS blk_read_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'blk_write_time', '')::numeric AS blk_write_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_records', '')::numeric AS wal_records,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_fpi', '')::numeric AS wal_fpi,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_bytes', '')::numeric AS wal_bytes,\n       pg_catalog.count(*) OVER () AS total_eligible_count\nFROM public.pg_stat_statements s\nJOIN db d ON d.datid = s.dbid\nCROSS JOIN info i\nORDER BY total_exec_time_ms DESC NULLS LAST\nLIMIT 50",
    bytes: 2280,
    sha256: "bb8eb8acbb765ff06ac1cb2603fa66e628b2a95aa37597b5cecb39f5a6632cdc",
    resultSchema: ["bundle_version","statement_id","captured_at","database_name","database_stats_reset_context","statement_stats_reset","result_classification","operation_family","query_fingerprint","calls","rows","total_exec_time_ms","total_plan_time_ms","mean_exec_time_ms","shared_blks_hit","shared_blks_read","shared_blks_dirtied","shared_blks_written","temp_blks_read","temp_blks_written","blk_read_time_ms","blk_write_time_ms","wal_records","wal_fpi","wal_bytes","total_eligible_count"],
    maxRows: 50,
    clientBudgetMs: 15000,
    branch: "public-exec-top50",
    dependencies: ["R:pg_stat_database,public.pg_stat_statements,public.pg_stat_statements_info","F:current_database,to_jsonb,count"],
    executionDefault: "enabled"
  },
  Q53_TOP_WAL_QUERY_STATS_EXTENSIONS: {
    id: "Q53_TOP_WAL_QUERY_STATS_EXTENSIONS",
    sql: "WITH db AS (\n  SELECT datid, datname, stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database\n  WHERE datname = pg_catalog.current_database()\n), info AS (\n  SELECT nullif(pg_catalog.to_jsonb(i)->>'stats_reset', '')::timestamptz AS statement_stats_reset\n  FROM extensions.pg_stat_statements_info i\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q53_TOP_WAL_QUERY_STATS_EXTENSIONS' AS statement_id,\n       current_timestamp AS captured_at,\n       d.datname AS database_name, d.database_stats_reset AS database_stats_reset_context,\n       i.statement_stats_reset, 'top_50_partial'::text AS result_classification,\n       'unclassified'::text AS operation_family,\n       s.queryid::text AS query_fingerprint, s.calls, s.rows,\n       coalesce(nullif(pg_catalog.to_jsonb(s)->>'total_exec_time', '')::numeric,\n                nullif(pg_catalog.to_jsonb(s)->>'total_time', '')::numeric) AS total_exec_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'total_plan_time', '')::numeric AS total_plan_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'mean_exec_time', '')::numeric AS mean_exec_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_hit', '')::numeric AS shared_blks_hit,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_read', '')::numeric AS shared_blks_read,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_dirtied', '')::numeric AS shared_blks_dirtied,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_written', '')::numeric AS shared_blks_written,\n       nullif(pg_catalog.to_jsonb(s)->>'temp_blks_read', '')::numeric AS temp_blks_read,\n       nullif(pg_catalog.to_jsonb(s)->>'temp_blks_written', '')::numeric AS temp_blks_written,\n       nullif(pg_catalog.to_jsonb(s)->>'blk_read_time', '')::numeric AS blk_read_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'blk_write_time', '')::numeric AS blk_write_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_records', '')::numeric AS wal_records,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_fpi', '')::numeric AS wal_fpi,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_bytes', '')::numeric AS wal_bytes,\n       pg_catalog.count(*) OVER () AS total_eligible_count\nFROM extensions.pg_stat_statements s\nJOIN db d ON d.datid = s.dbid\nCROSS JOIN info i\nORDER BY nullif(pg_catalog.to_jsonb(s)->>'wal_bytes', '')::numeric DESC NULLS LAST\nLIMIT 50",
    bytes: 2330,
    sha256: "343e61a1f714472d9f120d204be666848c2569224efc680bbdee10a0ae0bcadf",
    resultSchema: ["bundle_version","statement_id","captured_at","database_name","database_stats_reset_context","statement_stats_reset","result_classification","operation_family","query_fingerprint","calls","rows","total_exec_time_ms","total_plan_time_ms","mean_exec_time_ms","shared_blks_hit","shared_blks_read","shared_blks_dirtied","shared_blks_written","temp_blks_read","temp_blks_written","blk_read_time_ms","blk_write_time_ms","wal_records","wal_fpi","wal_bytes","total_eligible_count"],
    maxRows: 50,
    clientBudgetMs: 15000,
    branch: "extensions-wal-top50",
    dependencies: ["R:pg_stat_database,extensions.pg_stat_statements,extensions.pg_stat_statements_info","F:current_database,to_jsonb,count"],
    executionDefault: "enabled"
  },
  Q53_TOP_WAL_QUERY_STATS_PUBLIC: {
    id: "Q53_TOP_WAL_QUERY_STATS_PUBLIC",
    sql: "WITH db AS (\n  SELECT datid, datname, stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database\n  WHERE datname = pg_catalog.current_database()\n), info AS (\n  SELECT nullif(pg_catalog.to_jsonb(i)->>'stats_reset', '')::timestamptz AS statement_stats_reset\n  FROM public.pg_stat_statements_info i\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q53_TOP_WAL_QUERY_STATS_PUBLIC' AS statement_id,\n       current_timestamp AS captured_at,\n       d.datname AS database_name, d.database_stats_reset AS database_stats_reset_context,\n       i.statement_stats_reset, 'top_50_partial'::text AS result_classification,\n       'unclassified'::text AS operation_family,\n       s.queryid::text AS query_fingerprint, s.calls, s.rows,\n       coalesce(nullif(pg_catalog.to_jsonb(s)->>'total_exec_time', '')::numeric,\n                nullif(pg_catalog.to_jsonb(s)->>'total_time', '')::numeric) AS total_exec_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'total_plan_time', '')::numeric AS total_plan_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'mean_exec_time', '')::numeric AS mean_exec_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_hit', '')::numeric AS shared_blks_hit,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_read', '')::numeric AS shared_blks_read,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_dirtied', '')::numeric AS shared_blks_dirtied,\n       nullif(pg_catalog.to_jsonb(s)->>'shared_blks_written', '')::numeric AS shared_blks_written,\n       nullif(pg_catalog.to_jsonb(s)->>'temp_blks_read', '')::numeric AS temp_blks_read,\n       nullif(pg_catalog.to_jsonb(s)->>'temp_blks_written', '')::numeric AS temp_blks_written,\n       nullif(pg_catalog.to_jsonb(s)->>'blk_read_time', '')::numeric AS blk_read_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'blk_write_time', '')::numeric AS blk_write_time_ms,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_records', '')::numeric AS wal_records,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_fpi', '')::numeric AS wal_fpi,\n       nullif(pg_catalog.to_jsonb(s)->>'wal_bytes', '')::numeric AS wal_bytes,\n       pg_catalog.count(*) OVER () AS total_eligible_count\nFROM public.pg_stat_statements s\nJOIN db d ON d.datid = s.dbid\nCROSS JOIN info i\nORDER BY nullif(pg_catalog.to_jsonb(s)->>'wal_bytes', '')::numeric DESC NULLS LAST\nLIMIT 50",
    bytes: 2318,
    sha256: "9b4ff3638f512676dad3ee44c242a050b3cdb1d3f4e8fa705490e1ed99cea823",
    resultSchema: ["bundle_version","statement_id","captured_at","database_name","database_stats_reset_context","statement_stats_reset","result_classification","operation_family","query_fingerprint","calls","rows","total_exec_time_ms","total_plan_time_ms","mean_exec_time_ms","shared_blks_hit","shared_blks_read","shared_blks_dirtied","shared_blks_written","temp_blks_read","temp_blks_written","blk_read_time_ms","blk_write_time_ms","wal_records","wal_fpi","wal_bytes","total_eligible_count"],
    maxRows: 50,
    clientBudgetMs: 15000,
    branch: "public-wal-top50",
    dependencies: ["R:pg_stat_database,public.pg_stat_statements,public.pg_stat_statements_info","F:current_database,to_jsonb,count"],
    executionDefault: "enabled"
  },
  Q60_MIGRATIONS_P200: {
    id: "Q60_MIGRATIONS_P200",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q60_MIGRATIONS_P200' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       m.version, m.name, pg_catalog.count(*) OVER () AS total_migration_count\nFROM supabase_migrations.schema_migrations m\nCROSS JOIN epoch e\nORDER BY m.version\nLIMIT 200 OFFSET 0",
    bytes: 535,
    sha256: "40c2c278130fdc0c75c70c326b3e4b4ed63f1fe62dc47e03bea83764de3777a6",
    resultSchema: ["bundle_version","statement_id","captured_at","database_stats_reset_context","version","name","total_migration_count"],
    maxRows: 200,
    clientBudgetMs: 10000,
    branch: "page-normal",
    dependencies: ["R:pg_stat_database,supabase_migrations.schema_migrations","F:current_database,count"],
    executionDefault: "enabled"
  },
  Q60_MIGRATIONS_P100: {
    id: "Q60_MIGRATIONS_P100",
    sql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q60_MIGRATIONS_P100' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       m.version, m.name, pg_catalog.count(*) OVER () AS total_migration_count\nFROM supabase_migrations.schema_migrations m\nCROSS JOIN epoch e\nORDER BY m.version\nLIMIT 100 OFFSET 0",
    bytes: 535,
    sha256: "636ba34a7d90671ff3267284a84936dbd2838aecccf0874683529f862564e648",
    resultSchema: ["bundle_version","statement_id","captured_at","database_stats_reset_context","version","name","total_migration_count"],
    maxRows: 100,
    clientBudgetMs: 10000,
    branch: "page-small",
    dependencies: ["R:pg_stat_database,supabase_migrations.schema_migrations","F:current_database,count"],
    executionDefault: "enabled"
  },
} as const satisfies Record<string, DbCostSnapshotStatement>;

export type DbCostSnapshotStatementId = keyof typeof DB_COST_SNAPSHOT_STATEMENTS;

export const DB_COST_SNAPSHOT_PAGINATION = {
  Q10_RELATIONS_P25: {
    statementId: "Q10_RELATIONS_P25",
    templateSql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at,\n         pg_catalog.pg_postmaster_start_time() AS server_started_at,\n         d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n), rels AS (\n  SELECT n.nspname AS relation_schema, c.relname AS relation_name, c.oid,\n         c.relkind::text AS relation_kind, c.relpersistence::text AS persistence,\n         c.relispartition AS is_partition, c.reltoastrelid,\n         c.reltuples::bigint AS estimated_rows, c.relpages::bigint AS estimated_pages,\n         pg_catalog.count(*) OVER () AS total_relation_count\n  FROM pg_catalog.pg_class c\n  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'm', 'p', 'S')\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q10_RELATIONS_P25' AS statement_id,\n       e.captured_at, e.server_started_at,\n       e.database_stats_reset AS database_stats_reset_context,\n       'object_reset_unknown'::text AS object_counter_reset,\n       r.relation_schema, r.relation_name, r.relation_kind, r.persistence,\n       r.is_partition, r.estimated_rows, r.estimated_pages, r.total_relation_count,\n       pg_catalog.pg_relation_size(r.oid, 'main') AS main_bytes,\n       pg_catalog.pg_relation_size(r.oid, 'fsm') AS fsm_bytes,\n       pg_catalog.pg_relation_size(r.oid, 'vm') AS vm_bytes,\n       pg_catalog.pg_table_size(r.oid) AS table_bytes,\n       pg_catalog.pg_indexes_size(r.oid) AS indexes_bytes,\n       CASE WHEN r.reltoastrelid = 0 THEN 0 ELSE pg_catalog.pg_total_relation_size(r.reltoastrelid) END AS toast_total_bytes,\n       pg_catalog.pg_total_relation_size(r.oid) AS total_bytes,\n       s.seq_scan, s.seq_tup_read, s.idx_scan, s.idx_tup_fetch,\n       s.n_tup_ins, s.n_tup_upd, s.n_tup_del, s.n_tup_hot_upd,\n       s.n_live_tup, s.n_dead_tup, s.n_mod_since_analyze, s.n_ins_since_vacuum,\n       s.last_vacuum, s.last_autovacuum, s.last_analyze, s.last_autoanalyze,\n       io.heap_blks_read, io.heap_blks_hit, io.idx_blks_read, io.idx_blks_hit,\n       io.toast_blks_read, io.toast_blks_hit, io.tidx_blks_read, io.tidx_blks_hit\nFROM rels r\nCROSS JOIN epoch e\nLEFT JOIN pg_catalog.pg_stat_user_tables s ON s.relid = r.oid\nLEFT JOIN pg_catalog.pg_statio_user_tables io ON io.relid = r.oid\nORDER BY r.relation_schema, r.relation_name\nLIMIT 25 OFFSET {{OFFSET}}",
    templateBytes: 2378,
    templateSha256: "7d66c715bad3fc060ca292053b861c39cf906d911e01a53f9b5346a004948fc4",
    rendered: [
      { offset: 0, bytes: 2369, sha256: "aa25f47ca70c87c12ebcd557e9057b6841eceed49d002bbda577001645cd9c39" },
      { offset: 25, bytes: 2370, sha256: "12af9bca055448e3a98aa333b3ea0fcb61739f1e7f45bc32998cc721c63252f1" },
      { offset: 50, bytes: 2370, sha256: "3ecb9c52271ba40c6b8b88188687fa5af04fa52a7a9e660a0f7908c5376c7899" },
      { offset: 75, bytes: 2370, sha256: "a1d31924abef7a679a1cec3162024b8424c5ab1a1940698e084b7d025822db56" },
      { offset: 100, bytes: 2371, sha256: "d3709f39234d723d64fae6dddb793a62e7dd727491f7b40fae9ce1e77dc2d606" },
      { offset: 125, bytes: 2371, sha256: "f817cfd6f4f35b2331187d7509e98c55983ca1b3dc29fafe7111d1f311038d68" },
    ]
  },
  Q10_RELATIONS_P10: {
    statementId: "Q10_RELATIONS_P10",
    templateSql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at,\n         pg_catalog.pg_postmaster_start_time() AS server_started_at,\n         d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n), rels AS (\n  SELECT n.nspname AS relation_schema, c.relname AS relation_name, c.oid,\n         c.relkind::text AS relation_kind, c.relpersistence::text AS persistence,\n         c.relispartition AS is_partition, c.reltoastrelid,\n         c.reltuples::bigint AS estimated_rows, c.relpages::bigint AS estimated_pages,\n         pg_catalog.count(*) OVER () AS total_relation_count\n  FROM pg_catalog.pg_class c\n  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace\n  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'm', 'p', 'S')\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q10_RELATIONS_P10' AS statement_id,\n       e.captured_at, e.server_started_at,\n       e.database_stats_reset AS database_stats_reset_context,\n       'object_reset_unknown'::text AS object_counter_reset,\n       r.relation_schema, r.relation_name, r.relation_kind, r.persistence,\n       r.is_partition, r.estimated_rows, r.estimated_pages, r.total_relation_count,\n       pg_catalog.pg_relation_size(r.oid, 'main') AS main_bytes,\n       pg_catalog.pg_relation_size(r.oid, 'fsm') AS fsm_bytes,\n       pg_catalog.pg_relation_size(r.oid, 'vm') AS vm_bytes,\n       pg_catalog.pg_table_size(r.oid) AS table_bytes,\n       pg_catalog.pg_indexes_size(r.oid) AS indexes_bytes,\n       CASE WHEN r.reltoastrelid = 0 THEN 0 ELSE pg_catalog.pg_total_relation_size(r.reltoastrelid) END AS toast_total_bytes,\n       pg_catalog.pg_total_relation_size(r.oid) AS total_bytes,\n       s.seq_scan, s.seq_tup_read, s.idx_scan, s.idx_tup_fetch,\n       s.n_tup_ins, s.n_tup_upd, s.n_tup_del, s.n_tup_hot_upd,\n       s.n_live_tup, s.n_dead_tup, s.n_mod_since_analyze, s.n_ins_since_vacuum,\n       s.last_vacuum, s.last_autovacuum, s.last_analyze, s.last_autoanalyze,\n       io.heap_blks_read, io.heap_blks_hit, io.idx_blks_read, io.idx_blks_hit,\n       io.toast_blks_read, io.toast_blks_hit, io.tidx_blks_read, io.tidx_blks_hit\nFROM rels r\nCROSS JOIN epoch e\nLEFT JOIN pg_catalog.pg_stat_user_tables s ON s.relid = r.oid\nLEFT JOIN pg_catalog.pg_statio_user_tables io ON io.relid = r.oid\nORDER BY r.relation_schema, r.relation_name\nLIMIT 10 OFFSET {{OFFSET}}",
    templateBytes: 2378,
    templateSha256: "9305e1bfd2d61c4025c39c754b4d429a19229722ff7a21335c3af57b91154774",
    rendered: [
      { offset: 0, bytes: 2369, sha256: "0976f8c81eb0353926b0bbf5719c7522ab7bf297c4f83d53ef51b00a9648dbd8" },
      { offset: 10, bytes: 2370, sha256: "b01e89ac84abd1e375892c1b60eb16f8f54cd4b6460e2210f90f78cd250298f0" },
      { offset: 20, bytes: 2370, sha256: "2beac8dc7228c59179c06906b8a41a15a3aa5a93cabb93f01abea589adb2a922" },
      { offset: 30, bytes: 2370, sha256: "60bd0f52e0536f75bf020615baa5e753bcfa09f0f018826d02e48f228b90dcce" },
      { offset: 40, bytes: 2370, sha256: "505371bb8815b1fe36cc60770bd7f85d599d3026f7caea2d4e1a789148c463d4" },
      { offset: 50, bytes: 2370, sha256: "9e00699a58f69e1a75b72bdb186198b38c8a8e21a63af972b7e8eb4f30fa4664" },
      { offset: 60, bytes: 2370, sha256: "c07ec6f718c5579b345721aaa3ba8efe1f11a6f348eef64d63f34e7528f56cd0" },
      { offset: 70, bytes: 2370, sha256: "a211fdc74317bb82f8b2a46e78b1460103d0fa5ca7eda4c0d7e8d8be7665d137" },
      { offset: 80, bytes: 2370, sha256: "472823d96553115ab38171da54bd05f2dbe2db870261fe24cdf86d8670a21824" },
      { offset: 90, bytes: 2370, sha256: "effe0b00dedeea07aa2c6bbf9ae6bae510a3d7c654e97e988f8eb2420c5af3ee" },
    ]
  },
  Q11_PARTITIONS_P50: {
    statementId: "Q11_PARTITIONS_P50",
    templateSql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q11_PARTITIONS_P50' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       pn.nspname AS parent_schema, p.relname AS parent_relation,\n       cn.nspname AS child_schema, c.relname AS child_relation,\n       c.relispartition AS child_is_native_partition,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_partkeydef(p.oid), ''), 'UTF8')), 'hex') AS partition_key_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(c.relpartbound, c.oid), ''), 'UTF8')), 'hex') AS partition_bound_sha256,\n       true AS definition_redacted,\n       pg_catalog.count(*) OVER () AS total_partition_edges\nFROM pg_catalog.pg_inherits h\nJOIN pg_catalog.pg_class p ON p.oid = h.inhparent\nJOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace\nJOIN pg_catalog.pg_class c ON c.oid = h.inhrelid\nJOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace\nCROSS JOIN epoch e\nWHERE pn.nspname = 'public'\nORDER BY pn.nspname, p.relname, cn.nspname, c.relname\nLIMIT 50 OFFSET {{OFFSET}}",
    templateBytes: 1356,
    templateSha256: "9b192e369ac49cc0ddca4ee130f76ea2ff307dc7f4450dad4877536729543b97",
    rendered: [
      { offset: 0, bytes: 1347, sha256: "785133e766ff0b6b6a4146d0446313a1e447d3af4586f9d941086ca1c7ea4f57" },
      { offset: 50, bytes: 1348, sha256: "24f5d861c55032aa549031dbe274cc1c18447defa203cd20bae520581a6ebd0f" },
      { offset: 100, bytes: 1349, sha256: "fe8655a051316977aa064a2e4521e772a75e98b1d3568857b45b8f1c848fdddb" },
      { offset: 150, bytes: 1349, sha256: "aaa4b8afddffe54e19cd4d783be774ffac24a261067ccf0b26c7553c0ad43560" },
    ]
  },
  Q11_PARTITIONS_P25: {
    statementId: "Q11_PARTITIONS_P25",
    templateSql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q11_PARTITIONS_P25' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       pn.nspname AS parent_schema, p.relname AS parent_relation,\n       cn.nspname AS child_schema, c.relname AS child_relation,\n       c.relispartition AS child_is_native_partition,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_partkeydef(p.oid), ''), 'UTF8')), 'hex') AS partition_key_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(c.relpartbound, c.oid), ''), 'UTF8')), 'hex') AS partition_bound_sha256,\n       true AS definition_redacted,\n       pg_catalog.count(*) OVER () AS total_partition_edges\nFROM pg_catalog.pg_inherits h\nJOIN pg_catalog.pg_class p ON p.oid = h.inhparent\nJOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace\nJOIN pg_catalog.pg_class c ON c.oid = h.inhrelid\nJOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace\nCROSS JOIN epoch e\nWHERE pn.nspname = 'public'\nORDER BY pn.nspname, p.relname, cn.nspname, c.relname\nLIMIT 25 OFFSET {{OFFSET}}",
    templateBytes: 1356,
    templateSha256: "6714dcf5c8e83e3139b728aef6599d4a20c25a6dae15f9dddd010bc749da1608",
    rendered: [
      { offset: 0, bytes: 1347, sha256: "08c2de1698f5b70608635aa25800e848dcd51409c1f788f747fab17ca57713ea" },
      { offset: 25, bytes: 1348, sha256: "8fbae0e7e868fbc8497f89acddb79b0c07f519e519596142cf035ac2b71bcf40" },
      { offset: 50, bytes: 1348, sha256: "e8facbe863c74c085198590d49ad627c045a259d0f2eca3cd42407625b4d834d" },
      { offset: 75, bytes: 1348, sha256: "18b4066e9e71b38f1134e38f1a799ca1e2b82609c7b5d9acb11fdac457bd8476" },
      { offset: 100, bytes: 1349, sha256: "0ea5f620fe212eeac6b6e652a25eaeccaf2ae1b37210fcbef16cce5d097ac7cf" },
      { offset: 125, bytes: 1349, sha256: "ba440089de262ee5b61054751da91c2375a17442d3c893ac732a7ee210034a0d" },
      { offset: 150, bytes: 1349, sha256: "4bee67434bab090ff8fd50c60357fb1d7bba8c092002df40da899996d264cea2" },
      { offset: 175, bytes: 1349, sha256: "ebd29e3f0808825f5e69d1c6f24d7fd1a3c6a70e1737a2c5160dce59e3f0c3e0" },
    ]
  },
  Q12_COLUMN_WIDTHS_P100: {
    statementId: "Q12_COLUMN_WIDTHS_P100",
    templateSql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q12_COLUMN_WIDTHS_P100' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       s.schemaname, s.tablename, s.attname AS column_name, s.inherited,\n       s.null_frac, s.avg_width, s.n_distinct, s.correlation,\n       pg_catalog.count(*) OVER () AS total_column_stats\nFROM pg_catalog.pg_stats s\nCROSS JOIN epoch e\nWHERE s.schemaname = 'public'\nORDER BY s.schemaname, s.tablename, s.attname, s.inherited\nLIMIT 100 OFFSET {{OFFSET}}",
    templateBytes: 712,
    templateSha256: "8abdb2ee793e579e258edffb6fcdf41ca6e233da2b453fb7d4c4988c1c743b02",
    rendered: [
      { offset: 0, bytes: 703, sha256: "e3262331467a8f27482611cb082b307e88af2debdf149a7e559013023c1bd19a" },
      { offset: 100, bytes: 705, sha256: "52f368a6853e5ebad284aec7aa64a126388e69cd07117cbd9a98518f47196401" },
      { offset: 200, bytes: 705, sha256: "a96463cb663ee44e059fa4f1674fc58d57e5772bfe74cbb02d2d50c121c84aa6" },
      { offset: 300, bytes: 705, sha256: "252c3cbf2f8f28d0ac612e122d22409e72c20135e21f69f2ac271d1f2ca94765" },
      { offset: 400, bytes: 705, sha256: "e0c452dde9feaec5f1b5c602e88b98e8c4542d430ac481c691f5edae9613ec0d" },
      { offset: 500, bytes: 705, sha256: "e01026ea06c6da0c14ef6341c2c76602bdd2fa6fc1f56b58d7b5c03e437b9a58" },
      { offset: 600, bytes: 705, sha256: "9a32002c27002bde8c5aafcea6019851b7f5130de7df4c37f0171c03e30de8eb" },
      { offset: 700, bytes: 705, sha256: "a81dbb6b688424ea3ae814615f847f5dad631a9f5826eb4e65eab007810bf70e" },
      { offset: 800, bytes: 705, sha256: "65937b704af0e0e938f968f39bff0994e75e6145adc72c07a4fd3ca8f0200b2a" },
      { offset: 900, bytes: 705, sha256: "4dd872fa75dbad5ee32e09652fef4ff9049b35bd6c8a64bc696b6d251058e760" },
    ]
  },
  Q12_COLUMN_WIDTHS_P50: {
    statementId: "Q12_COLUMN_WIDTHS_P50",
    templateSql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q12_COLUMN_WIDTHS_P50' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       s.schemaname, s.tablename, s.attname AS column_name, s.inherited,\n       s.null_frac, s.avg_width, s.n_distinct, s.correlation,\n       pg_catalog.count(*) OVER () AS total_column_stats\nFROM pg_catalog.pg_stats s\nCROSS JOIN epoch e\nWHERE s.schemaname = 'public'\nORDER BY s.schemaname, s.tablename, s.attname, s.inherited\nLIMIT 50 OFFSET {{OFFSET}}",
    templateBytes: 710,
    templateSha256: "7c83e5561af8b40ec0ded5e96d1e03388ea61f39ed3abd2e952faecb1d364e4e",
    rendered: [
      { offset: 0, bytes: 701, sha256: "27d5640f43c7408f8f421a538232581abf4f0bc6b2473b756e21ca3afb0e5f53" },
      { offset: 50, bytes: 702, sha256: "b6ebb765a07f0a61403679c47ab48f2125aff8da529cc3fd5265db320620e923" },
      { offset: 100, bytes: 703, sha256: "5bd494d2e62903c8a054fc20bc7654c23a37f11576b83ab01b12969b0c64388a" },
      { offset: 150, bytes: 703, sha256: "5cb27ab285b2b6e3d6e3bc7a693ea552277f28129ad7f6e3c7118ab32df86fe3" },
      { offset: 200, bytes: 703, sha256: "bece3c6dc070f0be7ddea14627f5a13bf5184340921463efc44bb8fdbc087a1d" },
      { offset: 250, bytes: 703, sha256: "4c9a61de67c2b600882e82f39f1341ac5c3e7efb865cef0d299504589d19d0a4" },
      { offset: 300, bytes: 703, sha256: "67295197c050ce7b2478c2f3c7adfffdb853f9af709e3ffe80657ae534b7e03e" },
      { offset: 350, bytes: 703, sha256: "87aea760cc29fe6581ec8ec20f532d24f3ebd745f2a52e334d2a733737bb35b4" },
      { offset: 400, bytes: 703, sha256: "4fdeab0abaf26a4f2250c84fa1e8f9f06d4ac9f187e36f7de7cf7018cd40682d" },
      { offset: 450, bytes: 703, sha256: "336c09f46770d5eca38ebd79016b1efd1f2bd8870c5e1399e308e6264f766ff0" },
      { offset: 500, bytes: 703, sha256: "c29baed14eb33d265bf1ed9c38483a5159771a0b38c1480f5d300a8d4d9f995c" },
      { offset: 550, bytes: 703, sha256: "2ea626a53d4eed37eb2a2da10789ebf1c1e6957c6f2d61fca6a313a6ff7e6991" },
      { offset: 600, bytes: 703, sha256: "fbe8d31ef045166c9d1138e61a1b6f22a93c98f3b798c97effa6919d1508b48a" },
      { offset: 650, bytes: 703, sha256: "1df530fb7fe88dc2a263bbbbf34e88ae9fd01867c6b5f513de21e0b3c7352381" },
      { offset: 700, bytes: 703, sha256: "8aef34d3fb4bfb956a54eba776da1169effd1d3ebeb22df16de02a3f2981bb20" },
      { offset: 750, bytes: 703, sha256: "dd78feb7de2f6dc2365294fa837677e6fd7563bb90dcbe42f4b30703f9cb9af6" },
      { offset: 800, bytes: 703, sha256: "336aa247b86d51f878298fc1e0e6c6ac3a74dbcb6d413fa4e25313947b6477ab" },
      { offset: 850, bytes: 703, sha256: "cc9ae9052c60448cee702fcdb976933324f67a9547b2bdd017f118e6e5795e55" },
      { offset: 900, bytes: 703, sha256: "06f639056e76a9b2c650c72c4c9ba07984743158be386c9dc26bd6d3e22b2716" },
      { offset: 950, bytes: 703, sha256: "4375cf2d4b230fd7c5342394a04258a9995015ddd44ff61d7610d28fdd9c260b" },
    ]
  },
  Q20_INDEX_EVIDENCE_P20: {
    statementId: "Q20_INDEX_EVIDENCE_P20",
    templateSql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at,\n         pg_catalog.pg_postmaster_start_time() AS server_started_at,\n         d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q20_INDEX_EVIDENCE_P20' AS statement_id,\n       e.captured_at, e.server_started_at,\n       e.database_stats_reset AS database_stats_reset_context,\n       'object_reset_unknown'::text AS object_counter_reset,\n       ns.nspname AS relation_schema, tbl.relname AS relation_name,\n       idx.relname AS index_name, am.amname AS access_method,\n       pg_catalog.pg_relation_size(idx.oid) AS index_bytes,\n       st.idx_scan, nullif(pg_catalog.to_jsonb(st)->>'last_idx_scan', '')::timestamptz AS last_idx_scan,\n       st.idx_tup_read, st.idx_tup_fetch, sio.idx_blks_read, sio.idx_blks_hit,\n       ix.indisunique AS is_unique, ix.indisprimary AS is_primary,\n       ix.indisexclusion AS is_exclusion, ix.indisvalid AS is_valid,\n       ix.indisready AS is_ready, ix.indislive AS is_live,\n       nullif(pg_catalog.to_jsonb(ix)->>'indnullsnotdistinct', '')::boolean AS nulls_not_distinct,\n       con.conname AS constraint_name, con.contype::text AS constraint_type,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         pg_catalog.pg_get_indexdef(idx.oid), 'UTF8')), 'hex') AS index_definition_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(ix.indpred, ix.indrelid), ''), 'UTF8')), 'hex') AS predicate_definition_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(ix.indexprs, ix.indrelid), ''), 'UTF8')), 'hex') AS expression_definition_sha256,\n       true AS definition_redacted,\n       coalesce(ts.n_tup_ins, 0) + coalesce(ts.n_tup_upd, 0) + coalesce(ts.n_tup_del, 0) AS table_write_proxy,\n       pg_catalog.count(*) OVER () AS total_index_count\nFROM pg_catalog.pg_index ix\nJOIN pg_catalog.pg_class idx ON idx.oid = ix.indexrelid\nJOIN pg_catalog.pg_class tbl ON tbl.oid = ix.indrelid\nJOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace\nJOIN pg_catalog.pg_am am ON am.oid = idx.relam\nLEFT JOIN LATERAL (\n  SELECT c.conname, c.contype\n  FROM pg_catalog.pg_constraint c\n  WHERE c.conindid = idx.oid\n    AND c.conrelid = tbl.oid\n    AND c.contype IN ('p', 'u', 'x')\n  ORDER BY c.contype, c.conname, c.oid\n  LIMIT 1\n) con ON true\nLEFT JOIN pg_catalog.pg_stat_user_indexes st ON st.indexrelid = idx.oid\nLEFT JOIN pg_catalog.pg_statio_user_indexes sio ON sio.indexrelid = idx.oid\nLEFT JOIN pg_catalog.pg_stat_user_tables ts ON ts.relid = tbl.oid\nCROSS JOIN epoch e\nWHERE ns.nspname = 'public'\nORDER BY ns.nspname, tbl.relname, idx.relname\nLIMIT 20 OFFSET {{OFFSET}}",
    templateBytes: 2827,
    templateSha256: "879195f0e5e18ecb479f07a3e255fbad708f4aecac828ce96099dff1b63866cd",
    rendered: [
      { offset: 0, bytes: 2818, sha256: "16fb43c666c7d77eac792f236f3d3c42b3b47cfb6421ef367fb3678b8e3f798d" },
      { offset: 20, bytes: 2819, sha256: "14800862aee5c0f05b89e7527a520271a91e789b20d429ffbf524bec08be58da" },
      { offset: 40, bytes: 2819, sha256: "1334b8e01bd74270f3db3b4a376406c245cd9120b3da42df533a08731281c7f5" },
      { offset: 60, bytes: 2819, sha256: "35b7b9e4a19aee4c3519d66bc1c80095d703cd0e5d6245073084e4e36afb0711" },
      { offset: 80, bytes: 2819, sha256: "a16fccab213a3c5dfc9b2d235c39fd1dc10a0d130122d43817ce72eafa513c91" },
      { offset: 100, bytes: 2820, sha256: "aa69d387e121997f3bd12c3c3aa15b32441a6544a5c7f41f6cd15c7111e45d05" },
      { offset: 120, bytes: 2820, sha256: "ab15a3a3e37443551c1904ac4b8a3317225b974d8053ac427a1f5190d254a00c" },
      { offset: 140, bytes: 2820, sha256: "f7b2915beac28d3a0e0224733a8fd939243d14bfdbda9dc0f45c6eeb3d10fd5a" },
      { offset: 160, bytes: 2820, sha256: "d19099aabcbffc451c9e92d212fbdbbdd8e0984fad701eef5ed16e6cd261cbed" },
      { offset: 180, bytes: 2820, sha256: "fea0e9439ca4d554b381af0c96770d4938fe3896f5b61dd2802d15ef5189f05f" },
    ]
  },
  Q20_INDEX_EVIDENCE_P10: {
    statementId: "Q20_INDEX_EVIDENCE_P10",
    templateSql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at,\n         pg_catalog.pg_postmaster_start_time() AS server_started_at,\n         d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q20_INDEX_EVIDENCE_P10' AS statement_id,\n       e.captured_at, e.server_started_at,\n       e.database_stats_reset AS database_stats_reset_context,\n       'object_reset_unknown'::text AS object_counter_reset,\n       ns.nspname AS relation_schema, tbl.relname AS relation_name,\n       idx.relname AS index_name, am.amname AS access_method,\n       pg_catalog.pg_relation_size(idx.oid) AS index_bytes,\n       st.idx_scan, nullif(pg_catalog.to_jsonb(st)->>'last_idx_scan', '')::timestamptz AS last_idx_scan,\n       st.idx_tup_read, st.idx_tup_fetch, sio.idx_blks_read, sio.idx_blks_hit,\n       ix.indisunique AS is_unique, ix.indisprimary AS is_primary,\n       ix.indisexclusion AS is_exclusion, ix.indisvalid AS is_valid,\n       ix.indisready AS is_ready, ix.indislive AS is_live,\n       nullif(pg_catalog.to_jsonb(ix)->>'indnullsnotdistinct', '')::boolean AS nulls_not_distinct,\n       con.conname AS constraint_name, con.contype::text AS constraint_type,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         pg_catalog.pg_get_indexdef(idx.oid), 'UTF8')), 'hex') AS index_definition_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(ix.indpred, ix.indrelid), ''), 'UTF8')), 'hex') AS predicate_definition_sha256,\n       pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(\n         coalesce(pg_catalog.pg_get_expr(ix.indexprs, ix.indrelid), ''), 'UTF8')), 'hex') AS expression_definition_sha256,\n       true AS definition_redacted,\n       coalesce(ts.n_tup_ins, 0) + coalesce(ts.n_tup_upd, 0) + coalesce(ts.n_tup_del, 0) AS table_write_proxy,\n       pg_catalog.count(*) OVER () AS total_index_count\nFROM pg_catalog.pg_index ix\nJOIN pg_catalog.pg_class idx ON idx.oid = ix.indexrelid\nJOIN pg_catalog.pg_class tbl ON tbl.oid = ix.indrelid\nJOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace\nJOIN pg_catalog.pg_am am ON am.oid = idx.relam\nLEFT JOIN LATERAL (\n  SELECT c.conname, c.contype\n  FROM pg_catalog.pg_constraint c\n  WHERE c.conindid = idx.oid\n    AND c.conrelid = tbl.oid\n    AND c.contype IN ('p', 'u', 'x')\n  ORDER BY c.contype, c.conname, c.oid\n  LIMIT 1\n) con ON true\nLEFT JOIN pg_catalog.pg_stat_user_indexes st ON st.indexrelid = idx.oid\nLEFT JOIN pg_catalog.pg_statio_user_indexes sio ON sio.indexrelid = idx.oid\nLEFT JOIN pg_catalog.pg_stat_user_tables ts ON ts.relid = tbl.oid\nCROSS JOIN epoch e\nWHERE ns.nspname = 'public'\nORDER BY ns.nspname, tbl.relname, idx.relname\nLIMIT 10 OFFSET {{OFFSET}}",
    templateBytes: 2827,
    templateSha256: "227d1b5e0a787baebc8f7d89e9a912fa1f704fd6bdb831d3e9b26217deed6307",
    rendered: [
      { offset: 0, bytes: 2818, sha256: "54a606fb40a96cdede724d1af59db537535bb1d816e9626d8d98bd169a900bdb" },
      { offset: 10, bytes: 2819, sha256: "e6b611184e554c6aac3a39f328c9aa2b40daff2fb83a65f516a6ae4837c06b0d" },
      { offset: 20, bytes: 2819, sha256: "9ecc8b4a23ff010d23b2b0bb935c43fa104304ea0f1425db9f3d7d4350d92d03" },
      { offset: 30, bytes: 2819, sha256: "347f1a6c79988bd1281dc29da68486992681e6dedee706ef70ec6822878b812e" },
      { offset: 40, bytes: 2819, sha256: "406fc89797821c9897e692f45428a323447e08ffd02615606622bc028b2a1c09" },
      { offset: 50, bytes: 2819, sha256: "3e81e2605ed773217224f3f016668db15a8117fd7bddc120f439fdc859a24471" },
      { offset: 60, bytes: 2819, sha256: "b279a2f50034675c3d9673651ed39a05db0075f80865f8db4ce1adae2d8eb984" },
      { offset: 70, bytes: 2819, sha256: "577c88443003c4b7eb7fd7f61798e160833694e60079018bf3e4333683e1a1be" },
      { offset: 80, bytes: 2819, sha256: "21310e0c9c6997926aad789f5ed3d2e04a9eb8500c0057180d88131d2556add0" },
      { offset: 90, bytes: 2819, sha256: "62529f99fd16b15d294109e505708bd6d07edbc57960f8064c52b90dfa3df6fe" },
      { offset: 100, bytes: 2820, sha256: "0b77363f89a50b0304941f60eb9b8477e742e216581e6aa654c5c39d2512d011" },
      { offset: 110, bytes: 2820, sha256: "d9cd79aba03fc8dbd01c8fc5c1ca7508a0859ef434e07e1a55603cee2c3a450c" },
      { offset: 120, bytes: 2820, sha256: "22bd04a85404e4144d74f14e38f700f35b9d8b6614820bc07f872bd610ee8e97" },
      { offset: 130, bytes: 2820, sha256: "81f2921bcf273cf314cad5d6785498cf955c9d8ca2c0ef8d80d9d35db7fb86f7" },
      { offset: 140, bytes: 2820, sha256: "68e877d6c7d827a91ee6595c5ed13022712d05acf0f963e19afa732ff37b14b1" },
      { offset: 150, bytes: 2820, sha256: "d03127854007f736a0d2399c04c2000dc15ebf7ae1654c7964b66807e16b4ec3" },
      { offset: 160, bytes: 2820, sha256: "63aac45bc905c620df3e1b7679a55ec7cc5d3753e43b1ff49ff9d0941551c035" },
      { offset: 170, bytes: 2820, sha256: "708bd2653c38e2b40bfb6b4995e5b01aa8ab8b159a7ae5d6cd953788968e5df8" },
      { offset: 180, bytes: 2820, sha256: "de8a7e02e54f6fdd089cd4ca05962cad47e369e3f1cf428750e2b0ca4be116df" },
      { offset: 190, bytes: 2820, sha256: "fdbbdccb696501c44378e51f952a87e33d18487bcc249d307989189d040b6931" },
    ]
  },
  Q60_MIGRATIONS_P200: {
    statementId: "Q60_MIGRATIONS_P200",
    templateSql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q60_MIGRATIONS_P200' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       m.version, m.name, pg_catalog.count(*) OVER () AS total_migration_count\nFROM supabase_migrations.schema_migrations m\nCROSS JOIN epoch e\nORDER BY m.version\nLIMIT 200 OFFSET {{OFFSET}}",
    templateBytes: 544,
    templateSha256: "37e815dbb2e346e9d25fbf52061c0aca447e4358e4246d6eb0587fd58f9c38ab",
    rendered: [
      { offset: 0, bytes: 535, sha256: "40c2c278130fdc0c75c70c326b3e4b4ed63f1fe62dc47e03bea83764de3777a6" },
      { offset: 200, bytes: 537, sha256: "bca3d34ed012936c488d7ecd09d5edbbe79c1a78b6fc5c9047e93c977effb3db" },
      { offset: 400, bytes: 537, sha256: "c8c639ee02c9cbff434ab43e0532c641a3e3dcf72daa52e1deb0e71155af1f15" },
      { offset: 600, bytes: 537, sha256: "c19594027a8d0b8de0d746e50045e8589fd90e2bdf40c9039b465e72907a65a5" },
      { offset: 800, bytes: 537, sha256: "73534a483183fd9d6664fbdac1a60e7543b6386c58369d2356e1ef30fe372f78" },
    ]
  },
  Q60_MIGRATIONS_P100: {
    statementId: "Q60_MIGRATIONS_P100",
    templateSql: "WITH epoch AS (\n  SELECT current_timestamp AS captured_at, d.stats_reset AS database_stats_reset\n  FROM pg_catalog.pg_stat_database d\n  WHERE d.datname = pg_catalog.current_database()\n)\nSELECT 'pca_m0_v2_design' AS bundle_version,\n       'Q60_MIGRATIONS_P100' AS statement_id,\n       e.captured_at, e.database_stats_reset AS database_stats_reset_context,\n       m.version, m.name, pg_catalog.count(*) OVER () AS total_migration_count\nFROM supabase_migrations.schema_migrations m\nCROSS JOIN epoch e\nORDER BY m.version\nLIMIT 100 OFFSET {{OFFSET}}",
    templateBytes: 544,
    templateSha256: "f7b5d7320e4902f57cd3857f3279a06f8b13f964763d2316043c692b15f0c64e",
    rendered: [
      { offset: 0, bytes: 535, sha256: "636ba34a7d90671ff3267284a84936dbd2838aecccf0874683529f862564e648" },
      { offset: 100, bytes: 537, sha256: "db260a17b71244877393b96e694c161c3214b6a5c1921070650e46cfa9b90a4b" },
      { offset: 200, bytes: 537, sha256: "8da69e68a7a63312e8f7f42b5509e8b82961803faea0a2b64c839a9e7114f5dd" },
      { offset: 300, bytes: 537, sha256: "b7a554bd2eef7cdb01ae313b9cb70b0215db19f8725115ea4e0c37189068742e" },
      { offset: 400, bytes: 537, sha256: "54bdda243e5949760a1c33dfbc6b0bf2c2f4bae278973428e35bf3b224393e4d" },
      { offset: 500, bytes: 537, sha256: "200e9f117a2c4fa70d07c66a6220bc303f2b4185abe6c45a361d489f0ff29431" },
      { offset: 600, bytes: 537, sha256: "0adff23f31247ff80d1ae2105faf87779f2beb583e07b8b76fa7abb1d5b3bd7c" },
      { offset: 700, bytes: 537, sha256: "04c77e95b5e2f9a87eee7748df75bb726677b30be796fa6565b2ff14a52636fb" },
      { offset: 800, bytes: 537, sha256: "54cbb9897cda1fc7277848446d129f839cc22cad88dc03ce7603e6f3da869945" },
      { offset: 900, bytes: 537, sha256: "7eea3fcfd1e1214c65d6eaf68b1d194e62eb4bca3440d8a61e30cb07f65d1827" },
    ]
  },
} as const satisfies Record<string, DbCostSnapshotPagination>;

export type DbCostSnapshotPaginatedStatementId = keyof typeof DB_COST_SNAPSHOT_PAGINATION;

for (const statement of Object.values(DB_COST_SNAPSHOT_STATEMENTS)) {
  Object.freeze(statement.resultSchema);
  Object.freeze(statement.dependencies);
  Object.freeze(statement);
}
Object.freeze(DB_COST_SNAPSHOT_STATEMENTS);
for (const pagination of Object.values(DB_COST_SNAPSHOT_PAGINATION)) {
  pagination.rendered.forEach(Object.freeze);
  Object.freeze(pagination.rendered);
  Object.freeze(pagination);
}
Object.freeze(DB_COST_SNAPSHOT_PAGINATION);

export function renderDbCostSnapshotStatement(
  statementId: string,
  offset?: number
): RenderedDbCostSnapshotStatement {
  const statement = (DB_COST_SNAPSHOT_STATEMENTS as Record<string, DbCostSnapshotStatement>)[statementId];
  if (!statement) {
    throw new Error("DB cost snapshot statement id is not registered: " + statementId);
  }

  const pagination = (DB_COST_SNAPSHOT_PAGINATION as Record<string, DbCostSnapshotPagination>)[statementId];
  if (!pagination) {
    if (offset !== undefined) {
      throw new Error("DB cost snapshot statement does not accept an offset: " + statementId);
    }
    return {
      statement,
      sql: statement.sql,
      bytes: statement.bytes,
      sha256: statement.sha256
    };
  }

  if (offset === undefined) {
    throw new Error("DB cost snapshot offset is required for paginated statement: " + statementId);
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("DB cost snapshot offset is not registered for statement: " + statementId);
  }
  const registered = pagination.rendered.find((candidate) => candidate.offset === offset);
  if (!registered) {
    throw new Error("DB cost snapshot offset is not registered for statement: " + statementId);
  }

  return {
    statement,
    sql: pagination.templateSql.replace("{{OFFSET}}", String(offset)),
    offset,
    bytes: registered.bytes,
    sha256: registered.sha256
  };
}
