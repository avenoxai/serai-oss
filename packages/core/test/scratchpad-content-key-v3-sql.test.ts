import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  computeScratchpadContentKeyV3,
  normalizeScratchpadTitleV2
} from "../src/scratchpad.js";
import type { ScratchpadNoteKind, UUID } from "../src/types.js";

// The claim-rehome trigger recomputes the content key in SQL and fails closed (SQLSTATE 22023)
// when its recomputation of the OLD key disagrees with the persisted one. A TS/SQL divergence in
// the V3 twin therefore does not degrade quietly: it aborts every claim of a workspace holding a
// V3 note. This suite executes the migration against a disposable PostgreSQL instance and compares
// the SQL result with computeScratchpadContentKeyV3 byte for byte.

const MIGRATION = "20260906120000_scratchpad_content_key_v3.sql";
const V2_MIGRATION = "20260816160000_scratchpad_content_key_v2_claim_rehome.sql";
const DISPOSABLE_POSTGRES_PORT = "55434";
const MAX_PORTABLE_UNIX_SOCKET_PATH_BYTES = 103;

function migrationSql(name: string): string {
  return readFileSync(
    join(import.meta.dirname, "..", "..", "..", "supabase", "migrations", name),
    "utf8"
  );
}

const sql = migrationSql(MIGRATION);
const v2Sql = migrationSql(V2_MIGRATION);

function doBlocks(source: string): string[] {
  const blocks: string[] = [];
  let cursor = source.indexOf("do $migration$");
  while (cursor >= 0) {
    const end = source.indexOf("$migration$;", cursor + "do $migration$".length);
    expect(end, "unterminated DO block").toBeGreaterThan(cursor);
    blocks.push(source.slice(cursor, end + "$migration$;".length));
    cursor = source.indexOf("do $migration$", end);
  }
  return blocks;
}

const migrationBlocks = doBlocks(sql);
const keyFunctionBlock = migrationBlocks[0] ?? "";
const triggerFunctionBlock = migrationBlocks[1] ?? "";

