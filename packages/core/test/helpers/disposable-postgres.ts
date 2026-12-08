// A disposable PostgreSQL that provisions ITSELF, so a behavioural SQL proof runs on an ordinary
// gate instead of only when SERAI_DB02_* is exported.
//
// `context-exposure-citation-use-sql.test.ts` established this shape (probe for the binaries,
// `initdb` into a temp dir, `pg_ctl` on a private socket, `afterAll` stops it). This module adds the
// part that file did not need: the Supabase-managed objects the Serai migration chain dereferences
// but never creates, and a helper that applies the WHOLE tracked chain. Applying the real chain —
// rather than a hand-written fixture schema — is the point: a fixture drifts from production the
// first time someone adds a column, whereas the chain IS production's definition. On a dev Mac
// the full 266-file chain applies in ~1.5 s through one psql session (~7.4 s with a psql process
// per file) on top of a ~0.5 s cluster bring-up.
//
// Deliberately NOT wired into `context-exposure-citation-use-sql.test.ts`: that file is under
// active review by another lane, and a shared-helper refactor there is not this lane's change.

import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLUSTER_DIR_PREFIX = "serai-chain-pg-";
const SOCKET_DIR_PREFIX = "serai-chain-pg-s-";
const PROBE_DIR_PREFIX = "serai-pg-probe-";
/** The socket directory lives here, not under `tmpdir()`: a macOS `tmpdir()` is too long for a socket path. */
const SOCKET_DIR_PARENT = "/tmp";
/**
 * Exactly the names `mkdtempSync` gives this module's three prefixes: the prefix plus six
 * alphanumerics. Anything looser could match a directory some other tool created.
 */
const OWN_TEMP_DIR_NAME = new RegExp(`^(?:${CLUSTER_DIR_PREFIX}(?:s-)?|${PROBE_DIR_PREFIX})[A-Za-z0-9]{6}$`);
export const STALE_DISPOSABLE_DIR_MAX_AGE_MS = 60 * 60 * 1000;

export interface StaleDisposableSweepInput {
  /** Directories whose DIRECT children are considered. */
  roots: readonly string[];
  /** Injected clock, epoch milliseconds. */
  now: number;
  /** The current uid; `undefined` (a platform without uids) sweeps nothing. */
  uid: number | undefined;
  maxAgeMs?: number;
  /** Injected liveness probe; defaults to signal 0. */
  isProcessAlive?: (pid: number) => boolean;
}

export interface StaleDisposableSweepResult {
  removed: string[];
  /** Own-named entries left in place, each with the reason. */
  kept: Array<{ path: string; reason: "not-a-directory" | "foreign-owner" | "too-recent" | "live-postmaster" | "remove-failed" }>;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid exists but belongs to someone else. Still alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Reads the pid on the first line of a postmaster pid/lock file. The file is opened O_NOFOLLOW and
 * must be a regular file owned by `uid`, so a planted symlink is never read through. An unreadable
 * or malformed file yields `undefined`.
 */
function readOwnedPidFile(path: string, uid: number): number | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || stats.uid !== uid || stats.size > 4096) return undefined;
    const firstLine = readFileSync(descriptor, "utf8").split("\n", 1)[0]?.trim() ?? "";
    return /^[1-9]\d{0,9}$/.test(firstLine) ? Number(firstLine) : undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

/** The pids a cluster or socket directory names as its running postmaster. */
function postmasterPids(directory: string, uid: number): number[] {
  const candidates = [join(directory, "data", "postmaster.pid")];
  try {
    for (const name of readdirSync(directory)) {
      if (/^\.s\.PGSQL\.\d+\.lock$/.test(name)) candidates.push(join(directory, name));
    }
  } catch {
    // An unreadable directory names no postmaster; ownership was already checked by the caller.
  }
  return candidates.flatMap((file) => {
    const pid = readOwnedPidFile(file, uid);
    return pid === undefined ? [] : [pid];
  });
}

/**
 * Removes the temp directories a KILLED earlier run of this module left behind. `stop()` and the
 * exit/signal hooks below cover every orderly ending; SIGKILL and a host crash cover none, and the
 * directories then accumulate for as long as the machine stays up.
 *
 * An entry is removed only when every one of these holds, each checked with `lstat` so a symlink is
 * never followed: it is a direct child of a given root, its name is exactly one this module
 * generates, it is a real directory, the current uid owns it, both its modification and its
 * status-change time are more than `maxAgeMs` in the past, and no pid file inside it names a live
 * process. A cluster that is still running is therefore left alone however old it is. Nothing here
 * throws: a sweep that cannot finish must not fail the suite that asked for a database.
 */
