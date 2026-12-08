import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { assertReadOnlyDbQueryV1 } from "../src/host-commands.js";
import { refreshEventOrderColumn, refreshRowOrderColumn } from "../src/supabase/refresh-config.js";
import { SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW } from "../src/supabase/repositories/skills.js";
import { requireExportedPath } from "./helpers/public-export-absent.js";

const repoRoot = join(import.meta.dirname, "../../..");
const migrationsDir = join(repoRoot, "supabase/migrations");
const srcDir = join(import.meta.dirname, "../src");
const migrationFiles = readdirSync(migrationsDir).filter((name) => /^\d{14}_.*\.sql$/.test(name)).sort();

function normalizeSql(text: string): string {
  return text.replace(/--[^\n]*/g, "").replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")")
    .trim().toLowerCase();
}

const WINDOWS_FILE = migrationFiles.find((name) => name.endsWith("_dbperf_ordered_windows.sql"));
const LARGE_FILE = migrationFiles.find((name) => name.endsWith("_dbperf_ordered_windows_large.sql"));
const HOLD_FILE = migrationFiles.find((name) => name.endsWith("_dbperf_lifecycle_hold_index.sql"));
const DBPERF_FILES = [WINDOWS_FILE, LARGE_FILE, HOLD_FILE];
const sqlOf = (file: string | undefined): string => file ? normalizeSql(readFileSync(join(migrationsDir, file), "utf8")) : "";

interface ParsedIndex { name: string; table: string; keys: string[]; include: string[]; statement: string }

// A key without a direction is ascending; normalizing both sides lets "id" and "id asc" compare equal.
const normalizeKey = (key: string): string => /\s(?:asc|desc)$/.test(key.trim()) ? key.trim() : `${key.trim()} asc`;

function parseIndexes(sql: string): ParsedIndex[] {
  // The statement must END right after the key list (or its INCLUDE list): a partial predicate here
  // would silently drop global or project rows from the reader's path.
  return [...sql.matchAll(
    /create index if not exists ([a-z_]+) on public\.([a-z_]+) \(([^;()]+)\)(?: include \(([^;()]+)\))?;/g
  )].map((match) => ({
    name: match[1]!,
    table: match[2]!,
    keys: match[3]!.split(/,\s*/).map(normalizeKey),
    include: match[4] ? match[4].split(/,\s*/).map((column) => column.trim()) : [],
    statement: match[0]
  }));
}

const smallIndexes = parseIndexes(sqlOf(WINDOWS_FILE));
const largeIndexes = parseIndexes(sqlOf(LARGE_FILE));
const windowIndexes = [...smallIndexes, ...largeIndexes];

// Independent evidence contract: the ORDER BY of each hot window in the 2026-09-27 pg_stat_statements
// snapshot. Index keys keep matching this evidence. Delta-window readers now add an id
// tie-breaker; the exact suffix is pinned below and these indexes still serve its leading order.
// Do not insert project_id between workspace and time: the reader admits NULL OR one project.
const evidenceOrders: Record<string, string> = {
  document_chunks: "created_at desc",
  metric_snapshots: "created_at desc",
  war_room_events: "sequence desc",
  scratchpad_notes: "updated_at asc, id asc",
  skill_candidates: "created_at asc, id asc",
  coach_suppressions: "updated_at desc",
  document_revisions: "created_at desc",
  checkpoint_items: "created_at asc, checkpoint_id asc, version_id asc",
  context_exposures: "created_at desc",
  skill_attribution_events: "occurred_at desc",
  retrieval_receipts: "created_at desc, id desc"
};

// Readers whose order an EXISTING index already serves through an Incremental Sort that stops at
// the LIMIT (PR #160 review; local PostgreSQL 17 plans in docs/DB_PLAN.md DBPERF-0928). A full-order
// DBPERF copy of these would add write cost and build lock time for no rows saved.
const servedByExisting: Record<string, { order: string; index: string; base: string }> = {
  hook_events: { order: "created_at desc, id desc", index: "hook_events_workspace_created_idx", base: "hook_events" },
  run_events: {
    order: "occurred_at desc, sequence desc, id desc", index: "run_events_workspace_occurred_idx", base: "run_events"
  },
  [SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW]: {
    order: "created_at desc, id desc", index: "skill_forge_observations_workspace_created_idx", base: "skill_forge_observations"
  },
  skill_forge_clusters: { order: "updated_at asc, id asc", index: "skill_forge_clusters_workspace_updated_idx", base: "skill_forge_clusters" }
};