describe("scratchpad content key V3 migration shape", () => {
  it("is present and ordered after its V2 dependency", () => {
    const migrationsDir = join(import.meta.dirname, "..", "..", "..", "supabase", "migrations");
    const versions = readdirSync(migrationsDir)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => name.slice(0, 14))
      .sort();
    expect(versions).toContain(MIGRATION.slice(0, 14));
    expect(versions).toContain(V2_MIGRATION.slice(0, 14));
    expect(MIGRATION.slice(0, 14) > V2_MIGRATION.slice(0, 14)).toBe(true);
  });

  it("ships both function definitions through the linked-transport DO wrapper", () => {
    expect(migrationBlocks).toHaveLength(2);
    expect(keyFunctionBlock).toContain(
      "execute $definition$\ncreate or replace function public.scratchpad_content_key_v3_sql("
    );
    expect(keyFunctionBlock).toContain("execute $revoke$\nrevoke execute on function public.scratchpad_content_key_v3_sql(");
    expect(triggerFunctionBlock).toContain(
      "execute $definition$\ncreate or replace function public.rekey_scratchpad_note_on_claim()"
    );
    expect(triggerFunctionBlock).toContain(
      "execute $revoke$\nrevoke execute on function public.rekey_scratchpad_note_on_claim()"
    );
  });

  it("closes execution to public, anon and authenticated for the new helper", () => {
    expect(sql).toMatch(
      /revoke execute on function public\.scratchpad_content_key_v3_sql\([\s\S]*?\) from public, anon, authenticated;/u
    );
    expect(sql).not.toMatch(/grant execute on function public\.scratchpad_content_key_v3_sql/u);
    expect(sql).not.toMatch(/security definer/iu);
  });

  it("hashes the eight-slot V3 tuple with no stable-facet discriminator", () => {
    expect(keyFunctionBlock).toContain("to_jsonb('scratchpad-content-v3'::text)::text");
    expect(keyFunctionBlock).not.toContain("v_has_stable_facet");
    expect(keyFunctionBlock).not.toContain("body-fallback");
    // Seven `||','||` separators frame exactly eight slots.
    expect(keyFunctionBlock.match(/\|\| ','/gu)).toHaveLength(7);
    expect(keyFunctionBlock).toContain("|| to_jsonb(v_body)::text");
  });

  it("mirrors every normalizeScratchpadContentV1 step in SQL", () => {
    expect(keyFunctionBlock).toContain("normalize(coalesce(p_body, ''), NFC)");
    expect(keyFunctionBlock).toContain("replace(replace(v_body, E'\\r\\n', E'\\n'), E'\\r', E'\\n')");
    expect(keyFunctionBlock).toContain("regexp_replace(v_body, '[' || c_line_ws || ']+$', '', 'gn')");
    expect(keyFunctionBlock).toContain("btrim(v_body, c_line_ws || E'\\n')");
  });

  it("admits version 3 and keeps the version 1 and 2 branches byte-identical to the V2 migration", () => {
    expect(triggerFunctionBlock).toContain("old.normalization_version not in (1, 2, 3)");
    expect(v2Sql).toContain("old.normalization_version not in (1, 2)");

    for (const preserved of [
      "v_new_content_key := public.scratchpad_content_key_v1_sql(",
      "scratchpad V2 claim rehome requires persisted content-key facets",
      "scratchpad V2 claim rehome facets do not match the persisted content key",
      "v_tool_name := nullif(old.metadata #>> '{scratchpadContentKeyV2,toolName}', '');",
      "v_title := nullif(old.metadata #>> '{scratchpadContentKeyV2,title}', '');"
    ]) {
      expect(v2Sql, `V2 migration baseline: ${preserved}`).toContain(preserved);
      expect(triggerFunctionBlock, `preserved in V3 migration: ${preserved}`).toContain(preserved);
    }

    expect(triggerFunctionBlock).toContain("scratchpad V3 claim rehome requires persisted content-key facets");
    expect(triggerFunctionBlock).toContain("scratchpad V3 claim rehome facets do not match the persisted content key");
    expect(triggerFunctionBlock.match(/public\.scratchpad_content_key_v2_sql\(/gu)).toHaveLength(2);
    expect(triggerFunctionBlock.match(/public\.scratchpad_content_key_v3_sql\(/gu)).toHaveLength(2);
    expect(triggerFunctionBlock.match(/errcode = '22023'/gu)).toHaveLength(4);
  });

  it("stays forward-only: no data rewrite, no drop, no table change", () => {
    const statements = sql.toLowerCase();
    expect(statements).not.toContain("update public.scratchpad_notes set");
    expect(statements).not.toContain("drop function");
    expect(statements).not.toContain("drop trigger");
    expect(statements).not.toContain("alter table");
    expect(statements).not.toContain("create table");
  });
});

const REQUIRED_POSTGRES_BINARIES = ["postgres", "initdb", "pg_ctl", "psql"] as const;

function disposableExecutableEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    PGOPTIONS: "-c client_min_messages=warning",
    PGTZ: "UTC"
  };
}

function disposablePostgresAvailable(): boolean {
  if (process.platform === "win32" || (process.getuid?.() ?? 1) === 0) return false;
  const probeHome = mkdtempSync(join(tmpdir(), "serai-sp-pg-probe-"));
  try {
    const env = disposableExecutableEnvironment(probeHome);
    return REQUIRED_POSTGRES_BINARIES.every((binary) =>
      spawnSync(binary, ["--version"], { env, stdio: "ignore" }).status === 0
    );
  } finally {
    rmSync(probeHome, { force: true, recursive: true });
  }
}

const localPostgresAvailable = disposablePostgresAvailable();
const describePostgres = localPostgresAvailable ? describe : describe.skip;

interface DisposablePostgres {
  sql: (statement: string) => string;
  stop: () => void;
}

function executableFailure(error: unknown): Error {
  const failure = error as Error & { stderr?: Buffer | string };
  const stderr = String(failure.stderr ?? "").trim();
  return new Error(stderr || failure.message);
}

function runExecutable(command: string, args: string[], fixtureHome: string, input?: string): string {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      env: disposableExecutableEnvironment(fixtureHome),
      input,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60_000
    });
  } catch (error) {
    throw executableFailure(error);
  }
}