export function sweepStaleDisposablePostgresDirs(input: StaleDisposableSweepInput): StaleDisposableSweepResult {
  const result: StaleDisposableSweepResult = { removed: [], kept: [] };
  const uid = input.uid;
  if (uid === undefined) return result;
  const maxAgeMs = input.maxAgeMs ?? STALE_DISPOSABLE_DIR_MAX_AGE_MS;
  const alive = input.isProcessAlive ?? processAlive;
  for (const root of new Set(input.roots)) {
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!OWN_TEMP_DIR_NAME.test(name)) continue;
      const path = join(root, name);
      let stats;
      try {
        stats = lstatSync(path);
      } catch {
        continue;
      }
      if (!stats.isDirectory()) {
        result.kept.push({ path, reason: "not-a-directory" });
      } else if (stats.uid !== uid) {
        result.kept.push({ path, reason: "foreign-owner" });
      } else if (!(input.now - Math.max(stats.mtimeMs, stats.ctimeMs) > maxAgeMs)) {
        result.kept.push({ path, reason: "too-recent" });
      } else if (postmasterPids(path, uid).some((pid) => alive(pid))) {
        result.kept.push({ path, reason: "live-postmaster" });
      } else {
        try {
          rmSync(path, { recursive: true, force: true });
          result.removed.push(path);
        } catch {
          result.kept.push({ path, reason: "remove-failed" });
        }
      }
    }
  }
  return result;
}

/** The slice of `process` the cleanup registry needs; injected so a test never signals itself. */
export interface CleanupProcess {
  pid: number;
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
  listenerCount(event: string): number;
  kill(pid: number, signal: NodeJS.Signals): unknown;
}

const CLEANUP_SIGNALS = ["SIGINT", "SIGTERM"] as const;

/**
 * Runs registered cleanups when the process ends without a test's `afterAll` having run: on a
 * normal `exit`, and on SIGINT/SIGTERM. Listeners are installed with the first registration and
 * removed with the last, so an idle registry leaves the process's signal handling untouched.
 *
 * Installing a signal listener replaces Node's default "terminate" action, so after cleaning up the
 * handler removes itself and, when no other listener is left to own the decision, re-sends the same
 * signal: the process still dies by that signal and its parent sees the true cause. Every cleanup
 * runs at most once and one that throws does not stop the rest.
 */
export function createDisposableCleanupRegistry(target: CleanupProcess): {
  register(cleanup: () => void): () => void;
  pending(): number;
} {
  const cleanups = new Set<() => void>();
  let installed = false;
  const runAll = (): void => {
    for (const cleanup of [...cleanups]) {
      cleanups.delete(cleanup);
      try {
        cleanup();
      } catch {
        // Best effort at teardown: the remaining fixtures still deserve their cleanup.
      }
    }
  };
  const signalHandlers = new Map<NodeJS.Signals, () => void>();
  const onExit = (): void => {
    runAll();
    uninstall();
  };
  function uninstall(): void {
    if (!installed) return;
    installed = false;
    target.removeListener("exit", onExit);
    for (const [signal, handler] of signalHandlers) target.removeListener(signal, handler);
    signalHandlers.clear();
  }
  function install(): void {
    if (installed) return;
    installed = true;
    target.on("exit", onExit);
    for (const signal of CLEANUP_SIGNALS) {
      const handler = (): void => {
        runAll();
        uninstall();
        if (target.listenerCount(signal) === 0) target.kill(target.pid, signal);
      };
      signalHandlers.set(signal, handler);
      target.on(signal, handler);
    }
  }
  return {
    register(cleanup) {
      cleanups.add(cleanup);
      install();
      return () => {
        cleanups.delete(cleanup);
        if (cleanups.size === 0) uninstall();
      };
    },
    pending: () => cleanups.size
  };
}

const processCleanupRegistry = createDisposableCleanupRegistry(process);
let startTimeSweepDone = false;

