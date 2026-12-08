import { describe, expect, it } from "vitest";

import {
  READ_ONLY_DB_QUERY_SIZE_FUNCTIONS_V1,
  assertReadOnlyDbQueryV1
} from "../src/host-commands.js";

/**
 * autoskill-0912 W0-3 / DESIGN D17 — measurement honesty for the sanctioned read-only DB tool.
 *
 * `scripts/db-q.mjs` is the ONLY read-only database instrument a reviewer is allowed to use, and
 * it delegates its whole safety argument to `assertReadOnlyDbQueryV1` (it imports the guard from
 * `@serai/core` dist — it keeps no second allowlist, so there is nothing to mirror). On
 * 2026-09-12 the guard refused every `pg_*_size` function, so "how big is this table?" could only
 * be answered from `pg_class.relpages × 8 KB`, which excludes TOAST and therefore under-reports
 * exactly the relations that carry `draft_content` and embedding vectors.
 *
 * These tests pin both halves of the contract: the six size readers pass, and nothing that could
 * write, block, sleep or touch the filesystem gets in with them.
 */

const SIZE_QUERIES: Array<[string, string]> = [
  ["pg_total_relation_size", "select pg_total_relation_size('public.skill_candidates') as bytes"],
  ["pg_relation_size", "select pg_relation_size('public.skill_candidates') as bytes"],
  ["pg_indexes_size", "select pg_indexes_size('public.skill_candidates') as bytes"],
  ["pg_table_size", "select pg_table_size('public.skill_candidates') as bytes"],
  ["pg_size_pretty", "select pg_size_pretty(pg_total_relation_size('public.skill_candidates')) as pretty"],
  ["pg_database_size", "select pg_database_size('postgres') as bytes"]
];

describe("assertReadOnlyDbQueryV1 — read-only size introspection", () => {
  it.each(SIZE_QUERIES)("accepts %s in a plain SELECT", (_name, sql) => {
    expect(() => assertReadOnlyDbQueryV1(sql)).not.toThrow();
  });

  it("exposes exactly the six documented size functions", () => {
    expect([...READ_ONLY_DB_QUERY_SIZE_FUNCTIONS_V1].sort()).toEqual([
      "pg_database_size",
      "pg_indexes_size",
      "pg_relation_size",
      "pg_size_pretty",
      "pg_table_size",
      "pg_total_relation_size"
    ]);
  });

  it("accepts the real per-relation size aggregate a reviewer needs", () => {
    const sql = [
      "select c.relname as relation,",
      "       pg_total_relation_size(c.oid) as total_bytes,",
      "       pg_relation_size(c.oid) as heap_bytes,",
      "       pg_indexes_size(c.oid) as index_bytes,",
      "       pg_size_pretty(pg_total_relation_size(c.oid)) as total_pretty",
      "from pg_class c",
      "where c.relname like 'skill%'",
      "order by pg_total_relation_size(c.oid) desc"
    ].join("\n");
    expect(() => assertReadOnlyDbQueryV1(sql)).not.toThrow();
  });

  it("accepts a size function inside a WITH ... SELECT", () => {
    const sql = [
      "with sizes as (",
      "  select c.oid as oid, pg_total_relation_size(c.oid) as bytes from pg_class c",
      ")",
      "select sum(bytes) as total from sizes"
    ].join("\n");
    expect(() => assertReadOnlyDbQueryV1(sql)).not.toThrow();
  });
});

describe("assertReadOnlyDbQueryV1 — what the size allowlist must not let through", () => {
  it.each([
    ["pg_terminate_backend", "select pg_terminate_backend(1234)"],
    ["pg_cancel_backend", "select pg_cancel_backend(1234)"],
    ["pg_read_file", "select pg_read_file('/etc/passwd')"]
  ])("refuses the dangerous function %s", (_name, sql) => {
    expect(() => assertReadOnlyDbQueryV1(sql)).toThrow(/outside the read-only allowlist/i);
  });

  it("refuses pg_sleep, which is neither dangerous-listed nor allowlisted", () => {
    expect(() => assertReadOnlyDbQueryV1("select pg_sleep(10)")).toThrow(/cannot be proven safe/i);
  });

  it("refuses a bare update statement", () => {
    expect(() => assertReadOnlyDbQueryV1("update skill_candidates set name = 'x'"))
      .toThrow(/not provably read-only/i);
  });

  it("refuses a write smuggled behind a size function", () => {
    expect(() => assertReadOnlyDbQueryV1(
      "select pg_total_relation_size('public.skill_candidates'); delete from skill_candidates"
    )).toThrow(/exactly one statement/i);
    expect(() => assertReadOnlyDbQueryV1(
      "with doomed as (delete from skill_candidates returning id) select pg_relation_size('public.skill_candidates')"
    )).toThrow(/not provably read-only/i);
  });

  it("still refuses an unknown pg_ function that merely looks size-shaped", () => {
    expect(() => assertReadOnlyDbQueryV1("select pg_relation_filepath('public.skill_candidates')"))
      .toThrow(/cannot be proven safe/i);
  });
});