function createDisposablePostgresSocketDirectory(): string {
  const socketBase = process.platform === "win32" ? tmpdir() : "/tmp";
  const socket = mkdtempSync(join(socketBase, "serai-sp-pg-s-"));
  const socketFile = join(socket, `.s.PGSQL.${DISPOSABLE_POSTGRES_PORT}`);
  if (Buffer.byteLength(socketFile, "utf8") > MAX_PORTABLE_UNIX_SOCKET_PATH_BYTES) {
    rmSync(socket, { force: true, recursive: true });
    throw new Error(
      `Disposable PostgreSQL socket path exceeds ${MAX_PORTABLE_UNIX_SOCKET_PATH_BYTES} bytes`
    );
  }
  return socket;
}

function startDisposablePostgres(): DisposablePostgres {
  const root = mkdtempSync(join(tmpdir(), "serai-sp-pg-"));
  const data = join(root, "data");
  const home = join(root, "home");
  const log = join(root, "postgres.log");
  let socket = "";
  let started = false;
  mkdirSync(home, { recursive: true });
  try {
    socket = createDisposablePostgresSocketDirectory();
    runExecutable("initdb", [
      "--pgdata", data,
      "--auth", "trust",
      "--username", "postgres",
      "--encoding", "UTF8",
      "--no-locale"
    ], home);
    runExecutable("pg_ctl", [
      "-D", data,
      "-l", log,
      "-o", `-F -p ${DISPOSABLE_POSTGRES_PORT} -k ${socket} -c listen_addresses=''`,
      "-w",
      "start"
    ], home);
    started = true;
    return {
      sql: (statement: string): string => runExecutable("psql", [
        "-X",
        "-qAt",
        "-v", "ON_ERROR_STOP=1",
        "-h", socket,
        "-p", DISPOSABLE_POSTGRES_PORT,
        "-U", "postgres",
        "-d", "postgres"
      ], home, statement),
      stop: () => {
        try {
          if (started) {
            runExecutable("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"], home);
            started = false;
          }
        } finally {
          rmSync(root, { force: true, recursive: true });
          rmSync(socket, { force: true, recursive: true });
        }
      }
    };
  } catch (error) {
    if (started) {
      try {
        runExecutable("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"], home);
      } catch {
        // Preserve the original setup failure; this directory is an isolated test fixture.
      }
    }
    rmSync(root, { force: true, recursive: true });
    if (socket) rmSync(socket, { force: true, recursive: true });
    throw error;
  }
}

// Enough of the live shape for `public.scratchpad_notes%rowtype` and the two older key twins to
// resolve, so the whole migration — trigger function included — is compiled by PostgreSQL.
const DISPOSABLE_SCHEMA_SQL = `
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create role anon;
create role authenticated;
create role service_role;

create table public.scratchpad_notes (
  id uuid primary key,
  workspace_id uuid not null,
  project_id uuid,
  kind text not null,
  area text,
  severity text,
  status text not null default 'open',
  body text not null,
  labels text[] not null default '{}'::text[],
  metadata jsonb not null default '{}'::jsonb,
  content_key text,
  normalization_version integer,
  occurrence_count integer not null default 1,
  duplicate_of_id uuid,
  first_seen_at timestamptz,
  last_seen_at timestamptz,
  reporter_actor_ids uuid[] not null default '{}'::uuid[],
  reporter_surfaces text[] not null default '{}'::text[],
  source_receipt_ids uuid[] not null default '{}'::uuid[],
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
`;

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111" as UUID;
const OTHER_WORKSPACE_ID = "11111111-1111-4111-8111-111111111112" as UUID;
const PROJECT_ID = "22222222-2222-4222-8222-222222222222" as UUID;

interface ParityCase {
  name: string;
  workspaceId: UUID;
  projectId: UUID | null;
  kind: ScratchpadNoteKind;
  /** Already NFC/trim-normalized, exactly as the note's `area` column stores it. */
  area: string | null;
  /** Already normalized, exactly as metadata.scratchpadContentKeyV2.toolName stores it. */
  toolName: string | null;
  /** Raw explicit title; the SQL side receives normalizeScratchpadTitleV2 of it. */
  title: string | null;
  body: string;
}