/** Once per process, before the first cluster: clear what a killed earlier run left behind. */
function sweepStaleDirsOnce(): void {
  if (startTimeSweepDone) return;
  startTimeSweepDone = true;
  try {
    const roots = [tmpdir(), SOCKET_DIR_PARENT].flatMap((root) => {
      try {
        return [realpathSync(root)];
      } catch {
        return [];
      }
    });
    sweepStaleDisposablePostgresDirs({ roots, now: Date.now(), uid: process.getuid?.() });
  } catch {
    // Never let housekeeping fail the suite that asked for a database.
  }
}

/** A unix socket path may not exceed this; the temp dir plus `.s.PGSQL.<port>` must fit. */
const MAX_SOCKET_PATH_BYTES = 103;
const REQUIRED_BINARIES = ["postgres", "initdb", "pg_ctl", "psql"] as const;
const MIGRATION_MARKER = "__SERAI_MIGRATION_FILE__";

/**
 * The Supabase-managed surface the chain reads but does not own: the three PostgREST roles, the
 * `auth`/`extensions`/`realtime`/`storage` schemas, `auth.users` + `auth.uid()/role()/email()`,
 * no-op realtime broadcast stubs (the hub sync bus swallows their absence, but a stub keeps the
 * fixture off that rescue path) and the two storage tables one migration seeds a bucket into.
 *
 * It also installs a TEXT-BACKED `vector` shim. pgvector is not part of a stock PostgreSQL install,
 * and a test may not reach the network to fetch it. The chain needs `vector(N)` to exist as a
 * storable, typmod-carrying type and needs `hnsw`/`ivfflat` index DDL to succeed; it never asks this
 * fixture to rank by distance. The shim is installed UNCONDITIONALLY — including on a machine that
 * does have pgvector — so the fixture behaves identically everywhere. What it therefore cannot
 * prove: ANN ranking, index selection, or distance-operator semantics. Nothing here asserts those.
 */