// ---------------------------------------------------------------------------------------------
// Reader source model. Every order below is DERIVED from the reader code, never restated.
// ---------------------------------------------------------------------------------------------
// These contracts locate a method body by its literal LF-indented terminator below, so a
// CRLF checkout would make every lookup miss and report "reader source has no end".
// Normalise once at the read, the same way the MCP server tests do.
const readNormalizedSource = (relativePath: string): string =>
  readFileSync(join(srcDir, relativePath), "utf8").replace(/\r\n/g, "\n");
const refreshSource = readNormalizedSource("supabase/refresh.ts");
const storeSource = readNormalizedSource("supabase-store.ts");
const rowMapperSource = readNormalizedSource("supabase/row-mappers.ts");
const squash = (text: string): string => text.replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");

/** Text between the "(" at `open` and its matching ")", skipping string and template literals. */
function balancedArgs(source: string, open: number): string {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "\"" || char === "'" || char === "`") {
      const close = source.indexOf(char, index + 1);
      if (close < 0) throw new Error(`unterminated literal at ${index}`);
      index = close;
      continue;
    }
    if (char === "(") depth += 1;
    if (char === ")" && --depth === 0) return source.slice(open + 1, index);
  }
  throw new Error(`unbalanced call at ${open}`);
}

function bodyOf(source: string, signature: string, closer: string): string {
  const start = source.indexOf(signature);
  if (start < 0) throw new Error(`reader source moved: ${signature}`);
  const end = source.indexOf(closer, start);
  if (end < 0) throw new Error(`reader source has no end: ${signature}`);
  return source.slice(start, end);
}

const methodBody = (name: string): string => bodyOf(storeSource, `private async ${name}(`, "\n  }\n");

interface OrderTerm { expression: string; ascending: boolean }

function orderTerms(text: string): OrderTerm[] {
  return [...text.matchAll(/\.order\(\s*([^,()]+?(?:\([^()]*\))?)\s*,\s*\{\s*ascending:\s*(true|false)\s*\}\s*\)/g)]
    .map((match) => ({ expression: match[1]!.trim(), ascending: match[2] === "true" }));
}

type Helper = "selectWindowedRows" | "selectWindowedRowsIfTableExists" | "selectRecentEventRows" | "selectRowsPaged" | "selectRows";
const HELPERS: readonly Helper[] = [
  "selectWindowedRowsIfTableExists", "selectWindowedRows", "selectRecentEventRows", "selectRowsPaged", "selectRows"
];

/** Resolves one helper order expression; an expression this test does not understand fails loudly. */
function evaluateOrder(expression: string, body: string, table: string, orderColumn: string | undefined): string {
  const literal = expression.match(/^"([a-z_]+)"$/);
  if (literal) return literal[1]!;
  if (expression === "options.orderColumn ?? refreshRowOrderColumn(table)") return orderColumn ?? refreshRowOrderColumn(table);
  if (expression === "orderColumn" && body.includes("const orderColumn = refreshEventOrderColumn(table);")) {
    if (orderColumn !== undefined) throw new Error(`${table}: selectRecentEventRows has no orderColumn option`);
    return refreshEventOrderColumn(table);
  }
  throw new Error(`unrecognized helper order expression ${expression}`);
}