const PARITY_CASES: ParityCase[] = [
  {
    name: "every facet present",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    kind: "bug",
    area: "tool:github.push_branch",
    toolName: "github.push_branch",
    title: "Tool issue: github.push_branch",
    body: "The push failed with a 403 from the remote."
  },
  {
    name: "global scope (null project)",
    workspaceId: WORKSPACE_ID,
    projectId: null,
    kind: "friction",
    area: "cli",
    toolName: null,
    title: null,
    body: "Global-scope observation with no project."
  },
  {
    name: "no stable facet at all",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    kind: "idea",
    area: null,
    toolName: null,
    title: null,
    body: "Body-only identity, the former V2 body-fallback shape."
  },
  {
    name: "CRLF, trailing spaces and tabs inside the body",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    kind: "bug",
    area: "tool:hub.invoke_tool",
    toolName: "hub.invoke_tool",
    title: "Retry storm on invoke",
    body: "  first line   \r\n\tsecond line \t\r\nthird\n\n"
  },
  {
    name: "non-ASCII trailing whitespace and framing newlines",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    kind: "friction",
    area: "memory",
    toolName: null,
    title: null,
    body: "\n\u00A0 line with exotic trailing whitespace\u00A0\u3000\nsecond\u2028\n\u00A0\n"
  },
  {
    name: "NFD input that must fold to NFC",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    kind: "praise",
    area: "docs",
    toolName: null,
    title: "Cafe\u0301 notes",
    body: "Cafe\u0301 latte re\u0301sume\u0301 body."
  },
  {
    name: "title carrying digits and punctuation",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    kind: "bug",
    area: "tool:github.push_branch",
    toolName: "github.push_branch",
    title: "Lane-2 failure (attempt 17): timeout",
    body: "Same prose, different title."
  },
  {
    name: "quote-heavy body that must survive JSON string framing",
    workspaceId: OTHER_WORKSPACE_ID,
    projectId: PROJECT_ID,
    kind: "bug",
    area: "tool:hub.invoke_tool",
    toolName: "hub.invoke_tool",
    title: 'He said "it\'s broken", then \\ escaped',
    body: 'Body with "double", \'single\', a backslash \\ and a tab\there.'
  },
  {
    name: "whitespace-only body normalizes to the empty string on both sides",
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    kind: "friction",
    area: "cli",
    toolName: null,
    title: null,
    body: "  \r\n \t \n"
  }
];

function sqlLiteral(value: string | null): string {
  if (value === null) return "null";
  // E'' so the literal control characters below survive psql's parser unambiguously.
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll("'", "''")
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n")
    .replaceAll("\t", "\\t");
  return `E'${escaped}'`;
}

function sqlUuid(value: UUID | null): string {
  return value === null ? "null::uuid" : `'${value}'::uuid`;
}

