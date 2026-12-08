/**
 * Checked-in `Q10_RELATIONS_P25` page, shaped exactly as the Supabase Management API returns it
 * through `scripts/db-q.mjs`: one object per relation, keyed by the statement's `resultSchema`
 * column names, with Postgres bigints arriving as numbers OR strings and missing left joins
 * arriving as null.
 *
 * Deliberately covers the shapes the translator must survive: a classified relation, an
 * unclassified relation (an unbound writer), a sequence, a child partition, and a relation whose
 * size and tuple statistics were never collected.
 */
import type { LifecycleRelationCostRow } from "../../src/data-lifecycle/cost-snapshot.js";

const BASE = {
  bundle_version: "pca_m0_v2_design",
  statement_id: "Q10_RELATIONS_P25",
  captured_at: "2026-08-24T00:00:00+00:00",
  server_started_at: "2026-08-01T00:00:00+00:00",
  database_stats_reset_context: "2026-08-01T00:00:00+00:00",
  object_counter_reset: "object_reset_unknown",
  relation_schema: "public",
  relation_kind: "r",
  persistence: "p",
  is_partition: false,
  total_relation_count: 7
} as const;

export const Q10_RELATIONS_FIXTURE: readonly LifecycleRelationCostRow[] = Object.freeze([
  {
    ...BASE,
    relation_name: "hook_events",
    estimated_rows: 412_000,
    estimated_pages: 9_100,
    main_bytes: 74_547_200,
    fsm_bytes: 196_608,
    vm_bytes: 24_576,
    table_bytes: 74_768_384,
    indexes_bytes: 31_457_280,
    toast_total_bytes: 0,
    total_bytes: 106_225_664,
    n_tup_ins: 412_000,
    n_tup_upd: 0,
    n_tup_del: 0,
    n_live_tup: 412_000,
    n_dead_tup: 1_200,
    last_vacuum: null,
    last_autovacuum: "2026-08-23T04:11:02+00:00",
    last_analyze: null,
    last_autoanalyze: "2026-08-23T04:11:09+00:00"
  },
  {
    // bigint columns serialised as strings, which the Management API does for wide values.
    ...BASE,
    relation_name: "tool_call_receipts",
    estimated_rows: "88000",
    estimated_pages: "2100",
    table_bytes: "17203200",
    indexes_bytes: "8388608",
    toast_total_bytes: "0",
    total_bytes: "25591808",
    n_live_tup: "88000",
    n_dead_tup: "300",
    last_autovacuum: "2026-08-23T04:12:00+00:00"
  },
  {
    ...BASE,
    relation_name: "metric_snapshots",
    estimated_rows: 5_400,
    total_bytes: 4_194_304,
    table_bytes: 2_621_440,
    indexes_bytes: 1_572_864,
    n_live_tup: 5_400,
    n_dead_tup: 12
  },
  {
    // No lifecycle registry entry classifies this relation: an unbound writer.
    ...BASE,
    relation_name: "zz_shadow_ledger",
    estimated_rows: 9_100,
    total_bytes: 3_145_728,
    n_live_tup: 9_100,
    n_dead_tup: 4
  },
  {
    // Sequences hold no lifecycle rows.
    ...BASE,
    relation_name: "waitlist_signups_seq",
    relation_kind: "S",
    estimated_rows: 1,
    total_bytes: 8_192,
    n_live_tup: null
  },
  {
    // Child partitions are classified through their parent relation.
    ...BASE,
    relation_name: "hook_events_2026_08",
    is_partition: true,
    estimated_rows: 120_000,
    total_bytes: 30_408_704,
    n_live_tup: 120_000
  },
  {
    // Never analysed and never sized: reltuples is -1 and every size column is missing. Nothing
    // here may be reported as a zero.
    ...BASE,
    relation_name: "agent_heartbeats",
    estimated_rows: -1,
    total_bytes: null,
    table_bytes: null,
    indexes_bytes: null,
    n_live_tup: null,
    n_dead_tup: null
  }
]);
