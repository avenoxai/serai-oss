// Live SECURITY DEFINER ACL + authz-exposure drift guard.
//
// The offline schema-contract test validates migration TEXT, so a `revoke execute`
// edited into an already-applied migration passes green while the LIVE ACL still grants
// EXECUTE to anon/authenticated (exactly how provision_workspace_starter_content shipped
// a cross-tenant hole). This script reads the live catalog and fails if any SECURITY
// DEFINER function reachable via PostgREST /rpc grants EXECUTE to PUBLIC/anon/authenticated
// outside the intended-caller allowlist — directly in `proacl`, or (C10) through a role that
// anon/authenticated is a member of, judged by the server's own has_function_privilege.
// A second read (C10) fails on any schema where PUBLIC/anon/authenticated can CREATE, the
// object-planting half of a search_path hijack. Schemas the platform owns (an exact name list AND
// owner supabase_admin in the catalog) are reported on a PLATFORM: line instead of failing. A third
// read fails when one of those roles can CREATE on the database itself, i.e. create a new schema.
//
// An OPT-IN fourth read (`--table-grants`, or SERAI_DEFINER_ACL_TABLE_GRANTS=1) fails when PUBLIC,
// anon or authenticated holds TRUNCATE, TRIGGER or REFERENCES on a table in an exposed schema. It is
// OFF by default, and off means off: no fourth query, no extra output, the same exit codes. Turn it
// on in the deploy precheck only once the revoke migration (GPFW2-TRUNCATE) is applied live.
// A switch that would silently stay off is refused instead (exit 2, nothing checked): any other
// argument, or the variable set to something other than 1, 0 or empty.
//
// It ALSO attests the C3 exposure boundary: PostgREST serves every function in its
// configured exposed schemas (this project: `public,graphql_public`), so an RLS helper
// living in `public` with the EXECUTE grant its policy predicates require is, by
// construction, a callable POST /rest/v1/rpc/<name>. Migration
// 20260825120300_authz_helper_exposure.sql moves the eight helpers into the non-exposed
// `authz` schema, which removes the REST surface while keeping the grant. Once any helper
// is in `authz`, a copy left behind in an exposed schema is a hard violation.
//
// Usage:  node --env-file=.env scripts/check-definer-acl.mjs [--table-grants]
// CI:     run after `pnpm db:push`; scripts/deploy.sh runs it read-only as a precheck.
//         Exit 0 = clean, 1 = drift (a direct or inherited untrusted EXECUTE, an untrusted
//         schema CREATE, or an untrusted database CREATE), 2 = config error or an inventory it
//         cannot attest: any read empty, malformed or truncated, a function it knows exists missing
//         (W-40-14), rows without effective_execute evidence, a required schema
//         (public/graphql_public/authz) missing (C10), or a database privilege read that is not
//         exactly one well-formed row.
//
// The classify core below is PURE and exported so an offline test can prove the
// verdicts without ever touching a live database.

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Schemas PostgREST is configured to expose (`db_schema` in the project's PostgREST
// config). A function here that a role can EXECUTE is a callable RPC for that role.
export const EXPOSED_SCHEMAS = new Set(["public", "graphql_public"]);

// The non-exposed home for the RLS authorization helpers. Never add it to `db_schema`.
export const AUTHZ_SCHEMA = "authz";

// The migration that performs the move. Named in the pending-state hint so the operator
// is told what to apply rather than what to debug.
export const AUTHZ_MIGRATION = "20260825120300_authz_helper_exposure.sql";

// Intent baseline (2026-06-18 schema review; exposure boundary added 2026-08-25).
//
// RLS_HELPERS: read-only boolean authorization helpers invoked INSIDE rls policy predicates.
// They execute as the querying role, and three SECURITY INVOKER RPCs
// (`*_workspace_member*_with_receipt`) call can_admin_workspace straight from their own
// bodies, where EXECUTE is checked at parse time. So `authenticated` MUST keep EXECUTE --
// revoking it breaks workspace member management and every policy that calls a helper.
// The fix for their RPC reachability is exposure (which schema they live in), never the
// grant. They belong in AUTHZ_SCHEMA with the grant intact.
export const RLS_HELPERS = new Set([
  "can_admin_workspace",
  "can_read_workspace",
  "can_write_workspace",
  "has_workspace_role",
  "can_read_resource",
  "can_read_resource_version",
  "can_read_skill_resource",
  "can_mutate_resource",
]);

// Non-RLS helpers may live in authz only under an exact, independently reviewed contract.
// Keying by pg_get_function_identity_arguments prevents a same-name overload from silently
// inheriting the allowance. Keep this separate from RLS_HELPERS: these functions are not policy
// predicates and must not affect the eight-helper exposure-boundary migration/counting logic.
export const INTERNAL_AUTHZ_DEFINERS = new Map([
  [
    "graph_version_head_page_authorized(p_workspace_id uuid, p_project_id uuid, p_offset integer, p_limit integer, p_expected_digest text)",
    {
      returnType: "jsonb",
      requiredExecuteRoles: ["authenticated", "service_role"],
      searchPath: "pg_catalog, public, authz, extensions",
    },
  ],
  // G02 atomic memory reconciliation (20260912135234). Pure boolean audience predicates called only
  // from inside `public.reconcile_memory_atomic`, which is itself SECURITY DEFINER and owned by the
  // same role. They take the actor id as an ARGUMENT (they do not self-authorize from auth.uid()), so
  // the reviewed contract is OWNER-ONLY: every EXECUTE grant is revoked, including service_role, and
  // any grantee other than the owner is drift. `search_path=""` is the empty path the migration pins.
  [
    "memory_actor_can_mutate_prior(p_actor_id uuid, p_workspace_id uuid, p_resource_id text, p_audience text, p_seat_owner_id uuid, p_max_audience text)",
    { returnType: "bool", requiredExecuteRoles: [], searchPath: '""', ownerOnly: true },
  ],
  [
    "memory_actor_can_read_audience(p_actor_id uuid, p_workspace_id uuid, p_project_id uuid, p_audience text, p_seat_owner_id uuid, p_crew_id uuid, p_audience_project_id uuid, p_max_audience text)",
    { returnType: "bool", requiredExecuteRoles: [], searchPath: '""', ownerOnly: true },
  ],
  [
    "memory_audience_contains(p_workspace_id uuid, p_source_audience text, p_source_seat_owner_id uuid, p_source_crew_id uuid, p_source_project_id uuid, p_source_max_audience text, p_target_audience text, p_target_seat_owner_id uuid, p_target_crew_id uuid, p_target_project_id uuid)",
    { returnType: "bool", requiredExecuteRoles: [], searchPath: '""', ownerOnly: true },
  ],
]);

// AUTHENTICATED_RPCS: user-facing RPCs that perform their own authorization internally and are
// intentionally callable by logged-in users. Allowed for `authenticated` only — an anon or
// PUBLIC grant on any of these is an escalation and IS flagged.
// Signature-qualified (`name(identity_args)`), not bare name: a `authenticated` EXECUTE
// grant is allowed ONLY for the exact overload reviewed here. A future same-name overload
// with different args does NOT inherit the allowance — it is flagged until explicitly
// reviewed and added. Keep these verbatim from
// `pg_get_function_identity_arguments` (what the gate compares against).
export const AUTHENTICATED_RPCS = new Set([
  "agent_identity_self_edit(p_actor_id uuid, p_label text, p_display_name text)",
  "approval_request_create(p_request jsonb)",
  "approval_decide(p_approval_id uuid, p_workspace_id uuid, p_project_id uuid, p_actor_id uuid, p_decision text, p_receipt_id uuid, p_reason text, p_owner_override boolean)",
  "approval_reserve(p_approval_id uuid, p_reservation_id uuid, p_binding jsonb)",
  "create_workspace_with_default_project(p_name text, p_slug text)",
  "claim_agent(p_claim_code_hash text, p_target_workspace_id uuid, p_caller_id uuid, p_target_project_id uuid)",
  "preview_agent_enrollment(p_claim_code_hash text)",
  "revoke_agent_enrollment(p_enrollment_id uuid, p_caller_id uuid)",
  "reconcile_my_pending_invites()",
  "insert_owner_api_key_receipt(target_workspace_id uuid, target_project_id uuid, target_owner_id uuid, target_key_id uuid, target_tool_name text, target_input jsonb, target_output jsonb)",
  "agent_enrollment_rehome_tables()",
  // Redacted operator dashboard RPC. It returns non-secret key metadata only and
  // self-authorizes with can_admin_workspace(p_workspace_id).
  "list_encryption_key_metadata(p_workspace_id uuid, p_project_id uuid)",
]);

// Everything else (incl. provision_workspace_starter_content and any future definer) must be
// service_role / definer-owner only: NO PUBLIC, anon, or authenticated EXECUTE.

// trigger / event_trigger functions are not invokable via PostgREST /rpc, so a residual
// PUBLIC grant on them is inert. Skip them (but they still belong to the definer family).
export const NOT_RPC_REACHABLE = new Set(["trigger", "event_trigger"]);

// C10: the roles whose EFFECTIVE EXECUTE the catalog query reports per function
// (`effective_execute`), beside the direct `proacl` grants. PUBLIC is the pseudo-role; the rest are
// the PostgREST request roles plus service_role (which only the owner-only contract restricts).
export const EFFECTIVE_EXECUTE_ROLES = ["PUBLIC", "anon", "authenticated", "service_role"];

/**
 * C10 inherited EXECUTE. `proacl` names only DIRECT grantees, so a grant to an intermediate role
 * that anon/authenticated is a member of (`grant execute ... to r; grant r to anon`) reads as clean
 * there. The catalog query therefore also reports, per role, whether that role can reach EXECUTE
 * through any role it is a member of (itself included), judged by the server's own
 * has_function_privilege. The membership is expanded with pg_has_role(..., 'MEMBER'), not
 * has_function_privilege on the role alone. That is deliberately conservative: MEMBER is true for
 * EVERY membership, including one granted WITH INHERIT FALSE and even WITH SET FALSE, which conveys
 * neither the privilege nor SET ROLE. Such a grant is flagged anyway; the check errs toward blocking
 * a deploy on an odd grant a human then reviews, never toward missing a real path to EXECUTE.
 *
 * Returns one violation per untrusted role that reaches EXECUTE WITHOUT a direct grant that the
 * direct-ACL checks already report. A direct PUBLIC grant reaches every role and is reported as
 * PUBLIC, so it is not repeated here per role. A row without the evidence yields nothing; the
 * inventory check refuses such rows before the verdict runs.
 */
function inheritedExecuteViolations(fn, where, untrustedRoles) {
  if (!Array.isArray(fn.effective_execute)) return [];
  const direct = parseExecuteGrantees(fn.acl);
  if (direct.has("PUBLIC")) return [];
  const violations = [];
  for (const role of untrustedRoles) {
    if (!fn.effective_execute.includes(role) || direct.has(role)) continue;
    violations.push({
      object: where,
      reason: `${role} can EXECUTE through an inherited role membership or ownership, without a direct grant`,
      acl: fn.acl,
    });
  }
  return violations;
}

/**
 * Roles holding EXECUTE, read out of a `proacl` text rendering.
 * `{grantee=privs/grantor,...}`; an empty grantee is PUBLIC; a NULL proacl means the
 * Postgres default, which is EXECUTE to PUBLIC.
 */
/**
 * EXECUTE grants with their grantor, for contracts that must distinguish the owner's own entry
 * (`postgres=X/postgres`) from a grant handed to another role. A NULL acl is the Postgres default —
 * EXECUTE to PUBLIC — and has no grantor to compare against.
 */
export function parseExecuteGrants(acl) {
  if (acl === null || acl === undefined || acl === "NULL") return [{ grantee: "PUBLIC", grantor: null }];
  const grants = [];
  for (const entry of String(acl).replace(/^\{|\}$/g, "").split(",").filter(Boolean)) {
    const [granteeRaw, rest] = entry.split("=");
    const [privs = "", grantor = null] = (rest ?? "").split("/");
    if (!privs.includes("X")) continue;
    grants.push({ grantee: granteeRaw === "" ? "PUBLIC" : granteeRaw, grantor });
  }
  return grants;
}

export function parseExecuteGrantees(acl) {
  const grantees = new Set();
  if (acl === null || acl === undefined || acl === "NULL") {
    grantees.add("PUBLIC");
    return grantees;
  }
  for (const entry of String(acl).replace(/^\{|\}$/g, "").split(",").filter(Boolean)) {
    const [granteeRaw, rest] = entry.split("=");
    const grantee = granteeRaw === "" ? "PUBLIC" : granteeRaw;
    const privs = (rest ?? "").split("/")[0] ?? "";
    if (!privs.includes("X")) continue; // not an EXECUTE grant
    grantees.add(grantee);
  }
  return grantees;
}

/**
 * Blank out everything in a SQL/PLpgSQL body that is text rather than code: `--` line comments,
 * nested block comments, quoted string literals (doubled quotes, and backslash escapes in `E'...'`) and
 * dollar-quoted strings. One left-to-right pass, because the three interact: an apostrophe inside
 * a comment must not open a string, and a `--` inside a string must not open a comment. Anything
 * left unterminated swallows the rest of the body, so a malformed body loses code, never gains it.
 */
export function stripSqlCommentsAndLiterals(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end;
      out += " ";
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") { depth += 1; i += 2; }
        else if (sql[i] === "*" && sql[i + 1] === "/") { depth -= 1; i += 2; }
        else i += 1;
      }
      out += " ";
      continue;
    }
    if (ch === "'") {
      const escapeString = /(?:^|[^A-Za-z0-9_$])[eE]$/u.test(sql.slice(Math.max(0, i - 2), i));
      i += 1;
      while (i < sql.length) {
        if (escapeString && sql[i] === "\\") { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }
    if (ch === "$" && !/[A-Za-z0-9_$]/u.test(sql[i - 1] ?? "")) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(sql.slice(i, i + 80));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        i = end < 0 ? sql.length : end + tag[0].length;
        out += " ";
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Fail closed if the dashboard-managed RLS event trigger function disappears or loses the
 * bare `raise;` that rethrows an ENABLE ROW LEVEL SECURITY failure. This is deliberately a
 * pure catalog-row verdict so the live path stays read-only and fixtures can exercise it.
 */
export function classifyRlsAutoEnableBody(rows) {
  const matches = Array.isArray(rows)
    ? rows.filter(
        (fn) => fn?.schema === "public" && fn?.name === "rls_auto_enable" && fn?.args === ""
      )
    : [];
  if (matches.length !== 1) {
    return [{
      object: "public.rls_auto_enable()",
      reason: matches.length === 0
        ? "function is missing from the live catalog"
        : `expected one function, found ${matches.length}`,
    }];
  }
  // Only code counts: a `raise;` that sits in a comment, a string literal or a dollar-quoted
  // string rethrows nothing.
  const body = typeof matches[0].prosrc === "string"
    ? stripSqlCommentsAndLiterals(matches[0].prosrc)
    : undefined;
  if (body === undefined || !/\braise\s*;/iu.test(body)) {
    return [{
      object: "public.rls_auto_enable()",
      reason: "body lacks bare `raise;`; RLS enable failures would be fail-open",
    }];
  }
  return [];
}

/**
 * Read the single catalog search_path setting from pg_proc.proconfig.
 *
 * PostgreSQL exposes proconfig as text[] (or NULL). Treat any other shape, an empty value,
 * or duplicate search_path entries as unattested instead of trusting a truthy container.
 * Other string GUCs remain valid alongside the path; the graph helper deliberately also pins
 * statement_timeout, and the original RLS helpers only require an actual search_path setting.
 */
function readSearchPath(proconfig) {
  if (!Array.isArray(proconfig) || proconfig.some((entry) => typeof entry !== "string")) {
    return null;
  }
  const searchPaths = proconfig
    .filter((entry) => entry.startsWith("search_path="))
    .map((entry) => entry.slice("search_path=".length));
  if (searchPaths.length !== 1 || searchPaths[0].length === 0) return null;
  return searchPaths[0];
}

/**
 * Pure verdict over live catalog rows.
 *
 * Each row: { schema, name, args, acl, rettype, prosecdef, proconfig, effective_execute }.
 * `effective_execute` (C10) lists which of EFFECTIVE_EXECUTE_ROLES can reach EXECUTE directly, via
 * PUBLIC, or through a role membership; a row without it gets only the direct-ACL verdict.
 * Rows must cover every SECURITY DEFINER function in EXPOSED_SCHEMAS plus EVERY function
 * in AUTHZ_SCHEMA (definer or not — a non-definer intruder in the authz schema is itself
 * drift).
 *
 * Returns { violations, definerCount, helperCount, pendingMigration }.
 */
export function classifyDefinerAcl(rows) {
  const violations = [];
  const helpersInAuthz = rows.filter(
    (fn) => fn.schema === AUTHZ_SCHEMA && RLS_HELPERS.has(fn.name)
  );
  // Any helper already relocated means the exposure boundary is live, and a copy left in an
  // exposed schema is a hole rather than a not-yet-applied migration.
  const boundaryLive = helpersInAuthz.length > 0;

  for (const fn of rows) {
    const where = `${fn.schema}.${fn.name}(${fn.args})`;

    if (fn.schema === AUTHZ_SCHEMA) {
      const identity = `${fn.name}(${fn.args})`;
      const internalDefiner = INTERNAL_AUTHZ_DEFINERS.get(identity);
      if (!RLS_HELPERS.has(fn.name) && !internalDefiner) {
        violations.push({
          object: where,
          reason: `${AUTHZ_SCHEMA} is reserved for the RLS authorization helpers and exact reviewed internal authorization-helper identities; this function does not belong here`,
        });
        continue;
      }
      const grants = parseExecuteGrantees(fn.acl);
      for (const untrusted of ["PUBLIC", "anon"]) {
        if (grants.has(untrusted)) {
          violations.push({ object: where, reason: `grants EXECUTE to ${untrusted}`, acl: fn.acl });
        }
      }
      violations.push(
        ...inheritedExecuteViolations(
          fn,
          where,
          internalDefiner?.ownerOnly ? EFFECTIVE_EXECUTE_ROLES : ["PUBLIC", "anon"]
        )
      );
      // Both helper families are deliberately callable only by authenticated/service roles:
      // the RLS grants are load-bearing for policy predicates, while an internal definer must
      // keep the exact direct-call ACL reviewed with its independently self-authorizing body.
      if (internalDefiner?.ownerOnly) {
        // Owner-only: the single legitimate EXECUTE entry is the owner's own (grantee === grantor).
        // PUBLIC/anon are already reported above; do not report them twice.
        for (const grant of parseExecuteGrants(fn.acl)) {
          if (grant.grantee === grant.grantor || grant.grantee === "PUBLIC" || grant.grantee === "anon") continue;
          violations.push({
            object: where,
            reason: `grants EXECUTE to ${grant.grantee}; the reviewed contract is owner-only`,
            acl: fn.acl,
          });
        }
      }
      const requiredRoles = internalDefiner?.requiredExecuteRoles ?? ["authenticated", "service_role"];
      for (const required of requiredRoles) {
        if (!grants.has(required)) {
          violations.push({
            object: where,
            reason: internalDefiner
              ? `lost the reviewed EXECUTE grant to ${required}`
              : `lost the EXECUTE grant to ${required} that RLS predicates depend on`,
            acl: fn.acl,
          });
        }
      }
      if (!fn.prosecdef) {
        violations.push({ object: where, reason: "is no longer SECURITY DEFINER" });
      }
      const searchPath = readSearchPath(fn.proconfig);
      if (searchPath === null) {
        violations.push({ object: where, reason: "lost its pinned search_path" });
      } else if (internalDefiner && searchPath !== internalDefiner.searchPath) {
        violations.push({
          object: where,
          reason: `requires search_path=${internalDefiner.searchPath}; catalog has search_path=${searchPath}`,
        });
      }
      if (internalDefiner && fn.rettype !== internalDefiner.returnType) {
        violations.push({
          object: where,
          reason: `returns ${fn.rettype} instead of reviewed ${internalDefiner.returnType}`,
        });
      }
      continue;
    }

    if (!EXPOSED_SCHEMAS.has(fn.schema)) continue;
    if (NOT_RPC_REACHABLE.has(fn.rettype)) continue;

    if (RLS_HELPERS.has(fn.name)) {
      if (boundaryLive) {
        violations.push({
          object: where,
          reason: `RLS helper is still reachable as POST /rest/v1/rpc/${fn.name} from an exposed schema; it must live in ${AUTHZ_SCHEMA}`,
          acl: fn.acl,
        });
        continue;
      }
      // Pre-move the helper is unavoidably exposed to `authenticated` (that grant is what
      // the policy predicates run on), but a PUBLIC or anon grant is never part of the
      // contract and stays a hard violation even in the transitional state.
      const helperGrants = parseExecuteGrantees(fn.acl);
      for (const untrusted of ["PUBLIC", "anon"]) {
        if (helperGrants.has(untrusted)) {
          violations.push({
            object: where,
            reason: `grants EXECUTE to ${untrusted}`,
            acl: fn.acl,
          });
        }
      }
      violations.push(...inheritedExecuteViolations(fn, where, ["PUBLIC", "anon"]));
      continue;
    }

    const grants = parseExecuteGrantees(fn.acl);
    const authenticatedAllowed = AUTHENTICATED_RPCS.has(`${fn.name}(${fn.args})`);
    const untrustedGrants = new Set();
    if (grants.has("PUBLIC")) untrustedGrants.add(fn.acl === "NULL" ? "PUBLIC (default acl)" : "PUBLIC");
    if (grants.has("anon")) untrustedGrants.add("anon");
    if (grants.has("authenticated") && !authenticatedAllowed) {
      untrustedGrants.add("authenticated");
    }
    for (const grantedTo of untrustedGrants) {
      violations.push({ object: where, reason: `grants EXECUTE to ${grantedTo}`, acl: fn.acl });
    }
    violations.push(
      ...inheritedExecuteViolations(
        fn,
        where,
        authenticatedAllowed ? ["PUBLIC", "anon"] : ["PUBLIC", "anon", "authenticated"]
      )
    );
  }

  if (boundaryLive) {
    for (const helper of RLS_HELPERS) {
      if (!helpersInAuthz.some((fn) => fn.name === helper)) {
        violations.push({
          object: `${AUTHZ_SCHEMA}.${helper}`,
          reason: `RLS helper is missing from ${AUTHZ_SCHEMA} while its siblings moved`,
        });
      }
    }
  }

  const definerCount = rows.filter(
    (fn) => EXPOSED_SCHEMAS.has(fn.schema) && fn.prosecdef && !NOT_RPC_REACHABLE.has(fn.rettype)
  ).length;

  return {
    violations,
    definerCount,
    helperCount: helpersInAuthz.length,
    // Transitional, and never silent: before the move migration is applied the helpers are
    // still exposed. Report it as pending work rather than failing every other lane's push.
    pendingMigration: boundaryLive ? null : AUTHZ_MIGRATION,
  };
}

/**
 * Every row of a catalog read carries the query's `count(*) over ()` as `inventory_total`; a read
 * that lost rows (a tail cut, a page limit) disagrees with its own stamp. Shared by both inventories.
 */
function inventoryTotalProblems(rows, { rowNoun, truncatedNoun }) {
  const totals = rows.map((row) => Number(row?.inventory_total));
  const unstamped = totals.filter((total) => !Number.isInteger(total) || total < 0).length;
  if (unstamped > 0) return [`${unstamped} ${rowNoun} row(s) carry no inventory_total`];
  const expected = Math.max(...totals);
  if (expected !== rows.length || totals.some((total) => total !== expected)) {
    return [`${truncatedNoun} truncated: ${rows.length} of ${expected} rows`];
  }
  return [];
}

/**
 * W-40-14: fail closed on an inventory the verdict cannot stand on.
 *
 * classifyDefinerAcl reports violations among the rows it is given, so an empty result (a query
 * that matched nothing, a permissions change, a proxy returning `[]`) or a truncated one used to
 * read as "OK: 0 functions". Every function this script names is known to exist live, so each
 * must appear: the eight RLS helpers (in authz, or in an exposed schema before the move), every
 * reviewed internal authz definer, and every reviewed authenticated RPC. A missing entry is
 * either a truncated inventory or a stale allowlist entry; both need a human, neither is clean.
 *
 * Every row must also carry the query's `inventory_total` (`count(*) over ()`), equal to the number
 * of rows received, so a read that lost unnamed rows cannot pass on the sentinels alone.
 *
 * Returns human-readable problems; an empty array means the inventory can be attested.
 */
export function inventoryCompletenessProblems(rows) {
  if (!Array.isArray(rows)) return ["the catalog query did not return a row array"];
  if (rows.length === 0) return ["the catalog query returned no functions"];
  // Review F4: the query stamps `count(*) over ()` on every row. Sentinels below only prove the
  // NAMED functions arrived; this proves no row was lost, including an unnamed definer at the tail.
  const problems = inventoryTotalProblems(rows, { rowNoun: "catalog", truncatedNoun: "inventory" });
  const wellFormed = rows.filter(
    (fn) =>
      fn !== null &&
      typeof fn === "object" &&
      typeof fn.schema === "string" &&
      typeof fn.name === "string" &&
      typeof fn.args === "string" &&
      typeof fn.acl === "string" &&
      typeof fn.rettype === "string" &&
      typeof fn.prosecdef === "boolean"
  );
  if (wellFormed.length !== rows.length) {
    problems.push(
      `${rows.length - wellFormed.length} catalog row(s) lack schema/name/args/acl/rettype/prosecdef`
    );
  }
  // C10: without the effective-EXECUTE column the inherited-grant check has nothing to judge, and
  // silently skipping it would read as "no inherited grant". Counted among otherwise well-formed
  // rows so a malformed row is reported once.
  const withoutEffective = wellFormed.filter(
    (fn) =>
      !Array.isArray(fn.effective_execute) ||
      fn.effective_execute.some((role) => typeof role !== "string")
  ).length;
  if (withoutEffective > 0) {
    problems.push(`${withoutEffective} catalog row(s) carry no effective_execute evidence`);
  }
  const identitiesIn = (schemas) =>
    new Set(wellFormed.filter((fn) => schemas.has(fn.schema)).map((fn) => `${fn.name}(${fn.args})`));
  const namesIn = (schemas) => new Set(wellFormed.filter((fn) => schemas.has(fn.schema)).map((fn) => fn.name));
  const helperHomes = namesIn(new Set([AUTHZ_SCHEMA, ...EXPOSED_SCHEMAS]));
  for (const helper of RLS_HELPERS) {
    if (!helperHomes.has(helper)) problems.push(`RLS helper ${helper} is absent from the inventory`);
  }
  const authzIdentities = identitiesIn(new Set([AUTHZ_SCHEMA]));
  for (const identity of INTERNAL_AUTHZ_DEFINERS.keys()) {
    if (!authzIdentities.has(identity)) {
      problems.push(`reviewed internal authz definer ${AUTHZ_SCHEMA}.${identity} is absent from the inventory`);
    }
  }
  const exposedIdentities = identitiesIn(EXPOSED_SCHEMAS);
  for (const identity of AUTHENTICATED_RPCS) {
    if (!exposedIdentities.has(identity)) {
      problems.push(`reviewed authenticated RPC ${identity} is absent from the inventory`);
    }
  }
  return problems;
}

// The offline effective-schema scanner supplies its catalog-derived scope;
// the live guard retains its existing PostgREST exposure boundary by default.
export function definerAclSql(schemas = "('public', 'graphql_public')") {
  return `
  select n.nspname as schema,
         p.proname as name,
         pg_get_function_identity_arguments(p.oid) as args,
         coalesce(p.proacl::text, 'NULL') as acl,
         t.typname as rettype,
         p.prosecdef as prosecdef,
         p.proconfig as proconfig,
         p.prosrc as prosrc,
         (case when has_function_privilege('public'::name, p.oid, 'EXECUTE')
               then array['PUBLIC'] else array[]::text[] end)
         || array(
              select u.label
              from (values ('anon'), ('authenticated'), ('service_role')) as u(label)
              where exists (
                select 1
                from pg_roles r
                join pg_roles g on pg_has_role(r.oid, g.oid, 'MEMBER')
                where r.rolname = u.label
                  and has_function_privilege(g.oid, p.oid, 'EXECUTE'))
              order by u.label) as effective_execute,
         count(*) over () as inventory_total
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  join pg_type t on t.oid = p.prorettype
  where (n.nspname in ${schemas} and p.prosecdef = true)
     or n.nspname = 'authz'
  order by n.nspname, p.proname`;
}
export const DEFINER_ACL_SQL = definerAclSql();

// C10 schema CREATE. A role that can CREATE in a schema can plant a function, operator or table
// that shadows a name any function resolves through that schema: a SECURITY DEFINER whose
// search_path lists it then runs the planted object with the owner's rights, and an invoker
// resolves it for whoever calls. anon/authenticated reach SQL as themselves through PostgREST and
// have no reason to create objects here, so ANY schema they (or PUBLIC) can CREATE in is drift, and
// the schemas holding definers are named as such. `public` lost its PUBLIC CREATE default in
// Postgres 15, but a migration or a dashboard click can hand it back.
export const UNTRUSTED_CREATE_ROLES = ["PUBLIC", "anon", "authenticated"];

// Supabase manages these schemas and may change their grants as the platform evolves. They are
// outside Serai's application namespace, so a platform-owned grant must not turn every deploy red.
// Keep this exact: new/renamed schemas fail closed until their ownership is reviewed, and exposed
// `graphql_public` is intentionally absent.
//
// A name alone exempts nothing. The exemption also needs the catalog to say the schema is OWNED by
// the platform superuser (SUPABASE_PLATFORM_OWNER): the project's own roles cannot become that role
// and cannot grant on a schema it owns, so a CREATE grant there was made by the platform, while a
// same-named schema a migration created, or one re-owned to a project role, is still checked.
//
// Deliberately NOT listed, although Supabase creates them:
// - `extensions`: this project's functions resolve unqualified names through it (dozens of
//   migrations set `search_path = public, extensions`), which is exactly the path the CREATE check
//   protects, and the project's migration role can create in it.
// - `supabase_migrations`: created by the migration tooling under the project's migration role.
export const SUPABASE_OWNED_SCHEMAS = new Set([
  "auth",
  "graphql",
  "realtime",
  "storage",
  "supabase_functions",
  "vault",
]);

export const SUPABASE_PLATFORM_OWNER = "supabase_admin";

/** Exact name AND platform ownership; anything else is checked like an application schema. */
export function isPlatformOwnedSchema(row) {
  return SUPABASE_OWNED_SCHEMAS.has(row.schema) && row.owner === SUPABASE_PLATFORM_OWNER;
}

// Schemas that must appear in the schema inventory: the exposed schemas and the authz home all
// exist live and hold (or front) the definers this guard is about. A read missing one is truncated.
export const REQUIRED_SCHEMAS = [...EXPOSED_SCHEMAS, AUTHZ_SCHEMA];

// Same deliberately conservative membership expansion as effective_execute: CREATE held by any role
// a request role is a member of counts, whatever the membership's INHERIT/SET options (a grant that
// conveys nothing is flagged too). Temp and toast schemas are per-session / internal.
export const SCHEMA_CREATE_SQL = `
  select n.nspname as schema,
         pg_get_userbyid(n.nspowner) as owner,
         (case when has_schema_privilege('public'::name, n.oid, 'CREATE')
               then array['PUBLIC'] else array[]::text[] end)
         || array(
              select u.label
              from (values ('anon'), ('authenticated')) as u(label)
              where exists (
                select 1
                from pg_roles r
                join pg_roles g on pg_has_role(r.oid, g.oid, 'MEMBER')
                where r.rolname = u.label
                  and has_schema_privilege(g.oid, n.oid, 'CREATE'))
              order by u.label) as untrusted_create,
         exists (select 1 from pg_proc p where p.pronamespace = n.oid and p.prosecdef) as holds_definer,
         count(*) over () as inventory_total
  from pg_namespace n
  where n.nspname !~ '^pg_(temp|toast)'
  order by n.nspname`;

/**
 * Pure verdict over schema rows: { schema, owner, untrusted_create, holds_definer }.
 * One violation per schema any untrusted role can CREATE in, except a platform-owned schema
 * (isPlatformOwnedSchema), whose grant is reported by platformSchemaCreateNotes instead. Roles
 * outside UNTRUSTED_CREATE_ROLES in the evidence (none today) are ignored rather than trusted or
 * flagged.
 */
export function classifySchemaCreate(rows) {
  const violations = [];
  for (const row of rows) {
    if (isPlatformOwnedSchema(row)) continue;
    const roles = UNTRUSTED_CREATE_ROLES.filter((role) => row.untrusted_create.includes(role));
    if (roles.length === 0) continue;
    violations.push({
      object: `schema ${row.schema}`,
      reason: `grants CREATE to ${roles.join(", ")}${
        row.holds_definer ? "; it holds SECURITY DEFINER functions" : ""
      }, so an untrusted role can plant an object that shadows a name resolved through it`,
    });
  }
  return violations;
}

/**
 * What the allowlist let through, so it is never silent: one line per platform-owned schema an
 * untrusted role can CREATE in. Printed on every run; it does not change the exit code.
 */
export function platformSchemaCreateNotes(rows) {
  const notes = [];
  for (const row of rows) {
    if (!isPlatformOwnedSchema(row)) continue;
    const roles = UNTRUSTED_CREATE_ROLES.filter((role) => row.untrusted_create.includes(role));
    if (roles.length === 0) continue;
    notes.push(
      `schema ${row.schema} (owned by ${row.owner}) grants CREATE to ${roles.join(", ")}: a platform-managed grant, not enforced by this guard`
    );
  }
  return notes;
}

// CREATE on the database lets a role create a fresh schema and bypass the schema inventory above.
// This is a separate catalog read because has_database_privilege needs no per-schema row.
export const DATABASE_CREATE_SQL = `
  select current_database() as database_name,
         (case when has_database_privilege('public'::name, current_database(), 'CREATE')
               then array['PUBLIC'] else array[]::text[] end)
         || array(
              select u.label
              from (values ('anon'), ('authenticated')) as u(label)
              where exists (
                select 1
                from pg_roles r
                join pg_roles g on pg_has_role(r.oid, g.oid, 'MEMBER')
                where r.rolname = u.label
                  and has_database_privilege(g.oid, current_database(), 'CREATE'))
              order by u.label) as untrusted_create`;

export function databaseCreateProblems(rows) {
  if (!Array.isArray(rows) || rows.length !== 1) return ["the database privilege query did not return exactly one row"];
  const [row] = rows;
  if (
    row === null ||
    typeof row !== "object" ||
    typeof row.database_name !== "string" ||
    !Array.isArray(row.untrusted_create) ||
    row.untrusted_create.some((role) => typeof role !== "string")
  ) return ["the database privilege row lacks database_name/untrusted_create"];
  return [];
}

export function classifyDatabaseCreate(rows) {
  const row = rows[0];
  const roles = UNTRUSTED_CREATE_ROLES.filter((role) => row.untrusted_create.includes(role));
  return roles.length === 0 ? [] : [{
    object: `database ${row.database_name}`,
    reason: `grants CREATE to ${roles.join(", ")}, so an untrusted role can create a schema outside the schema ACL inventory`,
  }];
}

// Opt-in table-grant check. Supabase's default privileges hand anon/authenticated ALL on every new
// table in an exposed schema. RLS filters SELECT/INSERT/UPDATE/DELETE row by row, but it does not
// apply to TRUNCATE at all, and TRIGGER and REFERENCES are DDL-side privileges no API request needs:
// PostgREST never issues any of the three, so holding one is latitude with no caller.
export const TABLE_GRANT_PRIVILEGES = ["REFERENCES", "TRIGGER", "TRUNCATE"];
export const TABLE_GRANT_ROLES = UNTRUSTED_CREATE_ROLES;
export const TABLE_GRANTS_FLAG = "--table-grants";
export const TABLE_GRANTS_ENV = "SERAI_DEFINER_ACL_TABLE_GRANTS";

/**
 * Whether the table-grant check runs. Pure: the caller passes the argument list and environment.
 * Only the exact flag or the exact value "1" enables it; anything else (absent, "0", "true",
 * "on", a near-miss flag) leaves the default, which is OFF.
 */
export function tableGrantCheckEnabled(argv, env) {
  const args = Array.isArray(argv) ? argv : [];
  return args.includes(TABLE_GRANTS_FLAG) || env?.[TABLE_GRANTS_ENV] === "1";
}

/**
 * Fail closed on a switch that looks like an attempt to turn the check on but would not: an
 * argument this script does not take (it takes only the flag, and tolerates a bare `--` separator),
 * or the variable set to anything other than "1", "0" or empty. A typo such as `--table-grant` or
 * `SERAI_DEFINER_ACL_TABLE_GRANTS=true` would otherwise leave the check silently off while the operator
 * believes it is on. Pure: the caller passes the argument list and environment.
 */
export function tableGrantSwitchProblems(argv, env) {
  const problems = [];
  for (const arg of Array.isArray(argv) ? argv : []) {
    if (arg === TABLE_GRANTS_FLAG || arg === "--") continue;
    problems.push(`unrecognized argument ${JSON.stringify(arg)}; the only argument is ${TABLE_GRANTS_FLAG}`);
  }
  const value = env?.[TABLE_GRANTS_ENV];
  if (value !== undefined && value !== "" && value !== "0" && value !== "1") {
    problems.push(`${TABLE_GRANTS_ENV} must be 1 (on), 0 or empty (off)`);
  }
  return problems;
}

// One row per ordinary, partitioned or foreign table in an exposed schema, clean ones included, so
// the read can be checked against its own total. `untrusted_grants` lists `<PRIVILEGE>:<role>` for
// each pair the server says holds it, with the same conservative membership expansion as the
// schema and database reads (a grant to PUBLIC therefore shows for anon and authenticated too).
export function tableGrantSql(schemas = "('public', 'graphql_public')") {
  return `
  select n.nspname as schema,
         c.relname as name,
         array(
           select p.privilege || ':' || u.label
           from (values ('REFERENCES'), ('TRIGGER'), ('TRUNCATE')) as p(privilege)
           cross join (values ('PUBLIC'), ('anon'), ('authenticated')) as u(label)
           where case
                   when u.label = 'PUBLIC' then has_table_privilege('public'::name, c.oid, p.privilege)
                   else exists (
                     select 1
                     from pg_roles r
                     join pg_roles g on pg_has_role(r.oid, g.oid, 'MEMBER')
                     where r.rolname = u.label
                       and has_table_privilege(g.oid, c.oid, p.privilege))
                 end
           order by p.privilege, u.label) as untrusted_grants,
         count(*) over () as inventory_total
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ${schemas}
    and c.relkind in ('r', 'p', 'f')
  order by n.nspname, c.relname`;
}
export const TABLE_GRANT_SQL = tableGrantSql();

const TABLE_GRANT_EVIDENCE = new RegExp(`^(${TABLE_GRANT_PRIVILEGES.join("|")}):(${TABLE_GRANT_ROLES.join("|")})$`);

/**
 * Fail closed on a table inventory the verdict cannot stand on: not an array, empty (the exposed
 * schemas hold the application's tables, so none at all is a failed read), truncated against its
 * own total, a row without schema/name/untrusted_grants, a table outside the exposed schemas, or a
 * grant entry that is not exactly `<PRIVILEGE>:<role>` from the two lists above. An entry this
 * guard cannot read is refused rather than skipped: skipping it would attest a grant as absent.
 */
export function tableGrantInventoryProblems(rows, schemas = EXPOSED_SCHEMAS) {
  if (!Array.isArray(rows)) return ["the table privilege query did not return a row array"];
  if (rows.length === 0) return ["the table privilege query returned no tables"];
  const problems = inventoryTotalProblems(rows, { rowNoun: "table", truncatedNoun: "table inventory" });
  const wellFormed = rows.filter(
    (row) =>
      row !== null &&
      typeof row === "object" &&
      typeof row.schema === "string" &&
      typeof row.name === "string" &&
      row.name.length > 0 &&
      Array.isArray(row.untrusted_grants) &&
      row.untrusted_grants.every((grant) => typeof grant === "string")
  );
  if (wellFormed.length !== rows.length) {
    problems.push(`${rows.length - wellFormed.length} table row(s) lack schema/name/untrusted_grants`);
  }
  const foreign = wellFormed.filter((row) => !schemas.has(row.schema));
  if (foreign.length > 0) {
    problems.push(`${foreign.length} table row(s) are outside the exposed schemas ${[...schemas].join("/")}`);
  }
  const unreadable = wellFormed.reduce(
    (count, row) => count + row.untrusted_grants.filter((grant) => !TABLE_GRANT_EVIDENCE.test(grant)).length,
    0
  );
  if (unreadable > 0) problems.push(`${unreadable} table grant entr${unreadable === 1 ? "y is" : "ies are"} not <PRIVILEGE>:<role>`);
  return problems;
}

/**
 * Pure verdict over validated table rows: one violation per table on which an untrusted role holds
 * TRUNCATE, TRIGGER or REFERENCES, naming each privilege with its roles in a fixed order. Call it
 * only on rows tableGrantInventoryProblems accepted; there is no allowlist.
 */
export function classifyTableGrants(rows) {
  const violations = [];
  for (const row of rows) {
    const held = TABLE_GRANT_PRIVILEGES.map((privilege) => ({
      privilege,
      roles: TABLE_GRANT_ROLES.filter((role) => row.untrusted_grants.includes(`${privilege}:${role}`)),
    })).filter((entry) => entry.roles.length > 0);
    if (held.length === 0) continue;
    violations.push({
      object: `table ${row.schema}.${row.name}`,
      reason: `grants ${held.map((entry) => `${entry.privilege} to ${entry.roles.join(", ")}`).join("; ")}, which no API request needs and row-level security does not restrict`,
    });
  }
  return violations;
}

/**
 * Fail closed on a schema inventory the verdict cannot stand on: not an array, empty, malformed,
 * truncated against its own total, or missing a schema this guard knows exists.
 */
export function schemaInventoryProblems(rows) {
  if (!Array.isArray(rows)) return ["the schema query did not return a row array"];
  if (rows.length === 0) return ["the schema query returned no schemas"];
  const problems = inventoryTotalProblems(rows, { rowNoun: "schema", truncatedNoun: "schema inventory" });
  const wellFormed = rows.filter(
    (row) =>
      row !== null &&
      typeof row === "object" &&
      typeof row.schema === "string" &&
      typeof row.owner === "string" &&
      Array.isArray(row.untrusted_create) &&
      row.untrusted_create.every((role) => typeof role === "string") &&
      typeof row.holds_definer === "boolean"
  );
  if (wellFormed.length !== rows.length) {
    problems.push(`${rows.length - wellFormed.length} schema row(s) lack schema/owner/untrusted_create/holds_definer`);
  }
  const present = new Set(wellFormed.map((row) => row.schema));
  for (const schema of REQUIRED_SCHEMAS) {
    if (!present.has(schema)) problems.push(`schema ${schema} is absent from the schema inventory`);
  }
  return problems;
}

/**
 * One read-only catalog query through the management API. Any failure to obtain a JSON body exits 2:
 * an unanswered query is not a clean result.
 */
async function queryCatalog(ref, tok, query, label) {
  let r;
  try {
    r = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, read_only: true }),
      // A hung API must not stall a deploy for the fetch default (review F8): fail closed at 30 s.
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    console.error(`INCOMPLETE: the ${label} query failed (${error instanceof Error ? error.message : String(error)}); the definer ACL cannot be attested.`);
    process.exit(2);
  }
  if (r.status >= 300) {
    console.error(`query ${r.status}: ${await r.text()}`);
    process.exit(2);
  }
  try {
    return JSON.parse(await r.text());
  } catch {
    console.error(`INCOMPLETE: the ${label} query did not return JSON; the definer ACL cannot be attested.`);
    process.exit(2);
  }
}