const SUPABASE_BOOTSTRAP = `
do $roles$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin noinherit; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin noinherit; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin noinherit bypassrls; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticator') then create role authenticator login noinherit; end if;
end;
$roles$;
grant anon, authenticated, service_role to authenticator;

create schema if not exists extensions;
create schema if not exists auth;
create schema if not exists realtime;
create schema if not exists storage;
create schema if not exists graphql_public;
grant usage on schema extensions to postgres, anon, authenticated, service_role;
grant usage on schema auth to postgres, anon, authenticated, service_role;
grant usage on schema realtime to postgres, anon, authenticated, service_role;
grant usage on schema storage to postgres, anon, authenticated, service_role;
grant usage on schema graphql_public to postgres, anon, authenticated, service_role;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;

create type public.vector;
create function public.vector_in(cstring) returns public.vector
  language internal immutable strict parallel safe as 'textin';
create function public.vector_out(public.vector) returns cstring
  language internal immutable strict parallel safe as 'textout';
create function public.vector_typmod_in(cstring[]) returns integer
  language internal immutable strict parallel safe as 'varchartypmodin';
create function public.vector_typmod_out(integer) returns cstring
  language internal immutable strict parallel safe as 'varchartypmodout';
create type public.vector (
  input = public.vector_in, output = public.vector_out,
  typmod_in = public.vector_typmod_in, typmod_out = public.vector_typmod_out,
  internallength = variable, storage = extended, category = 'U'
);
create cast (text as public.vector) with inout as assignment;
create cast (public.vector as text) with inout as assignment;
create cast (character varying as public.vector) with inout as assignment;
-- Byte-wise and collation-free: the shim type carries no collation, so text's collation-sensitive
-- equality and hashing raise 42P22 ("could not determine which collation to use").
create function public.vector_eq(public.vector, public.vector) returns boolean
  language internal immutable strict parallel safe as 'byteaeq';
create function public.vector_hash(public.vector) returns integer
  language internal immutable strict parallel safe as 'hashvarlena';
create function public.vector_hash_extended(public.vector, bigint) returns bigint
  language internal immutable strict parallel safe as 'hashvarlenaextended';
create operator public.= (
  leftarg = public.vector, rightarg = public.vector, procedure = public.vector_eq,
  commutator = operator(public.=), restrict = eqsel, join = eqjoinsel, hashes
);
-- Hash-handled, because a hash index has no tuple-size ceiling: a 1536-dimension literal is ~3 KB,
-- past btree's 2704-byte limit, and several chain migrations index an embedding column.
create access method hnsw type index handler hashhandler;
create access method ivfflat type index handler hashhandler;
create operator class vector_cosine_ops default for type public.vector using hnsw as
  operator 1 public.= (public.vector, public.vector),
  function 1 public.vector_hash(public.vector),
  function 2 public.vector_hash_extended(public.vector, bigint);
create operator class vector_cosine_ops default for type public.vector using ivfflat as
  operator 1 public.= (public.vector, public.vector),
  function 1 public.vector_hash(public.vector),
  function 2 public.vector_hash_extended(public.vector, bigint);
create function public.vector_cosine_distance(public.vector, public.vector) returns double precision
  language sql immutable strict parallel safe
  as $vec$ select case when $1::text = $2::text then 0::float8 else 1::float8 end $vec$;
create function public.vector_l2_distance(public.vector, public.vector) returns double precision
  language sql immutable strict parallel safe
  as $vec$ select case when $1::text = $2::text then 0::float8 else 1::float8 end $vec$;
create operator public.<=> (leftarg = public.vector, rightarg = public.vector, procedure = public.vector_cosine_distance);
create operator public.<-> (leftarg = public.vector, rightarg = public.vector, procedure = public.vector_l2_distance);
-- \`create extension if not exists vector\` must become a no-op: the control file is absent, so the
-- catalogue row is pre-seeded. Disposable cluster only.
insert into pg_catalog.pg_extension (
  oid, extname, extowner, extnamespace, extrelocatable, extversion, extconfig, extcondition
) values (
  (select max(oid)::int + 1 from pg_catalog.pg_extension), 'vector',
  (select oid from pg_catalog.pg_roles where rolname = current_user),
  (select oid from pg_catalog.pg_namespace where nspname = 'public'),
  false, '0.0.0-shim', null, null
);

create table auth.users (
  instance_id uuid, id uuid primary key, aud varchar(255), role varchar(255), email varchar(255),
  encrypted_password varchar(255), email_confirmed_at timestamptz, invited_at timestamptz,
  confirmation_token varchar(255), confirmation_sent_at timestamptz, recovery_token varchar(255),
  recovery_sent_at timestamptz, last_sign_in_at timestamptz, raw_app_meta_data jsonb,
  raw_user_meta_data jsonb, is_super_admin boolean, created_at timestamptz, updated_at timestamptz,
  phone text unique default null, banned_until timestamptz, deleted_at timestamptz
);
create index users_instance_id_idx on auth.users (instance_id);
grant select on auth.users to postgres, service_role;
create or replace function auth.uid() returns uuid language sql stable as $auth$
  select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'))::uuid $auth$;
create or replace function auth.role() returns text language sql stable as $auth$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'))::text $auth$;
create or replace function auth.email() returns text language sql stable as $auth$
  select coalesce(nullif(current_setting('request.jwt.claim.email', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'email'))::text $auth$;
grant execute on function auth.uid(), auth.role(), auth.email() to postgres, anon, authenticated, service_role;

create or replace function realtime.send(payload jsonb, event text, topic text, private boolean default true)
returns void language plpgsql as $realtime$ begin return; end; $realtime$;
create or replace function realtime.broadcast_changes(
  topic_name text, event_name text, operation text, table_name text, table_schema text,
  new record, old record, level text default 'ROW'
) returns void language plpgsql as $realtime$ begin return; end; $realtime$;
create or replace function realtime.topic() returns text
language sql stable as $realtime$ select nullif(current_setting('realtime.topic', true), '') $realtime$;
grant execute on function realtime.send(jsonb, text, text, boolean) to postgres, service_role;

create table storage.buckets (
  id text primary key, name text not null, owner uuid, created_at timestamptz default now(),
  updated_at timestamptz default now(), public boolean default false,
  avif_autodetection boolean default false, file_size_limit bigint,
  allowed_mime_types text[], owner_id text
);
create table storage.objects (
  id uuid primary key default extensions.gen_random_uuid(),
  bucket_id text references storage.buckets(id), name text, owner uuid,
  created_at timestamptz default now(), updated_at timestamptz default now(),
  last_accessed_at timestamptz default now(), metadata jsonb, path_tokens text[],
  version text, owner_id text, user_metadata jsonb
);
`;

function fixtureEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    TMPDIR: home,
    LANG: "C",
    LC_ALL: "C",
    // Supabase runs UTC; a local cluster would otherwise inherit the machine zone and render
    // timestamptz literals in it.
    TZ: "UTC",
    PGTZ: "UTC",
    PGOPTIONS: "-c client_min_messages=warning"
  };
}