describePostgres("scratchpad_content_key_v3_sql matches computeScratchpadContentKeyV3", () => {
  let postgres: DisposablePostgres;

  beforeAll(() => {
    postgres = startDisposablePostgres();
    postgres.sql(DISPOSABLE_SCHEMA_SQL);
    // The V2 migration supplies the V1/V2 twins the replacement trigger still calls.
    postgres.sql(v2Sql.slice(0, v2Sql.indexOf("create or replace function public.rekey_scratchpad_note_on_claim()")));
    postgres.sql(migrationSql("20260721222000_scratchpad_claim_rehome_keys.sql")
      .slice(0, migrationSql("20260721222000_scratchpad_claim_rehome_keys.sql")
        .indexOf("create or replace function public.rekey_scratchpad_note_on_claim()")));
    postgres.sql(sql);
  }, 120_000);

  afterAll(() => {
    postgres?.stop();
  });

  it("compiles the whole migration, including the replacement trigger function", () => {
    const functions = postgres.sql(
      "select proname from pg_proc where proname in ('scratchpad_content_key_v3_sql', 'rekey_scratchpad_note_on_claim') order by proname;"
    ).trim().split("\n");
    expect(functions).toEqual(["rekey_scratchpad_note_on_claim", "scratchpad_content_key_v3_sql"]);
  });

  it("revokes the new helper from public, anon and authenticated", () => {
    const grants = postgres.sql(
      "select coalesce(array_to_string(proacl, ','), '<default>') from pg_proc where proname = 'scratchpad_content_key_v3_sql';"
    ).trim();
    // A null ACL means the PostgreSQL default, under which PUBLIC may execute.
    expect(grants).not.toBe("<default>");
    // A PUBLIC grant is an ACL entry with an empty grantee, i.e. one starting with "=".
    expect(grants).not.toMatch(/(^|,)=/u);
    expect(grants).not.toContain("anon=");
    expect(grants).not.toContain("authenticated=");
  });

  it.each(PARITY_CASES.map((parityCase) => [parityCase.name, parityCase] as const))(
    "agrees with TypeScript for %s",
    (_name, parityCase) => {
      const expected = computeScratchpadContentKeyV3({
        workspaceId: parityCase.workspaceId,
        projectId: parityCase.projectId,
        kind: parityCase.kind,
        area: parityCase.area,
        toolName: parityCase.toolName,
        title: parityCase.title,
        body: parityCase.body
      });
      const actual = postgres.sql(`select public.scratchpad_content_key_v3_sql(
        ${sqlUuid(parityCase.workspaceId)},
        ${sqlUuid(parityCase.projectId)},
        ${sqlLiteral(parityCase.kind)},
        ${sqlLiteral(parityCase.area)},
        ${sqlLiteral(parityCase.toolName)},
        ${sqlLiteral(normalizeScratchpadTitleV2(parityCase.title) ?? null)},
        ${sqlLiteral(parityCase.body)}
      );`).trim();

      expect(actual).toMatch(/^[0-9a-f]{64}$/u);
      expect(actual).toBe(expected);
    }
  );

  it("pins the exact fixture hash documented in the migration header", () => {
    const documented = sql.match(/^--\s+=> ([0-9a-f]{64})$/mu)?.[1];
    const expected = computeScratchpadContentKeyV3({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      kind: "bug",
      area: " tool:github.push_branch ",
      toolName: " github.push_branch ",
      title: "Tool issue: github.push_branch",
      body: "  first line   \r\n\tsecond line \n\n"
    });
    const actual = postgres.sql(
      "select public.scratchpad_content_key_v3_sql('11111111-1111-4111-8111-111111111111'::uuid," +
      "'22222222-2222-4222-8222-222222222222'::uuid,'bug',' tool:github.push_branch '," +
      "' github.push_branch ','tool issue github push branch'," +
      "E'  first line   \\r\\n\\tsecond line \\n\\n');"
    ).trim();

    expect(documented).toBe(expected);
    expect(actual).toBe(expected);
  });

  it("keeps genuine repeats colliding and distinct bodies apart on the SQL side too", () => {
    const key = (body: string): string => postgres.sql(`select public.scratchpad_content_key_v3_sql(
      ${sqlUuid(WORKSPACE_ID)}, ${sqlUuid(PROJECT_ID)}, 'bug', 'tool:github.push_branch',
      'github.push_branch', 'tool issue github push branch', ${sqlLiteral(body)});`).trim();

    const canonical = key("The push failed with a 403.");
    expect(key("The push failed with a 403.  \r\n")).toBe(canonical);
    expect(key("\nThe push failed with a 403.")).toBe(canonical);
    expect(key("The push failed with a 404.")).not.toBe(canonical);
  });

  it("separates scope, kind and facet dimensions independently", () => {
    const base: {
      workspaceId: UUID;
      projectId: UUID | null;
      kind: ScratchpadNoteKind;
      area: string;
      toolName: string;
      title: string;
      body: string;
    } = {
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      kind: "bug",
      area: "tool:github.push_branch",
      toolName: "github.push_branch",
      title: "tool issue github push branch",
      body: "One body."
    };
    const key = (overrides: Partial<typeof base>): string => {
      const merged = { ...base, ...overrides };
      return postgres.sql(`select public.scratchpad_content_key_v3_sql(
        ${sqlUuid(merged.workspaceId)}, ${sqlUuid(merged.projectId)}, ${sqlLiteral(merged.kind)},
        ${sqlLiteral(merged.area)}, ${sqlLiteral(merged.toolName)}, ${sqlLiteral(merged.title)},
        ${sqlLiteral(merged.body)});`).trim();
    };

    const canonical = key({});
    expect(key({ workspaceId: OTHER_WORKSPACE_ID })).not.toBe(canonical);
    expect(key({ projectId: null })).not.toBe(canonical);
    expect(key({ kind: "friction" })).not.toBe(canonical);
    expect(key({ area: "tool:github.other" })).not.toBe(canonical);
    expect(key({ toolName: "github.other" })).not.toBe(canonical);
    expect(key({ title: "another title" })).not.toBe(canonical);
    expect(key({ body: "Another body." })).not.toBe(canonical);
  });
});