/** The ORDER BY a helper appends AFTER the caller's builder ran. */
function helperAppendedOrder(helper: Helper, table: string, orderColumn: string | undefined): string[] {
  const body = methodBody(helper);
  const terms = orderTerms(body);
  if (terms.length > 0) {
    // The caller's builder must run first, so its orders (if any) lead the ORDER BY.
    expect(body.search(/\bbuild\(/), `${helper} applies the builder before its own order`).toBeGreaterThanOrEqual(0);
    expect(body.search(/\bbuild\(/)).toBeLessThan(body.indexOf(".order("));
  }
  return terms.map((term) => `${evaluateOrder(term.expression, body, table, orderColumn)} ${term.ascending ? "asc" : "desc"}`);
}

function literalOrder(text: string): string[] {
  return orderTerms(text).map((term) => {
    const literal = term.expression.match(/^"([a-z_]+)"$/);
    if (!literal) throw new Error(`reader order is not a literal column: ${term.expression}`);
    return `${literal[1]} ${term.ascending ? "asc" : "desc"}`;
  });
}

interface DerivedReader { table: string; order: string[]; filter: string; columns: string; source: string }

// #175 (DB-L-C) moved the complete-corpus readers (skill_candidates, skill_forge_clusters, scratchpad_notes,
// memories, and facts)
// onto one shared keyset reader. Its ORDER BY is still derived, never restated: the leading column comes from
// the reader's own per-table `orderColumn` mapping, the tiebreak from its literal `.order("id")`.
const CORPUS_READER_SIGNATURE = "export async function selectCorpusRowsKeyset(";
const corpusReaderBody = (): string => bodyOf(refreshSource, CORPUS_READER_SIGNATURE, "\n}\n");

/** The ORDER BY selectCorpusRowsKeyset issues for `table`; an expression this test does not understand fails loudly. */
function corpusReaderOrder(table: string): string[] {
  const body = corpusReaderBody();
  const signature = body.slice(0, body.indexOf("): Promise<"));
  expect(signature, `selectCorpusRowsKeyset does not accept ${table}`).toMatch(new RegExp(`\\btable: [^,]*"${table}"`));
  const mapping = squash(body).match(/const orderColumn = table === "([a-z_]+)" \|\| table === "([a-z_]+)" \? "([a-z_]+)" : "([a-z_]+)";/);
  if (!mapping) throw new Error("selectCorpusRowsKeyset: unrecognized orderColumn mapping");
  const orderColumn = table === mapping[1] || table === mapping[2] ? mapping[3]! : mapping[4]!;
  return orderTerms(body).map((term) => {
    const literal = term.expression.match(/^"([a-z_]+)"$/);
    const column = literal ? literal[1]! : term.expression === "orderColumn" ? orderColumn : undefined;
    if (!column) throw new Error(`selectCorpusRowsKeyset: unrecognized order expression ${term.expression}`);
    return `${column} ${term.ascending ? "asc" : "desc"}`;
  });
}

/** Every refresh.ts call of the shared corpus reader whose table argument names `table`. */
function corpusCalls(table: string): DerivedReader[] {
  const pattern = new RegExp(`\\bselectCorpusRowsKeyset\\(\\s*ctx\\s*,\\s*"${table}"\\s*,`, "g");
  return [...refreshSource.matchAll(pattern)].map((match) => {
    const args = balancedArgs(refreshSource, match.index! + match[0].indexOf("("));
    return {
      table,
      order: corpusReaderOrder(table),
      filter: squash(corpusReaderBody()),
      columns: args.split(",")[2]?.trim() ?? "",
      source: `refresh.ts selectCorpusRowsKeyset("${table}")`
    };
  });
}

/** Every refresh.ts call of a store helper whose first argument names `table`. */
function helperCalls(table: string): DerivedReader[] {
  const tableArgument = table === SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW
    ? "(?:SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW|\"" + table + "\")"
    : `"${table}"`;
  const pattern = new RegExp(`ctx\\.(${HELPERS.join("|")})\\(\\s*${tableArgument}\\s*,`, "g");
  return [...refreshSource.matchAll(pattern)].map((match) => {
    const helper = match[1] as Helper;
    const args = balancedArgs(refreshSource, match.index! + match[0].indexOf("("));
    const columns = args.match(/^\s*(?:"[^"]*"|[A-Z_]+)\s*,\s*("[^"]*"|[A-Z_]+)/)?.[1] ?? "";
    const orderColumn = args.match(/\borderColumn:\s*"([a-z_]+)"/)?.[1];
    return {
      table,
      order: [...literalOrder(args), ...helperAppendedOrder(helper, table, orderColumn)],
      filter: squash(args),
      columns,
      source: `refresh.ts ctx.${helper}("${table}")`
    };
  });
}

/** The single hydration reader for `table`, derived from its source. */
function deriveReader(table: string): DerivedReader {
  if (table === "memories" || table === "facts") {
    const facetRead = `read("memory", () => selectCreatedCorpusRowsKeyset(ctx, "${table}", workspaceId, projectId))`;
    expect(squash(refreshSource).split(facetRead).length - 1, `exactly one ${table} hydration read`).toBe(1);
    expect(helperCalls(table), `no store helper reads ${table} beside the corpus reader`).toEqual([]);
    const wrapper = bodyOf(refreshSource, "export function selectCreatedCorpusRowsKeyset(", "\n}\n");
    expect(squash(wrapper)).toContain("return selectCorpusRowsKeyset(ctx, table, \"*\", workspaceId, projectId, { pageSize });");
    return {
      table, order: corpusReaderOrder(table), filter: squash(corpusReaderBody()), columns: "\"*\"",
      source: "selectCreatedCorpusRowsKeyset -> selectCorpusRowsKeyset"
    };
  }
  if (table === "scratchpad_notes") {
    // The facet reads through one wrapper that delegates to the shared corpus reader; the opt-in bounded
    // scratchpad view (selectBoundedScratchpadNoteRows) is not a hydration reader.
    const facetRead = "read(\"scratchpad\", () => selectScratchpadNoteRowsKeyset(ctx, workspaceId, projectId))";
    expect(squash(refreshSource).split(facetRead).length - 1, "exactly one scratchpad hydration read").toBe(1);
    expect(helperCalls(table), "no store helper reads scratchpad_notes beside the corpus reader").toEqual([]);
    const wrapper = bodyOf(refreshSource, "export function selectScratchpadNoteRowsKeyset(", "\n}\n");
    expect(squash(wrapper)).toContain(
      "return selectCorpusRowsKeyset(ctx, \"scratchpad_notes\", \"*\", workspaceId, projectId, { pageSize });"
    );
    return {
      table, order: corpusReaderOrder(table), filter: squash(corpusReaderBody()), columns: "\"*\"",
      source: "selectScratchpadNoteRowsKeyset -> selectCorpusRowsKeyset"
    };
  }
  if (table === "run_events") {
    const body = methodBody("selectRecentRunEventRows");
    expect(body).toContain("this.selectRows(\"run_events\", \"*\"");
    return { table, order: literalOrder(body), filter: squash(body), columns: "\"*\"", source: "selectRecentRunEventRows" };
  }
  const calls = [...helperCalls(table), ...corpusCalls(table)];
  expect(calls, `${table} must have exactly one hydration reader in refresh.ts`).toHaveLength(1);
  return calls[0]!;
}

let chainCache: Array<{ file: string; sql: string }> | undefined;
const chain = (): Array<{ file: string; sql: string }> => chainCache ??= migrationFiles.map((file) => ({
  file, sql: normalizeSql(readFileSync(join(migrationsDir, file), "utf8"))
}));

/** Existing (pre-DBPERF) index definition from the chain, by name. */
function chainIndex(name: string): { table: string; keys: string[] } {
  const statements = chain()
    .filter(({ file }) => !DBPERF_FILES.includes(file))
    .flatMap(({ sql }) => [...sql.matchAll(
      new RegExp(`create index (?:if not exists )?${name} on (?:public\\.)?([a-z_]+) ?\\(([^;()]+)\\);`, "g")
    )]);
  expect(statements, `${name} is defined exactly once in the chain`).toHaveLength(1);
  return { table: statements[0]![1]!, keys: statements[0]![2]!.split(/,\s*/).map(normalizeKey) };
}

const flip = (key: string): string => key.replace(/ (asc|desc)$/, (_, direction: string) => direction === "asc" ? " desc" : " asc");

describe("DBPERF-0928 ordered window indexes", () => {
  it("adds only rerunnable, non-partial indexes in the transactional migration lane", () => {
    expect(WINDOWS_FILE).toBeDefined();
    expect(LARGE_FILE).toBeDefined();
    for (const file of [WINDOWS_FILE!, LARGE_FILE!]) {
      expect(file.slice(0, 14) > "20260925150000").toBe(true);
      const sql = sqlOf(file);
      expect(sql).not.toMatch(/\b(?:drop|delete|update|alter|grant|revoke|concurrently)\b/);
      // Every create index statement parsed: none escaped the no-predicate parser.
      expect(parseIndexes(sql)).toHaveLength((sql.match(/create index/g) ?? []).length);
    }
    expect(windowIndexes).toHaveLength(Object.keys(evidenceOrders).length);
    expect(new Set(windowIndexes.map((index) => index.table)).size).toBe(windowIndexes.length);
  });

  it.each(Object.entries(evidenceOrders))("serves %s in the evidence order (%s) without excluding any scope", (table, order) => {
    const matching = windowIndexes.filter((index) => index.table === table);
    expect(matching).toHaveLength(1);
    expect(matching[0]!.keys).toEqual(["workspace_id asc", ...order.split(", ")]);
    expect(matching[0]!.name.length).toBeLessThanOrEqual(63);
  });

  it.each(["document_chunks", "document_revisions", "metric_snapshots", "coach_suppressions", "context_exposures"])(
    "tracks the row-window helper's actual time column for %s", (table) => {
      const index = windowIndexes.find((candidate) => candidate.table === table);
      expect(index?.keys.slice(1)).toEqual([`${refreshRowOrderColumn(table)} desc`]);
    }
  );

  it.each(["retrieval_receipts"])("tracks the event helper's time and id order for %s", (table) => {
    expect(windowIndexes.find((candidate) => candidate.table === table)?.keys.slice(1))
      .toEqual([`${refreshEventOrderColumn(table)} desc`, "id desc"]);
  });

  it("adds no index for a view, the DISTINCT ON head view, or a reader an existing prefix already serves", () => {
    const tables = new Set(windowIndexes.map((index) => index.table));
    for (const table of [SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW, "resource_version_heads", "resource_versions"]) {
      expect(tables.has(table), table).toBe(false);
    }
    // PR #160 review: these four duplicated an existing prefix index (hook_events alone was a 19 MB,
    // 232 MB-heap ShareLock build for no rows saved).
    for (const { base } of Object.values(servedByExisting)) expect(tables.has(base), base).toBe(false);
  });
});

describe("DBPERF-0928 reader contract, derived from the reader source", () => {
  it("scopes every reader by workspace equality plus the NULL-or-project OR, so project_id cannot lead", () => {
    expect(squash(rowMapperSource)).toContain(
      "return projectId ? query.or(`project_id.is.null,project_id.eq.${projectId}`) : query.is(\"project_id\", null);"
    );
    for (const table of [...Object.keys(evidenceOrders), ...Object.keys(servedByExisting)]) {
      const reader = deriveReader(table);
      expect(reader.filter, `${reader.source}`).toMatch(
        /projectScopedRows\((?:query|base) ?\.eq\("workspace_id", workspaceId\), projectId\)/
      );
    }
  });

  it("pins what each store helper appends to the caller's ORDER BY", () => {
    expect(helperAppendedOrder("selectWindowedRows", "document_chunks", undefined)).toEqual(["created_at desc", "id desc"]);
    expect(helperAppendedOrder("selectWindowedRowsIfTableExists", "skill_attribution_events", "occurred_at"))
      .toEqual(["occurred_at desc", "id desc"]);
    expect(helperAppendedOrder("selectRecentEventRows", "retrieval_receipts", undefined)).toEqual(["created_at desc", "id desc"]);
    expect(helperAppendedOrder("selectRowsPaged", "skill_candidates", undefined)).toEqual([]);
    expect(helperAppendedOrder("selectRows", "war_room_events", undefined)).toEqual([]);
    expect(methodBody("selectRowsPaged")).toContain(".range(from, from + pageSize - 1)");
  });

  it.each(Object.keys(evidenceOrders))("derives %s's exact reader order and pins its DB-H index", (table) => {
    const reader = deriveReader(table);
    const evidenceOrder = evidenceOrders[table]!.split(", ");
    // Every bounded row window needs deterministic membership at tied timestamps; the delta
    // readers additionally need that same order when merging. Preserve DB-H's historical index
    // contract separately: its existing prefix can finish the id suffix by incremental sort.
    const addedTieBreaker = [
      "document_chunks", "metric_snapshots", "war_room_events", "coach_suppressions",
      "document_revisions", "context_exposures", "skill_attribution_events"
    ].includes(table);
    expect(reader.order, reader.source).toEqual(addedTieBreaker ? [...evidenceOrder, "id desc"] : evidenceOrder);
    const index = windowIndexes.find((candidate) => candidate.table === table);
    expect(index?.keys).toEqual(["workspace_id asc", ...evidenceOrder]);
  });

  // memories and facts page through the shared keyset reader, but no index in this lane serves
  // `(workspace_id, created_at, id)` for either table: the read is correct without one and sorts
  // the scope on every page, exactly as the OFFSET read it replaced did. Pin the derived order and
  // the absence, so an index added later has to move the table into `evidenceOrders` above.
  it.each(["memories", "facts"])("derives %s's keyset order from the corpus reader and claims no DBPERF index for it", (table) => {
    const reader = deriveReader(table);
    expect(reader.order, reader.source).toEqual(["created_at asc", "id asc"]);
    expect(reader.filter, reader.source).toMatch(
      /projectScopedRows\(base ?\.eq\("workspace_id", workspaceId\), projectId\)/
    );
    expect(reader.columns).toBe("\"*\"");
    expect(windowIndexes.filter((index) => index.table === table)).toEqual([]);
    expect(Object.keys(evidenceOrders)).not.toContain(table);
    expect(Object.keys(servedByExisting)).not.toContain(table);
  });

  it.each(Object.keys(servedByExisting))("serves %s through the existing prefix index instead of a DBPERF copy", (table) => {
    const { order, index, base } = servedByExisting[table]!;
    const reader = deriveReader(table);
    expect(reader.order.join(", "), reader.source).toBe(order);
    const existing = chainIndex(index);
    expect(existing.table).toBe(base);
    expect(existing.keys[0]).toBe("workspace_id asc");
    const prefix = existing.keys.slice(1);
    expect(prefix.length).toBeGreaterThan(0);
    // A forward scan, or a backward scan of an all-reversed key, yields the reader's leading order;
    // the Incremental Sort only finishes ties, and stops at the LIMIT.
    const forward = reader.order.slice(0, prefix.length);
    expect([forward, forward.map(flip)]).toContainEqual(prefix);
    const drops = chain().filter(({ sql }) =>
      new RegExp(`drop index (?:concurrently )?(?:if exists )?(?:public\\.)?${index}\\b`).test(sql)
    );
    expect(drops.map(({ file }) => file)).toEqual([]);
  });

  it("gives the absent-projection fallback read the window reader's exact scope, order, columns and page bound", () => {
    // When the window view is absent, hydration reads its base table instead. That read must be the
    // same query on the base relation, so the existing prefix index serves it and no scope widens.
    const view = deriveReader(SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW);
    const { base, order } = servedByExisting[SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW]!;
    const fallbacks = helperCalls(base);
    expect(fallbacks, `${base} must have exactly one store-helper read in refresh.ts`).toHaveLength(1);
    const fallback = fallbacks[0]!;
    expect(fallback.source).toBe(view.source.replace(SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW, base));
    expect(fallback.filter, fallback.source).toMatch(
      /projectScopedRows\((?:query|base) ?\.eq\("workspace_id", workspaceId\), projectId\)/
    );
    expect(fallback.order.join(", "), fallback.source).toBe(order);
    expect(fallback.order).toEqual(view.order);
    expect(fallback.columns).toBe(view.columns);
    const tail = (reader: DerivedReader): string => reader.filter.slice(reader.filter.indexOf(","));
    expect(tail(fallback)).toBe(tail(view));
    expect(tail(view)).toMatch(/, \{ pageSize: 250 \}$/);
    // The fallback sits in the catch of the primary read, behind the name-exact absence check.
    const reader = squash(bodyOf(refreshSource, "const selectSkillForgeObservationRows = async ()", "\n  };\n"));
    const primary = reader.indexOf("ctx.selectRecentEventRows(SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW,");
    const guard = reader.indexOf("if (!isAbsentRelationError(error, projection)) throw error;");
    const secondary = reader.indexOf(`ctx.selectRecentEventRows("${base}",`);
    expect(primary).toBeGreaterThan(reader.indexOf("try {"));
    expect(reader.indexOf("} catch (error) {")).toBeGreaterThan(primary);
    expect(guard).toBeGreaterThan(reader.indexOf("} catch (error) {"));
    expect(secondary).toBeGreaterThan(guard);
  });

  it("covers every column the checkpoint_items reader selects or filters, so its traversal is index-only", () => {
    const reader = deriveReader("checkpoint_items");
    const selected = JSON.parse(reader.columns) as string;
    const needed = new Set([...selected.split(/,\s*/), "workspace_id", "project_id"]);
    const index = windowIndexes.find((candidate) => candidate.table === "checkpoint_items")!;
    const covered = new Set([...index.keys.map((key) => key.replace(/ (?:asc|desc)$/, "")), ...index.include]);
    expect([...needed].filter((column) => !covered.has(column))).toEqual([]);
    expect(index.include).toEqual(["project_id"]);
    // The wide `select *` windows cannot be index-only, so nothing else carries an INCLUDE list.
    expect(windowIndexes.filter((candidate) => candidate.include.length > 0).map((candidate) => candidate.table))
      .toEqual(["checkpoint_items"]);
  });
});

// Snapshot heap bytes (2026-09-27 22:59Z). The four window tables the snapshot did not measure are
// ordered after every measured one; the operator preflight records their sizes before the apply.
const SNAPSHOT_HEAP_BYTES: Record<string, number> = {
  document_chunks: 1_761_280,
  metric_snapshots: 3_416_064,
  war_room_events: 4_440_064,
  scratchpad_notes: 4_595_712,
  skill_candidates: 6_799_360,
  skill_attribution_events: 10_895_360,
  retrieval_receipts: 20_676_608,
  tool_call_receipts: 445_128_704
};
const LARGE_HEAP_BYTES = 10 * 1024 * 1024;

describe("DBPERF-0928 apply order and lock guards", () => {
  it.each(DBPERF_FILES.map((file) => [file ?? "missing"]))("%s bounds lock waits, each statement and (PG17+) the whole file", (file) => {
    const sql = sqlOf(file === "missing" ? undefined : file);
    expect(sql.startsWith("set local lock_timeout = '3s'; set local statement_timeout = '2min'; do $dbperf_transaction_timeout$")).toBe(true);
    // transaction_timeout exists from PostgreSQL 17 (live); an older local server must still apply the chain.
    expect(sql).toContain(
      "if pg_catalog.current_setting('server_version_num')::integer >= 170000 then " +
      "perform pg_catalog.set_config('transaction_timeout', '3min', true); end if;"
    );
  });

  it("builds smallest measured heap first, unmeasured tables after, and each file's tables below the next file's", () => {
    const rank = (table: string): number => SNAPSHOT_HEAP_BYTES[table] ?? Number.POSITIVE_INFINITY;
    for (const indexes of [smallIndexes, largeIndexes]) {
      const ranks = indexes.map((index) => rank(index.table));
      expect(ranks).toEqual([...ranks].sort((left, right) => left - right));
    }
    expect(smallIndexes.every((index) => (SNAPSHOT_HEAP_BYTES[index.table] ?? 0) < LARGE_HEAP_BYTES)).toBe(true);
    expect(largeIndexes.length).toBeGreaterThan(0);
    expect(largeIndexes.every((index) => rank(index.table) >= LARGE_HEAP_BYTES && rank(index.table) < rank("tool_call_receipts")))
      .toBe(true);
    // Every measured window table of 10 MB or more is in the large file, none is left in the small one.
    const measuredLarge = Object.keys(evidenceOrders).filter((table) => rank(table) >= LARGE_HEAP_BYTES && Number.isFinite(rank(table)));
    expect(largeIndexes.map((index) => index.table).sort()).toEqual(measuredLarge.sort());
    // Apply order: small file, then the 10-20 MB file, then the 445 MB receipt hold index, last.
    expect([WINDOWS_FILE, LARGE_FILE, HOLD_FILE]).toEqual([...DBPERF_FILES].sort());
  });

  it("gives the operator a prebuild statement byte-identical to every large-table migration statement", (context) => {
    requireExportedPath(context, "docs/DB_PLAN.md");
    const plan = readFileSync(join(repoRoot, "docs/DB_PLAN.md"), "utf8").replace(/\r\n/g, "\n");
    const heading = "DBPERF-0928 ordered windows and lifecycle holds";
    expect(plan).toContain(heading);
    // Prose normalization only: the doc's `--apply` / `--list` flags are not SQL comments.
    const entry = plan.slice(plan.indexOf(heading)).replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")")
      .toLowerCase();
    const holdStatement = sqlOf(HOLD_FILE).match(/create index if not exists tool_call_receipts_lifecycle_hold_idx[^;]+;/)?.[0];
    expect(holdStatement).toBeDefined();
    for (const statement of [...largeIndexes.map((index) => index.statement), holdStatement!]) {
      expect(entry).toContain(statement.replace("create index if not exists", "create index concurrently if not exists"));
    }
    const push = entry.match(/pnpm db:push:exact((?: \d{14})+) --apply/)?.[1]?.trim().split(" ") ?? [];
    const dbperfVersions = DBPERF_FILES.map((file) => file!.slice(0, 14));
    expect(push.filter((version) => dbperfVersions.includes(version))).toEqual(dbperfVersions);
    expect(push).toEqual([...push].sort());
  });
});

/** The raw (un-normalized) operator APPLY PLAN of the DBPERF-0928 entry, up to its counts paragraph. */
function dbperfApplyPlan(): string {
  // sqlBlocksOf below matches the fenced blocks with an LF, so normalise a CRLF checkout first.
  const plan = readFileSync(join(repoRoot, "docs/DB_PLAN.md"), "utf8").replace(/\r\n/g, "\n");
  const entry = plan.slice(plan.indexOf("DBPERF-0928 ordered windows and lifecycle holds"));
  const start = entry.indexOf("**Operator APPLY PLAN.**");
  const end = entry.indexOf("**Counts and tests.**", start);
  expect(start, "the DBPERF-0928 entry has an operator APPLY PLAN").toBeGreaterThanOrEqual(0);
  expect(end, "the APPLY PLAN ends before the entry's counts paragraph").toBeGreaterThan(start);
  return entry.slice(start, end);
}

const sqlBlocksOf = (text: string): string[] => [...text.matchAll(/```sql\n([\s\S]*?)```/g)].map((match) => match[1]!);
const statementsOf = (block: string): string[] => block.split(/;\s*(?:\n|$)/).map((statement) => statement.trim())
  .filter(Boolean).map((statement) => `${statement};`);

function durationMs(value: string): number {
  const match = /^(\d+)\s*(ms|s|min)$/.exec(value.trim());
  if (!match) throw new Error(`unparsed duration ${value}`);
  return Number(match[1]) * ({ ms: 1, s: 1_000, min: 60_000 } as const)[match[2] as "ms" | "s" | "min"];
}

describe("DBPERF-0928 operator APPLY PLAN", () => {
  // The APPLY PLAN lives in docs/DB_PLAN.md, a private doc that is not part of the public export.
  beforeEach((context) => requireExportedPath(context, "docs/DB_PLAN.md"));

  it("runs its read-only queries in a read-only psql session, never through a guard that refuses them", () => {
    const plan = dbperfApplyPlan();
    const blocks = sqlBlocksOf(plan);
    const readOnly = blocks.filter((block) => !/\bcreate index\b/i.test(block));
    // Preflight, the validity check, and the two post-apply queries.
    expect(readOnly.map((block) => /pg_get_indexdef/.test(block))).toContain(true);
    expect(readOnly.map((block) => /pg_stat_user_indexes/.test(block))).toContain(true);
    expect(readOnly.map((block) => /pg_stat_statements/.test(block))).toContain(true);
    for (const block of readOnly) {
      const [first, ...rest] = statementsOf(block);
      // The session refuses writes, whatever the operator pastes after the first line.
      expect(first).toBe("set default_transaction_read_only = on;");
      expect(rest.length).toBeGreaterThan(0);
      for (const statement of rest) expect(statement).toMatch(/^select\b/i);
    }
    // A query handed to scripts/db-q.mjs must pass its read-only guard, or the documented step
    // cannot run at all (PR #168 review: the guard refused the validity and step (iii) queries).
    if (/db-q\.mjs\s+"/.test(plan)) {
      for (const statement of readOnly.flatMap((block) => statementsOf(block).slice(1))) {
        expect(() => assertReadOnlyDbQueryV1(statement), statement).not.toThrow();
      }
    }
    // psql over a direct or session connection: the transaction pooler can run a session SET and
    // the CONCURRENTLY build it bounds on different backends.
    expect(plan).toMatch(/\bpsql\b[^`\n]*-v ON_ERROR_STOP=1 -f\b/);
    expect(plan).toMatch(/never the transaction pooler/i);
  });

  it("requires the concurrent prebuild, with a lock wait that lets it finish, and gates the push on its validity", () => {
    const plan = dbperfApplyPlan();
    // A plain in-file build holds a ShareLock that stops every write to its table, receipt appends
    // included, until the file commits. The prebuild is not optional anywhere it is described.
    for (const file of DBPERF_FILES) {
      const raw = readFileSync(join(migrationsDir, file!), "utf8");
      expect(raw, file).not.toMatch(/optional[^.;]*prebuil|prebuil[^.;]*optional/i);
    }
    expect(plan).not.toMatch(/optional[^.;]*prebuil|prebuil[^.;]*optional/i);
    expect(plan).toMatch(/\(i\) Prebuild, REQUIRED\b/);
    expect(plan).toMatch(/prebuild is REQUIRED for the two `…090050` indexes, the `…090100` receipt hold index/);

    const prebuild = sqlBlocksOf(plan).filter((block) => /\bcreate index concurrently\b/i.test(block));
    expect(prebuild).toHaveLength(1);
    const statements = statementsOf(prebuild[0]!);
    // Session-level SETs: SET LOCAL outside a transaction block does nothing.
    expect(statements.filter((statement) => /^set\s+local\b/i.test(statement))).toEqual([]);
    const lockTimeout = statements.map((statement) => /^set lock_timeout = '([^']+)';$/i.exec(statement)?.[1])
      .filter((value): value is string => value !== undefined);
    expect(lockTimeout).toHaveLength(1);
    // Concurrent-build waits never block writes; a 3 s wait often leaves an INVALID index after a full scan.
    expect(durationMs(lockTimeout[0]!)).toBeGreaterThanOrEqual(60_000);
    expect(statements.some((statement) => /^set statement_timeout = '[^']+';$/i.test(statement))).toBe(true);
    const built = statements.filter((statement) => /^create index concurrently if not exists /i.test(statement))
      .map((statement) => /^create index concurrently if not exists ([a-z_]+)/i.exec(statement)![1]);
    expect(built.sort()).toEqual([...largeIndexes.map((index) => index.name), "tool_call_receipts_lifecycle_hold_idx"].sort());

    // Check validity, drop and retry an invalid build, and only then push the exact set.
    const validity = plan.indexOf("pg_get_indexdef(c.oid)");
    const retry = plan.indexOf("drop index concurrently if exists public.");
    const gate = plan.search(/do not start \(ii\) until the validity check shows every REQUIRED prebuilt index/);
    const push = plan.search(/pnpm db:push:exact(?: \d{14})+ --apply/);
    expect(validity).toBeGreaterThan(plan.indexOf("create index concurrently"));
    expect(retry).toBeGreaterThan(validity);
    expect(gate).toBeGreaterThan(retry);
    expect(push).toBeGreaterThan(gate);
    expect(plan.slice(validity, gate)).toMatch(/indisvalid = t/);
    // The postflight lists every DBPERF index: the eleven windows plus the hold index.
    expect(plan).toContain(`must list all ${windowIndexes.length + 1}`);
  });

  it("tells the operator to recompute the exact set from --list when the queue drifts", () => {
    const plan = dbperfApplyPlan();
    const drift = plan.slice(plan.indexOf("**Queue drift.**"));
    expect(plan.indexOf("**Queue drift.**")).toBeGreaterThan(plan.search(/pnpm db:push:exact(?: \d{14})+ --apply/));
    expect(drift).toContain("pnpm db:push:exact --list");
    expect(drift).toMatch(/push exactly that set/);
  });
});