function refuseIncomplete(problems, what) {
  if (problems.length === 0) return;
  console.error(`INCOMPLETE: ${problems.length} problem(s); the definer ACL cannot be attested from this ${what}:`);
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error(
    "\nA truncated or empty catalog read is not a clean result. Re-run once the query returns the full inventory; if a named function was dropped on purpose, remove it from the allowlist in scripts/check-definer-acl.mjs in the same change."
  );
  process.exit(2);
}

async function main() {
  const switchProblems = tableGrantSwitchProblems(process.argv.slice(2), process.env);
  if (switchProblems.length > 0) {
    console.error(`config error: ${switchProblems.join("; ")}. Nothing was checked.`);
    process.exit(2);
  }
  const ref = process.env.SUPABASE_PROJECT_REF;
  const tok = process.env.SUPABASE_ACCESS_TOKEN;
  if (!ref || !tok) {
    console.error("missing SUPABASE_PROJECT_REF / SUPABASE_ACCESS_TOKEN");
    process.exit(2);
  }

  const rows = await queryCatalog(ref, tok, DEFINER_ACL_SQL, "catalog");
  refuseIncomplete(inventoryCompletenessProblems(rows), "inventory");
  const schemaRows = await queryCatalog(ref, tok, SCHEMA_CREATE_SQL, "schema privilege");
  refuseIncomplete(schemaInventoryProblems(schemaRows), "schema inventory");
  const databaseRows = await queryCatalog(ref, tok, DATABASE_CREATE_SQL, "database privilege");
  refuseIncomplete(databaseCreateProblems(databaseRows), "database privilege inventory");

  const { violations, definerCount, helperCount, pendingMigration } = classifyDefinerAcl(rows);
  violations.push(...classifyRlsAutoEnableBody(rows));
  violations.push(...classifySchemaCreate(schemaRows));
  violations.push(...classifyDatabaseCreate(databaseRows));
  // Opt-in and read last: with the check off (the default) nothing below this line differs from a
  // run of the three reads above, down to the bytes printed.
  let tableRows;
  let tableViolations = [];
  if (tableGrantCheckEnabled(process.argv.slice(2), process.env)) {
    tableRows = await queryCatalog(ref, tok, TABLE_GRANT_SQL, "table privilege");
    refuseIncomplete(tableGrantInventoryProblems(tableRows), "table inventory");
    tableViolations = classifyTableGrants(tableRows);
    violations.push(...tableViolations);
  }
  for (const note of platformSchemaCreateNotes(schemaRows)) console.log(`PLATFORM: ${note}`);

  if (violations.length === 0) {
    console.log(
      `OK: ${definerCount} rpc-reachable SECURITY DEFINER functions in ${[...EXPOSED_SCHEMAS].join("/")}, none grant EXECUTE, directly or through a role membership, to PUBLIC/anon/unintended-authenticated; ${helperCount}/${RLS_HELPERS.size} RLS helpers held in the non-exposed ${AUTHZ_SCHEMA} schema; ${schemaRows.length} schemas and database ${databaseRows[0].database_name}, none grant CREATE outside the platform-owned schemas to ${UNTRUSTED_CREATE_ROLES.join("/")}.`
    );
    if (tableRows) {
      console.log(
        `OK: table grants: ${tableRows.length} tables in ${[...EXPOSED_SCHEMAS].join("/")}, none grant ${TABLE_GRANT_PRIVILEGES.join("/")} to ${TABLE_GRANT_ROLES.join("/")}.`
      );
    }
    if (pendingMigration) {
      console.log(
        `PENDING: the ${RLS_HELPERS.size} RLS helpers are still in an exposed schema and therefore callable as POST /rest/v1/rpc/<name> by any logged-in user. Apply supabase/migrations/${pendingMigration} to close that surface.`
      );
    }
    process.exit(0);
  }

  console.error(`DRIFT: ${violations.length} SECURITY DEFINER ACL/exposure violation(s):`);
  for (const v of violations) {
    console.error(`  - ${v.object}  -> ${v.reason}${v.acl ? `   [acl=${v.acl}]` : ""}`);
  }
  console.error(
    "\nFix, always in a NEW migration (never edit an applied one): `revoke execute on function <schema>.<fn>(<args>) from public, anon;` for a direct grant; for an inherited one, revoke the intermediate role's EXECUTE or its membership (`revoke <role> from anon, authenticated;`); `revoke create on schema <schema> from public, anon, authenticated;` for schema CREATE; `revoke create on database <database> from public, anon, authenticated;` for database CREATE (or revoke the intermediate role's CREATE or its membership); move an RLS helper back into the non-exposed authz schema with `alter function ... set schema authz`; or allowlist an intentional function grant in scripts/check-definer-acl.mjs. A flagged schema or database CREATE has no allowlist remedy: the platform-owned schema list is not a way to accept one."
  );
  if (tableViolations.length > 0) {
    console.error(
      `\nFor a flagged table grant, in a NEW migration: \`revoke truncate, trigger, references on table <schema>.<table> from public, anon, authenticated;\` (or revoke the intermediate role's privilege or its membership), and change the schema's default privileges so new tables do not get them back. This check is opt-in (${TABLE_GRANTS_FLAG} or ${TABLE_GRANTS_ENV}=1) and has no allowlist.`
    );
  }
  process.exit(1);
}

// Only run the live path when executed directly, never on import (offline test safe). Both sides
// are resolved through symlinks: a plain string comparison is false when the checkout is reached
// through a symlinked path, and the guard would then exit 0 without having checked anything.
function isEntrypoint() {
  if (!process.argv[1]) return false;
  const real = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return real(process.argv[1]) === real(fileURLToPath(import.meta.url));
}

if (isEntrypoint()) await main();