/**
 * True when a disposable cluster can actually be provisioned here. `extraBinaries` lets one suite
 * require a tool (e.g. `pg_dump`) without making every other SQL suite skip on a host that lacks it.
 */
export function postgresAvailable(extraBinaries: readonly string[] = []): boolean {
  if (process.platform === "win32" || (process.getuid?.() ?? 1) === 0) return false;
  const probeHome = mkdtempSync(join(tmpdir(), PROBE_DIR_PREFIX));
  try {
    const env = fixtureEnvironment(probeHome);
    return [...REQUIRED_BINARIES, ...extraBinaries].every((binary) =>
      spawnSync(binary, ["--version"], { env, stdio: "ignore" }).status === 0
    );
  } finally {
    rmSync(probeHome, { recursive: true, force: true });
  }
}

function runExecutable(command: string, args: string[], home: string, input?: string): string {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      env: fixtureEnvironment(home),
      input,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 120_000
    });
  } catch (error) {
    const failure = error as Error & { stderr?: Buffer | string };
    throw new Error(String(failure.stderr ?? "").trim() || failure.message);
  }
}

/** Single-quotes a psql meta-command argument: no `:var` interpolation, no backtick execution. */
function quotePsqlArgument(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

/**
 * Replays `files` through ONE psql session, each in its own transaction, which is ~5x faster than
 * a psql process per file. Fidelity to the per-file path rests on the preamble before every file:
 * it must leave the session as a fresh connection would see it, so one migration's session state
 * cannot mask (or cause) a failure in the next. DISCARD ALL resets every GUC (three chain
 * migrations turn `check_function_bodies` off at session level) and drops temp tables, prepared
 * statements, advisory locks and LISTENs; RESET ALL alone skips `role` and
 * `session_authorization`, so those are also reset explicitly. The echoed marker names the file a
 * failure belongs to.
 */
function runMigrationBatch(psqlArgs: string[], home: string, files: string[]): void {
  const script = files.map((file) => [
    "RESET ROLE;",
    "RESET SESSION AUTHORIZATION;",
    "DISCARD ALL;",
    `\\echo ${quotePsqlArgument(`${MIGRATION_MARKER}${file}`)}`,
    "BEGIN;",
    `\\i ${quotePsqlArgument(file)}`,
    "COMMIT;"
  ].join("\n")).join("\n");
  const result = spawnSync("psql", psqlArgs, {
    encoding: "utf8",
    env: fixtureEnvironment(home),
    input: script,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 120_000
  });
  if (result.status === 0) return;
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  const failedFile = [...output.matchAll(new RegExp(`${MIGRATION_MARKER}([^\\r\\n]+)`, "g"))].at(-1)?.[1];
  const message = (result.stderr || result.stdout || result.error?.message || "Migration replay failed").trim();
  throw new Error(failedFile ? `Migration ${failedFile} failed: ${message}` : message);
}

export interface DisposablePostgres {
  /** Disposable URL for exercising runners such as the real Supabase CLI. */
  connectionUrl: string;
  /** Runs one psql script and returns trimmed stdout; throws with the server's stderr on failure. */
  sql(statement: string): string;
  /** Runs a script that is EXPECTED to fail and returns the server's stderr. */
  sqlExpectingFailure(statement: string): string;
  /** Returns a stable, ownership-free schema dump for replay parity assertions. */
  dumpSchema(): string;
  /**
   * Applies every file in `supabase/migrations`, in version order, each in its own transaction.
   * Without `afterFile` the chain replays in one psql session with a fresh-session reset before
   * each file; with it, each file gets its own psql process (`--single-transaction`) and
   * `afterFile` runs after that file commits, so a test can observe or re-arm state mid-chain.
   * Either way a failure names the migration file that broke.
   */
  applyMigrationChain(migrationsDir: string, options?: { afterFile?: (file: string) => void }): number;
  stop(): void;
}

/**
 * Starts a throwaway cluster with the Supabase bootstrap already applied. Unix socket by default;
 * opt into loopback TCP only for runners that cannot parse socket URLs. Trust auth, its own temp
 * directories; nothing outside them is touched. `stop()` is idempotent and always removes them.
 */
export function startDisposablePostgres(port: string, options?: { tcp?: boolean }): DisposablePostgres {
  sweepStaleDirsOnce();
  const root = mkdtempSync(join(tmpdir(), CLUSTER_DIR_PREFIX));
  const home = join(root, "home");
  const data = join(root, "data");
  const log = join(root, "postgres.log");
  const socket = mkdtempSync(join(SOCKET_DIR_PARENT, SOCKET_DIR_PREFIX));
  const socketFile = join(socket, `.s.PGSQL.${port}`);
  if (Buffer.byteLength(socketFile, "utf8") > MAX_SOCKET_PATH_BYTES) {
    rmSync(root, { recursive: true, force: true });
    rmSync(socket, { recursive: true, force: true });
    throw new Error(`Disposable PostgreSQL socket exceeds ${MAX_SOCKET_PATH_BYTES} bytes`);
  }
  mkdirSync(home, { recursive: true });
  let started = false;
  const cleanup = (): void => {
    rmSync(root, { recursive: true, force: true });
    rmSync(socket, { recursive: true, force: true });
  };
  // The process may end before a test's afterAll reaches stop(): a normal exit, Ctrl-C, or a
  // runner's SIGTERM. Stop the postmaster the fast way and remove both directories then too.
  const unregisterEmergencyCleanup = processCleanupRegistry.register(() => {
    try {
      if (started) {
        started = false;
        spawnSync("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"], {
          env: fixtureEnvironment(home), stdio: "ignore", timeout: 20_000
        });
      }
    } finally {
      cleanup();
    }
  });
  try {
    runExecutable("initdb", [
      "--pgdata", data, "--auth", "trust", "--username", "postgres", "--encoding", "UTF8", "--no-locale"
    ], home);
    runExecutable("pg_ctl", [
      "-D", data, "-l", log, "-o", `-F -p ${port} -k ${socket} -c listen_addresses='${options?.tcp ? "127.0.0.1" : ""}'`, "-w", "start"
    ], home);
    started = true;
    const psqlArgs = [
      "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", port, "-U", "postgres", "-d", "postgres"
    ];
    const instance: DisposablePostgres = {
      connectionUrl: options?.tcp
        ? `postgresql://postgres@localhost:${port}/postgres?sslmode=disable`
        : `postgresql://postgres@localhost:${port}/postgres?host=${encodeURIComponent(socket)}&sslmode=disable`,
      sql: (statement) => runExecutable("psql", psqlArgs, home, statement).trim(),
      sqlExpectingFailure: (statement) => {
        const result = spawnSync("psql", psqlArgs, {
          encoding: "utf8",
          env: fixtureEnvironment(home),
          input: statement,
          maxBuffer: 32 * 1024 * 1024,
          timeout: 120_000
        });
        if (result.status === 0) {
          throw new Error(`Expected PostgreSQL to refuse this statement, it succeeded: ${result.stdout}`);
        }
        return (result.stderr || result.stdout || "").trim();
      },
      dumpSchema: () => runExecutable("pg_dump", [
        "--schema-only", "--no-owner", "--no-privileges",
        "-h", socket, "-p", port, "-U", "postgres", "-d", "postgres"
      ], home),
      applyMigrationChain: (migrationsDir, options) => {
        const files = readdirSync(migrationsDir).filter((name) => /^\d{14}_.*\.sql$/.test(name)).sort();
        if (files.length === 0) throw new Error(`No migrations found in ${migrationsDir}`);
        if (!options?.afterFile) {
          runMigrationBatch(psqlArgs, home, files.map((file) => join(migrationsDir, file)));
          return files.length;
        }
        for (const file of files) {
          // This explicit transaction preserves file atomicity, but is NOT the CLI's implicit
          // pipeline: transaction-block-only commands need a separate real-runner contract.
          runExecutable("psql", [...psqlArgs, "--single-transaction", "-f", join(migrationsDir, file)], home);
          options.afterFile(file);
        }
        return files.length;
      },
      stop: () => {
        try {
          if (started) {
            runExecutable("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"], home);
            started = false;
          }
        } finally {
          unregisterEmergencyCleanup();
          cleanup();
        }
      }
    };
    instance.sql(SUPABASE_BOOTSTRAP);
    return instance;
  } catch (error) {
    if (started) {
      try {
        runExecutable("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"], home);
      } catch {
        // Preserve the setup failure from the isolated fixture.
      }
    }
    unregisterEmergencyCleanup();
    cleanup();
    throw error;
  }
}
