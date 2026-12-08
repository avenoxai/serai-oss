import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  DB_COST_SNAPSHOT_PAGINATION,
  DB_COST_SNAPSHOT_SOURCE_ARTIFACT_SHA256,
  DB_COST_SNAPSHOT_STATEMENTS,
  renderDbCostSnapshotStatement
} from "../src/index.js";

const EXPECTED_STATEMENT_IDS = [
  "Q00_ANCHOR_START",
  "Q99_ANCHOR_END",
  "Q01_CAPABILITIES",
  "Q02_EXTENSIONS",
  "Q03_SAFE_SETTINGS",
  "Q04_DATABASE_STATS",
  "Q05_CATALOG_ANCHOR_START",
  "Q98_CATALOG_ANCHOR_END",
  "Q06_MIGRATION_ANCHOR_START",
  "Q97_MIGRATION_ANCHOR_END",
  "Q10_RELATIONS_P25",
  "Q10_RELATIONS_P10",
  "Q11_PARTITIONS_P50",
  "Q11_PARTITIONS_P25",
  "Q12_COLUMN_WIDTHS_P100",
  "Q12_COLUMN_WIDTHS_P50",
  "Q20_INDEX_EVIDENCE_P20",
  "Q20_INDEX_EVIDENCE_P10",
  "Q21_FOCUSED_INDEX_HASHES",
  "Q22_NAMED_RAW_INDEX_DEFINITIONS",
  "Q30_ACTIVITY",
  "Q31_LOCKS",
  "Q40_WAL",
  "Q41_BGWRITER",
  "Q42_CHECKPOINTER",
  "Q43_IO",
  "Q50_PGSS_INFO_EXTENSIONS",
  "Q50_PGSS_INFO_PUBLIC",
  "Q51_OWNED_QUERY_STATS_EXTENSIONS",
  "Q51_OWNED_QUERY_STATS_PUBLIC",
  "Q52_TOP_EXEC_QUERY_STATS_EXTENSIONS",
  "Q52_TOP_EXEC_QUERY_STATS_PUBLIC",
  "Q53_TOP_WAL_QUERY_STATS_EXTENSIONS",
  "Q53_TOP_WAL_QUERY_STATS_PUBLIC",
  "Q60_MIGRATIONS_P200",
  "Q60_MIGRATIONS_P100"
] as const;

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

describe("db-cost-snapshot-v1 compiled query bundle", () => {
  it("pins the exact independently-passed source artifact and all 36 canonical statements", () => {
    expect(DB_COST_SNAPSHOT_SOURCE_ARTIFACT_SHA256).toBe(
      "f02b1fd80f179fb3a35cbaf7a90d443ad6cdcd88ae6a2075b8aa1de01d3449c4"
    );
    expect(Object.keys(DB_COST_SNAPSHOT_STATEMENTS)).toEqual(EXPECTED_STATEMENT_IDS);
    expect(Object.isFrozen(DB_COST_SNAPSHOT_STATEMENTS)).toBe(true);

    let maximumBytes = 0;
    for (const [id, statement] of Object.entries(DB_COST_SNAPSHOT_STATEMENTS)) {
      expect(statement.id).toBe(id);
      expect(Buffer.byteLength(statement.sql, "utf8")).toBe(statement.bytes);
      expect(digest(statement.sql)).toBe(statement.sha256);
      expect(statement.sql).not.toMatch(/[\r\u0000]/u);
      expect(statement.sql).not.toMatch(/\s$/u);
      expect([5_000, 10_000, 15_000]).toContain(statement.clientBudgetMs);
      expect(statement.maxRows).toBeGreaterThan(0);
      expect(statement.resultSchema.length).toBeGreaterThan(0);
      expect(statement.branch.length).toBeGreaterThan(0);
      expect(statement.dependencies.length).toBeGreaterThan(0);
      expect(Object.isFrozen(statement)).toBe(true);
      expect(Object.isFrozen(statement.resultSchema)).toBe(true);
      expect(Object.isFrozen(statement.dependencies)).toBe(true);
      maximumBytes = Math.max(maximumBytes, statement.bytes);
    }
    expect(maximumBytes).toBe(3_485);
  });

  it("pins ten uppercase OFFSET templates and all 103 closed rendered variants", () => {
    expect(Object.keys(DB_COST_SNAPSHOT_PAGINATION)).toHaveLength(10);
    expect(Object.isFrozen(DB_COST_SNAPSHOT_PAGINATION)).toBe(true);
    let renderedCount = 0;

    for (const [id, pagination] of Object.entries(DB_COST_SNAPSHOT_PAGINATION)) {
      expect(pagination.statementId).toBe(id);
      expect(pagination.templateSql.match(/\{\{OFFSET\}\}/gu)).toHaveLength(1);
      expect(pagination.templateSql).not.toContain("{{offset}}");
      expect(Buffer.byteLength(pagination.templateSql, "utf8")).toBe(pagination.templateBytes);
      expect(digest(pagination.templateSql)).toBe(pagination.templateSha256);
      expect(pagination.templateSql).not.toMatch(/[\r\n]$/u);
      expect(Object.isFrozen(pagination)).toBe(true);
      expect(Object.isFrozen(pagination.rendered)).toBe(true);

      for (const rendered of pagination.rendered) {
        const result = renderDbCostSnapshotStatement(id, rendered.offset);
        expect(result.sql).not.toContain("{{OFFSET}}");
        expect(Buffer.byteLength(result.sql, "utf8")).toBe(rendered.bytes);
        expect(digest(result.sql)).toBe(rendered.sha256);
        renderedCount += 1;
      }
    }

    expect(renderedCount).toBe(103);
    expect(DB_COST_SNAPSHOT_PAGINATION.Q10_RELATIONS_P25.rendered.map((page) => page.offset))
      .toEqual([0, 25, 50, 75, 100, 125]);
  });

  it("keeps Q22 outside default execution and rejects every open rendering shape", () => {
    expect(DB_COST_SNAPSHOT_STATEMENTS.Q22_NAMED_RAW_INDEX_DEFINITIONS.executionDefault).toBe("disabled");
    expect(() => renderDbCostSnapshotStatement("Q10_RELATIONS_P25")).toThrow(/offset is required/i);
    expect(() => renderDbCostSnapshotStatement("Q10_RELATIONS_P25", 26)).toThrow(/offset is not registered/i);
    expect(() => renderDbCostSnapshotStatement("Q00_ANCHOR_START", 0)).toThrow(/does not accept an offset/i);
    expect(() => renderDbCostSnapshotStatement("UNKNOWN", undefined)).toThrow(/statement id is not registered/i);
  });

  it("does not read the ignored campaign note at runtime", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "src", "db-cost-snapshot-templates.ts"), "utf8");
    expect(source).not.toContain("node:fs");
    expect(source).not.toContain("readFile");
    expect(source).not.toContain("loops/hub-production-cost-architecture");
  });
});
