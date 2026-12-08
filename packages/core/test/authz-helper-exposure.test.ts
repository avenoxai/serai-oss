import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// C3 (issue-23 wave C): the eight SECURITY DEFINER RLS helpers must not be reachable as
// PostgREST RPCs.
//
// PostgREST serves every function in its configured exposed schemas — verified on the live
// project as `db_schema = "public,graphql_public"` — and `alter default privileges in schema
// public ... grant execute on functions to anon, authenticated, service_role` is live, so a
// helper created in `public` is auto-granted to `authenticated` and becomes a callable
// POST /rest/v1/rpc/<name>.
//
// The fix is exposure control, NOT permission removal: `authenticated` MUST keep EXECUTE,
// because the helpers are evaluated inside RLS policy predicates as the querying role and
// three SECURITY INVOKER RPCs call can_admin_workspace straight from their own bodies (where
// EXECUTE is checked at parse time). These tests pin both halves — the helpers leave the
// exposed schema, and the grant survives.

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const migrationsDir = join(repoRoot, "supabase", "migrations");
const guardModulePath = join(repoRoot, "scripts", "check-definer-acl.mjs");

const AUTHZ_MIGRATION = "20260825120300_authz_helper_exposure.sql";
const AUTHZ_SCHEMA = "authz";
const EXPOSED_SCHEMAS = new Set(["public", "graphql_public"]);

/** The eight helpers, with the identity arg list the migration must name. */
const HELPER_SIGNATURES: ReadonlyArray<readonly [string, string]> = [
  ["has_workspace_role", "uuid, public.seat_role"],
  ["can_admin_workspace", "uuid"],
  ["can_read_workspace", "uuid"],
  ["can_write_workspace", "uuid"],
  ["can_read_resource", "uuid, text, text, uuid, text"],
  ["can_mutate_resource", "uuid, text, text, uuid"],
  ["can_read_resource_version", "uuid, text, uuid, uuid"],
  ["can_read_skill_resource", "uuid, text, uuid"],
];
const HELPERS = HELPER_SIGNATURES.map(([name]) => name);

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
}

const migrationFiles = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort();

const migrationSqlByName = new Map(
  migrationFiles.map((name) => [
    name,
    stripSqlComments(readFileSync(join(migrationsDir, name), "utf8")).toLowerCase(),
  ])
);

const authzMigrationSql = migrationSqlByName.get(AUTHZ_MIGRATION) ?? "";

// --- ledger resolution ----------------------------------------------------

/**
 * Replay the migration ledger in order and return the schema each helper finally lives in,
 * or null if the ledger never creates it. Honors both `create or replace function
 * [<schema>.]<helper>(` (which places it) and `alter function <schema>.<helper>(...) set
 * schema <target>` (which moves it), respecting statement order inside each file.
 *
 * `skip` lets a test replay the ledger as it stood BEFORE a given migration, which is how
 * the fails-before / passes-after claim is proved in-suite instead of asserted in prose.
 */
function resolveFinalSchema(helper: string, skip: ReadonlySet<string> = new Set()): string | null {
  let schema: string | null = null;
  const createRe = new RegExp(
    `create\\s+or\\s+replace\\s+function\\s+(?:([a-z0-9_]+)\\.)?${helper}\\s*\\(`,
    "g"
  );
  const alterRe = new RegExp(
    `alter\\s+function\\s+([a-z0-9_]+)\\.${helper}\\s*\\([^)]*\\)\\s*set\\s+schema\\s+([a-z0-9_]+)`,
    "g"
  );
  const dropRe = new RegExp(
    `drop\\s+function\\s+(?:if\\s+exists\\s+)?(?:[a-z0-9_]+\\.)?${helper}\\s*(?:\\(|;)`,
    "g"
  );

  for (const file of migrationFiles) {
    if (skip.has(file)) continue;
    const sql = migrationSqlByName.get(file) ?? "";
    const events: { at: number; schema: string | null }[] = [];
    for (const m of sql.matchAll(createRe)) events.push({ at: m.index!, schema: m[1] ?? "public" });
    for (const m of sql.matchAll(alterRe)) events.push({ at: m.index!, schema: m[2]! });
    for (const m of sql.matchAll(dropRe)) events.push({ at: m.index!, schema: null });
    events.sort((a, b) => a.at - b.at);
    for (const event of events) schema = event.schema;
  }
  return schema;
}

// --- function-block parsing ----------------------------------------------

interface FunctionBlock {
  schema: string;
  name: string;
  header: string;
  body: string;
}

function parseFunctionBlocks(sql: string): FunctionBlock[] {
  const blocks: FunctionBlock[] = [];
  const re = /create or replace function\s+([a-z0-9_]+)\.([a-z0-9_]+)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(sql))) {
    const headerEnd = sql.indexOf("as $function$", match.index);
    if (headerEnd < 0) continue;
    const bodyStart = headerEnd + "as $function$".length;
    const bodyEnd = sql.indexOf("$function$", bodyStart);
    if (bodyEnd < 0) continue;
    blocks.push({
      schema: match[1]!,
      name: match[2]!,
      header: sql.slice(match.index, headerEnd),
      body: sql.slice(bodyStart, bodyEnd),
    });
  }
  return blocks;
}

/**
 * Helper references that would break the moment the helper leaves `public`.
 *
 * Function bodies are name-resolved at EXECUTION time through the function's own pinned
 * search_path, not by OID like a policy predicate. So a body naming a moved helper bare
 * (`can_admin_workspace(...)`) or with the stale schema (`public.can_admin_workspace(...)`)
 * raises "function does not exist" the first time a session evaluates it — while the RLS
 * policies that call it keep working, which is exactly the silent-half-broken state this
 * detector exists to prevent.
 */
function staleHelperRefs(body: string): string[] {
  const hits: string[] = [];
  for (const helper of HELPERS) {
    const re = new RegExp(`(?<![a-z0-9_.])(?:public\\.)?${helper}(?![a-z0-9_])`, "g");
    for (const m of body.matchAll(re)) hits.push(m[0]);
  }
  return hits;
}

// --- guard module ---------------------------------------------------------

interface DefinerRow {
  schema: string;
  name: string;
  args: string;
  acl: string;
  rettype: string;
  prosecdef: boolean;
  proconfig: unknown;
  prosrc?: string;
  effective_execute?: unknown;
}

interface SchemaRow {
  schema: string;
  owner: string;
  untrusted_create: string[];
  holds_definer: boolean;
  inventory_total?: number | string;
}

interface DatabaseRow { database_name: string; untrusted_create: string[] }

interface TableGrantRow { schema: string; name: string; untrusted_grants: string[]; inventory_total?: number | string }

interface GuardModule {
  RLS_HELPERS: Set<string>;
  INTERNAL_AUTHZ_DEFINERS: Map<string, {
    returnType: string;
    requiredExecuteRoles: string[];
    searchPath: string;
    ownerOnly?: boolean;
  }>;
  AUTHENTICATED_RPCS: Set<string>;
  EXPOSED_SCHEMAS: Set<string>;
  AUTHZ_SCHEMA: string;
  AUTHZ_MIGRATION: string;
  DEFINER_ACL_SQL: string;
  EFFECTIVE_EXECUTE_ROLES: string[];
  SCHEMA_CREATE_SQL: string;
  UNTRUSTED_CREATE_ROLES: string[];
  REQUIRED_SCHEMAS: string[];
  SUPABASE_OWNED_SCHEMAS: Set<string>;
  SUPABASE_PLATFORM_OWNER: string;
  isPlatformOwnedSchema(row: Pick<SchemaRow, "schema" | "owner">): boolean;
  platformSchemaCreateNotes(rows: SchemaRow[]): string[];
  DATABASE_CREATE_SQL: string;
  classifySchemaCreate(rows: SchemaRow[]): { object: string; reason: string }[];
  schemaInventoryProblems(rows: unknown): string[];
  databaseCreateProblems(rows: unknown): string[];
  classifyDatabaseCreate(rows: DatabaseRow[]): { object: string; reason: string }[];
  TABLE_GRANT_PRIVILEGES: string[];
  TABLE_GRANT_ROLES: string[];
  TABLE_GRANTS_FLAG: string;
  TABLE_GRANTS_ENV: string;
  TABLE_GRANT_SQL: string;
  tableGrantCheckEnabled(argv: unknown, env: Record<string, string | undefined> | undefined): boolean;
  tableGrantSwitchProblems(argv: unknown, env: Record<string, string | undefined> | undefined): string[];
  tableGrantInventoryProblems(rows: unknown): string[];
  classifyTableGrants(rows: TableGrantRow[]): { object: string; reason: string }[];
  parseExecuteGrantees(acl: string | null | undefined): Set<string>;
  parseExecuteGrants(acl: string | null | undefined): { grantee: string; grantor: string | null }[];
  classifyRlsAutoEnableBody(rows: unknown): { object: string; reason: string }[];
  stripSqlCommentsAndLiterals(sql: string): string;
  classifyDefinerAcl(rows: DefinerRow[]): {
    violations: { object: string; reason: string; acl?: string }[];
    definerCount: number;
    helperCount: number;
    pendingMigration: string | null;
  };
  inventoryCompletenessProblems(rows: unknown): string[];
}

// Non-literal specifier on purpose: the guard is a plain .mjs script with no declaration
// file, and a runtime specifier keeps it out of TypeScript's module resolution.
const guardSpecifier: string = pathToFileURL(guardModulePath).href;
const guard = (await import(guardSpecifier)) as GuardModule;

const failClosedRlsAutoEnableMigration = readFileSync(
  join(migrationsDir, "20260924020000_fail_closed_rls_auto_enable.sql"),
  "utf8"
);
const rlsAutoEnableBody = parseFunctionBlocks(failClosedRlsAutoEnableMigration.toLowerCase())
  .find((block) => block.schema === "public" && block.name === "rls_auto_enable")?.body;

const HEALTHY_HELPER_ACL = "{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}";
const GRAPH_PAGE_AUTHORIZED_IDENTITY =
  "graph_version_head_page_authorized(p_workspace_id uuid, p_project_id uuid, p_offset integer, p_limit integer, p_expected_digest text)";
const GRAPH_PAGE_SEARCH_PATH = "pg_catalog, public, authz, extensions";

function helperRow(name: string, overrides: Partial<DefinerRow> = {}): DefinerRow {
  return {
    schema: AUTHZ_SCHEMA,
    name,
    args: "target_workspace_id uuid",
    acl: HEALTHY_HELPER_ACL,
    rettype: "bool",
    prosecdef: true,
    proconfig: ["search_path=public"],
    ...overrides,
  };
}

const allHelpersInAuthz = (): DefinerRow[] => HELPERS.map((name) => helperRow(name));

/**
 * What the catalog query's `effective_execute` column reports for a row whose ACL is its only
 * source of privilege (no role memberships): PUBLIC reaches every role; otherwise each role reaches
 * EXECUTE exactly when it holds a direct grant.
 */
function effectiveFromAcl(acl: string | null | undefined): string[] {
  const direct = guard.parseExecuteGrantees(acl);
  if (direct.has("PUBLIC")) return [...guard.EFFECTIVE_EXECUTE_ROLES];
  return guard.EFFECTIVE_EXECUTE_ROLES.filter((role) => direct.has(role));
}

/**
 * A healthy schema inventory, shaped like the live one (2026-09-26 read-only probe): no schema grants
 * CREATE to PUBLIC/anon/authenticated; public, authz and a few Supabase schemas hold definers.
 */
function cleanSchemaInventory(): SchemaRow[] {
  const rows: Omit<SchemaRow, "inventory_total">[] = [
    { schema: "auth", owner: "supabase_admin", untrusted_create: [], holds_definer: false },
    { schema: "authz", owner: "postgres", untrusted_create: [], holds_definer: true },
    { schema: "extensions", owner: "postgres", untrusted_create: [], holds_definer: false },
    { schema: "graphql_public", owner: "supabase_admin", untrusted_create: [], holds_definer: false },
    { schema: "public", owner: "pg_database_owner", untrusted_create: [], holds_definer: true },
    { schema: "vault", owner: "supabase_admin", untrusted_create: [], holds_definer: true },
  ];
  return rows.map((row) => ({ ...row, inventory_total: rows.length }));
}

/** Stamps `effective_execute` on rows that do not already carry it. */
const withEffectiveExecute = <T extends DefinerRow>(rows: T[]): T[] =>
  rows.map((row) => (row.effective_execute === undefined ? { ...row, effective_execute: effectiveFromAcl(row.acl) } : row));

// G02 atomic memory reconciliation: three owner-only audience predicates (20260912135234).
const OWNER_ONLY_ACL = "{postgres=X/postgres}";
const EMPTY_SEARCH_PATH = '""';
const MEMORY_AUDIENCE_IDENTITIES = [
  "memory_actor_can_mutate_prior(p_actor_id uuid, p_workspace_id uuid, p_resource_id text, p_audience text, p_seat_owner_id uuid, p_max_audience text)",
  "memory_actor_can_read_audience(p_actor_id uuid, p_workspace_id uuid, p_project_id uuid, p_audience text, p_seat_owner_id uuid, p_crew_id uuid, p_audience_project_id uuid, p_max_audience text)",
  "memory_audience_contains(p_workspace_id uuid, p_source_audience text, p_source_seat_owner_id uuid, p_source_crew_id uuid, p_source_project_id uuid, p_source_max_audience text, p_target_audience text, p_target_seat_owner_id uuid, p_target_crew_id uuid, p_target_project_id uuid)",
] as const;

function memoryAudienceRow(identity: string, overrides: Partial<DefinerRow> = {}): DefinerRow {
  return {
    schema: AUTHZ_SCHEMA,
    name: identity.slice(0, identity.indexOf("(")),
    args: identity.slice(identity.indexOf("(") + 1, -1),
    acl: OWNER_ONLY_ACL,
    rettype: "bool",
    prosecdef: true,
    proconfig: [`search_path=${EMPTY_SEARCH_PATH}`],
    ...overrides,
  };
}

const allMemoryAudienceRows = (): DefinerRow[] => MEMORY_AUDIENCE_IDENTITIES.map((identity) => memoryAudienceRow(identity));

function graphPageAuthorizedRow(overrides: Partial<DefinerRow> = {}): DefinerRow {
  return {
    schema: AUTHZ_SCHEMA,
    name: "graph_version_head_page_authorized",
    args: GRAPH_PAGE_AUTHORIZED_IDENTITY.slice(
      GRAPH_PAGE_AUTHORIZED_IDENTITY.indexOf("(") + 1,
      -1
    ),
    acl: HEALTHY_HELPER_ACL,
    rettype: "jsonb",
    prosecdef: true,
    proconfig: [
      `search_path=${GRAPH_PAGE_SEARCH_PATH}`,
      "statement_timeout=1250ms",
    ],
    ...overrides,
  };
}

describe("authz helper exposure: the migration exists and is forward-only", () => {
  it("ships under the exact reserved filename", () => {
    expect(migrationFiles).toContain(AUTHZ_MIGRATION);
    expect(authzMigrationSql).not.toEqual("");
  });

  it("creates the non-exposed authz schema and denies it to PUBLIC", () => {
    expect(authzMigrationSql).toContain(`create schema if not exists ${AUTHZ_SCHEMA}`);
    expect(authzMigrationSql).toContain(`revoke all on schema ${AUTHZ_SCHEMA} from public`);
    // No client role may create objects in the authz schema; only usage is granted.
    expect(authzMigrationSql).not.toMatch(
      new RegExp(`grant\\s+[^;]*\\bcreate\\b[^;]*on schema ${AUTHZ_SCHEMA}`)
    );
  });

  it("grants schema usage to every role that evaluates a policy predicate", () => {
    const usage = authzMigrationSql.match(
      new RegExp(`grant\\s+usage\\s+on\\s+schema\\s+${AUTHZ_SCHEMA}\\s+to\\s+([^;]+);`)
    );
    expect(usage, "authz usage grant").not.toBeNull();
    // Without USAGE the querying role cannot reach the helper at all — the exact failure
    // mode that would make RLS stop constraining reads.
    for (const role of ["authenticated", "service_role"]) {
      expect(usage![1]).toContain(role);
    }
  });

  it("does not edit any already-applied migration to achieve the move", () => {
    const otherMigrationsTouchingAuthz = migrationFiles.filter(
      (name) => name !== AUTHZ_MIGRATION && (migrationSqlByName.get(name) ?? "").includes("set schema authz")
    );
    expect(otherMigrationsTouchingAuthz).toEqual([]);
  });
});

describe("authz helper exposure: every helper leaves the PostgREST-exposed schema", () => {
  it.each(HELPER_SIGNATURES)("moves %s(%s) with an explicit alter function", (name, args) => {
    expect(authzMigrationSql).toContain(
      `alter function public.${name}(${args}) set schema ${AUTHZ_SCHEMA};`
    );
  });

  it.each(HELPERS)("%s finally resides in a schema PostgREST does not expose", (helper) => {
    const finalSchema = resolveFinalSchema(helper);
    expect(finalSchema, `${helper} must exist in the ledger`).not.toBeNull();
    expect(EXPOSED_SCHEMAS.has(finalSchema!)).toBe(false);
    expect(finalSchema).toBe(AUTHZ_SCHEMA);
  });

  it("FAILS BEFORE / PASSES AFTER: without this migration every helper resolves to public", () => {
    // Stop the replay at the C3 boundary. Later forward migrations may legitimately redefine
    // one of these helpers in authz and must not leak backwards into this before-state proof.
    const moveIndex = migrationFiles.indexOf(AUTHZ_MIGRATION);
    const atAndAfterC3 = new Set(migrationFiles.slice(moveIndex));
    const before = HELPERS.map((helper) => resolveFinalSchema(helper, atAndAfterC3));
    expect(before).toEqual(HELPERS.map(() => "public"));
    expect(before.every((schema) => EXPOSED_SCHEMAS.has(schema!))).toBe(true);

    const after = HELPERS.map((helper) => resolveFinalSchema(helper));
    expect(after).toEqual(HELPERS.map(() => AUTHZ_SCHEMA));
    expect(after.some((schema) => EXPOSED_SCHEMAS.has(schema!))).toBe(false);
  });

  it("never re-creates a helper back inside an exposed schema afterwards", () => {
    const moveIndex = migrationFiles.indexOf(AUTHZ_MIGRATION);
    expect(moveIndex).toBeGreaterThanOrEqual(0);
    const offenders: string[] = [];
    for (const file of migrationFiles.slice(moveIndex)) {
      for (const block of parseFunctionBlocks(migrationSqlByName.get(file) ?? "")) {
        if (HELPERS.includes(block.name) && EXPOSED_SCHEMAS.has(block.schema)) {
          offenders.push(`${file}: ${block.schema}.${block.name}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("authz helper exposure: the grant RLS depends on is preserved, not revoked", () => {
  it.each(HELPER_SIGNATURES)(
    "keeps authenticated + service_role execute on %s(%s)",
    (name, args) => {
      expect(authzMigrationSql).toContain(
        `grant execute on function ${AUTHZ_SCHEMA}.${name}(${args}) to authenticated, service_role;`
      );
    }
  );

  it.each(HELPER_SIGNATURES)("revokes only PUBLIC and anon on %s(%s)", (name, args) => {
    expect(authzMigrationSql).toContain(
      `revoke execute on function ${AUTHZ_SCHEMA}.${name}(${args}) from public, anon;`
    );
  });

  it("never revokes execute from authenticated on a helper (the trap)", () => {
    // Revoking would break every SECURITY INVOKER *_with_receipt RPC outright and, on the
    // policy path, is the change whose failure mode is "RLS silently stops constraining".
    const revokes = [
      ...authzMigrationSql.matchAll(/revoke\s+execute\s+on\s+function\s+([a-z0-9_]+)\.([a-z0-9_]+)\s*\([^)]*\)\s+from\s+([^;]+);/g),
    ];
    expect(revokes.length).toBeGreaterThan(0);
    const helperRevokesHittingAuthenticated = revokes
      .filter((m) => HELPERS.includes(m[2]!) && /\bauthenticated\b/.test(m[3]!))
      .map((m) => m[0]);
    expect(helperRevokesHittingAuthenticated).toEqual([]);
  });

  it.each(HELPERS)("preserves SECURITY DEFINER and the pinned search_path on %s", (helper) => {
    const block = parseFunctionBlocks(authzMigrationSql).find(
      (b) => b.name === helper && b.schema === AUTHZ_SCHEMA
    );
    if (!block) {
      // has_workspace_role names no sibling helper, so it is moved without a re-definition
      // and keeps its catalog attributes untouched by `alter function ... set schema`.
      expect(helper).toBe("has_workspace_role");
      return;
    }
    expect(block.header).toMatch(/security definer/);
    expect(block.header).toMatch(/set search_path to '/);
  });
});

describe("authz helper exposure: no stale helper reference survives in a function body", () => {
  it("every helper call in the migration is authz-qualified", () => {
    const offenders: string[] = [];
    for (const block of parseFunctionBlocks(authzMigrationSql)) {
      for (const hit of staleHelperRefs(block.body)) {
        offenders.push(`${block.schema}.${block.name} -> ${hit}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("re-points the five public callers that invoke a helper from their own bodies", () => {
    const rewritten = parseFunctionBlocks(authzMigrationSql)
      .filter((block) => block.schema === "public")
      .map((block) => block.name)
      .sort();
    expect(rewritten).toEqual([
      "change_workspace_member_role_with_receipt",
      "disable_workspace_member_with_receipt",
      "insert_owner_api_key_receipt",
      "invite_workspace_member_with_receipt",
      "list_encryption_key_metadata",
    ]);
    for (const block of parseFunctionBlocks(authzMigrationSql).filter((b) => b.schema === "public")) {
      expect(block.body, `${block.name} must call the helper through authz`).toMatch(
        /authz\.can_(admin|write)_workspace\(/
      );
    }
  });

  it("the detector actually catches an unqualified helper reference left behind", () => {
    // Guard against a vacuously-green detector: inject each defect shape and require a hit.
    expect(staleHelperRefs("  select can_admin_workspace(target_workspace_id)\n")).toEqual([
      "can_admin_workspace",
    ]);
    expect(staleHelperRefs("  select public.can_read_resource(a, b, c, d, e)\n")).toEqual([
      "public.can_read_resource",
    ]);
    // ...and does not fire on the correct form, or on a longer name that merely shares a prefix.
    expect(staleHelperRefs("  select authz.can_admin_workspace(target_workspace_id)\n")).toEqual([]);
    expect(staleHelperRefs("  select authz.can_read_resource_version(a, b, c, d)\n")).toEqual([]);
    expect(staleHelperRefs("  select public.share_permission_covers(p, 'write')\n")).toEqual([]);
  });

  it("leaves non-helper cross-schema calls alone", () => {
    // share_permission_covers is not an RLS helper and stays in public; rewriting it would
    // have broken can_read_resource / can_mutate_resource.
    expect(authzMigrationSql).toContain("public.share_permission_covers(");
    expect(authzMigrationSql).not.toContain("authz.share_permission_covers(");
  });

  it("carries a fail-closed assertion so a partial move aborts the migration", () => {
    expect(authzMigrationSql).toMatch(/raise exception 'authz helper is still reachable/);
    expect(authzMigrationSql).toMatch(/raise exception 'authz helper lost definer/);
    expect(authzMigrationSql).toContain("has_function_privilege('authenticated'");
  });
});

describe("check-definer-acl guard: exposure boundary classification", () => {
  it("declares the same eight helpers the migration moves", () => {
    expect([...guard.RLS_HELPERS].sort()).toEqual([...HELPERS].sort());
    expect(guard.AUTHZ_SCHEMA).toBe(AUTHZ_SCHEMA);
    expect(guard.AUTHZ_MIGRATION).toBe(AUTHZ_MIGRATION);
    expect([...guard.EXPOSED_SCHEMAS].sort()).toEqual([...EXPOSED_SCHEMAS].sort());
  });

  it("queries both the exposed schemas and the authz schema", () => {
    expect(guard.DEFINER_ACL_SQL).toContain("'public', 'graphql_public'");
    expect(guard.DEFINER_ACL_SQL).toContain("n.nspname = 'authz'");
    expect(guard.DEFINER_ACL_SQL).toMatch(/p\.proconfig\s+as\s+proconfig/);
    expect(guard.DEFINER_ACL_SQL).not.toContain("has_search_path");
    expect(guard.DEFINER_ACL_SQL).not.toContain("p.proconfig is not null");
  });

  it("passes clean once all eight helpers sit in authz with the grant intact", () => {
    const verdict = guard.classifyDefinerAcl(allHelpersInAuthz());
    expect(verdict.violations).toEqual([]);
    expect(verdict.helperCount).toBe(8);
    expect(verdict.pendingMigration).toBeNull();
  });

  it("FAILS BEFORE / PASSES AFTER: an exposed helper is a violation once the boundary is live", () => {
    const beforeMove: DefinerRow[] = HELPERS.map((name) => helperRow(name, { schema: "public" }));
    const pending = guard.classifyDefinerAcl(beforeMove);
    // Pre-migration the guard must not false-red every other lane's `pnpm db:push`, but it
    // must never be silent about it either.
    expect(pending.violations).toEqual([]);
    expect(pending.pendingMigration).toBe(AUTHZ_MIGRATION);

    // A single helper left behind after the move is a hard violation, not a pending note.
    const halfMoved: DefinerRow[] = [
      ...HELPERS.slice(1).map((name) => helperRow(name)),
      helperRow(HELPERS[0]!, { schema: "public" }),
    ];
    const drift = guard.classifyDefinerAcl(halfMoved);
    expect(drift.pendingMigration).toBeNull();
    // Two independent facts, both true and both worth reporting: it is still exposed, and
    // it is absent from the schema its siblings now live in.
    expect(drift.violations.map((v) => v.object).sort()).toEqual([
      `authz.${HELPERS[0]}`,
      `public.${HELPERS[0]}(target_workspace_id uuid)`,
    ]);
    expect(drift.violations.find((v) => v.object.startsWith("public."))!.reason).toContain(
      "/rest/v1/rpc/"
    );
  });

  it.each(["PUBLIC", "anon"])(
    "still flags a pre-move helper widened to %s, without failing the transitional state",
    (grantee) => {
      const acl =
        grantee === "PUBLIC"
          ? "{=X/postgres,postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}"
          : "{postgres=X/postgres,anon=X/postgres,authenticated=X/postgres,service_role=X/postgres}";
      const rows: DefinerRow[] = HELPERS.map((name, i) =>
        helperRow(name, { schema: "public", ...(i === 0 ? { acl } : {}) })
      );
      const verdict = guard.classifyDefinerAcl(rows);
      expect(verdict.pendingMigration).toBe(AUTHZ_MIGRATION);
      // The authenticated grant is expected pre-move; PUBLIC/anon never is.
      expect(verdict.violations.map((v) => v.reason)).toEqual([`grants EXECUTE to ${grantee}`]);
    }
  );

  it("flags a helper that lost the authenticated grant (the revoke trap)", () => {
    const rows = allHelpersInAuthz();
    rows[2] = helperRow(HELPERS[2]!, { acl: "{postgres=X/postgres,service_role=X/postgres}" });
    const verdict = guard.classifyDefinerAcl(rows);
    expect(verdict.violations).toHaveLength(1);
    expect(verdict.violations[0]!.reason).toContain("authenticated");
    expect(verdict.violations[0]!.reason).toContain("RLS predicates depend on");
  });

  it.each([
    ["PUBLIC", "{=X/postgres,postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}"],
    ["anon", "{postgres=X/postgres,anon=X/postgres,authenticated=X/postgres,service_role=X/postgres}"],
  ])("flags an authz helper widened to %s", (grantee, acl) => {
    const rows = allHelpersInAuthz();
    rows[0] = helperRow(HELPERS[0]!, { acl });
    const verdict = guard.classifyDefinerAcl(rows);
    expect(verdict.violations.map((v) => v.reason)).toEqual([`grants EXECUTE to ${grantee}`]);
  });

  it.each([
    ["prosecdef", { prosecdef: false }, "is no longer SECURITY DEFINER"],
    ["null config", { proconfig: null }, "lost its pinned search_path"],
    ["empty config", { proconfig: [] }, "lost its pinned search_path"],
    ["unrelated config", { proconfig: ["work_mem=4MB"] }, "lost its pinned search_path"],
  ])("flags an authz helper that lost %s", (_label, override, reason) => {
    const rows = allHelpersInAuthz();
    rows[1] = helperRow(HELPERS[1]!, override as Partial<DefinerRow>);
    const verdict = guard.classifyDefinerAcl(rows);
    expect(verdict.violations.map((v) => v.reason)).toEqual([reason]);
  });

  it("preserves the original helpers' presence-only search_path semantics", () => {
    const rows = allHelpersInAuthz();
    rows[1] = helperRow(HELPERS[1]!, {
      proconfig: ["search_path=pg_catalog, public", "work_mem=4MB"],
    });
    expect(guard.classifyDefinerAcl(rows).violations).toEqual([]);
  });

  it("flags a helper that vanished from authz while its siblings moved", () => {
    const rows = allHelpersInAuthz().slice(1);
    const verdict = guard.classifyDefinerAcl(rows);
    expect(verdict.violations.map((v) => v.object)).toEqual([`authz.${HELPERS[0]}`]);
    expect(verdict.violations[0]!.reason).toContain("missing from authz");
  });

  it("keeps the authz schema single-purpose", () => {
    const rows = [
      ...allHelpersInAuthz(),
      helperRow("provision_workspace_starter_content", { args: "", acl: "{postgres=X/postgres,service_role=X/postgres}" }),
    ];
    const verdict = guard.classifyDefinerAcl(rows);
    expect(verdict.violations).toHaveLength(1);
    expect(verdict.violations[0]!.object).toBe("authz.provision_workspace_starter_content()");
    expect(verdict.violations[0]!.reason).toContain("reserved for the RLS authorization helpers");
  });

  it("allows the exact independently self-authorizing graph page helper contract", () => {
    expect([...guard.RLS_HELPERS]).toHaveLength(8);
    expect([...guard.INTERNAL_AUTHZ_DEFINERS.keys()]).toEqual([
      GRAPH_PAGE_AUTHORIZED_IDENTITY,
      ...MEMORY_AUDIENCE_IDENTITIES,
    ]);
    expect(guard.INTERNAL_AUTHZ_DEFINERS.get(GRAPH_PAGE_AUTHORIZED_IDENTITY)).toEqual({
      returnType: "jsonb",
      requiredExecuteRoles: ["authenticated", "service_role"],
      searchPath: GRAPH_PAGE_SEARCH_PATH,
    });

    const verdict = guard.classifyDefinerAcl([
      ...allHelpersInAuthz(),
      graphPageAuthorizedRow(),
    ]);
    expect(verdict.violations).toEqual([]);
    expect(verdict.helperCount).toBe(8);
  });

  it.each([
    ["wrong signature", { args: "p_workspace_id uuid, p_project_id uuid" }, "does not belong here"],
    ["non-definer", { prosecdef: false }, "is no longer SECURITY DEFINER"],
    ["PUBLIC execute", { acl: "{=X/postgres,postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}" }, "grants EXECUTE to PUBLIC"],
    ["anon execute", { acl: "{postgres=X/postgres,anon=X/postgres,authenticated=X/postgres,service_role=X/postgres}" }, "grants EXECUTE to anon"],
    ["missing authenticated", { acl: "{postgres=X/postgres,service_role=X/postgres}" }, "lost the reviewed EXECUTE grant to authenticated"],
    ["missing service role", { acl: "{postgres=X/postgres,authenticated=X/postgres}" }, "lost the reviewed EXECUTE grant to service_role"],
    ["missing config", { proconfig: null }, "lost its pinned search_path"],
    ["empty config", { proconfig: [] }, "lost its pinned search_path"],
    ["wrong search path", { proconfig: ["search_path=public"] }, `requires search_path=${GRAPH_PAGE_SEARCH_PATH}`],
    ["only unrelated config", { proconfig: ["work_mem=4MB"] }, "lost its pinned search_path"],
    ["unknown config shape", { proconfig: true }, "lost its pinned search_path"],
    ["unknown config entry", { proconfig: [`search_path=${GRAPH_PAGE_SEARCH_PATH}`, 42] }, "lost its pinned search_path"],
    ["duplicate search path", { proconfig: [`search_path=${GRAPH_PAGE_SEARCH_PATH}`, `search_path=${GRAPH_PAGE_SEARCH_PATH}`] }, "lost its pinned search_path"],
    ["wrong return type", { rettype: "record" }, "returns record instead of reviewed jsonb"],
  ] as const)("rejects graph page helper drift: %s", (_label, override, reason) => {
    const verdict = guard.classifyDefinerAcl([
      ...allHelpersInAuthz(),
      graphPageAuthorizedRow(override),
    ]);
    expect(verdict.violations).toHaveLength(1);
    expect(verdict.violations[0]!.reason).toContain(reason);
  });

  it("still rejects an arbitrary authz function beside the exact graph helper", () => {
    const verdict = guard.classifyDefinerAcl([
      ...allHelpersInAuthz(),
      graphPageAuthorizedRow(),
      helperRow("arbitrary_authorizer", { rettype: "jsonb" }),
    ]);
    expect(verdict.violations.map((violation) => violation.object)).toEqual([
      "authz.arbitrary_authorizer(target_workspace_id uuid)",
    ]);
  });

  it.each(MEMORY_AUDIENCE_IDENTITIES)("pins the owner-only contract of %s", (identity) => {
    expect(guard.INTERNAL_AUTHZ_DEFINERS.get(identity)).toEqual({
      returnType: "bool",
      requiredExecuteRoles: [],
      searchPath: EMPTY_SEARCH_PATH,
      ownerOnly: true,
    });
  });

  it("accepts the three owner-only memory audience helpers exactly as the migration leaves them", () => {
    const verdict = guard.classifyDefinerAcl([
      ...allHelpersInAuthz(),
      graphPageAuthorizedRow(),
      ...allMemoryAudienceRows(),
    ]);
    expect(verdict.violations).toEqual([]);
    expect(verdict.helperCount).toBe(8);
  });

  it.each([
    ["service_role execute", { acl: "{postgres=X/postgres,service_role=X/postgres}" }, "grants EXECUTE to service_role; the reviewed contract is owner-only"],
    ["authenticated execute", { acl: "{postgres=X/postgres,authenticated=X/postgres}" }, "grants EXECUTE to authenticated; the reviewed contract is owner-only"],
    ["an unknown role", { acl: "{postgres=X/postgres,reporting=X/postgres}" }, "grants EXECUTE to reporting; the reviewed contract is owner-only"],
    ["anon execute", { acl: "{postgres=X/postgres,anon=X/postgres}" }, "grants EXECUTE to anon"],
    ["default acl (PUBLIC execute)", { acl: null as unknown as string }, "grants EXECUTE to PUBLIC"],
    ["same name, different signature", { args: "p_actor_id uuid" }, "does not belong here"],
    ["non-definer", { prosecdef: false }, "is no longer SECURITY DEFINER"],
    ["widened search path", { proconfig: ["search_path=public"] }, `requires search_path=${EMPTY_SEARCH_PATH}`],
    ["missing config", { proconfig: null }, "lost its pinned search_path"],
    ["wrong return type", { rettype: "jsonb" }, "returns jsonb instead of reviewed bool"],
  ] as const)("rejects memory audience helper drift: %s", (_label, override, reason) => {
    for (const identity of MEMORY_AUDIENCE_IDENTITIES) {
      const verdict = guard.classifyDefinerAcl([
        ...allHelpersInAuthz(),
        memoryAudienceRow(identity, override as Partial<DefinerRow>),
      ]);
      expect(verdict.violations, identity).toHaveLength(1);
      expect(verdict.violations[0]!.reason).toContain(reason);
    }
  });

  it("does not report PUBLIC or anon twice under the owner-only rule", () => {
    const verdict = guard.classifyDefinerAcl([
      ...allHelpersInAuthz(),
      memoryAudienceRow(MEMORY_AUDIENCE_IDENTITIES[0], { acl: "{=X/postgres,postgres=X/postgres,anon=X/postgres}" }),
    ]);
    expect(verdict.violations.map((violation) => violation.reason)).toEqual([
      "grants EXECUTE to PUBLIC",
      "grants EXECUTE to anon",
    ]);
  });

  it("keeps the owner-only rule off the graph helper, whose reviewed grants are authenticated + service_role", () => {
    const verdict = guard.classifyDefinerAcl([...allHelpersInAuthz(), graphPageAuthorizedRow()]);
    expect(verdict.violations).toEqual([]);
  });

  it("rejects the reviewed graph helper copied into an exposed schema", () => {
    const verdict = guard.classifyDefinerAcl([
      ...allHelpersInAuthz(),
      graphPageAuthorizedRow({ schema: "public" }),
    ]);
    expect(verdict.violations.map((violation) => violation.reason)).toEqual([
      "grants EXECUTE to authenticated",
    ]);
  });
});

describe("check-definer-acl guard: rls_auto_enable fail-closed body", () => {
  const row = (prosrc: string): DefinerRow => ({
    schema: "public",
    name: "rls_auto_enable",
    args: "",
    acl: "{postgres=X/postgres}",
    rettype: "event_trigger",
    prosecdef: true,
    proconfig: ["search_path=pg_catalog"],
    prosrc,
  });

  it("accepts the body parsed from the real fail-closed migration", () => {
    expect(rlsAutoEnableBody).toBeTypeOf("string");
    expect(guard.classifyRlsAutoEnableBody([row(rlsAutoEnableBody!)])).toEqual([]);
    expect(guard.DEFINER_ACL_SQL).toMatch(/p\.prosrc\s+as\s+prosrc/);
  });

  it("rejects the fail-open Supabase template body without a bare rethrow", () => {
    const failOpenBody = rlsAutoEnableBody!.replace(/\n\s*raise;\s*\n/u, "\n");
    expect(failOpenBody).not.toMatch(/\braise\s*;/iu);
    expect(guard.classifyRlsAutoEnableBody([row(failOpenBody)])).toEqual([
      {
        object: "public.rls_auto_enable()",
        reason: "body lacks bare `raise;`; RLS enable failures would be fail-open",
      },
    ]);
  });

  it("rejects a body whose only bare rethrow is commented out", () => {
    const commentedBody = rlsAutoEnableBody!.replace(/\n(\s*)raise;\s*\n/u, "\n$1-- raise;\n");
    expect(commentedBody).toMatch(/--\s*raise;/u);
    expect(guard.classifyRlsAutoEnableBody([row(commentedBody)])).toEqual([
      {
        object: "public.rls_auto_enable()",
        reason: "body lacks bare `raise;`; RLS enable failures would be fail-open",
      },
    ]);
  });

  it("rejects a missing public.rls_auto_enable function", () => {
    expect(guard.classifyRlsAutoEnableBody([])).toEqual([
      {
        object: "public.rls_auto_enable()",
        reason: "function is missing from the live catalog",
      },
    ]);
  });
});

describe("check-definer-acl guard: rls_auto_enable rethrow must be code, and the verdict fails closed", () => {
  const row = (prosrc: unknown): DefinerRow => ({
    schema: "public",
    name: "rls_auto_enable",
    args: "",
    acl: "{postgres=X/postgres}",
    rettype: "event_trigger",
    prosecdef: true,
    proconfig: ["search_path=pg_catalog"],
    prosrc: prosrc as string,
  });
  const FAIL_OPEN = [{
    object: "public.rls_auto_enable()",
    reason: "body lacks bare `raise;`; RLS enable failures would be fail-open",
  }];
  const withoutRethrow = (replacement: string): string => {
    // A replacer function, so `$$` and `$'` in the replacement stay literal.
    const body = rlsAutoEnableBody!.replace(/\n(\s*)raise;\s*\n/u, (_match, indent: string) => `\n${indent}${replacement}\n`);
    expect(body).not.toBe(rlsAutoEnableBody);
    return body;
  };

  it.each([
    ["inside a string literal", "raise log 'would raise; here';"],
    ["inside a string literal with a doubled quote", "raise log 'it''s raise; time';"],
    ["inside an escape string", "raise log E'it\\'s raise; time';"],
    ["inside an anonymous dollar-quoted string", "perform $$ raise; $$;"],
    ["inside a tagged dollar-quoted string", "perform $q$ raise; $q$;"],
    ["inside a nested block comment", "/* outer /* inner */ raise; */"],
    ["inside a line comment that also holds an apostrophe", "-- don't raise;"],
    ["after an unterminated string", "perform 'never closed; raise;"],
    ["after an unterminated block comment", "/* never closed raise;"],
    ["with a level, which is a new message and not a rethrow", "raise warning 'failed';"],
  ])("rejects a body whose only `raise;` is %s", (_label, replacement) => {
    expect(guard.classifyRlsAutoEnableBody([row(withoutRethrow(replacement))])).toEqual(FAIL_OPEN);
  });

  it.each([
    ["an apostrophe in a comment before the rethrow", "-- don't drop this\n          raise;"],
    ["a string holding comment markers before the rethrow", "raise log 'a -- b /* c';\n          raise;"],
    ["upper case with spacing", "RAISE  ;"],
    ["a rethrow on the same line as a closed string", "raise log 'x'; raise;"],
  ])("accepts a real rethrow with %s", (_label, replacement) => {
    expect(guard.classifyRlsAutoEnableBody([row(withoutRethrow(replacement))])).toEqual([]);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a non-string", 42],
    ["empty", ""],
  ])("rejects a row whose prosrc is %s", (_label, prosrc) => {
    expect(guard.classifyRlsAutoEnableBody([row(prosrc)])).toEqual(FAIL_OPEN);
  });

  it("rejects an overloaded pair instead of trusting whichever row comes first", () => {
    expect(guard.classifyRlsAutoEnableBody([row(rlsAutoEnableBody!), row("begin null; end;")])).toEqual([
      { object: "public.rls_auto_enable()", reason: "expected one function, found 2" },
    ]);
  });

  it.each([
    ["a non-array inventory", null],
    ["a same-named function in another schema", [{ ...row(rlsAutoEnableBody!), schema: "authz" }]],
    ["a same-named function that takes arguments", [{ ...row(rlsAutoEnableBody!), args: "p_table regclass" }]],
  ])("treats %s as the function being missing", (_label, rows) => {
    expect(guard.classifyRlsAutoEnableBody(rows)).toEqual([
      { object: "public.rls_auto_enable()", reason: "function is missing from the live catalog" },
    ]);
  });

  it("keeps code and drops only text when stripping", () => {
    expect(guard.stripSqlCommentsAndLiterals("a 'b' c -- d\ne /* f */ g $t$ h $t$ i").replace(/\s+/gu, " ")).toBe(
      "a c e g i"
    );
    // `$1` is a parameter, not a dollar-quote opener, and must not swallow what follows.
    expect(guard.stripSqlCommentsAndLiterals("select $1; raise;")).toBe("select $1; raise;");
  });

  it("wires the verdict into the live run before the guard decides it is clean", () => {
    const source = readFileSync(guardModulePath, "utf8");
    const push = source.indexOf("violations.push(...classifyRlsAutoEnableBody(rows));");
    const verdict = source.indexOf("if (violations.length === 0)");
    expect(push).toBeGreaterThan(0);
    expect(verdict).toBeGreaterThan(push);
  });
});

describe("check-definer-acl guard: pre-existing public-schema rules still hold", () => {
  const publicRow = (overrides: Partial<DefinerRow>): DefinerRow => ({
    schema: "public",
    name: "provision_workspace_starter_content",
    args: "target_workspace_id uuid",
    acl: "{postgres=X/postgres,service_role=X/postgres}",
    rettype: "void",
    prosecdef: true,
    proconfig: ["search_path=public"],
    ...overrides,
  });

  it("flags an unlisted definer granted to authenticated", () => {
    const verdict = guard.classifyDefinerAcl([
      ...allHelpersInAuthz(),
      publicRow({ acl: "{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}" }),
    ]);
    expect(verdict.violations.map((v) => v.reason)).toEqual(["grants EXECUTE to authenticated"]);
  });

  it("flags a NULL proacl as the Postgres default PUBLIC grant", () => {
    expect([...guard.parseExecuteGrantees("NULL")]).toEqual(["PUBLIC"]);
    expect([...guard.parseExecuteGrantees(null)]).toEqual(["PUBLIC"]);
    const verdict = guard.classifyDefinerAcl([...allHelpersInAuthz(), publicRow({ acl: "NULL" })]);
    expect(verdict.violations.map((v) => v.reason)).toEqual(["grants EXECUTE to PUBLIC (default acl)"]);
  });

  it("ignores non-EXECUTE acl entries", () => {
    expect([...guard.parseExecuteGrantees("{postgres=arwdDxt/postgres}")]).toEqual([]);
    expect([...guard.parseExecuteGrantees("{postgres=X/postgres,anon=X/postgres}").values()].sort()).toEqual([
      "anon",
      "postgres",
    ]);
  });

  it("allows an explicitly allowlisted authenticated RPC only for its reviewed overload", () => {
    const allowed = publicRow({
      name: "preview_agent_enrollment",
      args: "p_claim_code_hash text",
      rettype: "record",
      acl: "{postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}",
    });
    expect(guard.classifyDefinerAcl([...allHelpersInAuthz(), allowed]).violations).toEqual([]);

    const rogueOverload = { ...allowed, args: "p_claim_code_hash text, p_workspace_id uuid" };
    const verdict = guard.classifyDefinerAcl([...allHelpersInAuthz(), rogueOverload]);
    expect(verdict.violations.map((v) => v.reason)).toEqual(["grants EXECUTE to authenticated"]);
  });

  it("skips trigger and event_trigger functions, which PostgREST cannot reach", () => {
    const rows = [
      ...allHelpersInAuthz(),
      publicRow({ name: "assert_checkpoint_chain", args: "", rettype: "trigger", acl: "NULL" }),
      publicRow({ name: "rls_auto_enable", args: "", rettype: "event_trigger", acl: "NULL" }),
    ];
    const verdict = guard.classifyDefinerAcl(rows);
    expect(verdict.violations).toEqual([]);
    // ...and they are excluded from the rpc-reachable definer tally.
    expect(verdict.definerCount).toBe(0);
  });

  it("counts only rpc-reachable definers in exposed schemas", () => {
    const rows = [
      ...allHelpersInAuthz(),
      publicRow({}),
      publicRow({ name: "context_bundle_tile_summary", args: "p_workspace_id uuid, p_project_id uuid" }),
      publicRow({ name: "assert_checkpoint_chain", args: "", rettype: "trigger" }),
    ];
    expect(guard.classifyDefinerAcl(rows).definerCount).toBe(2);
  });
});

describe("check-definer-acl guard: parseExecuteGrants", () => {
  it.each([
    ["owner only", "{postgres=X/postgres}", [{ grantee: "postgres", grantor: "postgres" }]],
    ["owner plus a role", "{postgres=X/postgres,service_role=X/postgres}", [
      { grantee: "postgres", grantor: "postgres" },
      { grantee: "service_role", grantor: "postgres" },
    ]],
    ["PUBLIC entry", "{=X/postgres}", [{ grantee: "PUBLIC", grantor: "postgres" }]],
    ["non-EXECUTE privilege is ignored", "{postgres=r/postgres}", []],
    ["empty acl", "{}", []],
  ] as const)("parses %s", (_label, acl, expected) => {
    expect(guard.parseExecuteGrants(acl)).toEqual(expected);
  });

  it.each([null, undefined, "NULL"] as const)("treats a %s acl as the PUBLIC default with no grantor", (acl) => {
    expect(guard.parseExecuteGrants(acl)).toEqual([{ grantee: "PUBLIC", grantor: null }]);
  });
});

// C10 (DEC0924-B2-SEC-DB-2-FU): `proacl` names only DIRECT grantees. A definer granted to an
// intermediate role that anon/authenticated is a member of reads clean there, so the catalog query
// also reports each role's effective EXECUTE (has_function_privilege across pg_has_role MEMBER).
describe("check-definer-acl guard: inherited EXECUTE (C10)", () => {
  const INHERITED = (role: string) => `${role} can EXECUTE through an inherited role membership or ownership, without a direct grant`;
  // A service-role-only definer whose ACL is clean: every leak in this block arrives by inheritance.
  const serviceOnly = (overrides: Partial<DefinerRow> = {}): DefinerRow => ({
    schema: "public",
    name: "provision_workspace_starter_content",
    args: "target_workspace_id uuid",
    acl: "{postgres=X/postgres,service_role=X/postgres,reporting=X/postgres}",
    rettype: "void",
    prosecdef: true,
    proconfig: ["search_path=public"],
    ...overrides,
  });
  const reasons = (rows: DefinerRow[]) =>
    guard.classifyDefinerAcl([...withEffectiveExecute(allHelpersInAuthz()), ...rows]).violations.map((v) => v.reason);

  it("reports the four roles it asks the catalog about", () => {
    expect(guard.EFFECTIVE_EXECUTE_ROLES).toEqual(["PUBLIC", "anon", "authenticated", "service_role"]);
  });

  it("passes a clean inventory whose effective EXECUTE matches its direct grants", () => {
    expect(reasons([serviceOnly({ effective_execute: ["service_role"] })])).toEqual([]);
  });

  it.each([
    ["anon", ["anon", "service_role"], [INHERITED("anon")]],
    ["authenticated", ["authenticated", "service_role"], [INHERITED("authenticated")]],
    ["anon and authenticated", ["anon", "authenticated", "service_role"], [INHERITED("anon"), INHERITED("authenticated")]],
  ] as const)("flags an unlisted definer that %s reach through a role membership", (_label, effective, expected) => {
    expect(reasons([serviceOnly({ effective_execute: [...effective] })])).toEqual(expected);
  });

  it("names the function and carries its direct ACL on an inherited violation", () => {
    const verdict = guard.classifyDefinerAcl([serviceOnly({ effective_execute: ["anon", "service_role"] })]);
    expect(verdict.violations).toEqual([
      {
        object: "public.provision_workspace_starter_content(target_workspace_id uuid)",
        reason: INHERITED("anon"),
        acl: "{postgres=X/postgres,service_role=X/postgres,reporting=X/postgres}",
      },
    ]);
  });

  it("reports a direct PUBLIC EXECUTE once, as PUBLIC, not again per inheriting role", () => {
    const row = serviceOnly({ acl: "{=X/postgres,postgres=X/postgres,service_role=X/postgres}" });
    expect(reasons([{ ...row, effective_execute: effectiveFromAcl(row.acl) }])).toEqual(["grants EXECUTE to PUBLIC"]);
    // The default (NULL) ACL is PUBLIC too, and reads that way.
    expect(reasons([serviceOnly({ acl: "NULL", effective_execute: effectiveFromAcl("NULL") })])).toEqual([
      "grants EXECUTE to PUBLIC (default acl)",
    ]);
  });

  it("does not repeat a role that also holds a direct grant", () => {
    const row = serviceOnly({ acl: "{postgres=X/postgres,anon=X/postgres}", effective_execute: ["anon"] });
    expect(reasons([row])).toEqual(["grants EXECUTE to anon"]);
  });

  it("allows inherited authenticated EXECUTE on a reviewed authenticated RPC, never inherited anon", () => {
    const rpc = serviceOnly({
      name: "preview_agent_enrollment",
      args: "p_claim_code_hash text",
      rettype: "record",
      acl: "{postgres=X/postgres,service_role=X/postgres}",
    });
    expect(reasons([{ ...rpc, effective_execute: ["authenticated", "service_role"] }])).toEqual([]);
    expect(reasons([{ ...rpc, effective_execute: ["anon", "authenticated", "service_role"] }])).toEqual([INHERITED("anon")]);
    // The allowance is per reviewed overload: a same-name overload inherits nothing.
    expect(
      reasons([{ ...rpc, args: "p_claim_code_hash text, p_workspace_id uuid", effective_execute: ["authenticated"] }])
    ).toEqual([INHERITED("authenticated")]);
  });

  it("flags inherited anon on an authz RLS helper but keeps its required authenticated grant legal", () => {
    const helper = helperRow(HELPERS[0]!, { effective_execute: ["anon", "authenticated", "service_role"] });
    const verdict = guard.classifyDefinerAcl([...withEffectiveExecute(allHelpersInAuthz().slice(1)), helper]);
    expect(verdict.violations.map((v) => [v.object, v.reason])).toEqual([
      [`authz.${HELPERS[0]}(target_workspace_id uuid)`, INHERITED("anon")],
    ]);
  });

  it("flags inherited anon on an RLS helper still in an exposed schema before the move", () => {
    const pending = HELPERS.map((name, index) =>
      helperRow(name, {
        schema: "public",
        effective_execute: index === 0 ? ["anon", "authenticated", "service_role"] : ["authenticated", "service_role"],
      })
    );
    const verdict = guard.classifyDefinerAcl(pending);
    expect(verdict.pendingMigration).toBe(AUTHZ_MIGRATION);
    expect(verdict.violations.map((v) => v.reason)).toEqual([INHERITED("anon")]);
  });

  it.each(["authenticated", "service_role", "anon"] as const)(
    "flags %s reaching an owner-only memory helper through a role membership",
    (role) => {
      const verdict = guard.classifyDefinerAcl([
        ...withEffectiveExecute(allHelpersInAuthz()),
        memoryAudienceRow(MEMORY_AUDIENCE_IDENTITIES[0], { effective_execute: [role] }),
      ]);
      expect(verdict.violations.map((v) => v.reason)).toEqual([INHERITED(role)]);
    }
  );

  it("does not flag the graph helper's reviewed authenticated/service_role reach", () => {
    expect(reasons([graphPageAuthorizedRow({ effective_execute: ["authenticated", "service_role"] })])).toEqual([]);
  });

  it("skips trigger functions even when an untrusted role inherits EXECUTE", () => {
    expect(reasons([serviceOnly({ rettype: "trigger", effective_execute: ["anon", "authenticated"] })])).toEqual([]);
  });

  it("leaves a row without effective evidence to the direct-ACL verdict (the inventory check refuses it)", () => {
    expect(reasons([serviceOnly({ acl: "{postgres=X/postgres,service_role=X/postgres}" })])).toEqual([]);
  });

  it("asks the server, per role and through role membership, in the catalog query", () => {
    expect(guard.DEFINER_ACL_SQL).toMatch(/has_function_privilege\('public'::name, p\.oid, 'EXECUTE'\)/);
    expect(guard.DEFINER_ACL_SQL).toMatch(/pg_has_role\(r\.oid, g\.oid, 'MEMBER'\)/);
    expect(guard.DEFINER_ACL_SQL).toMatch(/has_function_privilege\(g\.oid, p\.oid, 'EXECUTE'\)/);
    expect(guard.DEFINER_ACL_SQL).toContain("('anon'), ('authenticated'), ('service_role')");
    expect(guard.DEFINER_ACL_SQL).toMatch(/as effective_execute/);
  });
});

// C10 schema CREATE: a role that can CREATE in a schema can plant an object that shadows a name a
// function resolves through it. No untrusted role has a reason to CREATE anywhere in this database.
describe("check-definer-acl guard: schema CREATE (C10)", () => {
  const withCreate = (schema: string, roles: string[]): SchemaRow[] =>
    cleanSchemaInventory().map((row) => (row.schema === schema ? { ...row, untrusted_create: roles } : row));

  it("names the untrusted roles and the schemas it requires", () => {
    expect(guard.UNTRUSTED_CREATE_ROLES).toEqual(["PUBLIC", "anon", "authenticated"]);
    expect([...guard.REQUIRED_SCHEMAS].sort()).toEqual(["authz", "graphql_public", "public"]);
  });

  it("passes a clean schema inventory", () => {
    const rows = cleanSchemaInventory();
    expect(guard.schemaInventoryProblems(rows)).toEqual([]);
    expect(guard.classifySchemaCreate(rows)).toEqual([]);
  });

  it.each([
    ["PUBLIC", ["PUBLIC", "anon", "authenticated"], "PUBLIC, anon, authenticated"],
    ["anon", ["anon"], "anon"],
    ["authenticated", ["authenticated"], "authenticated"],
  ] as const)("flags CREATE on public for %s", (_label, roles, named) => {
    expect(guard.classifySchemaCreate(withCreate("public", [...roles]))).toEqual([
      {
        object: "schema public",
        reason: `grants CREATE to ${named}; it holds SECURITY DEFINER functions, so an untrusted role can plant an object that shadows a name resolved through it`,
      },
    ]);
  });

  it("flags CREATE on the authz schema", () => {
    expect(guard.classifySchemaCreate(withCreate("authz", ["authenticated"])).map((v) => v.object)).toEqual(["schema authz"]);
  });

  // `extensions` is where this project's functions resolve unqualified names
  // (`search_path = public, extensions`), so CREATE there stays drift whoever owns the schema.
  it.each(["postgres", "supabase_admin"])("flags CREATE on extensions, which holds no definer, when %s owns it", (owner) => {
    const rows = withCreate("extensions", ["anon"]).map((row) => (row.schema === "extensions" ? { ...row, owner } : row));
    const [violation] = guard.classifySchemaCreate(rows);
    expect(violation!.object).toBe("schema extensions");
    expect(violation!.reason).toBe(
      "grants CREATE to anon, so an untrusted role can plant an object that shadows a name resolved through it"
    );
    expect(guard.platformSchemaCreateNotes(rows)).toEqual([]);
  });

  // One row carrying the grant, appended to a clean inventory: the schema under test is always
  // present, so a pass cannot come from the fixture simply not containing it.
  const granted = (schema: string, owner: string, roles: string[] = ["authenticated"]): SchemaRow[] => [
    ...cleanSchemaInventory().filter((row) => row.schema !== schema),
    { schema, owner, untrusted_create: roles, holds_definer: false },
  ];

  it("pins the platform-owned schema list and its owner exactly", () => {
    expect([...guard.SUPABASE_OWNED_SCHEMAS].sort()).toEqual(["auth", "graphql", "realtime", "storage", "supabase_functions", "vault"]);
    expect(guard.SUPABASE_PLATFORM_OWNER).toBe("supabase_admin");
  });

  it.each(["auth", "graphql", "realtime", "storage", "supabase_functions", "vault"])(
    "does not fail on a platform-made CREATE grant in %s, and says so instead of staying silent",
    (schema) => {
      const rows = granted(schema, "supabase_admin", ["PUBLIC", "anon", "authenticated"]);
      expect(guard.schemaInventoryProblems(rows.map((row) => ({ ...row, inventory_total: rows.length })))).toEqual([]);
      expect(guard.classifySchemaCreate(rows)).toEqual([]);
      expect(guard.platformSchemaCreateNotes(rows)).toEqual([
        `schema ${schema} (owned by supabase_admin) grants CREATE to PUBLIC, anon, authenticated: a platform-managed grant, not enforced by this guard`,
      ]);
    }
  );

  it.each([
    ["the project's migration role", "postgres"],
    ["a different platform role", "supabase_auth_admin"],
    ["an untrusted role", "authenticated"],
    ["a role that only starts like the platform owner", "supabase_admin_2"],
    ["a differently cased owner", "Supabase_Admin"],
    ["an empty owner", ""],
  ])("still flags a listed schema owned by %s", (_label, owner) => {
    for (const schema of guard.SUPABASE_OWNED_SCHEMAS) {
      const rows = granted(schema, owner);
      expect(guard.classifySchemaCreate(rows).map((v) => v.object)).toEqual([`schema ${schema}`]);
      expect(guard.platformSchemaCreateNotes(rows)).toEqual([]);
    }
  });

  it.each([
    "extensions",
    "supabase_migrations",
    "graphql_public",
    "public",
    "authz",
    "pgbouncer",
    "net",
    "cron",
    // Exact names only: nothing may ride a listed name as a prefix, suffix, case variant or
    // through padding, and an Object.prototype key is not a member either.
    "auth2",
    "auth_private",
    "my_auth",
    "Auth",
    "AUTH",
    "auth ",
    " auth",
    "vault.secrets",
    "storage_admin",
    "supabase_functions_x",
    "constructor",
    "__proto__",
    "",
  ])("flags CREATE on %j even when the platform owner owns it", (schema) => {
    const rows = granted(schema, "supabase_admin");
    expect(guard.isPlatformOwnedSchema({ schema, owner: "supabase_admin" })).toBe(false);
    expect(guard.classifySchemaCreate(rows).map((v) => v.object)).toEqual([`schema ${schema}`]);
    expect(guard.platformSchemaCreateNotes(rows)).toEqual([]);
  });

  it("reports nothing for a platform-owned schema no untrusted role can CREATE in", () => {
    expect(guard.platformSchemaCreateNotes(cleanSchemaInventory())).toEqual([]);
    expect(guard.platformSchemaCreateNotes(granted("auth", "supabase_admin", ["service_role"]))).toEqual([]);
  });

  it("flags CREATE on graphql_public, which holds no definer, without claiming one", () => {
    const [violation] = guard.classifySchemaCreate(withCreate("graphql_public", ["anon"]));
    expect(violation!.object).toBe("schema graphql_public");
    expect(violation!.reason).toBe(
      "grants CREATE to anon, so an untrusted role can plant an object that shadows a name resolved through it"
    );
  });

  it("does not allowlist the exposed graphql_public schema", () => {
    expect(guard.SUPABASE_OWNED_SCHEMAS.has("graphql_public")).toBe(false);
    expect(guard.classifySchemaCreate(withCreate("graphql_public", ["authenticated"]))[0]?.object).toBe("schema graphql_public");
  });

  it("reports one violation per schema, in inventory order, and leaves the platform-owned one to the note", () => {
    const rows = cleanSchemaInventory().map((row) =>
      ["extensions", "graphql_public", "public", "vault"].includes(row.schema) ? { ...row, untrusted_create: ["authenticated"] } : row
    );
    expect(guard.classifySchemaCreate(rows).map((v) => v.object)).toEqual(["schema extensions", "schema graphql_public", "schema public"]);
    expect(guard.platformSchemaCreateNotes(rows)).toEqual([
      "schema vault (owned by supabase_admin) grants CREATE to authenticated: a platform-managed grant, not enforced by this guard",
    ]);
  });

  it("ignores a role outside the untrusted set", () => {
    expect(guard.classifySchemaCreate(withCreate("public", ["service_role"]))).toEqual([]);
  });

  it.each([
    ["an error object", { message: "permission denied" }, ["the schema query did not return a row array"]],
    ["null", null, ["the schema query did not return a row array"]],
    ["empty", [], ["the schema query returned no schemas"]],
  ])("refuses a schema inventory that is %s", (_label, response, problems) => {
    expect(guard.schemaInventoryProblems(response)).toEqual(problems);
  });

  it.each(["public", "authz", "graphql_public"])("refuses an inventory missing the %s schema", (schema) => {
    const kept = cleanSchemaInventory().filter((row) => row.schema !== schema);
    const rows = kept.map((row) => ({ ...row, inventory_total: kept.length }));
    expect(guard.schemaInventoryProblems(rows)).toEqual([`schema ${schema} is absent from the schema inventory`]);
  });

  it("refuses a tail-truncated schema read", () => {
    const rows = cleanSchemaInventory();
    expect(guard.schemaInventoryProblems(rows.slice(0, -1))).toEqual([
      `schema inventory truncated: ${rows.length - 1} of ${rows.length} rows`,
    ]);
  });

  it("refuses schema rows without a total", () => {
    const rows = cleanSchemaInventory().map(({ inventory_total: _total, ...row }) => row);
    expect(guard.schemaInventoryProblems(rows)).toEqual([`${rows.length} schema row(s) carry no inventory_total`]);
  });

  it.each([
    ["no untrusted_create", { untrusted_create: undefined }],
    ["a string untrusted_create", { untrusted_create: "{anon}" }],
    ["a non-string role", { untrusted_create: [7] }],
    ["no holds_definer", { holds_definer: undefined }],
    // Without the owner the platform exemption cannot be judged, so the read is not attestable.
    ["no owner", { owner: undefined }],
    ["a null owner", { owner: null }],
    ["a non-string owner", { owner: 10 }],
  ])("refuses a malformed schema row (%s)", (_label, override) => {
    const rows = cleanSchemaInventory().map((row) => (row.schema === "auth" ? { ...row, ...override } : row));
    expect(guard.schemaInventoryProblems(rows)).toEqual(["1 schema row(s) lack schema/owner/untrusted_create/holds_definer"]);
  });

  it("asks the server through role membership and skips only temp/toast schemas", () => {
    expect(guard.SCHEMA_CREATE_SQL).toMatch(/has_schema_privilege\('public'::name, n\.oid, 'CREATE'\)/);
    expect(guard.SCHEMA_CREATE_SQL).toMatch(/pg_has_role\(r\.oid, g\.oid, 'MEMBER'\)/);
    expect(guard.SCHEMA_CREATE_SQL).toMatch(/has_schema_privilege\(g\.oid, n\.oid, 'CREATE'\)/);
    expect(guard.SCHEMA_CREATE_SQL).toContain("n.nspname !~ '^pg_(temp|toast)'");
    expect(guard.SCHEMA_CREATE_SQL).toMatch(/count\(\*\) over \(\) as inventory_total/);
  });

  it("reads each schema's owner from the catalog", () => {
    expect(guard.SCHEMA_CREATE_SQL).toMatch(/pg_get_userbyid\(n\.nspowner\) as owner/);
  });
});

describe("check-definer-acl guard: database CREATE", () => {
  const clean = [{ database_name: "postgres", untrusted_create: [] }];

  it("passes a validated clean row and flags database CREATE", () => {
    expect(guard.databaseCreateProblems(clean)).toEqual([]);
    expect(guard.classifyDatabaseCreate(clean)).toEqual([]);
    expect(guard.classifyDatabaseCreate([{ database_name: "postgres", untrusted_create: ["authenticated"] }])).toEqual([
      { object: "database postgres", reason: "grants CREATE to authenticated, so an untrusted role can create a schema outside the schema ACL inventory" },
    ]);
  });

  it.each([[[]], [clean.concat(clean)], [[{ database_name: 7, untrusted_create: [] }]], [[{ database_name: "postgres", untrusted_create: "{}" }]]])(
    "fails closed on malformed evidence %#",
    (rows) => expect(guard.databaseCreateProblems(rows)).not.toEqual([])
  );

  it("asks the server through role membership", () => {
    expect(guard.DATABASE_CREATE_SQL).toMatch(/has_database_privilege\('public'::name/);
    expect(guard.DATABASE_CREATE_SQL).toMatch(/pg_has_role\(r\.oid, g\.oid, 'MEMBER'\)/);
    expect(guard.DATABASE_CREATE_SQL).toMatch(/has_database_privilege\(g\.oid/);
  });
});

// Opt-in table-grant check (GPFW2-TRUNCATE follow-up). Everything here is the pure half: the switch,
// the fail-closed inventory validation and the verdict, fed hand-built rows. Nothing connects.
function tableInventory(grants: Record<string, string[]> = {}): TableGrantRow[] {
  const names = ["approvals", "memories", "receipts"];
  return names.map((name) => ({ schema: "public", name, untrusted_grants: grants[name] ?? [], inventory_total: names.length }));
}
const TABLE_GRANT_SUFFIX = ", which no API request needs and row-level security does not restrict";

describe("check-definer-acl guard: opt-in table grants", () => {
  describe("tableGrantCheckEnabled", () => {
    it("names the flag and the environment variable it reads", () => {
      expect(guard.TABLE_GRANTS_FLAG).toBe("--table-grants");
      expect(guard.TABLE_GRANTS_ENV).toBe("SERAI_DEFINER_ACL_TABLE_GRANTS");
    });

    it.each<[string, unknown, Record<string, string | undefined> | undefined]>([
      ["no arguments and an empty environment", [], {}],
      ["no environment object", [], undefined],
      ["an argument list that is not an array", "--table-grants", {}],
      ["an undefined argument list", undefined, {}],
      ["an unset variable", [], { SERAI_DEFINER_ACL_TABLE_GRANTS: undefined }],
      ["an empty variable", [], { SERAI_DEFINER_ACL_TABLE_GRANTS: "" }],
      ["the variable set to 0", [], { SERAI_DEFINER_ACL_TABLE_GRANTS: "0" }],
      ["the variable set to true", [], { SERAI_DEFINER_ACL_TABLE_GRANTS: "true" }],
      ["the variable set to on", [], { SERAI_DEFINER_ACL_TABLE_GRANTS: "on" }],
      ["the variable set to 1 with a trailing space", [], { SERAI_DEFINER_ACL_TABLE_GRANTS: "1 " }],
      ["a differently named variable", [], { SERAI_DEFINER_ACL_TABLE_GRANT: "1", DEFINER_ACL_TABLE_GRANTS: "1" }],
      ["a single-dash flag", ["-table-grants"], {}],
      ["a flag with a value glued on", ["--table-grants=1"], {}],
      ["a negated flag", ["--no-table-grants"], {}],
      ["a differently cased flag", ["--Table-Grants"], {}],
      ["a singular flag", ["--table-grant"], {}],
    ])("stays off with %s", (_label, argv, env) => {
      expect(guard.tableGrantCheckEnabled(argv, env)).toBe(false);
    });

    it.each<[string, unknown, Record<string, string | undefined> | undefined]>([
      ["the exact flag", ["--table-grants"], {}],
      ["the flag among other arguments", ["--verbose", "--table-grants", "extra"], {}],
      ["the flag with no environment object", ["--table-grants"], undefined],
      ["the variable set to exactly 1", [], { SERAI_DEFINER_ACL_TABLE_GRANTS: "1" }],
      ["the flag although the variable says 0", ["--table-grants"], { SERAI_DEFINER_ACL_TABLE_GRANTS: "0" }],
    ])("turns on with %s", (_label, argv, env) => {
      expect(guard.tableGrantCheckEnabled(argv, env)).toBe(true);
    });
  });

  // A switch that reads as "on" to the operator and "off" to tableGrantCheckEnabled must not pass
  // for a clean run: the entry point refuses it before it checks anything.
  describe("tableGrantSwitchProblems", () => {
    const badValue = "SERAI_DEFINER_ACL_TABLE_GRANTS must be 1 (on), 0 or empty (off)";
    const badArg = (arg: string) => `unrecognized argument ${JSON.stringify(arg)}; the only argument is --table-grants`;

    it.each<[string, unknown, Record<string, string | undefined> | undefined]>([
      ["no arguments and an empty environment", [], {}],
      ["no environment object", [], undefined],
      ["an argument list that is not an array", "--table-grant", {}],
      ["the exact flag", ["--table-grants"], {}],
      ["the flag after a bare separator", ["--", "--table-grants"], {}],
      ["the flag given twice", ["--table-grants", "--table-grants"], {}],
      ["an unset variable", [], { SERAI_DEFINER_ACL_TABLE_GRANTS: undefined }],
      ["an empty variable", [], { SERAI_DEFINER_ACL_TABLE_GRANTS: "" }],
      ["the variable set to 0", [], { SERAI_DEFINER_ACL_TABLE_GRANTS: "0" }],
      ["the variable set to 1", [], { SERAI_DEFINER_ACL_TABLE_GRANTS: "1" }],
      ["a differently named variable", [], { SERAI_DEFINER_ACL_TABLE_GRANT: "true" }],
    ])("accepts %s", (_label, argv, env) => {
      expect(guard.tableGrantSwitchProblems(argv, env)).toEqual([]);
    });

    it.each(["true", "on", "yes", "TRUE", "1 ", " 1", "01", "2", "off", "false"])("refuses the variable set to %j", (value) => {
      const env = { SERAI_DEFINER_ACL_TABLE_GRANTS: value };
      expect(guard.tableGrantSwitchProblems([], env)).toEqual([badValue]);
      // The refusal is what stands between this value and a silently skipped check.
      expect(guard.tableGrantCheckEnabled([], env)).toBe(false);
    });

    it.each(["--table-grant", "--table-grants=1", "-table-grants", "--Table-Grants", "--no-table-grants", "--verbose", "table-grants", ""])(
      "refuses the argument %j", (arg) => {
        expect(guard.tableGrantSwitchProblems([arg], {})).toEqual([badArg(arg)]);
      });

    it("reports every problem, arguments first, and still refuses beside the real flag", () => {
      expect(guard.tableGrantSwitchProblems(["--table-grants", "--verbose", "extra"], { SERAI_DEFINER_ACL_TABLE_GRANTS: "true" }))
        .toEqual([badArg("--verbose"), badArg("extra"), badValue]);
    });
  });

  describe("classifyTableGrants", () => {
    it("passes an inventory in which no untrusted role holds any of the three privileges", () => {
      const rows = tableInventory();
      expect(guard.tableGrantInventoryProblems(rows)).toEqual([]);
      expect(guard.classifyTableGrants(rows)).toEqual([]);
    });

    it("checks exactly TRUNCATE, TRIGGER and REFERENCES for PUBLIC, anon and authenticated", () => {
      expect([...guard.TABLE_GRANT_PRIVILEGES].sort()).toEqual(["REFERENCES", "TRIGGER", "TRUNCATE"]);
      expect(guard.TABLE_GRANT_ROLES).toEqual(["PUBLIC", "anon", "authenticated"]);
    });

    it.each([
      ["TRUNCATE to anon", ["TRUNCATE:anon"], "grants TRUNCATE to anon"],
      ["TRIGGER to authenticated", ["TRIGGER:authenticated"], "grants TRIGGER to authenticated"],
      ["REFERENCES to PUBLIC", ["REFERENCES:PUBLIC"], "grants REFERENCES to PUBLIC"],
      ["one privilege to all three roles, in role order whatever the evidence order", ["TRUNCATE:authenticated", "TRUNCATE:PUBLIC", "TRUNCATE:anon"], "grants TRUNCATE to PUBLIC, anon, authenticated"],
      ["the Supabase default: all three to both request roles", ["TRUNCATE:anon", "TRUNCATE:authenticated", "TRIGGER:anon", "TRIGGER:authenticated", "REFERENCES:anon", "REFERENCES:authenticated"],
        "grants REFERENCES to anon, authenticated; TRIGGER to anon, authenticated; TRUNCATE to anon, authenticated"],
      ["a repeated entry, named once", ["TRUNCATE:anon", "TRUNCATE:anon"], "grants TRUNCATE to anon"],
    ])("flags %s", (_label, grants, reason) => {
      const rows = tableInventory({ memories: grants });
      expect(guard.tableGrantInventoryProblems(rows)).toEqual([]);
      expect(guard.classifyTableGrants(rows)).toEqual([{ object: "table public.memories", reason: `${reason}${TABLE_GRANT_SUFFIX}` }]);
    });

    it("reports one violation per table, in inventory order, and none for the clean ones", () => {
      const rows = tableInventory({ receipts: ["TRUNCATE:authenticated"], approvals: ["TRIGGER:anon"] });
      expect(guard.classifyTableGrants(rows).map((v) => v.object)).toEqual(["table public.approvals", "table public.receipts"]);
    });

    it("names the schema of a graphql_public table", () => {
      const rows: TableGrantRow[] = [{ schema: "graphql_public", name: "probe", untrusted_grants: ["TRUNCATE:anon"], inventory_total: 1 }];
      expect(guard.tableGrantInventoryProblems(rows)).toEqual([]);
      expect(guard.classifyTableGrants(rows).map((v) => v.object)).toEqual(["table graphql_public.probe"]);
    });

    it("does not mutate the rows it is given", () => {
      const rows = tableInventory({ memories: ["TRUNCATE:authenticated", "TRUNCATE:anon"] });
      const before = JSON.stringify(rows);
      guard.tableGrantInventoryProblems(rows);
      guard.classifyTableGrants(rows);
      expect(JSON.stringify(rows)).toBe(before);
    });
  });

  describe("tableGrantInventoryProblems fails closed", () => {
    it.each<[string, unknown, string[]]>([
      ["a value that is not an array", { message: "permission denied" }, ["the table privilege query did not return a row array"]],
      ["null", null, ["the table privilege query did not return a row array"]],
      ["no tables at all", [], ["the table privilege query returned no tables"]],
      ["rows without a total", tableInventory().map(({ inventory_total: _total, ...row }) => row), ["3 table row(s) carry no inventory_total"]],
      ["a tail-truncated read", tableInventory().slice(0, 2), ["table inventory truncated: 2 of 3 rows"]],
      ["rows that disagree about the total", tableInventory().map((row, index) => (index === 0 ? { ...row, inventory_total: 9 } : row)), ["table inventory truncated: 3 of 9 rows"]],
      ["a row with no grant evidence", tableInventory().map(({ untrusted_grants: _grants, ...row }, index) => (index === 1 ? row : { ...row, untrusted_grants: [] })), ["1 table row(s) lack schema/name/untrusted_grants"]],
      ["grant evidence as a Postgres array literal", tableInventory().map((row, index) => (index === 0 ? { ...row, untrusted_grants: "{TRUNCATE:anon}" } : row)), ["1 table row(s) lack schema/name/untrusted_grants"]],
      ["a grant entry that is not a string", tableInventory().map((row, index) => (index === 0 ? { ...row, untrusted_grants: [7] } : row)), ["1 table row(s) lack schema/name/untrusted_grants"]],
      ["an empty table name", tableInventory().map((row, index) => (index === 0 ? { ...row, name: "" } : row)), ["1 table row(s) lack schema/name/untrusted_grants"]],
      ["a null row", [null, { schema: "public", name: "a", untrusted_grants: [], inventory_total: 2 }], ["1 table row(s) carry no inventory_total", "1 table row(s) lack schema/name/untrusted_grants"]],
      ["a table outside the exposed schemas", tableInventory().map((row, index) => (index === 2 ? { ...row, schema: "authz" } : row)), ["1 table row(s) are outside the exposed schemas public/graphql_public"]],
      ["a privilege this guard does not check", tableInventory({ memories: ["SELECT:anon"] }), ["1 table grant entry is not <PRIVILEGE>:<role>"]],
      ["a role this guard does not check", tableInventory({ memories: ["TRUNCATE:service_role"] }), ["1 table grant entry is not <PRIVILEGE>:<role>"]],
      ["lower-cased evidence", tableInventory({ memories: ["truncate:anon", "TRUNCATE:public"] }), ["2 table grant entries are not <PRIVILEGE>:<role>"]],
      ["evidence with padding", tableInventory({ memories: ["TRUNCATE:anon "] }), ["1 table grant entry is not <PRIVILEGE>:<role>"]],
      ["evidence with a trailing line", tableInventory({ memories: ["TRUNCATE:anon\n"] }), ["1 table grant entry is not <PRIVILEGE>:<role>"]],
    ])("on %s", (_label, rows, problems) => {
      expect(guard.tableGrantInventoryProblems(rows)).toEqual(problems);
    });

    it("accepts the total as the numeric string a bigint may arrive as", () => {
      expect(guard.tableGrantInventoryProblems(tableInventory().map((row) => ({ ...row, inventory_total: "3" })))).toEqual([]);
    });
  });

  describe("TABLE_GRANT_SQL", () => {
    it("asks the server, through role membership, about the three privileges on exposed-schema tables", () => {
      expect(guard.TABLE_GRANT_SQL).toMatch(/has_table_privilege\('public'::name, c\.oid, p\.privilege\)/);
      expect(guard.TABLE_GRANT_SQL).toMatch(/pg_has_role\(r\.oid, g\.oid, 'MEMBER'\)/);
      expect(guard.TABLE_GRANT_SQL).toMatch(/has_table_privilege\(g\.oid, c\.oid, p\.privilege\)/);
      expect(guard.TABLE_GRANT_SQL).toMatch(/\(values \('REFERENCES'\), \('TRIGGER'\), \('TRUNCATE'\)\) as p\(privilege\)/);
      expect(guard.TABLE_GRANT_SQL).toMatch(/n\.nspname in \('public', 'graphql_public'\)/);
      expect(guard.TABLE_GRANT_SQL).toMatch(/c\.relkind in \('r', 'p', 'f'\)/);
      expect(guard.TABLE_GRANT_SQL).toMatch(/count\(\*\) over \(\) as inventory_total/);
    });

    it("is a single read-only select", () => {
      const sql = guard.stripSqlCommentsAndLiterals(guard.TABLE_GRANT_SQL).toLowerCase();
      expect(sql.trim().startsWith("select")).toBe(true);
      expect(sql).not.toMatch(/;|\b(insert|update|delete|grant|revoke|alter|create|drop|truncate)\b/);
    });
  });
});

// W-40-14 (DB-2 in the 2026-08-07 security audit): the guard used to attest "OK" over whatever rows
// it was handed, so an empty or truncated catalog read passed as clean. It now refuses to attest
// an inventory that is missing any function it knows exists, and the deploy precheck relies on it.
describe("check-definer-acl guard: fails closed on an empty or truncated inventory (W-40-14)", () => {
  const identityRow = (schema: string, identity: string, overrides: Partial<DefinerRow> = {}): DefinerRow => ({
    schema,
    name: identity.slice(0, identity.indexOf("(")),
    args: identity.slice(identity.indexOf("(") + 1, -1),
    acl: HEALTHY_HELPER_ACL,
    rettype: "record",
    prosecdef: true,
    proconfig: ["search_path=public"],
    ...overrides,
  });

  // Review F4: the query stamps `count(*) over ()` on every row, so a read that lost rows says so.
  // `withTotal` stamps rows with their own length, i.e. an untruncated read of exactly these rows.
  const withTotal = <T extends object>(rows: T[], total = rows.length): Array<T & { inventory_total: number }> =>
    rows.map((row) => ({ ...row, inventory_total: total }));

  // Every function the guard names, as a healthy live catalog returns them (effective EXECUTE
  // evidence included, derived from each row's own ACL: no inherited grant anywhere).
  const completeInventory = () => withTotal(withEffectiveExecute([
    ...allHelpersInAuthz(),
    graphPageAuthorizedRow(),
    ...allMemoryAudienceRows(),
    ...[...guard.AUTHENTICATED_RPCS].map((identity) => identityRow("public", identity)),
    identityRow("public", "rls_auto_enable()", {
      rettype: "event_trigger",
      prosrc: rlsAutoEnableBody!,
      acl: "{postgres=X/postgres}",
    }),
  ]));

  it("attests a complete inventory, and that inventory is also violation-free", () => {
    const rows = completeInventory();
    expect(guard.inventoryCompletenessProblems(rows)).toEqual([]);
    expect(guard.classifyDefinerAcl(rows).violations).toEqual([]);
  });

  it("refuses an empty inventory that the classifier alone would call clean", () => {
    // The pre-fix hole, pinned as a fact: violations over zero rows is zero.
    expect(guard.classifyDefinerAcl([]).violations).toEqual([]);
    expect(guard.inventoryCompletenessProblems([])).toEqual(["the catalog query returned no functions"]);
  });

  it.each([
    ["an error object", { message: "permission denied" }],
    ["null", null],
    ["a string", "[]"],
  ])("refuses a non-array response (%s)", (_label, response) => {
    expect(guard.inventoryCompletenessProblems(response)).toEqual(["the catalog query did not return a row array"]);
  });

  it("names each function a truncated inventory dropped", () => {
    const rpc = [...guard.AUTHENTICATED_RPCS][0]!;
    // Re-stamped with its own length: the read was whole, the named functions are simply gone.
    const truncated = withTotal(completeInventory().filter(
      (row) =>
        row.name !== HELPERS[3] &&
        `${row.name}(${row.args})` !== GRAPH_PAGE_AUTHORIZED_IDENTITY &&
        `${row.name}(${row.args})` !== rpc
    ));

    expect(guard.inventoryCompletenessProblems(truncated).sort()).toEqual([
      `RLS helper ${HELPERS[3]} is absent from the inventory`,
      `reviewed authenticated RPC ${rpc} is absent from the inventory`,
      `reviewed internal authz definer ${AUTHZ_SCHEMA}.${GRAPH_PAGE_AUTHORIZED_IDENTITY} is absent from the inventory`,
    ].sort());
  });

  it("accepts pre-move helpers still in an exposed schema as present", () => {
    const rows = completeInventory().map((row) =>
      HELPERS.includes(row.name as (typeof HELPERS)[number]) ? { ...row, schema: "public" } : row
    );
    expect(guard.inventoryCompletenessProblems(rows)).toEqual([]);
  });

  it("does not let an authenticated RPC count as present from the authz schema", () => {
    const rpc = [...guard.AUTHENTICATED_RPCS][0]!;
    const rows = completeInventory().map((row) =>
      `${row.name}(${row.args})` === rpc ? { ...row, schema: AUTHZ_SCHEMA } : row
    );
    expect(guard.inventoryCompletenessProblems(rows)).toEqual([
      `reviewed authenticated RPC ${rpc} is absent from the inventory`,
    ]);
  });

  it("refuses malformed rows instead of classifying around them", () => {
    const rows: unknown[] = withTotal<object>([...completeInventory(), { schema: "public", name: "half_row" }]);
    expect(guard.inventoryCompletenessProblems(rows)).toEqual([
      "1 catalog row(s) lack schema/name/args/acl/rettype/prosecdef",
    ]);
  });

  // C10: the inherited-EXECUTE verdict needs the effective column on every row; a query that lost
  // it must not read as "no inherited grant anywhere".
  it.each([
    ["missing", undefined],
    ["null", null],
    ["a string", "{anon}"],
    ["an array holding a non-string", ["anon", 7]],
  ])("refuses rows whose effective_execute evidence is %s", (_label, evidence) => {
    const rows = completeInventory().map((row, index) => {
      if (index > 1) return row;
      const { effective_execute: _dropped, ...rest } = row;
      return evidence === undefined ? rest : { ...rest, effective_execute: evidence };
    });
    expect(guard.inventoryCompletenessProblems(rows)).toEqual(["2 catalog row(s) carry no effective_execute evidence"]);
  });

  it("accepts an empty effective_execute array (owner-only functions reach no listed role)", () => {
    const rows = completeInventory();
    expect(rows.some((row) => Array.isArray(row.effective_execute) && row.effective_execute.length === 0)).toBe(true);
    expect(guard.inventoryCompletenessProblems(rows)).toEqual([]);
  });

  // Review F4: sentinels only prove the NAMED functions arrived. A read cut after the last named
  // function (live, 5 public definers sort after `revoke_agent_enrollment`) dropped exactly the
  // unreviewed definer that carried a bad grant, and attested clean.
  it("catches a tail-truncated read that dropped only an unnamed definer carrying a bad grant", () => {
    const leak = { ...identityRow("public", "zz_unreviewed_leak(target_workspace_id uuid)"), acl: "{postgres=X/postgres,anon=X/postgres}" };
    const full = withTotal(withEffectiveExecute([...completeInventory(), leak]));

    expect(guard.classifyDefinerAcl(full).violations.map((v) => v.reason)).toEqual(["grants EXECUTE to anon"]);
    expect(guard.inventoryCompletenessProblems(full)).toEqual([]);

    const cut = full.slice(0, -1);
    expect(guard.classifyDefinerAcl(cut).violations).toEqual([]);
    expect(guard.inventoryCompletenessProblems(cut)).toEqual([`inventory truncated: ${cut.length} of ${full.length} rows`]);
  });

  it("refuses rows that carry no inventory total, or disagree about it", () => {
    const rows = completeInventory();
    const unstamped = rows.map(({ inventory_total: _total, ...row }) => row);
    expect(guard.inventoryCompletenessProblems(unstamped)).toEqual([
      `${rows.length} catalog row(s) carry no inventory_total`,
    ]);

    const disagreeing = rows.map((row, index) => (index === 0 ? { ...row, inventory_total: rows.length + 7 } : row));
    expect(guard.inventoryCompletenessProblems(disagreeing)).toEqual([
      `inventory truncated: ${rows.length} of ${rows.length + 7} rows`,
    ]);
  });

  it("accepts the total as the numeric string a bigint may arrive as", () => {
    const rows = completeInventory().map((row) => ({ ...row, inventory_total: String(row.inventory_total) }));
    expect(guard.inventoryCompletenessProblems(rows)).toEqual([]);
  });

  it("stamps the total in the catalog query itself", () => {
    expect(guard.DEFINER_ACL_SQL).toMatch(/count\(\*\) over \(\) as inventory_total/);
  });

  describe("the live entry point, against a stubbed catalog API", () => {
    // The script only talks to the Supabase management API through global fetch; a preloaded stub
    // answers with a fixed body, so the real main() (exit codes and messages) runs without a network.
    // Two reads now (C10): the function catalog, then the schema privileges. The stub answers each by
    // the query it was sent, so a test can break exactly one of them.
    function runGuard(
      body: string,
      schemaBody: string = JSON.stringify(cleanSchemaInventory()),
      databaseBody: string = JSON.stringify([{ database_name: "postgres", untrusted_create: [] }]),
      // The opt-in fourth read. Without `tableBody` the stub answers a table-privilege query with a
      // 500, so a run that was supposed to leave the check off cannot issue one unnoticed.
      tableGrants: { args?: string[]; env?: Record<string, string>; tableBody?: string } = {}
    ): { status: number | null; stdout: string; stderr: string } {
      const dir = mkdtempSync(join(tmpdir(), "serai-definer-acl-"));
      try {
        const stub = join(dir, "stub-fetch.mjs");
        writeFileSync(
          stub,
          [
            "globalThis.fetch = async (_url, init) => {",
            "  const { query } = JSON.parse(init.body);",
            "  if (query.includes('untrusted_grants')) {",
            "    const tables = process.env.TABLE_GRANT_FAKE_BODY;",
            "    return tables === undefined ? new Response('unexpected table privilege query', { status: 500 }) : new Response(tables, { status: 200 });",
            "  }",
            "  const body = query.includes('database_name') ? process.env.DATABASE_CREATE_FAKE_BODY : query.includes('untrusted_create') ? process.env.SCHEMA_CREATE_FAKE_BODY : process.env.DEFINER_ACL_FAKE_BODY;",
            "  return new Response(body, { status: 200 });",
            "};",
            "",
          ].join("\n"),
          "utf8"
        );
        const result = spawnSync(process.execPath, ["--import", pathToFileURL(stub).href, guardModulePath, ...(tableGrants.args ?? [])], {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH ?? "",
            SUPABASE_PROJECT_REF: "fixture-project-ref",
            SUPABASE_ACCESS_TOKEN: "sbp_FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
            DEFINER_ACL_FAKE_BODY: body,
            SCHEMA_CREATE_FAKE_BODY: schemaBody,
            DATABASE_CREATE_FAKE_BODY: databaseBody,
            ...(tableGrants.tableBody === undefined ? {} : { TABLE_GRANT_FAKE_BODY: tableGrants.tableBody }),
            ...(tableGrants.env ?? {}),
          },
        });
        return { status: result.status, stdout: result.stdout, stderr: result.stderr };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it("exits 2 on an empty catalog instead of printing OK", () => {
      const result = runGuard("[]");
      expect(result.status).toBe(2);
      expect(result.stdout).not.toMatch(/^OK:/m);
      expect(result.stderr).toMatch(/^INCOMPLETE: 1 problem\(s\); the definer ACL cannot be attested from this inventory:$/m);
      expect(result.stderr).toContain("the catalog query returned no functions");
    });

    it("exits 2 on a body that is not JSON", () => {
      const result = runGuard("<html>gateway timeout</html>");
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/^INCOMPLETE: the catalog query did not return JSON/m);
    });

    it("exits 2 on a tail-truncated read instead of printing OK", () => {
      const rows = completeInventory();
      const result = runGuard(JSON.stringify(withTotal(rows, rows.length + 1)));
      expect(result.status).toBe(2);
      expect(result.stdout).not.toMatch(/^OK:/m);
      expect(result.stderr).toContain(`inventory truncated: ${rows.length} of ${rows.length + 1} rows`);
    });

    it("exits 0 with the OK line on a complete, clean inventory", () => {
      const result = runGuard(JSON.stringify(completeInventory()));
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/^OK: \d+ rpc-reachable SECURITY DEFINER functions/m);
    });

    it("still exits 1 on drift in a complete inventory", () => {
      const rows = completeInventory();
      const driftAcl = "{=X/postgres,postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}";
      rows[0] = { ...helperRow(HELPERS[0]!, { acl: driftAcl, effective_execute: effectiveFromAcl(driftAcl) }), inventory_total: rows.length };
      const result = runGuard(JSON.stringify(rows));
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/^DRIFT: 1 SECURITY DEFINER ACL\/exposure violation\(s\):$/m);
    });

    it("names the schema count on the OK line", () => {
      const result = runGuard(JSON.stringify(completeInventory()));
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`; ${cleanSchemaInventory().length} schemas and database postgres, none grant CREATE outside the platform-owned schemas to PUBLIC/anon/authenticated.`);
      expect(result.stdout).not.toMatch(/^PLATFORM:/m);
    });

    it("exits 0 on a platform-owned schema grant, with a PLATFORM line naming it", () => {
      const schemas = cleanSchemaInventory().map((row) => (row.schema === "vault" ? { ...row, untrusted_create: ["authenticated"] } : row));
      const result = runGuard(JSON.stringify(completeInventory()), JSON.stringify(schemas));
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/^PLATFORM: schema vault \(owned by supabase_admin\) grants CREATE to authenticated: a platform-managed grant, not enforced by this guard$/m);
      expect(result.stdout).toMatch(/^OK:/m);
    });

    it("exits 1 on the same grant when the listed schema is not owned by the platform", () => {
      const schemas = cleanSchemaInventory().map((row) =>
        row.schema === "vault" ? { ...row, owner: "postgres", untrusted_create: ["authenticated"] } : row
      );
      const result = runGuard(JSON.stringify(completeInventory()), JSON.stringify(schemas));
      expect(result.status).toBe(1);
      expect(result.stdout).not.toMatch(/^(OK|PLATFORM):/m);
      expect(result.stderr).toContain("schema vault  -> grants CREATE to authenticated; it holds SECURITY DEFINER functions");
      expect(result.stderr).toContain("A flagged schema or database CREATE has no allowlist remedy");
    });

    it("exits 2 when the schema rows carry no owner", () => {
      const schemas = cleanSchemaInventory().map(({ owner: _owner, ...row }) => row);
      const result = runGuard(JSON.stringify(completeInventory()), JSON.stringify(schemas));
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`${schemas.length} schema row(s) lack schema/owner/untrusted_create/holds_definer`);
    });

    it("exits 1 on schema CREATE drift over a clean function inventory", () => {
      const schemas = cleanSchemaInventory().map((row) =>
        row.schema === "public" ? { ...row, untrusted_create: ["PUBLIC", "anon", "authenticated"] } : row
      );
      const result = runGuard(JSON.stringify(completeInventory()), JSON.stringify(schemas));
      expect(result.status).toBe(1);
      expect(result.stdout).not.toMatch(/^OK:/m);
      expect(result.stderr).toMatch(/^DRIFT: 1 SECURITY DEFINER ACL\/exposure violation\(s\):$/m);
      expect(result.stderr).toContain("schema public  -> grants CREATE to PUBLIC, anon, authenticated; it holds SECURITY DEFINER functions");
      expect(result.stderr).toContain("revoke create on schema <schema> from public, anon, authenticated;");
    });

    it("exits 1 on database CREATE drift over clean function and schema inventories", () => {
      const result = runGuard(
        JSON.stringify(completeInventory()),
        JSON.stringify(cleanSchemaInventory()),
        JSON.stringify([{ database_name: "postgres", untrusted_create: ["authenticated"] }])
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("database postgres  -> grants CREATE to authenticated");
      expect(result.stderr).toContain("revoke create on database <database> from public, anon, authenticated;");
      expect(result.stdout).not.toMatch(/^OK:/m);
    });

    it("exits 2 when the database privilege evidence is malformed", () => {
      const result = runGuard(JSON.stringify(completeInventory()), JSON.stringify(cleanSchemaInventory()), "[]");
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("the database privilege query did not return exactly one row");
    });

    it("exits 1 on an inherited EXECUTE the direct ACL does not show", () => {
      const rows = completeInventory().map((row) =>
        row.schema === "public" && row.name === "preview_agent_enrollment" ? { ...row, effective_execute: ["anon", "authenticated", "service_role"] } : row
      );
      const result = runGuard(JSON.stringify(rows));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("preview_agent_enrollment(p_claim_code_hash text)  -> anon can EXECUTE through an inherited role membership");
    });

    it.each([
      ["empty", "[]", "the schema query returned no schemas"],
      ["an error object", JSON.stringify({ message: "permission denied" }), "the schema query did not return a row array"],
      ["missing public", JSON.stringify(cleanSchemaInventory().filter((row) => row.schema !== "public").map((row, _i, all) => ({ ...row, inventory_total: all.length }))), "schema public is absent from the schema inventory"],
    ])("exits 2 when the schema inventory is %s", (_label, schemaBody, problem) => {
      const result = runGuard(JSON.stringify(completeInventory()), schemaBody);
      expect(result.status).toBe(2);
      expect(result.stdout).not.toMatch(/^OK:/m);
      expect(result.stderr).toMatch(/^INCOMPLETE: 1 problem\(s\); the definer ACL cannot be attested from this schema inventory:$/m);
      expect(result.stderr).toContain(problem);
    });

    describe("the opt-in table-grant read", () => {
      const functions = () => JSON.stringify(completeInventory());
      const schemas = () => JSON.stringify(cleanSchemaInventory());
      const database = JSON.stringify([{ database_name: "postgres", untrusted_create: [] }]);
      const cleanTables = JSON.stringify(tableInventory());
      const driftTables = JSON.stringify(tableInventory({ memories: ["TRUNCATE:anon", "TRUNCATE:authenticated"] }));
      const run = (tableGrants: { args?: string[]; env?: Record<string, string>; tableBody?: string }) =>
        runGuard(functions(), schemas(), database, tableGrants);

      it("stays off by default: no fourth query, and output identical to a run that cannot see table drift", () => {
        const baseline = run({});
        expect(baseline.status).toBe(0);
        expect(baseline.stderr).toBe("");
        expect(baseline.stdout).not.toMatch(/table/i);

        // Drift is there to be found, and the default run neither asks for it nor prints about it.
        const withDriftAvailable = run({ tableBody: driftTables });
        expect(withDriftAvailable).toEqual(baseline);
      });

      it.each([
        ["0", { SERAI_DEFINER_ACL_TABLE_GRANTS: "0" }],
        ["empty", { SERAI_DEFINER_ACL_TABLE_GRANTS: "" }],
      ])("stays off with the variable %s", (_label, env) => {
        expect(run({ env })).toEqual(run({}));
      });

      // A near-miss must not read as a clean run with the check quietly skipped: it is a config
      // error, raised before any query, even when the tables it would have read are clean.
      it.each<[string, Record<string, string>, string[], string]>([
        ["the variable set to true", { SERAI_DEFINER_ACL_TABLE_GRANTS: "true" }, [], "SERAI_DEFINER_ACL_TABLE_GRANTS must be 1 (on), 0 or empty (off)"],
        ["the variable set to on", { SERAI_DEFINER_ACL_TABLE_GRANTS: "on" }, [], "SERAI_DEFINER_ACL_TABLE_GRANTS must be 1 (on), 0 or empty (off)"],
        ["a singular flag", {}, ["--table-grant"], 'unrecognized argument "--table-grant"; the only argument is --table-grants'],
        ["a flag with a value glued on", {}, ["--table-grants=1"], 'unrecognized argument "--table-grants=1"; the only argument is --table-grants'],
        ["a stray argument beside the real flag", {}, ["--table-grants", "--verbose"], 'unrecognized argument "--verbose"; the only argument is --table-grants'],
      ])("refuses %s with exit 2 instead of running with the check off", (_label, env, args, problem) => {
        const result = run({ env, args, tableBody: cleanTables });
        expect(result.status).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe(`config error: ${problem}. Nothing was checked.\n`);
      });

      it("accepts a bare separator before the flag", () => {
        const result = run({ args: ["--", "--table-grants"], tableBody: cleanTables });
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("OK: table grants: 3 tables");
      });

      it.each([
        ["the flag", { args: ["--table-grants"] }],
        ["the environment variable", { env: { SERAI_DEFINER_ACL_TABLE_GRANTS: "1" } }],
      ])("with %s and clean tables, exits 0 and adds one table line after the unchanged OK line", (_label, how) => {
        const baseline = run({});
        const result = run({ ...how, tableBody: cleanTables });
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        expect(result.stdout).toBe(
          `${baseline.stdout}OK: table grants: 3 tables in public/graphql_public, none grant REFERENCES/TRIGGER/TRUNCATE to PUBLIC/anon/authenticated.\n`
        );
      });

      it("when on, exits 1 on a table grant and names the table, the privilege and the remedy", () => {
        const result = run({ args: ["--table-grants"], tableBody: driftTables });
        expect(result.status).toBe(1);
        expect(result.stdout).not.toMatch(/^OK:/m);
        expect(result.stderr).toMatch(/^DRIFT: 1 SECURITY DEFINER ACL\/exposure violation\(s\):$/m);
        expect(result.stderr).toContain(`  - table public.memories  -> grants TRUNCATE to anon, authenticated${TABLE_GRANT_SUFFIX}`);
        expect(result.stderr).toContain("revoke truncate, trigger, references on table <schema>.<table> from public, anon, authenticated;");
        expect(result.stderr).toContain("This check is opt-in (--table-grants or SERAI_DEFINER_ACL_TABLE_GRANTS=1) and has no allowlist.");
      });

      it("when on, adds a table grant to drift the other reads already found", () => {
        const result = runGuard(functions(), schemas(), JSON.stringify([{ database_name: "postgres", untrusted_create: ["authenticated"] }]),
          { env: { SERAI_DEFINER_ACL_TABLE_GRANTS: "1" }, tableBody: driftTables });
        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/^DRIFT: 2 SECURITY DEFINER ACL\/exposure violation\(s\):$/m);
        expect(result.stderr).toContain("database postgres  -> grants CREATE to authenticated");
        expect(result.stderr).toContain("table public.memories  -> grants TRUNCATE to anon, authenticated");
      });

      it("when on with clean tables, leaves drift from another read exactly as the default run reports it", () => {
        const driftDatabase = JSON.stringify([{ database_name: "postgres", untrusted_create: ["authenticated"] }]);
        const off = runGuard(functions(), schemas(), driftDatabase);
        const on = runGuard(functions(), schemas(), driftDatabase, { args: ["--table-grants"], tableBody: cleanTables });
        expect(off.status).toBe(1);
        expect(on).toEqual(off);
        expect(on.stderr).not.toContain("revoke truncate");
      });

      it.each([
        ["empty", "[]", "the table privilege query returned no tables"],
        ["an error object", JSON.stringify({ message: "permission denied" }), "the table privilege query did not return a row array"],
        ["tail-truncated", JSON.stringify(tableInventory().slice(0, 2)), "table inventory truncated: 2 of 3 rows"],
        ["carrying an unreadable grant entry", JSON.stringify(tableInventory({ memories: ["truncate:anon"] })), "1 table grant entry is not <PRIVILEGE>:<role>"],
      ])("when on, exits 2 on a table inventory that is %s", (_label, body, problem) => {
        const result = run({ args: ["--table-grants"], tableBody: body });
        expect(result.status).toBe(2);
        expect(result.stdout).not.toMatch(/^OK:/m);
        expect(result.stderr).toMatch(/^INCOMPLETE: 1 problem\(s\); the definer ACL cannot be attested from this table inventory:$/m);
        expect(result.stderr).toContain(problem);
      });

      it("when on, exits 2 if the table query is refused or is not JSON", () => {
        const refused = run({ args: ["--table-grants"] });
        expect(refused.status).toBe(2);
        expect(refused.stdout).not.toMatch(/^OK:/m);
        expect(refused.stderr).toContain("query 500: unexpected table privilege query");

        const notJson = run({ args: ["--table-grants"], tableBody: "<html>bad gateway</html>" });
        expect(notJson.status).toBe(2);
        expect(notJson.stderr).toMatch(/^INCOMPLETE: the table privilege query did not return JSON/m);
      });
    });

    it("exits 2 when the schema query does not return JSON", () => {
      const result = runGuard(JSON.stringify(completeInventory()), "<html>bad gateway</html>");
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/^INCOMPLETE: the schema privilege query did not return JSON/m);
    });
  });
});


// C10 against a real catalog. The offline cases above feed the classifier the evidence the queries
// are supposed to return; this block runs the guard's own DEFINER_ACL_SQL and SCHEMA_CREATE_SQL on a
// disposable PostgreSQL (no TCP listener, no credentials) and proves the evidence is what the
// classifiers assume: an EXECUTE inherited through a role membership, including a NOINHERIT one that
// has_function_privilege on the member alone does not see, and CREATE handed to PUBLIC or reached
// through a membership. The MEMBER expansion is deliberately conservative (it also counts a
// membership WITH SET FALSE that conveys nothing); the last case pins that choice.
//
// The fixture uses `grant <role> to <member> with inherit false`, which is PostgreSQL 16+ syntax, so
// the block needs the initdb on PATH (the server it starts) to be 16 or newer. An older one skips
// the block, and the title says why, instead of failing beforeAll on a syntax error.
const pgEnv = { PATH: process.env.PATH, LANG: "C", LC_ALL: "C", TZ: "UTC" };
const PG_MIN_MAJOR = 16;

/** Major version from `initdb --version` ("initdb (PostgreSQL) 17.9 (Homebrew)" -> 17); 0 when unreadable. */
function parsePgMajor(versionOutput: string): number {
  const match = /\(PostgreSQL\)\s+(\d+)/.exec(versionOutput);
  return match ? Number(match[1]) : 0;
}

/** Whether the disposable cluster can run here: binaries on PATH, not root, and initdb 16+. */
function disposablePgGate(env: NodeJS.ProcessEnv): { available: boolean; major: number } {
  const present =
    ["initdb", "pg_ctl", "psql"].every((binary) => spawnSync(binary, ["--version"], { env, stdio: "ignore" }).status === 0) &&
    (process.getuid?.() ?? 1) !== 0;
  if (!present) return { available: false, major: 0 };
  const major = parsePgMajor(spawnSync("initdb", ["--version"], { env, encoding: "utf8" }).stdout ?? "");
  return { available: major >= PG_MIN_MAJOR, major };
}

const pgGate = disposablePgGate(pgEnv);

// The live path is behind an "am I the entrypoint" check. A guard that decides it is being imported
// prints nothing and exits 0, which the deploy precheck reads as a clean catalog. Neither run below
// reaches the network: with no credentials the script stops before its first request.
describe("check-definer-acl guard: entrypoint detection", () => {
  const bareEnv = { PATH: process.env.PATH ?? "" };
  const MISSING = /missing SUPABASE_PROJECT_REF \/ SUPABASE_ACCESS_TOKEN/u;

  it("runs when invoked directly and refuses without credentials", () => {
    const result = spawnSync(process.execPath, [guardModulePath], { encoding: "utf8", env: bareEnv });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(MISSING);
    expect(result.stdout).toBe("");
  });

  it.each([
    ["an absolute path", (link: string) => ({ args: [join(link, "check-definer-acl.mjs")], cwd: undefined })],
    ["a relative path", (link: string) => ({ args: [join("scripts-link", "check-definer-acl.mjs")], cwd: dirname(link) })],
  ] as const)("still runs when reached through a symlinked scripts directory by %s", (_label, invocation) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-definer-entry-"));
    try {
      const link = join(dir, "scripts-link");
      try {
        symlinkSync(dirname(guardModulePath), link, "dir");
      } catch (error) {
        // Windows without the symlink privilege: nothing to exercise.
        if (process.platform === "win32") return;
        throw error;
      }
      const { args, cwd } = invocation(link);
      const result = spawnSync(process.execPath, args, { encoding: "utf8", env: bareEnv, cwd });
      // Exit 0 with no output would mean the entrypoint check skipped the guard entirely.
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(MISSING);
      expect(result.stdout).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs nothing when imported", () => {
    const probe = `await import(${JSON.stringify(pathToFileURL(guardModulePath).href)}); console.log("imported");`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { encoding: "utf8", env: bareEnv });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("imported\n");
    expect(result.stderr).toBe("");
  });
});

describe("check-definer-acl guard: disposable-PostgreSQL version gate", () => {
  it.each([
    ["initdb (PostgreSQL) 17.9 (Homebrew)", 17],
    ["initdb (PostgreSQL) 16.4", 16],
    ["initdb (PostgreSQL) 15.8 (Ubuntu 15.8-1.pgdg22.04+1)", 15],
    ["initdb (PostgreSQL) 14.13", 14],
    ["", 0],
    ["not a version", 0],
  ] as const)("reads %j as major %i", (output, major) => {
    expect(parsePgMajor(output)).toBe(major);
  });

  // Fake binaries on an isolated PATH stand in for a Homebrew postgresql@15 / @16 install.
  it.skipIf(process.platform === "win32" || (process.getuid?.() ?? 1) === 0).each([
    ["15.8", false],
    ["14.13", false],
    ["16.4", true],
  ] as const)("gates an initdb reporting %s to available=%s", (version, available) => {
    const bin = mkdtempSync(join(tmpdir(), "serai-fake-pg-"));
    try {
      for (const binary of ["initdb", "pg_ctl", "psql"]) {
        writeFileSync(join(bin, binary), `#!/bin/sh\necho "${binary} (PostgreSQL) ${version}"\n`, { mode: 0o755 });
      }
      expect(disposablePgGate({ PATH: bin })).toEqual({ available, major: Number(version.split(".")[0]) });
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("reports no cluster when the binaries are missing", () => {
    const empty = mkdtempSync(join(tmpdir(), "serai-no-pg-"));
    try {
      expect(disposablePgGate({ PATH: empty })).toEqual({ available: false, major: 0 });
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!pgGate.available)(`check-definer-acl guard: catalog queries on disposable PostgreSQL (C10; needs initdb ${PG_MIN_MAJOR}+ for WITH INHERIT FALSE, found ${pgGate.major || "none"})`, () => {
  const PORT = "55457";
  let root = "";
  let cleanupWatcher: ChildProcess | undefined;
  let psqlArgs: string[] = [];
  let childEnv: NodeJS.ProcessEnv = {};
  const run = (binary: string, argv: string[], input?: string): string => {
    try {
      return execFileSync(binary, argv, { input, env: childEnv, encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"] }).trim();
    } catch (error) {
      throw new Error(String((error as { stderr?: unknown }).stderr ?? error));
    }
  };
  const sql = (statement: string) => run("psql", psqlArgs, statement);
  const rowsOf = <T,>(query: string): T[] => JSON.parse(sql(`select coalesce(json_agg(x), '[]'::json) from (${query}) x`)) as T[];
  const definerRows = () => rowsOf<DefinerRow & { inventory_total: number }>(guard.DEFINER_ACL_SQL);
  const schemaRows = () => rowsOf<SchemaRow>(guard.SCHEMA_CREATE_SQL);
  const databaseRows = () => rowsOf<DatabaseRow>(guard.DATABASE_CREATE_SQL);
  const fn = (name: string) => `create function public.${name}() returns int language sql security definer set search_path = '' as $$ select 1 $$;`;
  const serviceOnly = (name: string) =>
    `${fn(name)} revoke execute on function public.${name}() from public; grant execute on function public.${name}() to service_role;`;

  beforeAll(() => {
    // The server's unix socket lives in this root and a socket path is capped near 104 bytes
    // (macOS), so a long TMPDIR falls back to /tmp, where this fixture lived before.
    const tmpBase = realpathSync(tmpdir());
    root = realpathSync(mkdtempSync(join(tmpBase.length <= 58 ? tmpBase : "/tmp", "serai-definer-acl-pg-")));
    childEnv = { ...pgEnv, HOME: root, USERPROFILE: root, TMPDIR: root };
    run("initdb", ["-D", join(root, "data"), "-A", "trust", "-U", "postgres", "--no-locale", "-E", "UTF8"]);
    run("pg_ctl", ["-D", join(root, "data"), "-l", join(root, "postgres.log"), "-o", `-F -p ${PORT} -k ${root} -c listen_addresses=''`, "-w", "start"]);
    // pg_ctl detaches postgres, so a hard-killed vitest parent cannot run afterAll. A detached
    // watcher owns that failure path and removes only this canonical mkdtemp root.
    cleanupWatcher = spawn(process.execPath, ["-e", `
      const { execFileSync } = require("node:child_process");
      const { rmSync } = require("node:fs");
      const [parent, root] = process.argv.slice(1);
      const timer = setInterval(() => {
        try { process.kill(Number(parent), 0); return; } catch {}
        clearInterval(timer);
        try { execFileSync("pg_ctl", ["-D", root + "/data", "-m", "immediate", "-w", "stop"], { stdio: "ignore" }); } catch {}
        rmSync(root, { recursive: true, force: true });
      }, 250);
    `, String(process.pid), root], { env: childEnv, detached: true, stdio: "ignore" });
    cleanupWatcher.unref();
    psqlArgs = ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-h", root, "-p", PORT, "-U", "postgres", "-d", "postgres"];
    sql(`create role anon nologin; create role authenticated nologin; create role service_role nologin;
      create schema authz; create schema graphql_public;
      ${serviceOnly("clean_definer")}
      ${serviceOnly("inherited_leak")}
      create role leaky nologin; grant execute on function public.inherited_leak() to leaky; grant leaky to anon;
      ${serviceOnly("noinherit_leak")}
      create role quiet nologin; grant execute on function public.noinherit_leak() to quiet;
      grant quiet to authenticated with inherit false;
      ${fn("public_default")}
      create function public.trigger_fn() returns trigger language plpgsql security definer set search_path = '' as $$ begin return null; end $$;`);
  }, 60_000);

  afterAll(() => {
    if (!root) return;
    try {
      run("pg_ctl", ["-D", join(root, "data"), "-m", "immediate", "-w", "stop"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      cleanupWatcher?.kill();
    }
  });

  it("reports effective EXECUTE per role, through memberships the ACL does not show", () => {
    const byName = new Map(definerRows().map((row) => [row.name, row]));
    expect(byName.get("clean_definer")!.effective_execute).toEqual(["service_role"]);
    expect(byName.get("inherited_leak")!.effective_execute).toEqual(["anon", "service_role"]);
    expect(byName.get("inherited_leak")!.acl).not.toMatch(/anon=/);
    expect(byName.get("noinherit_leak")!.effective_execute).toEqual(["authenticated", "service_role"]);
    expect(byName.get("public_default")!.acl).toBe("NULL");
    expect(byName.get("public_default")!.effective_execute).toEqual(["PUBLIC", "anon", "authenticated", "service_role"]);
  });

  it("sees the NOINHERIT membership that has_function_privilege on the member alone misses", () => {
    expect(sql("select has_function_privilege('authenticated', 'public.noinherit_leak()', 'EXECUTE')")).toBe("f");
    expect(sql("select has_function_privilege('quiet', 'public.noinherit_leak()', 'EXECUTE')")).toBe("t");
  });

  it("classifies the live-shaped rows: inherited and default-PUBLIC leaks flagged, the clean definer and the trigger not", () => {
    const rows = definerRows();
    expect(rows.every((row) => row.inventory_total === rows.length)).toBe(true);
    // Only the guard's named sentinels are missing from this toy catalog; the evidence columns are whole.
    expect(guard.inventoryCompletenessProblems(rows).every((problem) => problem.endsWith("is absent from the inventory"))).toBe(true);
    expect(guard.classifyDefinerAcl(rows).violations.map((v) => [v.object, v.reason])).toEqual([
      ["public.inherited_leak()", "anon can EXECUTE through an inherited role membership or ownership, without a direct grant"],
      ["public.noinherit_leak()", "authenticated can EXECUTE through an inherited role membership or ownership, without a direct grant"],
      ["public.public_default()", "grants EXECUTE to PUBLIC (default acl)"],
    ]);
  });

  it("deliberately flags a membership WITH INHERIT FALSE, SET FALSE, which conveys nothing (conservative)", () => {
    sql(`${serviceOnly("inert_membership")}
      create role inert nologin; grant execute on function public.inert_membership() to inert;
      grant inert to anon with inherit false, set false;`);
    try {
      // The server agrees anon can neither use nor become the role...
      expect(sql("select pg_has_role('anon', 'inert', 'USAGE')::text || ',' || pg_has_role('anon', 'inert', 'SET')::text")).toBe("false,false");
      // ...and the guard still reports it, by design: it errs toward blocking.
      const row = definerRows().find((candidate) => candidate.name === "inert_membership")!;
      expect(row.effective_execute).toEqual(["anon", "service_role"]);
      expect(guard.classifyDefinerAcl([row]).violations.map((v) => v.reason)).toEqual([
        "anon can EXECUTE through an inherited role membership or ownership, without a direct grant",
      ]);
    } finally {
      sql("drop function public.inert_membership(); revoke inert from anon; drop role inert");
    }
  });

  it("attests a clean schema inventory, then flags CREATE handed to PUBLIC or reached through a membership", () => {
    const clean = schemaRows();
    expect(guard.schemaInventoryProblems(clean)).toEqual([]);
    expect(clean.find((row) => row.schema === "public")!.holds_definer).toBe(true);
    expect(clean.some((row) => row.schema.startsWith("pg_temp") || row.schema.startsWith("pg_toast"))).toBe(false);
    expect(guard.classifySchemaCreate(clean)).toEqual([]);

    sql("grant create on schema public to public");
    try {
      expect(guard.classifySchemaCreate(schemaRows()).map((v) => [v.object, v.reason])).toEqual([
        ["schema public", "grants CREATE to PUBLIC, anon, authenticated; it holds SECURITY DEFINER functions, so an untrusted role can plant an object that shadows a name resolved through it"],
      ]);
    } finally {
      sql("revoke create on schema public from public");
    }

    sql("create role planter nologin; grant create on schema authz to planter; grant planter to authenticated with inherit false");
    try {
      expect(guard.classifySchemaCreate(schemaRows()).map((v) => [v.object, v.reason])).toEqual([
        ["schema authz", "grants CREATE to authenticated, so an untrusted role can plant an object that shadows a name resolved through it"],
      ]);
    } finally {
      sql("revoke planter from authenticated; drop owned by planter; drop role planter");
    }
    expect(guard.classifySchemaCreate(schemaRows())).toEqual([]);
  });

  it("reports the real schema owner, and exempts a listed schema only when the platform owner owns it", () => {
    sql(`create role supabase_admin nologin;
      create schema auth authorization supabase_admin; create schema storage;
      grant create on schema auth to authenticated; grant create on schema storage to authenticated;`);
    try {
      const rows = schemaRows();
      expect(guard.schemaInventoryProblems(rows)).toEqual([]);
      const owners = new Map(rows.map((row) => [row.schema, row.owner]));
      expect(owners.get("auth")).toBe("supabase_admin");
      expect(owners.get("storage")).toBe("postgres");
      expect(owners.get("public")).toBe("pg_database_owner");
      expect(guard.classifySchemaCreate(rows).map((v) => v.object)).toEqual(["schema storage"]);
      expect(guard.platformSchemaCreateNotes(rows)).toEqual([
        "schema auth (owned by supabase_admin) grants CREATE to authenticated: a platform-managed grant, not enforced by this guard",
      ]);

      // Re-owned to a project role, the same schema with the same grant is drift again.
      sql("alter schema auth owner to postgres");
      expect(guard.classifySchemaCreate(schemaRows()).map((v) => v.object)).toEqual(["schema auth", "schema storage"]);
    } finally {
      sql("drop schema auth; drop schema storage; drop role supabase_admin");
    }
    expect(guard.classifySchemaCreate(schemaRows())).toEqual([]);
  });

  it("attests a clean database row, then flags database CREATE handed to PUBLIC, granted directly or reached through a membership", () => {
    const clean = databaseRows();
    expect(clean).toEqual([{ database_name: "postgres", untrusted_create: [] }]);
    expect(guard.databaseCreateProblems(clean)).toEqual([]);
    expect(guard.classifyDatabaseCreate(clean)).toEqual([]);
    const flagged = () => guard.classifyDatabaseCreate(databaseRows()).map((v) => [v.object, v.reason]);
    const reason = (roles: string) => `grants CREATE to ${roles}, so an untrusted role can create a schema outside the schema ACL inventory`;

    sql("grant create on database postgres to public");
    try {
      expect(flagged()).toEqual([["database postgres", reason("PUBLIC, anon, authenticated")]]);
    } finally {
      sql("revoke create on database postgres from public");
    }

    sql("grant create on database postgres to anon");
    try {
      expect(flagged()).toEqual([["database postgres", reason("anon")]]);
    } finally {
      sql("revoke create on database postgres from anon");
    }

    sql("create role schema_maker nologin; grant create on database postgres to schema_maker; grant schema_maker to authenticated with inherit false");
    try {
      expect(sql("select has_database_privilege('authenticated', 'postgres', 'CREATE')")).toBe("f");
      expect(flagged()).toEqual([["database postgres", reason("authenticated")]]);
    } finally {
      sql("revoke schema_maker from authenticated; revoke create on database postgres from schema_maker; drop role schema_maker");
    }
    expect(databaseRows()).toEqual(clean);
  });

  it("reads the opt-in table grants: direct, to PUBLIC, and through a membership, on exposed-schema tables only", () => {
    const tableRows = () => rowsOf<TableGrantRow>(guard.TABLE_GRANT_SQL);
    const mine = () => tableRows().filter((row) => row.name.startsWith("tg_")).map((row) => [row.schema, row.name, row.untrusted_grants]);
    const flagged = () => guard.classifyTableGrants(tableRows()).filter((v) => v.object.includes(".tg_")).map((v) => [v.object, v.reason]);
    sql(`
      create schema tg_private;
      create table public.tg_clean (id int);
      create table public.tg_default (id int primary key);
      create table public.tg_parted (id int) partition by range (id);
      create view public.tg_view as select id from public.tg_clean;
      create table tg_private.tg_hidden (id int);
      grant select, insert, update, delete on public.tg_clean to anon, authenticated;
      grant all on public.tg_default, public.tg_view, tg_private.tg_hidden to anon, authenticated;
      grant truncate on public.tg_parted to authenticated;
    `);
    try {
      const rows = tableRows();
      expect(guard.tableGrantInventoryProblems(rows)).toEqual([]);
      // The view and the non-exposed schema's table are not in the inventory; row-level privileges
      // alone leave a table clean.
      expect(mine()).toEqual([
        ["public", "tg_clean", []],
        ["public", "tg_default", ["REFERENCES:anon", "REFERENCES:authenticated", "TRIGGER:anon", "TRIGGER:authenticated", "TRUNCATE:anon", "TRUNCATE:authenticated"]],
        ["public", "tg_parted", ["TRUNCATE:authenticated"]],
      ]);
      expect(flagged()).toEqual([
        ["table public.tg_default", `grants REFERENCES to anon, authenticated; TRIGGER to anon, authenticated; TRUNCATE to anon, authenticated${TABLE_GRANT_SUFFIX}`],
        ["table public.tg_parted", `grants TRUNCATE to authenticated${TABLE_GRANT_SUFFIX}`],
      ]);

      sql("revoke truncate, trigger, references on public.tg_default from anon, authenticated; revoke truncate on public.tg_parted from authenticated");
      expect(flagged()).toEqual([]);
      // What the revoke leaves is what PostgREST uses.
      expect(sql("select has_table_privilege('authenticated', 'public.tg_default', 'SELECT, INSERT, UPDATE, DELETE')")).toBe("t");

      sql("grant trigger on public.tg_clean to public");
      expect(flagged()).toEqual([["table public.tg_clean", `grants TRIGGER to PUBLIC, anon, authenticated${TABLE_GRANT_SUFFIX}`]]);
      sql("revoke trigger on public.tg_clean from public");

      sql("create role tg_truncator nologin; grant truncate on public.tg_clean to tg_truncator; grant tg_truncator to anon with inherit false");
      expect(sql("select has_table_privilege('anon', 'public.tg_clean', 'TRUNCATE')")).toBe("f");
      expect(flagged()).toEqual([["table public.tg_clean", `grants TRUNCATE to anon${TABLE_GRANT_SUFFIX}`]]);
    } finally {
      sql("drop view if exists public.tg_view; drop table if exists public.tg_clean, public.tg_default, public.tg_parted; drop schema if exists tg_private cascade; drop role if exists tg_truncator");
    }
    expect(tableRows().filter((row) => row.name.startsWith("tg_"))).toEqual([]);
  });
});
